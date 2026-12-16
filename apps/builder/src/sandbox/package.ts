/// <reference types="node" />
/**
 * Packaging of a client site for Cloudflare Workers (SPEC-CLOUDFLARE sections 2.3 and 6, design
 * B), in the sandbox: the FORGE site Worker bundle and the static export of the pages, built by
 * the template's own locked script (`src/forge/worker/build.mjs`, apps/launchpad-template).
 *
 * The folder is always a fresh one, written by the host from scanned bytes (the job's commit, or
 * a commit read back from GitHub), never the folder where the agent's code already ran. Three
 * sandbox runs, least privilege each, no secret in any of them:
 *
 * 1. install: the same frozen, script-less install as the check build (npm registry only);
 * 2. Worker: `node src/forge/worker/build.mjs worker`, no network. esbuild only reads files (the
 *    locked zone, the locked API routes, installed packages): no code of the site runs. The host
 *    then reads `.forge-worker/worker.js` (cloudflare/artifacts.ts), hashes it and keeps it in
 *    memory: the bundle is fixed before any code of the site runs;
 * 3. pages: `node src/forge/worker/build.mjs pages`, no network: `next build` of the static
 *    export into `out/`. This runs the site's code (prerendering), which can write anywhere in the
 *    folder: nothing is taken from the folder afterwards but `out/`, read as untrusted assets.
 *
 * Environment of the build: the only `.env*` file the export may read is FORGE's own
 * `.env.production` (`siteEnvProductionFile` of site-env.ts: public values, never the relay token),
 * written by the host right before the pages step and removed right after it. Any other `.env*`
 * file next to it (`.env`, `.env.local`, `.env.production.local`...) refuses the packaging:
 * `next build` would read it. `.env.example` is read by nothing and stays.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AssetFile } from '../cloudflare/assets.js';
import {
  ARTIFACT_LIMITS,
  PAGES_OUT_DIR,
  readPagesArtifact,
  readWorkerArtifact,
  SiteArtifactError,
  WORKER_OUT_DIR,
  type ArtifactLimits,
} from '../cloudflare/artifacts.js';
import type { WorkerModule } from '../cloudflare/maintenance.js';
import { BUILD_DEFAULTS, buildCommands, stepSection, type BuildStepLimits } from './build.js';
import { capText } from './redact.js';
import type { SandboxRunner } from './run.js';
import type { SandboxRunOptions, SandboxRunResult } from './types.js';

/** The template's packaging script (locked zone). */
export const PACKAGE_SCRIPT = 'src/forge/worker/build.mjs';

/** argv of the two build steps (no shell, no package manager script in between). */
export const PACKAGE_COMMANDS = {
  worker: ['node', PACKAGE_SCRIPT, 'worker'],
  pages: ['node', PACKAGE_SCRIPT, 'pages'],
} as const;

/** The build environment file of the export, written by the host only. */
export const SITE_ENV_FILE = '.env.production';

export const PACKAGE_DEFAULTS = {
  install: BUILD_DEFAULTS.install,
  /** esbuild of the Worker: seconds on Linux (spike: about 7 s). */
  worker: { timeoutMs: 5 * 60_000, memoryMb: 2048, cpus: 2, homeSizeMb: 256 },
  pages: BUILD_DEFAULTS.build,
  maxLogChars: BUILD_DEFAULTS.maxLogChars,
} as const;

/** Sum of the step timeouts: the most one packaging may take in the sandbox. */
export function packageTimeoutMs(defaults = PACKAGE_DEFAULTS): number {
  return defaults.install.timeoutMs + defaults.worker.timeoutMs + defaults.pages.timeoutMs;
}

export interface PackageSiteOptions {
  jobId: string;
  /** Content of FORGE's `.env.production` (public values only). */
  envFile: string;
  install?: BuildStepLimits;
  worker?: BuildStepLimits;
  pages?: BuildStepLimits;
  limits?: Partial<ArtifactLimits>;
  maxLogChars?: number;
  signal?: AbortSignal;
}

export type PackageFailedStep = 'prepare' | 'install' | 'worker' | 'pages' | 'artifacts';

export interface PackagedSite {
  /** The only module of the site Worker (`worker.js`). */
  worker: WorkerModule & { content: Uint8Array };
  workerSha256: string;
  workerBytes: number;
  /** The static export, as assets. */
  assets: AssetFile[];
  assetBytes: number;
}

export interface PackageSiteResult {
  ok: boolean;
  failedStep: PackageFailedStep | null;
  /** Exit code of the last step that ran. */
  exitCode: number | null;
  /** Combined, redacted, truncated logs. */
  logs: string;
  steps: { install?: SandboxRunResult; worker?: SandboxRunResult; pages?: SandboxRunResult };
  site: PackagedSite | null;
}

/** `.env`, `.env.local`, `.env.production`, `.env.<mode>.local`...: what Next.js could read. */
export function isEnvFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (lower === '.env' || lower.startsWith('.env.')) && lower !== '.env.example';
}

/** `.env*` files at the top of the folder (Next.js reads them there), except `allowed`. */
async function foreignEnvFiles(dir: string, allowed: string | null): Promise<string[]> {
  return (await readdir(dir)).filter((name) => isEnvFileName(name) && name !== allowed).sort();
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

/** Writes the env file: never over anything, never through a link. */
async function writeEnvFile(dir: string, content: string): Promise<void> {
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  // Readable by the sandbox user whatever the owner (it holds public values only).
  const handle = await open(path.join(dir, SITE_ENV_FILE), flags, 0o644);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}

function limitsOf(
  step: BuildStepLimits | undefined,
  defaults: Required<BuildStepLimits>,
): Required<BuildStepLimits> {
  return {
    timeoutMs: step?.timeoutMs ?? defaults.timeoutMs,
    memoryMb: step?.memoryMb ?? defaults.memoryMb,
    cpus: step?.cpus ?? defaults.cpus,
    homeSizeMb: step?.homeSizeMb ?? defaults.homeSizeMb,
  };
}

/**
 * Packages the site in `workdir` (a fresh folder holding the scanned files of one commit, inside
 * the jobs root). Returns the Worker module and the assets, or the failed step and the logs.
 * Never throws for a problem of the site itself; a sandbox or file system error propagates.
 */
export async function packageSite(
  runner: SandboxRunner,
  workdir: string,
  options: PackageSiteOptions,
): Promise<PackageSiteResult> {
  const steps: PackageSiteResult['steps'] = {};
  const logs: string[] = [];
  const maxLogChars = options.maxLogChars ?? PACKAGE_DEFAULTS.maxLogChars;
  const finish = (
    partial: Pick<PackageSiteResult, 'ok' | 'failedStep' | 'exitCode' | 'site'>,
  ): PackageSiteResult => ({ ...partial, steps, logs: capText(logs.join('\n'), maxLogChars) });
  const fail = (step: PackageFailedStep, message: string, exitCode: number | null = null) => {
    logs.push(message);
    return finish({ ok: false, failedStep: step, exitCode, site: null });
  };
  const limits = { ...ARTIFACT_LIMITS, ...options.limits };

  // Prepare: a pnpm project (the template), and nothing a build could pick up besides FORGE's own.
  for (const file of ['package.json', 'pnpm-lock.yaml']) {
    const st = await lstat(path.join(workdir, file)).catch(() => null);
    if (!st?.isFile()) return fail('prepare', `${file} is missing (or is not a regular file).`);
  }
  const foreign = await foreignEnvFiles(workdir, null);
  if (foreign.length > 0) {
    return fail('prepare', `Environment files other than FORGE's: ${foreign.join(', ')}.`);
  }
  for (const out of [WORKER_OUT_DIR, PAGES_OUT_DIR]) {
    if (await exists(path.join(workdir, out))) {
      return fail('prepare', `${out}/ exists before the packaging: the folder is not fresh.`);
    }
  }
  if (typeof options.envFile !== 'string' || options.envFile.length === 0) {
    return fail('prepare', 'The build environment file is empty.');
  }

  const base = {
    jobId: options.jobId,
    workdir,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const run = async (
    name: 'install' | 'worker' | 'pages',
    run: SandboxRunOptions,
  ): Promise<SandboxRunResult> => {
    const result = await runner.run(run);
    steps[name] = result;
    logs.push(stepSection(name, result));
    return result;
  };

  // 1. Install: registry only, no script.
  const install = limitsOf(options.install, PACKAGE_DEFAULTS.install);
  const installRun = await run('install', {
    ...base,
    command: buildCommands('pnpm').install,
    ...install,
    network: 'allowlist',
    allow: ['npm'],
  });
  if (!installRun.ok) return fail('install', 'The install failed.', installRun.exitCode);

  // 2. Worker bundle: no network, no site code. Read and kept before the pages step runs.
  const worker = limitsOf(options.worker, PACKAGE_DEFAULTS.worker);
  const workerRun = await run('worker', {
    ...base,
    command: [...PACKAGE_COMMANDS.worker],
    ...worker,
    network: 'none',
    env: { NODE_OPTIONS: `--max-old-space-size=${Math.floor(worker.memoryMb * 0.75)}` },
  });
  if (!workerRun.ok) return fail('worker', 'The Worker bundle failed.', workerRun.exitCode);
  let bundle;
  try {
    bundle = await readWorkerArtifact(workdir, limits);
  } catch (err) {
    if (err instanceof SiteArtifactError) return fail('artifacts', err.message, workerRun.exitCode);
    throw err;
  }

  // 3. Static export: no network; FORGE's public build environment only, removed right after.
  const late = await foreignEnvFiles(workdir, null);
  if (late.length > 0) {
    return fail('prepare', `Environment files appeared before the export: ${late.join(', ')}.`);
  }
  const pages = limitsOf(options.pages, PACKAGE_DEFAULTS.pages);
  let pagesRun: SandboxRunResult;
  await writeEnvFile(workdir, options.envFile);
  try {
    pagesRun = await run('pages', {
      ...base,
      command: [...PACKAGE_COMMANDS.pages],
      ...pages,
      network: 'none',
      env: {
        NODE_OPTIONS: `--max-old-space-size=${Math.floor(pages.memoryMb * 0.75)}`,
        NEXT_TELEMETRY_DISABLED: '1',
      },
    });
  } finally {
    // Whatever the export left there (a file, a link, a folder): removed, never followed.
    await rm(path.join(workdir, SITE_ENV_FILE), { force: true, recursive: true });
  }
  if (!pagesRun.ok) return fail('pages', 'The static export failed.', pagesRun.exitCode);

  let pagesOut;
  try {
    pagesOut = await readPagesArtifact(workdir, limits);
  } catch (err) {
    if (err instanceof SiteArtifactError) return fail('artifacts', err.message, pagesRun.exitCode);
    throw err;
  }
  logs.push(
    `Packaged: worker.js ${bundle.bytes} bytes (sha256 ${bundle.sha256.slice(0, 16)}), ${pagesOut.assets.length} assets, ${pagesOut.bytes} bytes.`,
  );
  return finish({
    ok: true,
    failedStep: null,
    exitCode: pagesRun.exitCode,
    site: {
      worker: bundle.module,
      workerSha256: bundle.sha256,
      workerBytes: bundle.bytes,
      assets: pagesOut.assets,
      assetBytes: pagesOut.bytes,
    },
  });
}
