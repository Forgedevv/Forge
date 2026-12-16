import { describe, expect, it } from 'vitest';
import { FakeCloudflare, FakeStore, silentLogger } from '../pipeline/test-fakes.js';
import { IN_FLIGHT_JOB_STATUSES } from '../pipeline/store.js';
import { cutAnnotations, jobAnnotations, modeAnnotations } from './names.js';
import {
  PREVIEW_SWEEP_DEFAULTS,
  sweepPreviews,
  verdictForJob,
  type PreviewSweepDeps,
} from './sweep.js';

/*
 * The hourly sweep of orphan preview Workers (CF-11): previews of active jobs and of jobs that
 * failed at the on-chain or deploy stage less than 14 days ago stay; everything else goes,
 * stub-only previews included once their grace period is over.
 */

const NOW = Date.UTC(2026, 10, 8, 12);
const DAY = 86_400_000;
const SHA = 'a'.repeat(40);
const LAUNCHPAD = '11111111-2222-4333-8444-555555555555';

const jobId = (n: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`;
/** A preview name of `slug` with a suffix from `n` (12 x [a-z2-7]). */
const preview = (slug: string, n: number) =>
  `pv-${slug}-${'abcdefghijkl'.slice(0, 11)}${'abcdefghijklmnopqrstuvwxyz234567'[n % 32]}`;

function setup() {
  const cf = new FakeCloudflare();
  const store = new FakeStore();
  const alerts: string[] = [];
  const deps: PreviewSweepDeps = {
    client: cf,
    store,
    logger: silentLogger(),
    alerter: {
      alert: async (_level, code) => {
        alerts.push(code);
      },
    },
    now: () => NOW,
    firstSeen: new Map(),
  };
  /** A preview of `slug` serving a version of job `n`, whose row has this state. */
  const jobPreview = (
    slug: string,
    n: number,
    job: { status: string; failedStage?: string; updatedAt?: string } | null,
  ): string => {
    const name = preview(slug, n);
    cf.seedVersion(name, jobAnnotations(jobId(n), SHA));
    if (job !== null) {
      store.jobs.push({
        id: jobId(n),
        launchpadId: LAUNCHPAD,
        status: job.status,
        failedStage: job.failedStage ?? null,
        updatedAt: job.updatedAt ?? new Date(NOW - DAY).toISOString(),
      });
    }
    return name;
  };
  return { cf, store, deps, alerts, jobPreview };
}

describe('preview sweep', () => {
  it('keeps the previews of every job still in flight', async () => {
    const h = setup();
    const kept = IN_FLIGHT_JOB_STATUSES.map((status, i) =>
      h.jobPreview('moonpad', i, { status, updatedAt: new Date(NOW - 300 * DAY).toISOString() }),
    );
    const result = await sweepPreviews(h.deps);
    expect(result).toMatchObject({ seen: kept.length, kept: kept.length, deleted: [], failed: [] });
    for (const name of kept) expect(h.cf.scripts.has(name)).toBe(true);
    // The statuses the client sees a preview in, and the build in progress, are among them.
    for (const status of [
      'building',
      'preview_ready',
      'approved',
      'onchain_setup',
      'awaiting_owner_signature',
      'owner_signed',
      'deploying',
    ]) {
      expect(IN_FLIGHT_JOB_STATUSES).toContain(status);
    }
  });

  it('keeps the previews of on-chain and deploy failures for 14 days, then deletes them', async () => {
    const h = setup();
    const recentOnchain = h.jobPreview('moonpad', 1, {
      status: 'failed',
      failedStage: 'onchain',
      updatedAt: new Date(NOW - 13 * DAY).toISOString(),
    });
    const recentDeploy = h.jobPreview('moonpad', 2, {
      status: 'failed',
      failedStage: 'deploy',
      updatedAt: new Date(NOW - 2 * DAY).toISOString(),
    });
    const oldDeploy = h.jobPreview('moonpad', 3, {
      status: 'failed',
      failedStage: 'deploy',
      updatedAt: new Date(NOW - 14 * DAY - 1).toISOString(),
    });
    const result = await sweepPreviews(h.deps);
    expect(h.cf.scripts.has(recentOnchain)).toBe(true);
    expect(h.cf.scripts.has(recentDeploy)).toBe(true);
    expect(h.cf.scripts.has(oldDeploy)).toBe(false);
    expect(result.deleted).toEqual([{ name: oldDeploy, reason: 'job_done' }]);
  });

  it('deletes the previews of closed jobs and of jobs that do not exist', async () => {
    const h = setup();
    const names = [
      h.jobPreview('moonpad', 1, { status: 'live' }),
      h.jobPreview('moonpad', 2, { status: 'refunded' }),
      h.jobPreview('moonpad', 3, { status: 'failed', failedStage: 'build' }),
      h.jobPreview('otherpad', 4, null),
    ];
    const result = await sweepPreviews(h.deps);
    expect(result.deleted.map((d) => d.name).sort()).toEqual([...names].sort());
    expect(result.deleted.find((d) => d.name === names[3])?.reason).toBe('job_not_found');
    for (const name of names) expect(h.cf.scripts.has(name)).toBe(false);
    // One read of the jobs for the whole sweep.
    expect(h.store.count('getJobStates')).toBe(1);
  });

  it('deletes a stub-only preview left by a crash, after its grace period only', async () => {
    const h = setup();
    const young = preview('moonpad', 1);
    const old = preview('moonpad', 2);
    await h.cf.ensureScript(young);
    await h.cf.ensureScript(old);
    h.cf.scripts.get(young)!.createdOn = new Date(NOW - 10 * 60_000).toISOString();
    h.cf.scripts.get(old)!.createdOn = new Date(
      NOW - PREVIEW_SWEEP_DEFAULTS.stubGraceMs - 1,
    ).toISOString();
    const result = await sweepPreviews(h.deps);
    expect(result.deleted).toEqual([{ name: old, reason: 'no_job_old' }]);
    expect(h.cf.scripts.has(young)).toBe(true);
    // No job to read.
    expect(h.store.count('getJobStates')).toBe(0);
  });

  it('times a preview without a creation time from its first sight', async () => {
    const h = setup();
    const name = preview('moonpad', 5);
    await h.cf.ensureScript(name);
    let now = NOW;
    h.deps.now = () => now;
    expect((await sweepPreviews(h.deps)).kept).toBe(1);
    now += PREVIEW_SWEEP_DEFAULTS.stubGraceMs - 1;
    expect((await sweepPreviews(h.deps)).kept).toBe(1);
    now += 2;
    expect((await sweepPreviews(h.deps)).deleted).toEqual([{ name, reason: 'no_job_old' }]);
    expect(h.deps.firstSeen!.size).toBe(0);
  });

  it('treats a version FORGE never writes on a preview like a stub', async () => {
    const h = setup();
    const odd = preview('moonpad', 6);
    h.cf.seedVersion(odd, cutAnnotations(LAUNCHPAD), true, new Date(NOW - DAY).toISOString());
    const mode = preview('moonpad', 7);
    h.cf.seedVersion(mode, modeAnnotations('live', SHA), true, new Date(NOW - DAY).toISOString());
    const result = await sweepPreviews(h.deps);
    expect(result.deleted.map((d) => d.reason)).toEqual(['no_job_old', 'no_job_old']);
  });

  it('never touches a production Worker', async () => {
    const h = setup();
    h.cf.seedVersion('lp-moonpad', jobAnnotations(jobId(1), SHA));
    await h.cf.ensureScript('lp-stubpad');
    const result = await sweepPreviews(h.deps);
    expect(result.seen).toBe(0);
    expect(h.cf.count('deleteScript')).toBe(0);
    expect(h.cf.scripts.has('lp-moonpad')).toBe(true);
  });

  it('keeps a preview whose state cannot be read, alerts, and goes on with the others', async () => {
    const h = setup();
    const unreadable = h.jobPreview('apad', 1, { status: 'live' });
    const closed = h.jobPreview('bpad', 2, { status: 'live' });
    h.cf.fail('getActiveDeployment');
    const result = await sweepPreviews(h.deps);
    expect(result.failed).toEqual([{ name: unreadable, error: expect.any(String) }]);
    expect(h.cf.scripts.has(unreadable)).toBe(true);
    expect(h.cf.scripts.has(closed)).toBe(false);
    expect(h.alerts).toEqual(['preview_sweep_failed']);
  });

  it('reports a deletion that fails and deletes it at the next sweep', async () => {
    const h = setup();
    const name = h.jobPreview('moonpad', 1, { status: 'refunded' });
    h.cf.fail('deleteScript');
    expect((await sweepPreviews(h.deps)).failed).toHaveLength(1);
    expect(h.alerts).toEqual(['preview_sweep_failed']);
    expect((await sweepPreviews(h.deps)).deleted).toEqual([{ name, reason: 'job_done' }]);
  });

  it('deletes nothing when the list or the jobs cannot be read', async () => {
    const h = setup();
    h.jobPreview('moonpad', 1, { status: 'live' });
    h.cf.fail('listScripts');
    await expect(sweepPreviews(h.deps)).rejects.toThrow();
    h.store.fail('getJobStates');
    await expect(sweepPreviews(h.deps)).rejects.toThrow();
    expect(h.cf.count('deleteScript')).toBe(0);
  });

  it('stops before the next deletion when aborted', async () => {
    const h = setup();
    h.jobPreview('moonpad', 1, { status: 'live' });
    h.jobPreview('moonpad', 2, { status: 'live' });
    const controller = new AbortController();
    h.cf.onCall = (op) => {
      if (op === 'deleteScript') controller.abort('shutdown');
    };
    await expect(sweepPreviews(h.deps, controller.signal)).rejects.toThrow(/aborted/);
    expect(h.cf.count('deleteScript')).toBe(1);
  });

  it('decides a job with an unknown failure time in favour of keeping its preview', () => {
    expect(
      verdictForJob(
        { id: jobId(1), status: 'failed', failedStage: 'deploy', updatedAt: null },
        NOW,
      ),
    ).toEqual({ keep: true, reason: 'job_failed_recently' });
    expect(
      verdictForJob({ id: jobId(1), status: 'cancelled', failedStage: null, updatedAt: null }, NOW),
    ).toEqual({ keep: false, reason: 'job_done' });
  });
});
