/// <reference types="node" />
import { buildSiteCsp, SITE_RATE_LIMITS } from '@forge/shared';
import { siteAssetsConfig, type AssetFile } from '../cloudflare/assets.js';
import {
  CF_SCRIPT_NOT_FOUND,
  isCloudflareError,
  type WorkerVersion,
} from '../cloudflare/client.js';
import {
  parseVersionMessage,
  workersDevHostOf,
  type ParsedVersionMessage,
  type VersionAnnotations,
} from '../cloudflare/names.js';
import type { SiteProbeExpectation } from '../cloudflare/probe.js';
import type { RepoFile } from '../github.js';
import type { PackagedSite, SandboxRunner } from '../sandbox/index.js';
import {
  clientProjectVars,
  PROJECT_SERVER_SECRETS,
  siteEnvProductionFile,
  siteWorkerBindings,
} from '../site-env.js';
import type { JobRow } from '@forge/shared';
import type { JobContext, WorkerLogger } from '../worker.js';
import {
  cloudflareOf,
  guard,
  jobFields,
  type PackageSiteFn,
  type PipelineCloudflareClient,
  type PipelineDeps,
} from './context.js';
import { logTail, SiteBuildError } from './errors.js';
import { createWorkdir, removeWorkdir, writeWorkdirFiles, type WorkdirFile } from './workdir.js';

/*
 * Pieces shared by the preview (cloudflare-preview.ts) and the release (cloudflare-release.ts) of
 * a client site on Cloudflare Workers (SPEC-CLOUDFLARE section 2.5, design B): the site's
 * variables, the packaging of one commit in a fresh folder, the upload of a version, the
 * deployment that is never replayed, the reading of what a script serves.
 */

/**
 * Variables of one site (site-env.ts `clientProjectVars`): the shared public ones, its pool config
 * keys once on-chain, and its own relay token. Bound to every version; the relay token is a
 * `secret_text` binding and never reaches the build environment.
 */
export function siteVariables(
  deps: Pick<PipelineDeps, 'config'>,
  slug: string,
  poolKeys: string | undefined,
): Record<string, string> {
  return clientProjectVars(deps.config.projectEnv, {
    slug,
    poolKeys,
    relayTokenSecret: deps.config.rpcRelayTokenSecret,
  });
}

/** The public part of the variables (no server secret): the CSP and `_headers` come from it. */
export function publicVariables(vars: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) if (!PROJECT_SERVER_SECRETS.has(k)) out[k] = v;
  return out;
}

/** `https://<script>.<workers subdomain>.workers.dev`. */
export function workersDevOrigin(script: string, workersSubdomain: string): string {
  return `https://${workersDevHostOf(script, workersSubdomain)}`;
}

/** The asset the probe checks besides `/`: a content-hashed build file, else any non-HTML file. */
export function probeAssetPath(assets: readonly AssetFile[]): string | null {
  const build = assets.find((a) => a.path.startsWith('/_next/static/') && a.path.endsWith('.js'));
  if (build) return build.path;
  return assets.find((a) => !a.path.endsWith('.html'))?.path ?? null;
}

/** What a site served at `origin` must show (security headers built by FORGE). */
export function probeExpectation(
  origin: string,
  publicVars: Readonly<Record<string, string>>,
  preview: boolean,
  assetPath: string | null,
): SiteProbeExpectation {
  return { origin, csp: buildSiteCsp(false, publicVars), preview, assetPath };
}

function toWorkdirFiles(files: readonly (RepoFile | WorkdirFile)[]): WorkdirFile[] {
  return files.map((f) => ({
    path: f.path,
    content: Buffer.from(f.content),
    executable: f.executable === true,
  }));
}

/** What a packaging needs besides the files: the sandbox, and whom the folder is for. */
export interface PackagingInput {
  packageSite: PackageSiteFn;
  runner: SandboxRunner;
  /** Owner of the folder when the builder runs as root (the sandbox writes as this uid). */
  sandboxUid?: number;
  sandboxGid?: number;
  /**
   * Folder name and sandbox label: the job id, or `site-<launchpadId>` for a packaging of the
   * site upkeep (sleep, wake-up, re-enable), which has no job.
   */
  folderId: string;
  attempt: number;
  signal: AbortSignal;
  logger: WorkerLogger;
  /** Fields of every log line. */
  fields: Readonly<Record<string, unknown>>;
}

/**
 * Packages the files of one commit (scanned bytes, or a commit read back from GitHub) in a fresh
 * folder (sandbox/package.ts): the Worker module and the assets of the site, or a
 * `SiteBuildError`. The folder is always removed, `.env.production` with it.
 */
export async function packageFiles(
  input: PackagingInput,
  files: readonly (RepoFile | WorkdirFile)[],
  vars: Readonly<Record<string, string>>,
): Promise<PackagedSite> {
  const { signal, logger: log } = input;
  const owner = {
    ...(input.sandboxUid !== undefined ? { uid: input.sandboxUid } : {}),
    ...(input.sandboxGid !== undefined ? { gid: input.sandboxGid } : {}),
  };
  // Built before the folder: a variable that cannot be written refuses the packaging at once.
  const envFile = siteEnvProductionFile(vars);
  guard(signal);
  const workdir = await createWorkdir({
    jobsRoot: input.runner.config.jobsRoot,
    jobId: input.folderId,
    attempt: input.attempt,
    ...owner,
  });
  try {
    await writeWorkdirFiles(workdir, toWorkdirFiles(files), owner);
    // Each sandbox run checks the signal first.
    const runner: SandboxRunner = {
      config: input.runner.config,
      cleanupStale: () => input.runner.cleanupStale(),
      run: (options) => {
        guard(signal);
        return input.runner.run(options);
      },
    };
    const packaged = await input.packageSite(runner, workdir, {
      jobId: input.folderId,
      envFile,
      signal,
    });
    guard(signal);
    if (!packaged.ok || packaged.site === null) {
      throw new SiteBuildError(packaged.failedStep, logTail(packaged.logs));
    }
    const site = packaged.site;
    log.info(
      {
        ...input.fields,
        workerBytes: site.workerBytes,
        workerSha256: site.workerSha256,
        assets: site.assets.length,
        assetBytes: site.assetBytes,
      },
      'site packaged',
    );
    return site;
  } finally {
    await removeWorkdir(workdir, input.runner.config.jobsRoot).catch((err: unknown) =>
      log.warn(
        { ...input.fields, error: err instanceof Error ? err.name : 'unknown' },
        'could not remove the packaging folder',
      ),
    );
  }
}

/** `packageFiles` for a job: its folder, its signal, its log fields. */
export function packageCommit(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
  files: readonly (RepoFile | WorkdirFile)[],
  vars: Readonly<Record<string, string>>,
): Promise<PackagedSite> {
  return packageFiles(
    {
      packageSite: cloudflareOf(deps).packageSite,
      runner: deps.runner,
      ...(deps.config.sandboxUid !== undefined ? { sandboxUid: deps.config.sandboxUid } : {}),
      ...(deps.config.sandboxGid !== undefined ? { sandboxGid: deps.config.sandboxGid } : {}),
      folderId: job.id,
      attempt: job.attempts,
      signal: jobCtx.signal,
      logger: jobCtx.logger,
      fields: jobFields(job),
    },
    files,
    vars,
  );
}

/**
 * Uploads the assets and a new version of a packaged site on `script` (not deployed). Metadata is
 * built here, never read from the packaging output: the site's bindings, the per-client rate
 * limits of its API routes (`SITE_RATE_LIMITS` of packages/shared, which the site Worker reads),
 * the `_headers` rules of the shared CSP (`noindex` on a preview), the API routes first. The
 * client adds the preview binding to a `pv-*` Worker by itself.
 */
export async function uploadSiteVersion(
  client: Pick<PipelineCloudflareClient, 'uploadAssets' | 'uploadVersion'>,
  signal: AbortSignal,
  script: string,
  site: PackagedSite,
  vars: Readonly<Record<string, string>>,
  annotations: VersionAnnotations,
  preview: boolean,
): Promise<WorkerVersion> {
  guard(signal);
  const assets = await client.uploadAssets(script, site.assets);
  guard(signal);
  return client.uploadVersion(script, {
    modules: [site.worker],
    mainModule: site.worker.name,
    annotations,
    bindings: siteWorkerBindings(vars),
    rateLimits: SITE_RATE_LIMITS,
    assets: {
      jwt: assets.jwt,
      config: siteAssetsConfig(publicVariables(vars), { preview }),
    },
  });
}

/** The one version a script serves, and what its annotation says. */
export interface ActiveVersion {
  deploymentId: string;
  /** Null when the deployment is not exactly one version at 100 % (never done by FORGE). */
  versionId: string | null;
  parsed: ParsedVersionMessage | null;
}

/** What `script` serves, read back from Cloudflare; null when it does not exist or serves nothing. */
export async function activeVersionOf(
  client: Pick<PipelineCloudflareClient, 'getActiveDeployment' | 'getVersion'>,
  script: string,
): Promise<ActiveVersion | null> {
  let deployment;
  try {
    deployment = await client.getActiveDeployment(script);
  } catch (err) {
    if (isCloudflareError(err, CF_SCRIPT_NOT_FOUND)) return null;
    throw err;
  }
  if (deployment === null) return null;
  const only = deployment.versions.length === 1 ? deployment.versions[0] : undefined;
  if (only === undefined || only.percentage !== 100) {
    return { deploymentId: deployment.id, versionId: null, parsed: null };
  }
  const version = await client.getVersion(script, only.versionId);
  return {
    deploymentId: deployment.id,
    versionId: only.versionId,
    parsed: parseVersionMessage(version.annotations.message),
  };
}

/**
 * Deploys one version at 100 % (`POST .../deployments`), never twice: after any failure (network
 * error, 5xx, an answer that does not show the version), what the script serves is read back, and
 * only a script serving exactly this version counts as deployed. Otherwise the original error is
 * thrown, and the step is retried as a whole (or by the team), never this call blindly.
 */
export async function deployVersionOnce(
  client: Pick<PipelineCloudflareClient, 'deployVersion' | 'getActiveDeployment' | 'getVersion'>,
  script: string,
  versionId: string,
  message: string,
): Promise<{ readBack: boolean }> {
  try {
    await client.deployVersion(script, versionId, { message });
    return { readBack: false };
  } catch (err) {
    let active: ActiveVersion | null = null;
    try {
      active = await activeVersionOf(client, script);
    } catch {
      // The state cannot be read: the deployment is not known to have happened.
    }
    if (active?.versionId === versionId) return { readBack: true };
    throw err;
  }
}

/** Deletes a Worker the pipeline created; never throws (the preview sweep takes what is left). */
export async function deleteScriptQuietly(
  client: Pick<PipelineCloudflareClient, 'deleteScript'>,
  jobCtx: JobContext,
  job: JobRow,
  script: string,
): Promise<void> {
  try {
    await client.deleteScript(script);
  } catch (err) {
    jobCtx.logger.warn(
      jobFields(job, { script, error: err instanceof Error ? err.name : 'unknown' }),
      'could not delete a Worker of the job',
    );
  }
}
