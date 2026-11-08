import type { BuildSlots } from '../build-slots.js';
import type { CloudflareClient } from '../cloudflare/client.js';
import { modeAnnotations, siteScript, type SiteBuildMode } from '../cloudflare/names.js';
import type { SandboxRunner } from '../sandbox/index.js';
import type { WorkerLogger } from '../worker.js';
import {
  activeVersionOf,
  deployVersionOnce,
  packageFiles,
  uploadSiteVersion,
  type ActiveVersion,
} from './cloudflare-site.js';
import { assertCloudflarePackagingOf } from './cloudflare-packaging.js';
import { guard, type PackageSiteFn } from './context.js';
import { PipelineError } from './errors.js';
import type { RepoSource } from './repo-snapshot.js';

/*
 * A production version of a released site built by FORGE outside a job (SPEC-CLOUDFLARE section
 * 3): the sleep and wake-up builds (sleep.ts) and the re-enable after a cut (disable.ts). The
 * caller has set `forge.config.json#mode` on the default branch; this module publishes that commit
 * on `lp-<slug>`:
 *
 *   what lp-<slug> serves (it must exist: the site was released) -> already this commit in this
 *   mode: nothing to build -> commit read back from GitHub -> packaged in a fresh folder, holding
 *   one build slot (shared with the job worker) -> `assertAllowed` (deploys_paused) -> assets and
 *   version: the same bindings as the live site (relay token included: the relay refuses a
 *   sleeping site's token anyway), annotated `forge1:mode-<mode>:<sha>` -> `beforeDeploy` (the
 *   launchpad and deploys_paused read again) -> deployment at 100 % (never replayed blindly) ->
 *   `afterDeploy` (the launchpad read again: disabled meanwhile, the site is cut at once) -> read
 *   back -> workers.dev as a release leaves it (on without custom domains, off with them), native
 *   preview URLs off.
 *
 * `site_host` never changes here: same Worker, same host. Re-run safe: a site that already serves
 * the commit in that mode (a crash after the deployment) is not built again.
 */

/** Cloudflare calls of a mode build (and of the cut that may follow it, disable.ts). */
export type ModeCloudflareClient = Pick<
  CloudflareClient,
  | 'uploadAssets'
  | 'uploadVersion'
  | 'getVersion'
  | 'getActiveDeployment'
  | 'deployVersion'
  | 'setSubdomain'
  | 'getSubdomain'
  | 'uploadMaintenanceVersion'
  | 'listPreviewScripts'
  | 'listScripts'
  | 'deleteScript'
>;

/** Cloudflare hosting of the site upkeep (sleep, wake-up, cut, re-enable). */
export interface SiteCloudflare {
  client: ModeCloudflareClient;
  /** `CF_WORKERS_SUBDOMAIN`, checked against the account at start-up. */
  workersSubdomain: string;
  /** Custom domains are configured (`CF_CLIENTS_ZONE_ID`): workers.dev stays off on lp-<slug>. */
  customDomains: boolean;
  packageSite: PackageSiteFn;
  /** Reads the commit to package from GitHub. */
  repoSource: RepoSource;
  runner: SandboxRunner;
  sandboxUid?: number;
  sandboxGid?: number;
  /** Build slots shared with the job worker: one is held for each packaging. */
  slots?: BuildSlots;
}

export interface ModeBuildInput {
  launchpadId: string;
  slug: string;
  /** `lp-<slug>`, the repository. */
  repo: string;
  /** Head of the default branch, whose `forge.config.json#mode` is `mode`. */
  sha: string;
  mode: SiteBuildMode;
  /** The site's variables (site-env.ts `clientProjectVars`): its bindings. */
  vars: Readonly<Record<string, string>>;
  /** `deploys_paused` read again right before the version is uploaded; throws to stop. */
  assertAllowed: () => Promise<void>;
  /** The launchpad and `deploys_paused` read again right before the deployment; throws to stop. */
  beforeDeploy: () => Promise<void>;
  /**
   * Right after the deployment: the launchpad read again, and cut at once when it was disabled
   * meanwhile (sleep.ts); throws to stop. Absent: nothing.
   */
  afterDeploy?: () => Promise<void>;
  signal: AbortSignal;
  logger: WorkerLogger;
}

export interface ModeBuildResult {
  script: string;
  deploymentId: string;
  versionId: string;
  /** False when the site already served this commit in this mode (nothing was built). */
  built: boolean;
}

/**
 * True when `active` is a FORGE build of `sha` in `mode`: the mode build itself, or (for `live`)
 * the release of a job at that commit, which is always a live build.
 */
export function servesCommitInMode(
  active: ActiveVersion | null,
  mode: SiteBuildMode,
  sha: string,
): boolean {
  const parsed = active?.parsed;
  if (parsed === null || parsed === undefined || active?.versionId === null) return false;
  if (parsed.kind === 'mode') return parsed.mode === mode && parsed.sha === sha;
  return parsed.kind === 'job' && mode === 'live' && parsed.sha === sha;
}

/**
 * What `lp-<slug>` serves. A `PipelineError` when the Worker does not exist: the site was never
 * released on Cloudflare (a mode build never creates a production Worker).
 */
export async function productionVersionOf(
  client: Pick<ModeCloudflareClient, 'getActiveDeployment' | 'getVersion'>,
  slug: string,
): Promise<ActiveVersion> {
  const active = await activeVersionOf(client, siteScript(slug));
  if (active === null) {
    throw new PipelineError(
      'the production Worker of the launchpad does not exist: the site was never released on Cloudflare',
    );
  }
  return active;
}

/** Publishes the mode build of `input.sha` on `lp-<slug>` (see the module comment). */
export async function deployModeBuild(
  cf: SiteCloudflare,
  input: ModeBuildInput,
): Promise<ModeBuildResult> {
  const { client } = cf;
  const { signal } = input;
  const script = siteScript(input.slug);
  const fields = { launchpadId: input.launchpadId, slug: input.slug, mode: input.mode };

  const active = await productionVersionOf(client, input.slug);
  if (servesCommitInMode(active, input.mode, input.sha)) {
    // A re-run after a crash past the deployment: only the routes are set again.
    await input.beforeDeploy();
    guard(signal);
    await client.setSubdomain(script, { enabled: !cf.customDomains });
    input.logger.info(
      { ...fields, script, sha: input.sha, version: active.versionId },
      'the site already serves this mode',
    );
    return {
      script,
      deploymentId: active.deploymentId,
      versionId: active.versionId!,
      built: false,
    };
  }

  // 1. Exactly that commit, read back from GitHub, packaged in a fresh folder (one build slot).
  const snapshot = await cf.repoSource.snapshot(input.repo, input.sha);
  if (snapshot.commitSha !== input.sha) {
    throw new PipelineError('the commit read back is not the one of the mode change');
  }
  // A repository from before the Cloudflare packaging: refused before any packaging.
  assertCloudflarePackagingOf(snapshot.files);
  const slot = cf.slots ? await cf.slots.acquire(signal) : undefined;
  let site;
  try {
    site = await packageFiles(
      {
        packageSite: cf.packageSite,
        runner: cf.runner,
        ...(cf.sandboxUid !== undefined ? { sandboxUid: cf.sandboxUid } : {}),
        ...(cf.sandboxGid !== undefined ? { sandboxGid: cf.sandboxGid } : {}),
        folderId: `site-${input.launchpadId}`,
        attempt: 1,
        signal,
        logger: input.logger,
        fields: { ...fields, sha: input.sha },
      },
      snapshot.files,
      input.vars,
    );
  } finally {
    slot?.release();
  }

  // 2. Assets and version: nothing public changes yet.
  await input.assertAllowed();
  const annotations = modeAnnotations(input.mode, input.sha);
  const version = await uploadSiteVersion(
    client,
    signal,
    script,
    site,
    input.vars,
    annotations,
    false,
  );

  // 3. The packaging took minutes: the caller reads the launchpad and the switch again.
  await input.beforeDeploy();
  guard(signal);
  const deployed = await deployVersionOnce(
    client,
    script,
    version.id,
    annotations['workers/message'],
  );
  // Disabled while the version went out: the caller cuts the site at once and stops here.
  await input.afterDeploy?.();
  const served = await activeVersionOf(client, script);
  if (served?.versionId !== version.id) {
    throw new PipelineError('production does not serve the mode build');
  }
  guard(signal);
  await client.setSubdomain(script, { enabled: !cf.customDomains });
  input.logger.info(
    {
      ...fields,
      script,
      sha: input.sha,
      version: version.id,
      workerSha256: site.workerSha256,
      readBack: deployed.readBack,
    },
    'mode build deployed',
  );
  return { script, deploymentId: served.deploymentId, versionId: version.id, built: true };
}
