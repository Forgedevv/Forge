/// <reference types="node" />
import { readdir } from 'node:fs/promises';
import { buildSiteCsp, type JobRow } from '@forge/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobAnnotations } from '../cloudflare/names.js';
import { PROJECT_SERVER_SECRETS, siteEnvProductionFile } from '../site-env.js';
import { rpcRelayToken } from '../relay-token.js';
import { siteVariables } from './cloudflare-site.js';
import { jobBranch, StepAbortedError } from './context.js';
import { SiteUpgradeRequiredError } from './cloudflare-packaging.js';
import { PipelineError, SiteBuildError } from './errors.js';
import { createPipelineHandler } from './index.js';
import { REVIEW_DEFAULTS } from './review/config.js';
import {
  CREATE_JOB_ID,
  FAKE_WORKER_JS,
  jobContext,
  jobFixture,
  LAUNCHPAD_CONFIG,
  LAUNCHPAD_ID,
  makeJobsRoot,
  MODIFY_JOB_ID,
  templateFiles,
} from './test-fakes.js';
import {
  designAgent,
  makeHarness,
  modifyAgent,
  TEST_RELAY_SECRET,
  withPreviewUrl,
  type Harness,
} from './test-harness.js';

/*
 * The preview of a job on Cloudflare (CF-08): `BUILDER_SITE_HOSTING=cloudflare`, the fakes of
 * test-fakes.ts (FakeCloudflare: an in-memory account; FakeRunner: the packaging steps), the real
 * packaging code (sandbox/package.ts) and the real artifact reader.
 */

const REPO = 'lp-moonpad';
const BRANCH = jobBranch(CREATE_JOB_ID);
const PREVIEW_URL_RE = /^https:\/\/(pv-moonpad-[a-z2-7]{12})\.forgesites\.workers\.dev$/;

vi.setConfig({ testTimeout: 120_000 });

let root: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ root, cleanup } = await makeJobsRoot());
});
afterEach(async () => {
  await cleanup();
});

function harness(over: Parameters<typeof makeHarness>[1] = {}): Harness {
  const h = makeHarness(root, { siteHosting: 'cloudflare', ...over });
  h.runner.agent = designAgent;
  return h;
}

const building = (over: Partial<JobRow> = {}) => jobFixture({ status: 'building', ...over });

async function runStep(h: Harness, job: JobRow, signal?: AbortSignal) {
  const { ctx, events } = jobContext(signal);
  const outcome = await createPipelineHandler(h.deps).handle(job, ctx);
  return { outcome, events };
}

function previewUrlOf(outcome: { patch?: { preview_url?: string } }): string {
  const url = outcome.patch?.preview_url ?? '';
  expect(url).toMatch(PREVIEW_URL_RE);
  return url;
}

const scriptOf = (url: string): string => PREVIEW_URL_RE.exec(url)![1]!;

const publicVars = (vars: Record<string, string>) =>
  Object.fromEntries(Object.entries(vars).filter(([k]) => !PROJECT_SERVER_SECRETS.has(k)));

describe('cloudflare: preview of a new site', () => {
  it('publishes the preview on a Worker of its own, annotated with the job and the commit', async () => {
    const h = harness();
    const { outcome, events } = await runStep(h, building());
    const url = previewUrlOf(outcome);
    const script = scriptOf(url);
    const head = h.github.repos.get(REPO)!.branches.get(BRANCH)!;

    // One preview Worker, never the production one.
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([script]);
    expect(h.cloudflare.scripts.has('lp-moonpad')).toBe(false);
    const served = h.cloudflare.served(script)!;
    expect(served.annotations).toEqual(jobAnnotations(CREATE_JOB_ID, head));
    expect(served.modules).toEqual([{ name: 'worker.js', content: FAKE_WORKER_JS }]);

    // Bindings: the site's variables, its relay token as a secret, the preview flag, the assets.
    const vars = siteVariables(h.deps, 'moonpad', undefined);
    const bound = new Map(served.bindings.map((b) => [b.name, b]));
    expect(bound.get('FORGE_RPC_RELAY_TOKEN')).toEqual({
      type: 'secret_text',
      name: 'FORGE_RPC_RELAY_TOKEN',
      text: rpcRelayToken(TEST_RELAY_SECRET, 'moonpad'),
    });
    expect(bound.get('FORGE_SITE_PREVIEW')).toEqual({
      type: 'plain_text',
      name: 'FORGE_SITE_PREVIEW',
      text: '1',
    });
    expect(bound.get('ASSETS')?.type).toBe('assets');
    // The per-client rate limits the site Worker reads (packages/shared SITE_RATE_LIMITS).
    expect(bound.get('FORGE_RATE_LIMIT_COINS')?.type).toBe('ratelimit');
    expect(bound.get('FORGE_RATE_LIMIT_UPLOAD')?.type).toBe('ratelimit');
    expect(bound.has('POOL_CONFIG_KEY')).toBe(false);
    expect(bound.get('NEXT_PUBLIC_SOLANA_CLUSTER')?.text).toBe('devnet');

    // Headers built by FORGE: the shared CSP, noindex, the API routes before the assets.
    const csp = buildSiteCsp(false, publicVars(vars));
    expect(served.assets!.headers).toContain(`  Content-Security-Policy: ${csp}\n`);
    expect(served.assets!.headers).toContain('  X-Robots-Tag: noindex\n');
    expect(served.assets!.runWorkerFirst).toEqual(['/api/*']);
    expect(served.assets!.paths).toContain('/token/[tokenId].html');

    // workers.dev on, native preview URLs off; the probe ran on that exact host.
    expect(h.cloudflare.scripts.get(script)!.subdomain).toEqual({
      enabled: true,
      previewsEnabled: false,
    });
    expect(h.cloudflare.probes).toEqual([
      { origin: url, csp, preview: true, assetPath: '/_next/static/chunks/main-0a1b2c.js' },
    ]);
    expect(events).toContain('Publishing your preview');
  });

  it('checks the static export, then packages the commit in a fresh folder, offline', async () => {
    const h = harness();
    await runStep(h, building());
    expect(h.runner.stepsRun()).toEqual([
      'agent',
      'install',
      'build',
      'install',
      'package-worker',
      'package-pages',
    ]);
    const runs = h.runner.runs;
    const check = runs.find((r) => r.step === 'build')!.options;
    expect(check.env).toMatchObject({ FORGE_SITE_TARGET: 'cloudflare' });
    const [worker, pages] = runs.filter((r) => r.step.startsWith('package-')).map((r) => r.options);
    expect(worker!.network).toBe('none');
    expect(pages!.network).toBe('none');
    // A fresh folder, never the agent's.
    const agentFolder = runs.find((r) => r.step === 'agent')!.options.workdir;
    expect(worker!.workdir).not.toBe(agentFolder);
    expect(pages!.workdir).toBe(worker!.workdir);

    // FORGE's public build environment, for the export only; never the relay token.
    const vars = siteVariables(h.deps, 'moonpad', undefined);
    expect(h.runner.packageEnvFiles).toEqual([
      { step: 'worker', content: null },
      { step: 'pages', content: siteEnvProductionFile(vars) },
    ]);
    const envFile = h.runner.packageEnvFiles[1]!.content!;
    expect(envFile).not.toContain(rpcRelayToken(TEST_RELAY_SECRET, 'moonpad'));
    expect(envFile).not.toContain('FORGE_RPC_RELAY_TOKEN');
    expect(envFile).toContain('NEXT_PUBLIC_FORGE_RPC_RELAY_URL=https://forge.test/api/rpc');
    // Never committed; every folder removed.
    expect(h.github.filesAt(REPO, BRANCH).has('.env.production')).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it('makes no Vercel call', async () => {
    const h = harness();
    await runStep(h, building());
    expect(h.vercel.calls).toEqual([]);
    expect(h.store.get(LAUNCHPAD_ID).vercel_project_id).toBeNull();
  });

  it('never hands out a preview that fails its HTTPS probe, and deletes it', async () => {
    const h = harness();
    h.cloudflare.probeProblems = ['/: content-security-policy differs from the expected policy'];
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as Error).message).toMatch(/did not pass its HTTPS probe/);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(h.cloudflare.deleted).toHaveLength(1);
    expect(h.alerts.map((a) => a.code)).toEqual([`preview_probe_failed:${CREATE_JOB_ID}`]);
  });

  it('creates nothing on Cloudflare when the packaging fails', async () => {
    const h = harness();
    h.runner.packagePagesExitCode = 1;
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteBuildError);
    expect((err as SiteBuildError).step).toBe('pages');
    expect(h.cloudflare.count('ensureScript')).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses an export holding hosting configuration (_headers)', async () => {
    const h = harness();
    h.runner.duringPackage = async (step, workdir) => {
      if (step !== 'pages') return;
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(`${workdir}/out`, { recursive: true });
      await writeFile(`${workdir}/out/_headers`, '/*\n  Content-Security-Policy: none');
    };
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect((err as SiteBuildError).step).toBe('artifacts');
    expect(h.cloudflare.count('ensureScript')).toBe(0);
  });

  it('deletes the preview Worker when its version is refused', async () => {
    const h = harness();
    h.cloudflare.fail('uploadVersion');
    await expect(runStep(h, building())).rejects.toThrow(/uploadVersion failed/);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(h.cloudflare.deleted).toHaveLength(1);
  });

  it('reads the deployment back after an ambiguous failure, never replays it', async () => {
    // Applied, but the answer was lost: the read-back sees the version, the step goes on.
    const applied = harness();
    applied.cloudflare.fail('deployVersion', 'after');
    const { outcome } = await runStep(applied, building());
    previewUrlOf(outcome);
    expect(applied.cloudflare.count('deployVersion')).toBe(1);

    // Not applied: the step fails, the Worker is deleted, nothing deployed twice.
    const lost = harness();
    lost.cloudflare.fail('deployVersion', 'before');
    await expect(runStep(lost, building())).rejects.toThrow(/deployVersion failed/);
    expect(lost.cloudflare.count('deployVersion')).toBe(1);
    expect(lost.cloudflare.previewsOf('moonpad')).toEqual([]);
  });

  it('honours the abort signal before every Cloudflare side effect', async () => {
    const ops = ['ensureScript', 'uploadAssets', 'uploadVersion', 'deployVersion', 'setSubdomain'];
    for (const [i, op] of ops.entries()) {
      const h = harness();
      const controller = new AbortController();
      h.cloudflare.onCall = (called) => {
        if (called === op) controller.abort('timeout');
      };
      const err = await runStep(h, building(), controller.signal).catch((e: unknown) => e);
      expect(err, op).toBeInstanceOf(StepAbortedError);
      const next = ops[i + 1];
      if (next !== undefined) expect(h.cloudflare.count(next), `${op} -> ${next}`).toBe(0);
      expect(h.cloudflare.count('probe'), op).toBe(0);
      // The job's own Worker is removed even after the abort.
      expect(h.cloudflare.previewsOf('moonpad'), op).toEqual([]);
    }
  });
});

describe('cloudflare: repository from before the Cloudflare packaging', () => {
  it('fails with a typed error before the agent runs, and touches nothing on Cloudflare', async () => {
    const h = harness();
    h.github.onCall = (op) => {
      // The repository the job starts from lacks the site Worker (an old template).
      if (op !== 'protectDefaultBranch') return;
      const old = templateFiles();
      old.delete('src/forge/worker/index.ts');
      old.delete('src/forge/worker/site-worker.ts');
      h.github.forceBranch(REPO, 'main', old, 'Old template');
    };
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUpgradeRequiredError);
    expect((err as SiteUpgradeRequiredError).missing).toEqual([
      'src/forge/worker/index.ts',
      'src/forge/worker/site-worker.ts',
    ]);
    expect(h.runner.stepsRun()).toEqual([]);
    expect(h.cloudflare.calls).toEqual([]);
  });
});

describe('cloudflare: preview of a launchpad cut or a job gone during the build', () => {
  it('creates no Worker when the launchpad was disabled during the packaging', async () => {
    const h = harness();
    h.runner.duringPackage = async (step) => {
      if (step === 'pages') h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as Error).message).toMatch(/disabled by FORGE/);
    expect(h.cloudflare.count('ensureScript')).toBe(0);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
  });

  it('deletes the Worker, never public, when the launchpad is disabled before workers.dev', async () => {
    const h = harness();
    h.cloudflare.onCall = (op) => {
      if (op === 'deployVersion') h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    const err = await runStep(h, building()).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/disabled by FORGE/);
    expect(h.cloudflare.count('ensureScript')).toBe(1);
    expect(h.cloudflare.count('setSubdomain')).toBe(0);
    expect(h.cloudflare.count('probe')).toBe(0);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(h.cloudflare.deleted).toHaveLength(1);
  });

  it('publishes nothing for a job that left the building step', async () => {
    // Refunded during the packaging: nothing created.
    const early = harness();
    early.deps.jobStatus = async () => 'refunded';
    const err = await runStep(early, building()).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/left the building step \(refunded\)/);
    expect(early.cloudflare.count('ensureScript')).toBe(0);

    // Failed (taken over) after the deployment: the Worker is deleted before it is public.
    const late = harness();
    const statuses = ['building', 'failed'];
    late.deps.jobStatus = async () => statuses.shift() ?? 'failed';
    const lateErr = await runStep(late, building()).catch((e: unknown) => e);
    expect((lateErr as Error).message).toMatch(/left the building step \(failed\)/);
    expect(late.cloudflare.count('deployVersion')).toBe(1);
    expect(late.cloudflare.count('setSubdomain')).toBe(0);
    expect(late.cloudflare.previewsOf('moonpad')).toEqual([]);

    // A job that no longer exists, or a status that cannot be read: nothing published.
    for (const jobStatus of [
      async () => null,
      async (): Promise<string | null> => {
        throw new Error('database down');
      },
    ]) {
      const h = harness();
      h.deps.jobStatus = jobStatus;
      const e = await runStep(h, building()).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PipelineError);
      expect(h.cloudflare.count('ensureScript')).toBe(0);
    }

    // Still building: published as usual.
    const ok = harness();
    ok.deps.jobStatus = async () => 'building';
    previewUrlOf((await runStep(ok, building())).outcome);
  });

  it('deletes the reusable preview of an earlier attempt once the launchpad is disabled', async () => {
    const h = harness();
    const first = previewUrlOf((await runStep(h, building())).outcome);
    const enabled = h.cloudflare.count('setSubdomain');
    h.runner.agent = async (workdir, options) => {
      await designAgent(workdir, options);
      h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    const err = await runStep(h, building({ attempts: 2 })).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/disabled by FORGE/);
    expect(h.cloudflare.count('setSubdomain')).toBe(enabled);
    expect(h.cloudflare.deleted).toEqual([scriptOf(first)]);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
  });
});

describe('cloudflare: preview re-run after a crash', () => {
  it('reuses the preview of an earlier attempt for the same commit', async () => {
    const h = harness();
    const first = previewUrlOf((await runStep(h, building())).outcome);
    const steps = h.runner.stepsRun().length;
    const ensured = h.cloudflare.count('ensureScript');

    const second = previewUrlOf((await runStep(h, building({ attempts: 2 }))).outcome);
    expect(second).toBe(first);
    expect(h.cloudflare.count('ensureScript')).toBe(ensured);
    // No packaging the second time; the probe checked the reused Worker.
    expect(h.runner.stepsRun().slice(steps)).toEqual(['agent', 'install', 'build']);
    expect(h.cloudflare.probes.at(-1)).toMatchObject({ origin: first, assetPath: null });
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([scriptOf(first)]);
  });

  it('replaces the preview of an earlier attempt for another commit', async () => {
    const h = harness();
    const first = previewUrlOf((await runStep(h, building())).outcome);
    h.runner.agent = async (workdir, options) => {
      await designAgent(workdir, options);
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        `${workdir}/src/content/index.ts`,
        "export const content = { title: 'Moon' };\n",
      );
    };
    const second = previewUrlOf((await runStep(h, building({ attempts: 2 }))).outcome);
    expect(second).not.toBe(first);
    expect(h.cloudflare.deleted).toEqual([scriptOf(first)]);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([scriptOf(second)]);
    const head = h.github.repos.get(REPO)!.branches.get(BRANCH)!;
    expect(h.cloudflare.served(scriptOf(second))!.annotations).toEqual(
      jobAnnotations(CREATE_JOB_ID, head),
    );
  });

  it('replaces a reused preview that no longer passes the probe', async () => {
    const h = harness();
    const first = previewUrlOf((await runStep(h, building())).outcome);
    h.cloudflare.probeProblems = ['/: status 404, expected 200'];
    const second = previewUrlOf((await runStep(h, building({ attempts: 2 }))).outcome);
    expect(second).not.toBe(first);
    expect(h.cloudflare.deleted).toEqual([scriptOf(first)]);
  });

  it('leaves the previews of other jobs alone', async () => {
    const h = harness();
    const other = 'pv-moonpad-abcdefghijkl';
    h.cloudflare.seedVersion(other, jobAnnotations(MODIFY_JOB_ID, 'a'.repeat(40)));
    const url = previewUrlOf((await runStep(h, building())).outcome);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([other, scriptOf(url)].sort());
    expect(h.cloudflare.deleted).toEqual([]);
  });
});

describe('cloudflare: preview of a modification', () => {
  it('binds the pool config keys of the live launchpad', async () => {
    // A live launchpad (its creation flow ran on the Vercel fakes), then a modification on Cloudflare.
    const h = makeHarness(root);
    h.runner.agent = designAgent;
    const create = (status: JobRow['status']) => jobFixture({ id: CREATE_JOB_ID, status });
    for (const status of ['building', 'onchain_setup', 'deploying'] as const) {
      const { ctx } = jobContext();
      await createPipelineHandler(h.deps).handle(withPreviewUrl(h, create(status)), ctx);
    }
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    h.deps.config.siteHosting = 'cloudflare';
    h.runner.agent = modifyAgent;
    const job = jobFixture({
      id: MODIFY_JOB_ID,
      type: 'modify_launchpad',
      status: 'building',
      request: 'Make the accent color green.',
    });
    const { outcome } = await runStep(h, job);
    const script = scriptOf(previewUrlOf(outcome));
    const served = h.cloudflare.served(script)!;
    const head = h.github.repos.get(REPO)!.branches.get(jobBranch(MODIFY_JOB_ID))!;
    expect(served.annotations).toEqual(jobAnnotations(MODIFY_JOB_ID, head));
    const bound = new Map(served.bindings.map((b) => [b.name, b.text]));
    expect(bound.get('POOL_CONFIG_KEY')).toContain(LAUNCHPAD_CONFIG);
    expect(bound.get('NEXT_PUBLIC_POOL_CONFIG_KEY')).toBe(bound.get('POOL_CONFIG_KEY'));
    expect(h.runner.packageEnvFiles.at(-1)!.content).toContain(
      `NEXT_PUBLIC_POOL_CONFIG_KEY=${bound.get('POOL_CONFIG_KEY')}`,
    );
    // The production Worker is not touched by a preview.
    expect(h.cloudflare.scripts.has('lp-moonpad')).toBe(false);
  });
});

describe('cloudflare: visual review of the static export', () => {
  it('builds and captures the export, then packages the reviewed commit', async () => {
    const h = harness({ review: { ...REVIEW_DEFAULTS } });
    const { outcome } = await runStep(h, building());
    previewUrlOf(outcome);
    const capture = h.runner.runs.find((r) => r.step === 'capture')!.options;
    expect(capture.command).toEqual(expect.arrayContaining(['--static', '/workspace/out']));
    expect(capture.command).not.toContain('--site');
    const checks = h.runner.runs.filter((r) => r.step === 'build');
    expect(checks.length).toBe(2);
    for (const run of checks)
      expect(run.options.env).toMatchObject({ FORGE_SITE_TARGET: 'cloudflare' });
    expect(h.runner.stepsRun().filter((s) => s.startsWith('package-'))).toEqual([
      'package-worker',
      'package-pages',
    ]);
  });
});
