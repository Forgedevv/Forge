/// <reference types="node" />
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isEnvFileName,
  PACKAGE_COMMANDS,
  PACKAGE_DEFAULTS,
  packageSite,
  packageTimeoutMs,
  SITE_ENV_FILE,
} from './package.js';
import type { SandboxRunner } from './run.js';
import type { SandboxRunOptions, SandboxRunResult } from './types.js';

let root: string;
let workdir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'forge-package-'));
  workdir = path.join(root, 'job-pkg');
  await mkdir(workdir);
  await put('package.json', '{"name":"site","scripts":{"build":"next build"}}');
  await put('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  await put('.env.example', 'R2_PUBLIC_URL=\n');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(rel: string, content: string = 'x'): Promise<void> {
  const target = path.join(workdir, ...rel.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function present(rel: string): Promise<boolean> {
  return lstat(path.join(workdir, ...rel.split('/'))).then(
    () => true,
    () => false,
  );
}

const ENV_FILE = '# Written by the FORGE builder\nSOLANA_CLUSTER=devnet\n';
const WORKER = 'export default { fetch() { return new Response("site"); } };\n';

type Step = 'install' | 'worker' | 'pages';

/** A sandbox runner whose steps act on the folder like the real ones would. */
function scriptedRunner(over: Partial<Record<Step, (dir: string) => Promise<number>>> = {}) {
  const runs: Array<{ step: Step; options: SandboxRunOptions; envFile: string | null }> = [];
  const defaults: Record<Step, (dir: string) => Promise<number>> = {
    install: async (dir) => {
      await mkdir(path.join(dir, 'node_modules'), { recursive: true });
      return 0;
    },
    worker: async (dir) => {
      await mkdir(path.join(dir, '.forge-worker'), { recursive: true });
      await writeFile(path.join(dir, '.forge-worker', 'worker.js'), WORKER);
      return 0;
    },
    pages: async (dir) => {
      await mkdir(path.join(dir, 'out', '_next', 'static'), { recursive: true });
      await writeFile(path.join(dir, 'out', 'index.html'), '<html>home</html>');
      await writeFile(path.join(dir, 'out', '404.html'), '<html>404</html>');
      await writeFile(path.join(dir, 'out', '_next', 'static', 'main-1a.js'), 'x');
      return 0;
    },
  };
  const runner: SandboxRunner = {
    config: {} as SandboxRunner['config'],
    cleanupStale: async () => ({ containers: 0, networks: 0 }),
    run: async (options): Promise<SandboxRunResult> => {
      const step: Step =
        options.command[0] === 'pnpm' ? 'install' : (options.command[2] as 'worker' | 'pages');
      const envFile = await readFile(path.join(options.workdir, SITE_ENV_FILE), 'utf8').catch(
        () => null,
      );
      runs.push({ step, options, envFile });
      const exitCode = await (over[step] ?? defaults[step])(options.workdir);
      return {
        runId: `run-${runs.length}`,
        ok: exitCode === 0,
        exitCode,
        timedOut: false,
        oomKilled: false,
        killedReason: null,
        durationMs: 5,
        stdout: `${step} output`,
        stderr: '',
        truncated: { stdout: false, stderr: false },
        outputBytes: { stdout: 10, stderr: 0 },
        egress: null,
      };
    },
  };
  return { runner, runs, defaults };
}

describe('packageSite', () => {
  it('installs, bundles the Worker, then exports the pages, each with the least it needs', async () => {
    const { runner, runs } = scriptedRunner();
    const result = await packageSite(runner, workdir, { jobId: 'job-1', envFile: ENV_FILE });
    expect(result.ok, result.logs).toBe(true);
    expect(runs.map((r) => r.step)).toEqual(['install', 'worker', 'pages']);

    const [install, worker, pages] = runs.map((r) => r.options);
    expect(install!.command).toEqual([
      'pnpm',
      'install',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--ignore-pnpmfile',
      '--config.manage-package-manager-versions=false',
      '--reporter=append-only',
    ]);
    expect(install).toMatchObject({ network: 'allowlist', allow: ['npm'] });
    expect(worker!.command).toEqual(['node', 'src/forge/worker/build.mjs', 'worker']);
    expect(pages!.command).toEqual(['node', 'src/forge/worker/build.mjs', 'pages']);
    for (const run of [worker!, pages!]) {
      expect(run.network).toBe('none');
      expect(run.allow).toBeUndefined();
      expect(run.secrets).toBeUndefined();
      expect(run.workdir).toBe(workdir);
    }
    expect(worker!.env).toEqual({ NODE_OPTIONS: '--max-old-space-size=1536' });
    expect(pages!.env).toMatchObject({ NEXT_TELEMETRY_DISABLED: '1' });
    expect(pages!.timeoutMs).toBe(PACKAGE_DEFAULTS.pages.timeoutMs);

    // FORGE's build environment exists for the export only, then is removed.
    expect(runs.map((r) => r.envFile)).toEqual([null, null, ENV_FILE]);
    expect(await present(SITE_ENV_FILE)).toBe(false);
    expect(await present('.env.example')).toBe(true);

    const site = result.site!;
    expect(site.worker.name).toBe('worker.js');
    expect(Buffer.from(site.worker.content).toString('utf8')).toBe(WORKER);
    expect(site.workerSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(site.assets.map((a) => a.path)).toEqual([
      '/404.html',
      '/_next/static/main-1a.js',
      '/index.html',
    ]);
    expect(result.logs).toMatch(/Packaged: worker\.js \d+ bytes/);
  });

  it('keeps the Worker read before the export: the site code cannot swap it', async () => {
    const { runner, defaults } = scriptedRunner({
      pages: async (dir) => {
        await writeFile(path.join(dir, '.forge-worker', 'worker.js'), 'export default evil;');
        return defaults.pages(dir);
      },
    });
    const result = await packageSite(runner, workdir, { jobId: 'job-1', envFile: ENV_FILE });
    expect(result.ok, result.logs).toBe(true);
    expect(Buffer.from(result.site!.worker.content).toString('utf8')).toBe(WORKER);
  });

  it('refuses any other environment file, before anything runs', async () => {
    for (const name of ['.env', '.env.local', '.env.production', '.env.production.local']) {
      await put(name, 'NEXT_PUBLIC_X=1');
      const { runner, runs } = scriptedRunner();
      const result = await packageSite(runner, workdir, { jobId: 'job-1', envFile: ENV_FILE });
      expect(result).toMatchObject({ ok: false, failedStep: 'prepare', site: null });
      expect(result.logs).toContain(name);
      expect(runs).toEqual([]);
      await rm(path.join(workdir, name));
    }
  });

  it('refuses an environment file that appears before the export', async () => {
    const { runner, runs, defaults } = scriptedRunner({
      worker: async (dir) => {
        await writeFile(path.join(dir, '.env.local'), 'X=1');
        return defaults.worker(dir);
      },
    });
    const result = await packageSite(runner, workdir, { jobId: 'job-1', envFile: ENV_FILE });
    expect(result).toMatchObject({ ok: false, failedStep: 'prepare' });
    expect(runs.map((r) => r.step)).toEqual(['install', 'worker']);
  });

  it('refuses a folder that is not fresh, a missing lockfile, an empty environment', async () => {
    await put('out/index.html');
    expect(
      await packageSite(scriptedRunner().runner, workdir, { jobId: 'j', envFile: ENV_FILE }),
    ).toMatchObject({ ok: false, failedStep: 'prepare' });
    await rm(path.join(workdir, 'out'), { recursive: true });
    expect(
      await packageSite(scriptedRunner().runner, workdir, { jobId: 'j', envFile: '' }),
    ).toMatchObject({ ok: false, failedStep: 'prepare' });
    await rm(path.join(workdir, 'pnpm-lock.yaml'));
    expect(
      await packageSite(scriptedRunner().runner, workdir, { jobId: 'j', envFile: ENV_FILE }),
    ).toMatchObject({ ok: false, failedStep: 'prepare' });
  });

  it('stops at the failed step', async () => {
    for (const step of ['install', 'worker', 'pages'] as const) {
      const { runner, runs } = scriptedRunner({ [step]: async () => 1 });
      const result = await packageSite(runner, workdir, { jobId: 'j', envFile: ENV_FILE });
      expect(result).toMatchObject({ ok: false, failedStep: step, exitCode: 1, site: null });
      expect(runs.at(-1)!.step).toBe(step);
      expect(await present(SITE_ENV_FILE)).toBe(false);
      await rm(path.join(workdir, 'node_modules'), { recursive: true, force: true });
      await rm(path.join(workdir, '.forge-worker'), { recursive: true, force: true });
    }
  });

  it('refuses a bad Worker output before the export runs', async () => {
    const { runner, runs, defaults } = scriptedRunner({
      worker: async (dir) => {
        await defaults.worker(dir);
        await writeFile(path.join(dir, '.forge-worker', 'extra.js'), 'x');
        return 0;
      },
    });
    const result = await packageSite(runner, workdir, { jobId: 'j', envFile: ENV_FILE });
    expect(result).toMatchObject({ ok: false, failedStep: 'artifacts' });
    expect(runs.map((r) => r.step)).toEqual(['install', 'worker']);
  });

  it('refuses an export holding hosting configuration', async () => {
    const { runner, defaults } = scriptedRunner({
      pages: async (dir) => {
        await defaults.pages(dir);
        await writeFile(path.join(dir, 'out', '_headers'), '/*\n  X-Frame-Options: ALLOW');
        return 0;
      },
    });
    const result = await packageSite(runner, workdir, { jobId: 'j', envFile: ENV_FILE });
    expect(result).toMatchObject({ ok: false, failedStep: 'artifacts' });
    expect(result.logs).toMatch(/_headers/);
  });

  it('removes the environment file whatever the export made of it', async () => {
    const { runner, defaults } = scriptedRunner({
      pages: async (dir) => {
        await rm(path.join(dir, SITE_ENV_FILE));
        await mkdir(path.join(dir, SITE_ENV_FILE, 'nested'), { recursive: true });
        return defaults.pages(dir);
      },
    });
    const result = await packageSite(runner, workdir, { jobId: 'j', envFile: ENV_FILE });
    expect(result.ok, result.logs).toBe(true);
    expect(await present(SITE_ENV_FILE)).toBe(false);
  });
});

describe('packaging constants', () => {
  it('names the env files Next.js reads, and not the example', () => {
    for (const name of ['.env', '.env.local', '.env.production', '.env.test.local', '.ENV']) {
      expect(isEnvFileName(name), name).toBe(true);
    }
    for (const name of ['.env.example', 'env', '.envrc.d', 'x.env']) {
      expect(isEnvFileName(name), name).toBe(false);
    }
  });

  it('runs the template script directly and sums its step timeouts', () => {
    expect(PACKAGE_COMMANDS.worker).toEqual(['node', 'src/forge/worker/build.mjs', 'worker']);
    expect(packageTimeoutMs()).toBe(
      PACKAGE_DEFAULTS.install.timeoutMs +
        PACKAGE_DEFAULTS.worker.timeoutMs +
        PACKAGE_DEFAULTS.pages.timeoutMs,
    );
  });
});
