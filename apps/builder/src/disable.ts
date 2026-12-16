/// <reference types="node" />
import type { Alerter } from './alerts.js';
import {
  CF_SCRIPT_NOT_FOUND,
  isCloudflareError,
  type CloudflareClient,
} from './cloudflare/client.js';
import {
  CUT_TAG,
  cutAnnotations,
  parseVersionMessage,
  previewSlugOf,
  siteScript,
} from './cloudflare/names.js';
import { repoNameForSlug, type GithubClient } from './github.js';
import type { SiteCloudflare } from './pipeline/cloudflare-mode.js';
import { deployVersionOnce } from './pipeline/cloudflare-site.js';
import { guard, poolConfigKeys, StepAbortedError } from './pipeline/context.js';
import { PipelineError } from './pipeline/errors.js';
import {
  parseSiteConfig,
  serializeSiteConfig,
  SITE_CONFIG_PATH,
  typedSiteConfig,
  withMode,
} from './pipeline/site-config.js';
import type { LaunchpadRecord, SiteUpkeepStore, SleepStore } from './pipeline/store.js';
import {
  assertNotPaused,
  DeploysPausedError,
  setLaunchpadMode,
  type ModeChange,
  type SleepDeps,
} from './sleep.js';
import {
  clientProjectVars,
  projectNameForSlug,
  type VercelClient,
  type VercelProject,
} from './vercel.js';
import type { WorkerLogger } from './worker.js';
import { sanitizeError } from './worker/messages.js';

/**
 * `launchpads.status = 'disabled'` cuts the site (docs/OPERATIONS.md kill switches, SECURITY.md
 * section 12: "the coin stays on-chain but the site disappears"). The team sets the status; the
 * builder makes the deployed site follow, at startup and at every scheduler cycle:
 *
 *   1. forge.config.json `mode: disabled` on the default branch (builder-owned commit), production
 *      deployment of that commit, promotion: the template's maintenance page, so that what a later
 *      unpause would serve is the cut site. Skipped when production already serves it; given up
 *      when `deploys_paused` is set or the deployment fails.
 *   2. Always: Vercel pause of the project. Production and every preview answer Vercel's pause
 *      page, whatever the deployed code does with `mode` (a released client change can never keep
 *      a disabled site up).
 *
 * Only a paused project counts as cut: a production deployment that serves `mode: disabled` is not
 * enough, since the mode is enforced by the site's own code. Idempotent: a paused project is left
 * alone (no commit, no deployment, no alert). The builder never re-enables a site: the team does it
 * by hand (mode back to live on the default branch, a release, and an unpause).
 *
 * Cloudflare hosting (`DisableDeps.cloudflare`, SPEC-CLOUDFLARE section 3.2, decision D24).
 * Workers have no pause: the cut is a version written by FORGE, so it needs no build and works
 * even when the site's build is broken. Allowed while `deploys_paused` is set (it replaces the
 * Vercel pause, which was too):
 *
 *   1. `lp-<slug>`: the FORGE maintenance version (cloudflare/maintenance.ts: static 503 page, no
 *      client code, no binding so no relay token, no asset), annotated `forge-cut` /
 *      `forge1:cut:<launchpadId>`, uploaded, then deployed at 100 % once the launchpad is read
 *      again (still disabled), and read back. Skipped when lp-<slug> already serves it.
 *   2. Native preview URLs off (`previews_enabled: false`); `workers.dev` left as it was. A custom
 *      domain stays in place: it serves the maintenance page.
 *   3. Every preview Worker `pv-<slug>-*` of the launchpad deleted.
 *   4. `mode: disabled` committed on the default branch when `deploys_paused` is not set (deploy.ts
 *      never releases such a site). Best effort, after the site is down: a GitHub failure never
 *      stops the cut; a launchpad already cut gets it at the first sweep of each process.
 *
 * "Already cut" (nothing to do, no alert) needs all of: lp-<slug> serves exactly one version at
 * 100 %, that version carries `forge-cut` and `forge1:cut:<this launchpad's id>` (only the builder's
 * token writes annotations), native preview URLs are off, no `pv-<slug>-*` is left. A launchpad
 * with no production Worker and no preview has nothing deployed. The team re-enables a site with
 * `--reenable <slug>` (`reenableLaunchpad`, after setting the status back to `live`).
 *
 * API budget: a sweep pass lists the account's preview Workers once (at its first disabled
 * launchpad) and gives each cut its own previews from that listing, instead of one full listing
 * per launchpad and per step; the Cloudflare client paces every call within the token's rate
 * limit (`API_REQUEST_BUDGET`).
 */

/** Cloudflare calls of the cut. */
export type CutCloudflareClient = Pick<
  CloudflareClient,
  | 'getActiveDeployment'
  | 'getVersion'
  | 'uploadMaintenanceVersion'
  | 'deployVersion'
  | 'getSubdomain'
  | 'setSubdomain'
  | 'listPreviewScripts'
  | 'listScripts'
  | 'deleteScript'
>;

export interface DisableDeps {
  store: Pick<SleepStore, 'getLaunchpad' | 'listDisabled'>;
  github: Pick<GithubClient, 'getRepo' | 'getBranchHead' | 'readFile' | 'commitFiles'>;
  /** Vercel hosting (the default until CF-15). */
  vercel?: Pick<
    VercelClient,
    | 'getProject'
    | 'getDeployment'
    | 'setEnv'
    | 'pruneEnv'
    | 'createDeployment'
    | 'waitForDeployment'
    | 'promoteToProduction'
    | 'pauseProject'
  >;
  /** Cloudflare hosting: the cut is the FORGE maintenance version (used instead of `vercel`). */
  cloudflare?: { client: CutCloudflareClient };
  /** Public variables of client projects (as for the pipeline). */
  projectEnv: Readonly<Record<string, string>>;
  /** Signs the per-launchpad relay token of each project (relay-token.ts). */
  rpcRelayTokenSecret: string;
  logger: WorkerLogger;
  /** `deploys_paused`: while set, the cut uses the pause (no deployment). */
  isPaused?: () => Promise<boolean>;
  alerter?: Pick<Alerter, 'alert'>;
  /** Rows read per page of disabled launchpads (every page is read). Default 50. */
  pageSize?: number;
  deploymentTimeoutMs?: number;
  promotionTimeoutMs?: number;
  /**
   * Sites whose production deployment was verified to serve `mode: disabled`, by launchpad id: the
   * project state they were verified in. A later sweep that finds the same state (the pause failed)
   * skips the verification reads and only pauses.
   */
  verified?: Map<string, string>;
  /**
   * Cloudflare: launchpads whose default branch this process found (or made) `mode: disabled`. A
   * launchpad already cut is checked once per process.
   */
  modeChecked?: Set<string>;
}

/** What the cut of one launchpad needs: the sweep's deps, without the listing. */
export type CutDeps = Omit<DisableDeps, 'store'> & { store: Pick<SleepStore, 'getLaunchpad'> };

/** The deps of the Vercel cut (the Vercel client is there). */
type VercelDisableDeps = CutDeps & { vercel: NonNullable<DisableDeps['vercel']> };

/**
 * `maintenance`: the maintenance page serves production (Vercel: and the project is paused).
 * `paused` (Vercel): the project is paused; the maintenance page could not be deployed (or nothing
 * went to production). `previews` (Cloudflare): no production Worker, only previews to delete.
 */
export type CutHow = 'maintenance' | 'paused' | 'previews';

export type CutOutcome =
  /** The launchpad is not (or no longer) disabled: nothing to cut. */
  | { state: 'not-disabled' }
  /** No Vercel project: nothing was ever deployed. */
  | { state: 'nothing-deployed' }
  | { state: 'already-cut'; how: CutHow }
  /** `reason`: why the fallback (pause) was used. */
  | { state: 'cut'; how: CutHow; reason?: string };

export interface DisableSweepResult {
  cut: Array<{ slug: string; how: CutHow; reason?: string }>;
  alreadyCut: number;
  nothingDeployed: number;
  failed: Array<{ slug: string; error: string }>;
}

/** Pages read per sweep at most (a guard against a runaway listing). */
const MAX_PAGES = 1_000;

/** Alert text of each kind of cut. */
const VERCEL_CUT_MESSAGES: Readonly<Record<CutHow, string>> = {
  maintenance: 'Disabled launchpad: maintenance page deployed and Vercel project paused',
  paused: 'Disabled launchpad: Vercel project paused (the maintenance page could not be deployed)',
  previews: 'Disabled launchpad: previews cut',
};
const CLOUDFLARE_CUT_MESSAGES: Readonly<Record<CutHow, string>> = {
  maintenance: 'Disabled launchpad: FORGE maintenance version deployed, preview Workers deleted',
  paused: 'Disabled launchpad: site cut',
  previews: 'Disabled launchpad: preview Workers deleted (no production Worker)',
};

const stateKey = (project: VercelProject): string =>
  `${project.id}|${project.productionDeploymentId ?? ''}|${project.paused}`;

/** True when the production deployment serves a `mode: disabled` build of the repo. */
async function productionServesDisabled(
  deps: VercelDisableDeps,
  lp: LaunchpadRecord,
  deploymentId: string,
): Promise<boolean> {
  try {
    const production = await deps.vercel.getDeployment(deploymentId);
    if (production.commitSha === undefined) return false;
    const text = await deps.github.readFile(
      repoNameForSlug(lp.slug),
      SITE_CONFIG_PATH,
      production.commitSha,
    );
    return text !== null && typedSiteConfig(parseSiteConfig(text)).mode === 'disabled';
  } catch {
    // Unknown: the cut below is idempotent and settles it.
    return false;
  }
}

/** Commits `mode: disabled` (when needed), deploys it to production and promotes it. */
async function deployMaintenance(
  deps: VercelDisableDeps,
  lp: LaunchpadRecord,
  project: VercelProject,
  signal: AbortSignal,
): Promise<'deployed' | 'not-disabled'> {
  await assertNotPaused(deps);
  const repo = await deps.github.getRepo(repoNameForSlug(lp.slug));
  if (!repo) throw new PipelineError('the launchpad repository does not exist');
  const head = await deps.github.getBranchHead(repo.name, repo.defaultBranch);
  if (head === null) throw new PipelineError('the default branch does not exist');
  const text = await deps.github.readFile(repo.name, SITE_CONFIG_PATH, head);
  if (text === null)
    throw new PipelineError('forge.config.json is missing from the default branch');
  const raw = parseSiteConfig(text);
  const config = typedSiteConfig(raw);
  if (config.slug !== lp.slug) throw new PipelineError('forge.config.json slug does not match');

  let sha = head;
  if (config.mode !== 'disabled') {
    guard(signal);
    const commit = await deps.github.commitFiles({
      repo: repo.name,
      branch: repo.defaultBranch,
      message: 'Disable the site (cut by FORGE)',
      files: [{ path: SITE_CONFIG_PATH, content: serializeSiteConfig(withMode(raw, 'disabled')) }],
      expectedHeadSha: head,
    });
    sha = commit.commitSha;
  }

  const vars = clientProjectVars(deps.projectEnv, {
    slug: lp.slug,
    poolKeys: poolConfigKeys(config.onchain),
    relayTokenSecret: deps.rpcRelayTokenSecret,
  });
  guard(signal);
  await deps.vercel.setEnv(project.id, vars);
  guard(signal);
  await deps.vercel.pruneEnv(project.id);
  await assertNotPaused(deps);
  guard(signal);
  const deployment = await deps.vercel.createDeployment({
    project: { id: project.id, name: project.name },
    repo: repo.name,
    ref: repo.defaultBranch,
    sha,
    target: 'production',
  });
  const ready = await deps.vercel.waitForDeployment(deployment.id, {
    timeoutMs: deps.deploymentTimeoutMs ?? 15 * 60_000,
  });
  // The team may have re-enabled the launchpad while the maintenance page was building. The
  // deployment is staged (vercel.ts): production only changes with the promotion below.
  const current = await deps.store.getLaunchpad(lp.id);
  if (!current || current.status !== 'disabled') return 'not-disabled';
  await assertNotPaused(deps);
  guard(signal);
  await deps.vercel.promoteToProduction(project.id, ready.id, {
    timeoutMs: deps.promotionTimeoutMs ?? 5 * 60_000,
  });
  return 'deployed';
}

/** Options of one cut. */
export interface CutOptions {
  /**
   * Cloudflare: the launchpad's preview Workers, from the sweep's one listing of the account for
   * the pass. Absent: the cut lists them itself (twice: before and after the maintenance version).
   */
  previews?: readonly string[];
}

/** Makes the deployed site of one disabled launchpad cut. Throws when even the pause fails. */
export async function cutDisabledLaunchpad(
  deps: CutDeps,
  launchpadId: string,
  signal: AbortSignal = new AbortController().signal,
  opts: CutOptions = {},
): Promise<CutOutcome> {
  const lp = await deps.store.getLaunchpad(launchpadId);
  if (!lp || lp.status !== 'disabled') return { state: 'not-disabled' };
  if (deps.cloudflare !== undefined)
    return cutOnCloudflare(deps, deps.cloudflare.client, lp, signal, opts.previews);
  const vercel = deps.vercel;
  if (vercel === undefined) throw new PipelineError('no site hosting is configured');
  return cutOnVercel({ ...deps, vercel }, lp, signal);
}

/** Vercel: the maintenance page when possible, the pause always. */
async function cutOnVercel(
  deps: VercelDisableDeps,
  lp: LaunchpadRecord,
  signal: AbortSignal,
): Promise<CutOutcome> {
  const project = await deps.vercel.getProject(lp.vercel_project_id ?? projectNameForSlug(lp.slug));
  if (!project) return { state: 'nothing-deployed' };
  // Only the pause cuts the site whatever its code does: nothing else counts as cut.
  if (project.paused) return { state: 'already-cut', how: 'paused' };

  const pause = async (how: CutHow, reason?: string): Promise<CutOutcome> => {
    guard(signal);
    await deps.vercel.pauseProject(project.id);
    return { state: 'cut', how, ...(reason !== undefined ? { reason } : {}) };
  };
  // Never released: previews may still be reachable. Pausing cuts them all.
  if (project.productionDeploymentId === undefined) {
    return pause('paused', 'no production deployment');
  }

  // Production already serves the maintenance page (an earlier cut whose pause failed, or one made
  // before the pause was systematic): only the pause is missing.
  const key = stateKey(project);
  if (
    deps.verified?.get(lp.id) === key ||
    (await productionServesDisabled(deps, lp, project.productionDeploymentId))
  ) {
    deps.verified?.set(lp.id, key);
    return pause('maintenance');
  }

  try {
    const done = await deployMaintenance(deps, lp, project, signal);
    if (done === 'not-disabled') return { state: 'not-disabled' };
  } catch (err) {
    if (err instanceof StepAbortedError) throw err;
    // The maintenance page could not be deployed (template, build, deploys paused...): the pause
    // alone cuts the site.
    return pause('paused', sanitizeError(err));
  }
  return pause('maintenance');
}

// ---------------------------------------------------------------------------------------------
// Cloudflare
// ---------------------------------------------------------------------------------------------

/** What `lp-<slug>` serves: this launchpad's cut, something else, or no Worker at all. */
type ProductionState = 'cut' | 'other' | 'absent';

async function productionState(
  client: CutCloudflareClient,
  lp: Pick<LaunchpadRecord, 'id' | 'slug'>,
): Promise<ProductionState> {
  const script = siteScript(lp.slug);
  let deployment;
  try {
    deployment = await client.getActiveDeployment(script);
  } catch (err) {
    if (isCloudflareError(err, CF_SCRIPT_NOT_FOUND)) return 'absent';
    throw err;
  }
  const only = deployment?.versions.length === 1 ? deployment.versions[0] : undefined;
  if (only === undefined || only.percentage !== 100) return 'other';
  const version = await client.getVersion(script, only.versionId);
  const parsed = parseVersionMessage(version.annotations.message);
  return version.annotations.tag === CUT_TAG &&
    parsed?.kind === 'cut' &&
    parsed.launchpadId === lp.id
    ? 'cut'
    : 'other';
}

export interface CloudflareCutState {
  production: ProductionState;
  /** Native preview URLs of lp-<slug> (false when it does not exist). */
  previewsEnabled: boolean;
  /** Preview Workers of the launchpad still there. */
  previews: string[];
}

/**
 * Reads what a cut needs to know about one launchpad on Cloudflare. `knownPreviews`: the
 * launchpad's preview Workers as the sweep listed them for the whole pass (one account listing
 * per pass, not one per launchpad); absent, they are listed here.
 */
export async function readCloudflareCutState(
  client: CutCloudflareClient,
  lp: Pick<LaunchpadRecord, 'id' | 'slug'>,
  knownPreviews?: readonly string[],
): Promise<CloudflareCutState> {
  const production = await productionState(client, lp);
  let previewsEnabled = false;
  if (production !== 'absent') {
    try {
      previewsEnabled = (await client.getSubdomain(siteScript(lp.slug))).previewsEnabled;
    } catch (err) {
      // Deleted between the two reads: nothing to turn off.
      if (!isCloudflareError(err, CF_SCRIPT_NOT_FOUND)) throw err;
    }
  }
  const previews =
    knownPreviews !== undefined
      ? [...knownPreviews]
      : (await client.listPreviewScripts(lp.slug)).map((s) => s.name);
  return { production, previewsEnabled, previews };
}

/** True when the state is a complete cut (see the module comment). */
export function isCloudflareCut(state: CloudflareCutState): boolean {
  return state.production === 'cut' && !state.previewsEnabled && state.previews.length === 0;
}

/**
 * `mode: disabled` on the default branch, when `deploys_paused` is not set (the cut itself never
 * waits for it). Best effort: returns why it was not made, never throws but on an abort.
 */
async function ensureDisabledMode(
  deps: CutDeps,
  lp: LaunchpadRecord,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (deps.modeChecked?.has(lp.id)) return undefined;
  try {
    await assertNotPaused(deps);
  } catch (err) {
    if (err instanceof DeploysPausedError) {
      return err.unreadable
        ? 'mode commit skipped: deploys_paused could not be read'
        : 'mode commit skipped: deploys_paused is set';
    }
    throw err;
  }
  try {
    const repo = await deps.github.getRepo(repoNameForSlug(lp.slug));
    if (!repo) return 'mode commit skipped: the launchpad repository does not exist';
    const head = await deps.github.getBranchHead(repo.name, repo.defaultBranch);
    if (head === null) return 'mode commit skipped: the default branch does not exist';
    const text = await deps.github.readFile(repo.name, SITE_CONFIG_PATH, head);
    if (text === null) return 'mode commit skipped: forge.config.json is missing';
    const raw = parseSiteConfig(text);
    const config = typedSiteConfig(raw);
    if (config.slug !== lp.slug)
      return 'mode commit skipped: forge.config.json slug does not match';
    if (config.mode !== 'disabled') {
      guard(signal);
      await deps.github.commitFiles({
        repo: repo.name,
        branch: repo.defaultBranch,
        message: 'Disable the site (cut by FORGE)',
        files: [
          { path: SITE_CONFIG_PATH, content: serializeSiteConfig(withMode(raw, 'disabled')) },
        ],
        expectedHeadSha: head,
      });
    }
    deps.modeChecked?.add(lp.id);
    return undefined;
  } catch (err) {
    if (err instanceof StepAbortedError) throw err;
    return `mode commit failed: ${sanitizeError(err)}`;
  }
}

/** Cloudflare: the FORGE maintenance version, previews off and deleted, then the mode commit. */
async function cutOnCloudflare(
  deps: CutDeps,
  client: CutCloudflareClient,
  lp: LaunchpadRecord,
  signal: AbortSignal,
  knownPreviews: readonly string[] | undefined,
): Promise<CutOutcome> {
  const script = siteScript(lp.slug);
  const state = await readCloudflareCutState(client, lp, knownPreviews);
  if (isCloudflareCut(state) || (state.production === 'absent' && state.previews.length === 0)) {
    const note = await ensureDisabledMode(deps, lp, signal);
    if (note !== undefined) {
      deps.logger.warn({ launchpadId: lp.id, slug: lp.slug, note }, 'disabled launchpad: ' + note);
    }
    return state.production === 'absent'
      ? { state: 'nothing-deployed' }
      : { state: 'already-cut', how: 'maintenance' };
  }

  // 1. The maintenance version, unless production already serves this launchpad's cut.
  if (state.production === 'other') {
    guard(signal);
    const version = await client.uploadMaintenanceVersion(script, lp.id);
    // The team may have re-enabled the launchpad meanwhile: then nothing goes to production.
    const current = await deps.store.getLaunchpad(lp.id);
    if (!current || current.status !== 'disabled') return { state: 'not-disabled' };
    guard(signal);
    await deployVersionOnce(client, script, version.id, cutAnnotations(lp.id)['workers/message']);
    if ((await productionState(client, lp)) !== 'cut') {
      throw new PipelineError('production does not serve the maintenance version');
    }
  }

  // 2. Native preview URLs off (old versions of lp-<slug> never served); workers.dev unchanged.
  if (state.production !== 'absent') {
    const setting = await client.getSubdomain(script);
    if (setting.previewsEnabled) {
      guard(signal);
      await client.setSubdomain(script, { enabled: setting.enabled });
    }
  }

  // 3. Every preview Worker of the launchpad (listed again unless the sweep listed them for the
  // pass: one created since is deleted by the next pass).
  const left: string[] = [];
  const previews =
    knownPreviews !== undefined
      ? state.previews
      : (await client.listPreviewScripts(lp.slug)).map((p) => p.name);
  for (const preview of previews) {
    guard(signal);
    try {
      await client.deleteScript(preview);
    } catch (err) {
      if (err instanceof StepAbortedError) throw err;
      left.push(preview);
    }
  }
  if (left.length > 0) {
    throw new PipelineError(
      `${left.length} preview Worker(s) of the launchpad could not be deleted (${left.slice(0, 3).join(', ')})`,
    );
  }

  // 4. The mode commit, once the site is down.
  const note = await ensureDisabledMode(deps, lp, signal);
  return {
    state: 'cut',
    how: state.production === 'absent' ? 'previews' : 'maintenance',
    ...(note !== undefined ? { reason: note } : {}),
  };
}

/** What `--reenable` needs: the sleep deps, Cloudflare hosting and the lookup by slug. */
export interface ReenableDeps extends SleepDeps {
  store: Pick<
    SiteUpkeepStore,
    | 'getLaunchpad'
    | 'updateLaunchpad'
    | 'findLaunchpadBySlug'
    | 'listDormant'
    | 'listWoken'
    | 'listDisabled'
    | 'hasJobActivity'
  >;
  cloudflare: SiteCloudflare;
}

/**
 * Brings a cut site back (`pnpm --filter @forge/builder exec tsx src/index.ts --reenable <slug>`),
 * once the team has set `launchpads.status` back to `live` by hand: `mode: live` committed on the
 * default branch, the commit packaged, its version deployed on lp-<slug> (native preview URLs
 * off), like a wake-up (sleep.ts). Refused while the launchpad is still disabled or while
 * `deploys_paused` is set (read again before the commit, the version and the deployment).
 * Idempotent: run again, it finds the site already serving the live commit.
 */
export async function reenableLaunchpad(
  deps: ReenableDeps,
  slug: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<ModeChange> {
  const lp = await deps.store.findLaunchpadBySlug(slug);
  if (!lp) throw new PipelineError('no launchpad has this slug');
  if (lp.status === 'disabled') {
    throw new PipelineError(
      'the launchpad is still disabled: set launchpads.status back to live first',
    );
  }
  if (lp.status !== 'live') {
    throw new PipelineError(`only a live launchpad is re-enabled (status ${lp.status})`);
  }
  return setLaunchpadMode(deps, lp.id, 'live', signal, { reenable: true });
}

async function safeAlert(
  deps: Pick<DisableDeps, 'alerter'>,
  level: 'high' | 'normal',
  code: string,
  message: string,
  details: Record<string, unknown>,
): Promise<void> {
  if (!deps.alerter) return;
  await deps.alerter.alert(level, code, message, details).catch(() => undefined);
}

/**
 * The cut of a launchpad disabled while FORGE was deploying a version of its site (a release, a
 * sleep or a wake-up, a re-enable): called right after the deployment, it reads the status again
 * and, when the launchpad is `disabled`, cuts the site at once (the same cut as the sweep: the
 * FORGE maintenance version, previews off and deleted), so the new version is never served until
 * the next sweep. Returns true when the launchpad was disabled: the caller stops (its version is
 * no longer what production serves). Runs whatever the caller's abort signal says (it only
 * deploys FORGE's own version) and never throws: a status that cannot be read counts as not
 * disabled, and a cut that fails is alerted (the sweep, every few minutes, cuts it again).
 */
export async function cutIfDisabledAfterDeploy(
  deps: CutDeps,
  launchpadId: string,
  what: string,
): Promise<boolean> {
  let current: LaunchpadRecord | null;
  try {
    current = await deps.store.getLaunchpad(launchpadId);
  } catch (err) {
    deps.logger.warn(
      { launchpadId, after: what, error: sanitizeError(err) },
      'could not read the launchpad again after a deployment (the disabled sweep still runs)',
    );
    return false;
  }
  if (!current || current.status !== 'disabled') return false;
  const fields = { launchpadId, slug: current.slug, after: what };
  try {
    const outcome = await cutDisabledLaunchpad(deps, launchpadId);
    deps.logger.warn(
      { ...fields, state: outcome.state },
      'launchpad disabled during a deployment: site cut at once',
    );
    await safeAlert(
      deps,
      'normal',
      `site_cut:${current.slug}`,
      'Disabled launchpad: cut right after a deployment that ran while it was disabled',
      { launchpad: current.slug, after: what },
    );
  } catch (err) {
    const error = sanitizeError(err);
    deps.logger.error({ ...fields, error }, 'could not cut the site after a deployment');
    await safeAlert(
      deps,
      'high',
      `site_cut_failed:${current.slug}`,
      'Disabled launchpad: the site could not be cut after a deployment and may still be up',
      { launchpad: current.slug, after: what, error },
    );
  }
  return true;
}

/**
 * One sweep over every disabled launchpad (page by page): cuts the sites that are still up and
 * alerts on each cut and each failure. One failure does not stop the others.
 */
export async function enforceDisabledLaunchpads(
  deps: DisableDeps,
  signal: AbortSignal = new AbortController().signal,
): Promise<DisableSweepResult> {
  const result: DisableSweepResult = { cut: [], alreadyCut: 0, nothingDeployed: 0, failed: [] };
  const size = Math.max(1, Math.trunc(deps.pageSize ?? 50));
  // Cloudflare: the account's preview Workers, listed once for the whole pass (at the first
  // disabled launchpad), shared by every cut; null when the listing failed (each cut then lists).
  let passPreviews: Map<string, string[]> | null | undefined;
  const previewsOf = async (slug: string): Promise<CutOptions> => {
    const client = deps.cloudflare?.client;
    if (client === undefined) return {};
    if (passPreviews === undefined) {
      try {
        passPreviews = new Map();
        for (const script of await client.listScripts({ prefix: 'pv-' })) {
          const owner = previewSlugOf(script.name);
          if (owner === null) continue;
          passPreviews.set(owner, [...(passPreviews.get(owner) ?? []), script.name]);
        }
      } catch (err) {
        if (err instanceof StepAbortedError) throw err;
        passPreviews = null;
        deps.logger.warn(
          { error: sanitizeError(err) },
          'could not list the preview Workers for the disabled sweep: each cut lists its own',
        );
      }
    }
    return passPreviews === null ? {} : { previews: passPreviews.get(slug) ?? [] };
  };
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    guard(signal);
    const rows = await deps.store.listDisabled(size, after);
    for (const lp of rows) {
      guard(signal);
      try {
        const outcome = await cutDisabledLaunchpad(deps, lp.id, signal, await previewsOf(lp.slug));
        if (outcome.state === 'already-cut') result.alreadyCut += 1;
        else if (outcome.state === 'nothing-deployed') result.nothingDeployed += 1;
        else if (outcome.state === 'cut') {
          result.cut.push({
            slug: lp.slug,
            how: outcome.how,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
          });
          deps.logger.warn(
            { launchpadId: lp.id, slug: lp.slug, how: outcome.how, reason: outcome.reason },
            'disabled launchpad: site cut',
          );
          await safeAlert(
            deps,
            outcome.how === 'paused' ? 'high' : 'normal',
            `site_cut:${lp.slug}`,
            (deps.cloudflare !== undefined ? CLOUDFLARE_CUT_MESSAGES : VERCEL_CUT_MESSAGES)[
              outcome.how
            ],
            { launchpad: lp.slug, ...(outcome.reason ? { reason: outcome.reason } : {}) },
          );
        }
      } catch (err) {
        if (err instanceof StepAbortedError) throw err;
        const error = sanitizeError(err);
        result.failed.push({ slug: lp.slug, error });
        deps.logger.error({ launchpadId: lp.id, slug: lp.slug, error }, 'could not cut the site');
        await safeAlert(
          deps,
          'high',
          `site_cut_failed:${lp.slug}`,
          'Disabled launchpad: the site could not be cut and may still be up',
          { launchpad: lp.slug, error },
        );
      }
    }
    const last = rows.at(-1);
    if (rows.length < size || !last) break;
    after = last.id;
  }
  if (result.cut.length > 0 || result.failed.length > 0) {
    deps.logger.info(
      {
        cut: result.cut.length,
        alreadyCut: result.alreadyCut,
        nothingDeployed: result.nothingDeployed,
        failed: result.failed.length,
      },
      'disabled sweep done',
    );
  }
  return result;
}
