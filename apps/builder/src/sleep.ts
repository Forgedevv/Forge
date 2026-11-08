/// <reference types="node" />
import { OPS, type SiteMode } from '@forge/shared';
import type { Alerter } from './alerts.js';
// disable.ts imports this module too: only functions cross the cycle, called at run time.
import { cutIfDisabledAfterDeploy } from './disable.js';
import { repoNameForSlug, type GithubClient } from './github.js';
import {
  deployModeBuild,
  productionVersionOf,
  type SiteCloudflare,
} from './pipeline/cloudflare-mode.js';
import { assertCloudflarePackagingOf } from './pipeline/cloudflare-packaging.js';
import {
  guard,
  poolConfigKeys,
  recordVercelProject,
  StepAbortedError,
} from './pipeline/context.js';
import { PipelineError } from './pipeline/errors.js';
import {
  parseSiteConfig,
  serializeSiteConfig,
  SITE_CONFIG_PATH,
  typedSiteConfig,
  withMode,
} from './pipeline/site-config.js';
import {
  LaunchpadStatusChangedError,
  type LaunchpadRecord,
  type SleepStore,
} from './pipeline/store.js';
import {
  clientProjectVars,
  isProductionNotStaged,
  type VercelClient,
  type VercelDeployment,
} from './vercel.js';
import type { WorkerLogger } from './worker.js';
import { sanitizeError } from './worker/messages.js';

/**
 * Sleep mode (docs/OPERATIONS.md): a launchpad with no trade and no job for
 * `OPS.dormantDaysBeforeSleep` days goes to `sleeping`, and comes back when it trades again.
 *
 * Mechanism: the builder sets `forge.config.json#mode` on the default branch (a builder-owned
 * commit), then deploys that commit to production and promotes it. With `mode: sleeping` the
 * template serves its lightweight page only (no trading, no coin creation, no Jupiter data); the
 * coin stays tradable on Meteora and Jupiter. Coin creators can still claim their creator fees
 * there (decision D29): the claim widget runs in the browser through the FORGE RPC relay, so the
 * sleeping deployment keeps the same project variables (relay URL, cluster) and the on-chain block
 * of forge.config.json. `launchpads.status` follows. A site whose mode is `disabled` (cut by FORGE)
 * is never touched here.
 *
 * Every step is idempotent: a re-run after a crash finds the mode already set, gets the existing
 * deployment of the commit back from Vercel, and does not promote twice.
 *
 * With Cloudflare hosting (`SleepDeps.cloudflare`, SPEC-CLOUDFLARE section 3.1) the mode commit is
 * the same; the commit is then packaged in the sandbox (one build slot, shared with the job worker)
 * and deployed on `lp-<slug>` as a version annotated `forge1:mode-<mode>:<sha>`, with the same
 * bindings as the live site (pipeline/cloudflare-mode.ts). `deploys_paused` is read again before
 * the commit, before the version and before the deployment; the launchpad is read again right
 * before the deployment. A re-run after a crash past the deployment finds the site already serving
 * that commit in that mode and builds nothing. `site_host` does not change.
 *
 * A mode build replaces what lp-<slug> serves, so the annotation of the job that released the site
 * is gone from it afterwards. That never hides a release a job could still run again: a launchpad
 * with a job in flight, or one that failed at the on-chain or deploy stage (manual handling, D18),
 * is skipped by the cycle (`SleepStore.hasJobActivity`). A deploy step run again by the team after
 * a mode build goes through the full release (the merge is found done, the mode commits on top are
 * allowed) and converges.
 */

export type SleepTarget = Extract<SiteMode, 'sleeping' | 'live'>;

export interface SleepDeps {
  store: SleepStore;
  github: Pick<GithubClient, 'getRepo' | 'getBranchHead' | 'readFile' | 'commitFiles'>;
  /** Vercel hosting (the default until CF-15). */
  vercel?: Pick<
    VercelClient,
    | 'ensureProject'
    | 'setEnv'
    | 'pruneEnv'
    | 'createDeployment'
    | 'waitForDeployment'
    | 'promoteToProduction'
  >;
  /** Cloudflare hosting (`BUILDER_SITE_HOSTING=cloudflare`): used instead of `vercel`. */
  cloudflare?: SiteCloudflare;
  /** Public variables of client projects (as for the pipeline). */
  projectEnv: Readonly<Record<string, string>>;
  /** Signs the per-launchpad relay token of each project (relay-token.ts). */
  rpcRelayTokenSecret: string;
  logger: WorkerLogger;
  /** `deploys_paused` kill switch: nothing is deployed while it is set. */
  isPaused?: () => Promise<boolean>;
  alerter?: Pick<Alerter, 'alert'>;
  now?: () => number;
  /** Default OPS.dormantDaysBeforeSleep. */
  dormantDays?: number;
  /** Rows read per page of candidates (every page is read). Default 50. */
  batchSize?: number;
  deploymentTimeoutMs?: number;
  promotionTimeoutMs?: number;
  /**
   * Cloudflare with build slots: pause between two mode changes of a cycle, so a job waiting for
   * the slot a packaging just freed gets it first (the worker polls as soon as a slot is free).
   * Default 5 s.
   */
  slotYieldMs?: number;
}

export interface ModeChangeOptions {
  /**
   * The team's re-enable of a site cut by FORGE (disable.ts `reenableLaunchpad`, Cloudflare only):
   * a default branch in `mode: disabled` is brought back to `live`.
   */
  reenable?: boolean;
}

export interface ModeChange {
  launchpadId: string;
  slug: string;
  mode: SleepTarget;
  /** False when the site was already in that mode and deployed. */
  committed: boolean;
  deploymentId: string;
}

const DAY_MS = 86_400_000;

/** `deploys_paused` was set (or could not be read): nothing more is deployed in this cycle. */
export class DeploysPausedError extends Error {
  readonly unreadable: boolean;
  constructor(unreadable = false) {
    super(
      unreadable
        ? 'deploys_paused could not be read: nothing is deployed'
        : 'deploys_paused is set: nothing is deployed',
    );
    this.name = 'DeploysPausedError';
    this.unreadable = unreadable;
  }
}

/**
 * Re-reads the `deploys_paused` kill switch right before a side effect. Fails closed: a switch that
 * cannot be read counts as set.
 */
export async function assertNotPaused(deps: Pick<SleepDeps, 'isPaused'>): Promise<void> {
  if (!deps.isPaused) return;
  let paused: boolean;
  try {
    paused = await deps.isPaused();
  } catch {
    throw new DeploysPausedError(true);
  }
  if (paused) throw new DeploysPausedError();
}

/**
 * Puts one launchpad in `sleeping` or back to `live`: mode commit (when needed), production
 * deployment of that commit (Vercel: deployment and promotion; Cloudflare: packaging, version and
 * deployment), status. Throws on any problem. `deploys_paused` is re-read before the commit and
 * before each production change (`DeploysPausedError`).
 */
export async function setLaunchpadMode(
  deps: SleepDeps,
  launchpadId: string,
  target: SleepTarget,
  signal: AbortSignal = new AbortController().signal,
  opts: ModeChangeOptions = {},
): Promise<ModeChange> {
  if (deps.vercel === undefined && deps.cloudflare === undefined) {
    throw new PipelineError('no site hosting is configured');
  }
  const reenable = opts.reenable === true && target === 'live';
  if (opts.reenable === true && (!reenable || deps.cloudflare === undefined)) {
    throw new PipelineError('a re-enable brings a site back to live on Cloudflare only');
  }
  const lp = await deps.store.getLaunchpad(launchpadId);
  if (!lp) throw new PipelineError('launchpad not found');
  if (lp.status === 'disabled') throw new PipelineError('launchpad is disabled by FORGE');
  if (lp.status === 'draft') throw new PipelineError('launchpad was never released');
  const status: SleepTarget = lp.status;
  const repoName = repoNameForSlug(lp.slug);
  const repo = await deps.github.getRepo(repoName);
  if (!repo) throw new PipelineError('the launchpad repository does not exist');

  // Pin the head first: the config is read at that commit and the mode commit goes on top of it.
  let sha = await deps.github.getBranchHead(repo.name, repo.defaultBranch);
  if (sha === null) throw new PipelineError('the default branch does not exist');
  const text = await deps.github.readFile(repo.name, SITE_CONFIG_PATH, sha);
  if (text === null)
    throw new PipelineError('forge.config.json is missing from the default branch');
  const raw = parseSiteConfig(text);
  const config = typedSiteConfig(raw);
  // Only the team's re-enable brings back a site cut by FORGE.
  if (config.mode === 'disabled' && !reenable) {
    throw new PipelineError('the site is disabled by FORGE');
  }
  if (config.slug !== lp.slug) throw new PipelineError('forge.config.json slug does not match');
  // Cloudflare: refused before any commit when the site was never released there, or when its
  // repository predates the Cloudflare packaging (the team upgrades it first).
  if (deps.cloudflare !== undefined) {
    await productionVersionOf(deps.cloudflare.client, lp.slug);
    assertCloudflarePackagingOf((await deps.cloudflare.repoSource.snapshot(repo.name, sha)).files);
  }

  let committed = false;
  if (config.mode !== target) {
    await assertNotPaused(deps);
    guard(signal);
    const commit = await deps.github.commitFiles({
      repo: repo.name,
      branch: repo.defaultBranch,
      message: reenable
        ? 'Re-enable the site (FORGE team)'
        : target === 'sleeping'
          ? 'Put the site to sleep'
          : 'Wake the site up',
      files: [{ path: SITE_CONFIG_PATH, content: serializeSiteConfig(withMode(raw, target)) }],
      expectedHeadSha: sha,
    });
    sha = commit.commitSha;
    committed = commit.committed;
  }
  const vars = clientProjectVars(deps.projectEnv, {
    slug: lp.slug,
    poolKeys: poolConfigKeys(config.onchain),
    relayTokenSecret: deps.rpcRelayTokenSecret,
  });

  // Read the row and the switch again right before production changes: the team may have
  // disabled the launchpad or paused deploys while the site was building.
  const beforeProduction = async (): Promise<void> => {
    const current = await deps.store.getLaunchpad(lp.id);
    if (!current) throw new PipelineError('launchpad not found');
    if (current.status === 'disabled') throw new PipelineError('launchpad is disabled by FORGE');
    if (current.status !== status) {
      throw new PipelineError(
        `the launchpad status changed during the mode change (${current.status})`,
      );
    }
    await assertNotPaused(deps);
  };

  let deploymentId: string;
  const cloudflare = deps.cloudflare;
  /** Cloudflare: cuts the site at once when the launchpad was disabled meanwhile (disable.ts). */
  const cutIfDisabled = async (): Promise<boolean> =>
    cloudflare !== undefined &&
    cutIfDisabledAfterDeploy(
      {
        store: deps.store,
        github: deps.github,
        cloudflare: { client: cloudflare.client },
        projectEnv: deps.projectEnv,
        rpcRelayTokenSecret: deps.rpcRelayTokenSecret,
        logger: deps.logger,
        ...(deps.isPaused !== undefined ? { isPaused: deps.isPaused } : {}),
        ...(deps.alerter !== undefined ? { alerter: deps.alerter } : {}),
      },
      lp.id,
      reenable ? 're-enable' : target === 'sleeping' ? 'sleep' : 'wake-up',
    );
  if (cloudflare !== undefined) {
    const built = await deployModeBuild(cloudflare, {
      launchpadId: lp.id,
      slug: lp.slug,
      repo: repo.name,
      sha,
      mode: target,
      vars,
      assertAllowed: () => assertNotPaused(deps),
      beforeDeploy: beforeProduction,
      // Disabled while the version went out: cut at once (the FORGE maintenance version).
      afterDeploy: async () => {
        if (await cutIfDisabled()) {
          throw new PipelineError(
            'the launchpad was disabled by FORGE during the mode change: the site was cut again',
          );
        }
      },
      signal,
      logger: deps.logger,
    });
    deploymentId = built.deploymentId;
  } else {
    deploymentId = await deployModeOnVercel(deps, {
      lp,
      repo,
      sha,
      vars,
      target,
      beforeProduction,
      signal,
    });
  }

  if (status !== target) {
    guard(signal);
    // Conditional on the status read above: never overwrites a FORGE cut made meanwhile (and on
    // Cloudflare, a launchpad disabled meanwhile gets its site cut again before the step fails).
    try {
      await deps.store.updateLaunchpad(lp.id, { status: target }, { expectStatus: [status] });
    } catch (err) {
      if (err instanceof LaunchpadStatusChangedError) await cutIfDisabled();
      throw err;
    }
  }
  deps.logger.info(
    { launchpadId: lp.id, slug: lp.slug, mode: target, deployment: deploymentId, sha },
    reenable
      ? 'launchpad re-enabled'
      : target === 'sleeping'
        ? 'launchpad put to sleep'
        : 'launchpad woken up',
  );
  return { launchpadId: lp.id, slug: lp.slug, mode: target, committed, deploymentId };
}

/** Vercel: production deployment of the mode commit, then its promotion. Returns its id. */
async function deployModeOnVercel(
  deps: SleepDeps,
  input: {
    lp: LaunchpadRecord;
    repo: { name: string; defaultBranch: string };
    sha: string;
    vars: Record<string, string>;
    target: SleepTarget;
    beforeProduction: () => Promise<void>;
    signal: AbortSignal;
  },
): Promise<string> {
  const { lp, repo, sha, signal } = input;
  const vercel = deps.vercel;
  if (vercel === undefined) throw new PipelineError('Vercel hosting is not configured');
  guard(signal);
  const { project } = await vercel.ensureProject({ slug: lp.slug });
  if (!project.gitDeploymentsDisabled) {
    throw new PipelineError('git-triggered deployments are not disabled on the Vercel project');
  }
  if (lp.vercel_project_id !== project.id) {
    // Another project than the recorded one (D30): its recorded site host goes with it.
    guard(signal);
    await recordVercelProject(deps.store, lp, project.id);
  }
  guard(signal);
  await vercel.setEnv(project.id, input.vars);
  guard(signal);
  await vercel.pruneEnv(project.id);
  await assertNotPaused(deps);
  guard(signal);
  const deployment = await vercel.createDeployment({
    project: { id: project.id, name: project.name },
    repo: repo.name,
    ref: repo.defaultBranch,
    sha,
    target: 'production',
  });
  let ready: VercelDeployment;
  try {
    ready = await vercel.waitForDeployment(deployment.id, {
      timeoutMs: deps.deploymentTimeoutMs ?? 15 * 60_000,
    });
  } catch (err) {
    if (isProductionNotStaged(err) && deps.alerter) {
      // Production moved before the checks below and the promotion.
      await deps.alerter
        .alert(
          'high',
          `production_not_staged:${lp.slug}`,
          'A production deployment went live before its checks and its promotion (Vercel did not stage it)',
          { launchpad: lp.slug, mode: input.target, deployment: deployment.id, sha },
        )
        .catch(() => undefined);
    }
    throw err;
  }
  // The deployment is staged (vercel.ts): production only changes with the promotion below.
  await input.beforeProduction();
  guard(signal);
  await vercel.promoteToProduction(project.id, ready.id, {
    timeoutMs: deps.promotionTimeoutMs ?? 5 * 60_000,
  });
  return ready.id;
}

/** Puts a launchpad to sleep. */
export function sleepLaunchpad(deps: SleepDeps, launchpadId: string, signal?: AbortSignal) {
  return setLaunchpadMode(deps, launchpadId, 'sleeping', signal);
}

/** Brings a sleeping launchpad back to `live` (also the entry point for a dashboard request). */
export function wakeLaunchpad(deps: SleepDeps, launchpadId: string, signal?: AbortSignal) {
  return setLaunchpadMode(deps, launchpadId, 'live', signal);
}

export interface SleepCycleResult {
  /** True when `deploys_paused` was set: nothing (or nothing more) was done. */
  paused: boolean;
  slept: string[];
  woken: string[];
  /** Launchpads skipped because a job is in flight, ran recently or failed after approval. */
  skipped: string[];
  failed: Array<{ slug: string; error: string }>;
}

/** Pages read per direction and cycle at most (a guard against a runaway listing). */
const MAX_PAGES = 1_000;

/**
 * One daily pass: dormant `live` launchpads go to sleep, `sleeping` ones that traded again wake
 * up. A launchpad with a job in flight, a job in the dormancy window (for sleeping), or a job that
 * failed after approval (on-chain or deploy stage: manual handling, D18) is left alone so the
 * cycle never races a build or a release, nor redeploys a site the team is repairing. One failure
 * does not stop the others.
 *
 * Candidates are read page by page (`batchSize` rows, keyset on the id) until the end of the
 * list, so skipped or failing launchpads at the head of the list can never starve the others.
 * `deploys_paused` is re-read before each launchpad: once it is set, the cycle stops.
 */
export async function runSleepCycle(
  deps: SleepDeps,
  signal: AbortSignal = new AbortController().signal,
): Promise<SleepCycleResult> {
  const result: SleepCycleResult = { paused: false, slept: [], woken: [], skipped: [], failed: [] };
  try {
    await assertNotPaused(deps);
  } catch (err) {
    if (!(err instanceof DeploysPausedError)) throw err;
    deps.logger.warn({ unreadable: err.unreadable }, `${err.message}: sleep cycle skipped`);
    return { ...result, paused: true };
  }
  const now = (deps.now ?? Date.now)();
  const days = deps.dormantDays ?? OPS.dormantDaysBeforeSleep;
  const cutoff = new Date(now - days * DAY_MS).toISOString();
  const nowIso = new Date(now).toISOString();
  const batch = Math.max(1, Math.trunc(deps.batchSize ?? 50));
  let yieldBeforeNext = false;

  /** False when the cycle must stop (deploys paused). */
  const apply = async (lp: LaunchpadRecord, target: SleepTarget): Promise<boolean> => {
    if (yieldBeforeNext) await pauseFor(deps.slotYieldMs ?? 5_000, signal);
    // Cloudflare with shared build slots: let a waiting job take the slot first next time.
    yieldBeforeNext = deps.cloudflare?.slots !== undefined;
    try {
      await assertNotPaused(deps);
      await setLaunchpadMode(deps, lp.id, target, signal);
      (target === 'sleeping' ? result.slept : result.woken).push(lp.slug);
      return true;
    } catch (err) {
      if (err instanceof StepAbortedError) throw err;
      if (err instanceof DeploysPausedError) {
        deps.logger.warn(
          { launchpadId: lp.id, slug: lp.slug, unreadable: err.unreadable },
          `${err.message}: sleep cycle stopped`,
        );
        result.paused = true;
        return false;
      }
      const error = sanitizeError(err);
      result.failed.push({ slug: lp.slug, error });
      deps.logger.error(
        { launchpadId: lp.id, slug: lp.slug, target, error },
        'sleep mode change failed',
      );
      if (deps.alerter) {
        await deps.alerter
          .alert('normal', `sleep_failed:${lp.slug}`, `Could not set the site mode to ${target}`, {
            launchpad: lp.slug,
            error,
          })
          .catch(() => undefined);
      }
      return true;
    }
  };

  const pass = async (
    list: (after: string | undefined) => Promise<LaunchpadRecord[]>,
    target: SleepTarget,
    activitySince: string,
  ): Promise<boolean> => {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      guard(signal);
      const rows = await list(after);
      for (const lp of rows) {
        guard(signal);
        if (await deps.store.hasJobActivity(lp.id, activitySince)) {
          result.skipped.push(lp.slug);
          continue;
        }
        if (!(await apply(lp, target))) return false;
      }
      const last = rows.at(-1);
      if (rows.length < batch || !last) return true;
      after = last.id;
    }
    deps.logger.warn({ target, pages: MAX_PAGES }, 'sleep cycle stopped at the page limit');
    return true;
  };

  const goOn = await pass(
    (after) => deps.store.listDormant(cutoff, batch, after),
    'sleeping',
    cutoff,
  );
  // Only a job in flight (or a failed release) blocks a wake-up: a modification release wakes the
  // site itself.
  if (goOn) await pass((after) => deps.store.listWoken(cutoff, batch, after), 'live', nowIso);
  deps.logger.info(
    {
      slept: result.slept.length,
      woken: result.woken.length,
      skipped: result.skipped.length,
      failed: result.failed.length,
      paused: result.paused,
    },
    'sleep cycle done',
  );
  return result;
}

/** Waits `ms`, or throws `StepAbortedError` as soon as `signal` aborts. */
async function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  guard(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new StepAbortedError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SleepScheduler {
  /** Stops scheduling, aborts the running cycle before its next side effect, waits for it. */
  stop(): Promise<void>;
}

export interface SleepSchedulerOptions {
  /** Sleep cycle period. Default 24 h. */
  intervalMs?: number;
  /** First sleep cycle after this delay. Default 10 minutes. */
  initialDelayMs?: number;
  /** Runs the sleep cycle (default true). The disabled sweep runs either way. */
  sleepEnabled?: boolean;
  /**
   * Cuts the sites of disabled launchpads (disable.ts `enforceDisabledLaunchpads`). Runs at
   * startup, before every sleep cycle, and every `disableIntervalMs` in between.
   */
  enforceDisabled?: (signal: AbortSignal) => Promise<unknown>;
  /** Period of the disabled sweep between sleep cycles. Default: the sleep cycle period. */
  disableIntervalMs?: number;
}

/**
 * Runs the disabled sweep at startup, then, one task at a time: the sleep cycle after
 * `initialDelayMs` and every `intervalMs` (each preceded by a disabled sweep), and the disabled
 * sweep alone every `disableIntervalMs`.
 */
export function startSleepScheduler(
  deps: SleepDeps,
  opts: SleepSchedulerOptions = {},
): SleepScheduler {
  const intervalMs = opts.intervalMs ?? DAY_MS;
  const disableEvery = Math.max(1, opts.disableIntervalMs ?? intervalMs);
  const sleepEnabled = opts.sleepEnabled ?? true;
  const enforce = opts.enforceDisabled;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let nextSleep = Date.now() + (opts.initialDelayMs ?? 10 * 60_000);
  let nextDisable = enforce ? Date.now() : Number.POSITIVE_INFINITY;

  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof StepAbortedError) throw err;
      deps.logger.error({ error: sanitizeError(err) }, `${what} failed`);
    }
  };

  const tick = async (): Promise<void> => {
    const now = Date.now();
    const sleepDue = now >= nextSleep;
    if (enforce && (sleepDue || now >= nextDisable)) {
      await attempt('disabled sweep', () => enforce(controller.signal));
      nextDisable = Date.now() + disableEvery;
    }
    if (sleepDue) {
      if (sleepEnabled) await attempt('sleep cycle', () => runSleepCycle(deps, controller.signal));
      nextSleep = Date.now() + intervalMs;
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    const next = Math.min(nextSleep, nextDisable);
    timer = setTimeout(
      () => {
        running = tick()
          .catch(() => undefined)
          .finally(() => {
            running = undefined;
            schedule();
          });
      },
      Math.max(0, next - Date.now()),
    );
    timer.unref?.();
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort('shutdown');
      await running;
    },
  };
}
