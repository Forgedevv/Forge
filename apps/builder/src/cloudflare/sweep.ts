import type { Alerter } from '../alerts.js';
import { guard, StepAbortedError } from '../pipeline/context.js';
import {
  BLOCKING_FAILED_STAGES,
  IN_FLIGHT_JOB_STATUSES,
  type JobState,
  type SiteUpkeepStore,
} from '../pipeline/store.js';
import type { WorkerLogger } from '../worker.js';
import { sanitizeError } from '../worker/messages.js';
import {
  CF_SCRIPT_NOT_FOUND,
  isCloudflareError,
  type CloudflareClient,
  type ScriptSummary,
} from './client.js';
import { parseVersionMessage, previewSlugOf } from './names.js';

/*
 * Sweep of orphan preview Workers (SPEC-CLOUDFLARE sections 2.5 and 3.3, ticket CF-11), every
 * hour. A preview Worker `pv-<slug>-<suffix>` is deleted by the pipeline after the release and by
 * the cut; everything else (a final build failure, a refund, a crash, a failed deletion) is left
 * to this sweep.
 *
 * Every `pv-*` Worker of the account is read: the version it serves carries the job that published
 * it (`forge1:<jobId>:<sha>`, an annotation only the builder's token can write). It is kept when:
 *
 * - that job is still going somewhere (`paid` to `deploying`: besides the statuses the client sees
 *   a preview in, `building` and `paid` are kept too, since a job building again may reuse the
 *   preview of its earlier attempt and is publishing a new one, which serves its version before
 *   the job reaches `preview_ready`);
 * - or that job failed at the on-chain or deploy stage (manual handling, D18) less than 14 days
 *   ago (`jobs.updated_at`, the time of the failure).
 *
 * A preview that serves no job's version (only the FORGE stub a preview starts with: a crash
 * between its creation and its first deployment, or a version FORGE never writes on a preview) is
 * kept for a grace period from its creation (a job may be publishing it right now), then deleted.
 * When Cloudflare gives no creation time, the time this process first saw it counts.
 *
 * Everything else is deleted: a job that is live, refunded, failed at the build stage, failed
 * long ago, or that does not exist. Runs whatever `deploys_paused` says: it only deletes previews
 * no running job uses. A preview whose state cannot be read is kept this time; one failure does
 * not stop the others.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const PREVIEW_SWEEP_DEFAULTS = {
  intervalMs: HOUR_MS,
  /** Previews of jobs that failed at the on-chain or deploy stage are kept this long (D18). */
  keepFailedMs: 14 * DAY_MS,
  /**
   * A preview serving no job's version is kept this long after its creation: longer than a job
   * may run (worker.ts `maxJobMs`, 90 minutes) and its aborted handler may take to settle.
   */
  stubGraceMs: 3 * HOUR_MS,
} as const;

/** Statuses of a job whose preview stays (see the module comment). */
const KEEP_STATUSES: ReadonlySet<string> = new Set(IN_FLIGHT_JOB_STATUSES);
const MANUAL_STAGES: ReadonlySet<string> = new Set(BLOCKING_FAILED_STAGES);

export type PreviewSweepClient = Pick<
  CloudflareClient,
  'listScripts' | 'getActiveDeployment' | 'getVersion' | 'deleteScript'
>;

export interface PreviewSweepDeps {
  client: PreviewSweepClient;
  store: Pick<SiteUpkeepStore, 'getJobStates'>;
  logger: WorkerLogger;
  alerter?: Pick<Alerter, 'alert'>;
  now?: () => number;
  keepFailedMs?: number;
  stubGraceMs?: number;
  /**
   * When this process first saw each preview that serves no job's version (kept between sweeps):
   * the age of a preview Cloudflare gives no creation time for.
   */
  firstSeen?: Map<string, number>;
}

/** Why a preview is kept or deleted. */
export type PreviewReason =
  | 'job_in_flight'
  | 'job_failed_recently'
  | 'job_done'
  | 'job_not_found'
  | 'no_job_recent'
  | 'no_job_old';

export interface PreviewSweepResult {
  /** Previews of the account (`pv-*`). */
  seen: number;
  kept: number;
  deleted: Array<{ name: string; reason: PreviewReason }>;
  failed: Array<{ name: string; error: string }>;
}

/** What one preview serves: a job's version, or nothing FORGE published for a job. */
type Served = { kind: 'job'; jobId: string } | { kind: 'no-job' } | { kind: 'gone' };

async function servedBy(client: PreviewSweepClient, name: string): Promise<Served> {
  let deployment;
  try {
    deployment = await client.getActiveDeployment(name);
  } catch (err) {
    if (isCloudflareError(err, CF_SCRIPT_NOT_FOUND)) return { kind: 'gone' };
    throw err;
  }
  const only = deployment?.versions.length === 1 ? deployment.versions[0] : undefined;
  if (only === undefined || only.percentage !== 100) return { kind: 'no-job' };
  let version;
  try {
    version = await client.getVersion(name, only.versionId);
  } catch (err) {
    if (isCloudflareError(err, CF_SCRIPT_NOT_FOUND)) return { kind: 'gone' };
    throw err;
  }
  const parsed = parseVersionMessage(version.annotations.message);
  return parsed?.kind === 'job' ? { kind: 'job', jobId: parsed.jobId } : { kind: 'no-job' };
}

/** Kept or deleted, for a preview serving the version of `job` (undefined: no such job). */
export function verdictForJob(
  job: JobState | undefined,
  now: number,
  keepFailedMs: number = PREVIEW_SWEEP_DEFAULTS.keepFailedMs,
): { keep: boolean; reason: PreviewReason } {
  if (job === undefined) return { keep: false, reason: 'job_not_found' };
  if (KEEP_STATUSES.has(job.status)) return { keep: true, reason: 'job_in_flight' };
  if (job.status === 'failed' && job.failedStage !== null && MANUAL_STAGES.has(job.failedStage)) {
    const failedAt = job.updatedAt === null ? Number.NaN : Date.parse(job.updatedAt);
    // An unknown failure time keeps the preview: the team handles these jobs by hand.
    if (Number.isNaN(failedAt) || now - failedAt < keepFailedMs) {
      return { keep: true, reason: 'job_failed_recently' };
    }
  }
  return { keep: false, reason: 'job_done' };
}

/** Kept or deleted, for a preview serving no job's version, from its creation (or first sight). */
export function verdictForNoJob(
  script: ScriptSummary,
  now: number,
  firstSeen: Map<string, number>,
  stubGraceMs: number = PREVIEW_SWEEP_DEFAULTS.stubGraceMs,
): { keep: boolean; reason: PreviewReason } {
  const created = script.createdOn === undefined ? Number.NaN : Date.parse(script.createdOn);
  let since: number;
  if (Number.isNaN(created)) {
    since = firstSeen.get(script.name) ?? now;
    firstSeen.set(script.name, since);
  } else {
    since = Math.min(created, firstSeen.get(script.name) ?? created);
  }
  return now - since < stubGraceMs
    ? { keep: true, reason: 'no_job_recent' }
    : { keep: false, reason: 'no_job_old' };
}

/** One pass over every preview Worker of the account (see the module comment). */
export async function sweepPreviews(
  deps: PreviewSweepDeps,
  signal: AbortSignal = new AbortController().signal,
): Promise<PreviewSweepResult> {
  const now = (deps.now ?? Date.now)();
  const firstSeen = deps.firstSeen ?? new Map<string, number>();
  const result: PreviewSweepResult = { seen: 0, kept: 0, deleted: [], failed: [] };

  guard(signal);
  // A partial list is refused by the client: a sweep never works from half the account.
  const previews = (await deps.client.listScripts({ prefix: 'pv-' })).filter(
    (s) => previewSlugOf(s.name) !== null,
  );
  result.seen = previews.length;

  // 1. What each preview serves.
  const read: Array<{ script: ScriptSummary; served: Served }> = [];
  for (const script of previews) {
    guard(signal);
    try {
      read.push({ script, served: await servedBy(deps.client, script.name) });
    } catch (err) {
      if (err instanceof StepAbortedError) throw err;
      result.failed.push({ name: script.name, error: sanitizeError(err) });
    }
  }
  // Forget the first sight of previews that are gone or now serve a job.
  const noJob = new Set(read.filter((r) => r.served.kind === 'no-job').map((r) => r.script.name));
  for (const name of [...firstSeen.keys()]) if (!noJob.has(name)) firstSeen.delete(name);

  // 2. The jobs they belong to, in one read.
  const ids = [...new Set(read.flatMap((r) => (r.served.kind === 'job' ? [r.served.jobId] : [])))];
  const jobs = new Map<string, JobState>();
  if (ids.length > 0) {
    for (const job of await deps.store.getJobStates(ids)) jobs.set(job.id, job);
  }

  // 3. Decide, then delete.
  for (const { script, served } of read) {
    if (served.kind === 'gone') continue;
    const verdict =
      served.kind === 'job'
        ? verdictForJob(jobs.get(served.jobId), now, deps.keepFailedMs)
        : verdictForNoJob(script, now, firstSeen, deps.stubGraceMs);
    if (verdict.keep) {
      result.kept += 1;
      continue;
    }
    guard(signal);
    try {
      await deps.client.deleteScript(script.name);
      firstSeen.delete(script.name);
      result.deleted.push({ name: script.name, reason: verdict.reason });
    } catch (err) {
      if (err instanceof StepAbortedError) throw err;
      result.failed.push({ name: script.name, error: sanitizeError(err) });
    }
  }

  if (result.deleted.length > 0 || result.failed.length > 0) {
    deps.logger.info(
      {
        seen: result.seen,
        kept: result.kept,
        deleted: result.deleted.length,
        failed: result.failed.length,
        reasons: [...new Set(result.deleted.map((d) => d.reason))].join(','),
      },
      'preview sweep done',
    );
  }
  if (result.failed.length > 0 && deps.alerter) {
    await deps.alerter
      .alert(
        'normal',
        'preview_sweep_failed',
        'Some preview Workers could not be read or deleted by the sweep (retried next hour)',
        {
          failed: result.failed.length,
          previews: result.failed
            .slice(0, 5)
            .map((f) => f.name)
            .join(', '),
        },
      )
      .catch(() => undefined);
  }
  return result;
}
