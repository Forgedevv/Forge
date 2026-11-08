/// <reference types="node" />
import { readdir } from 'node:fs/promises';
import { buildSiteCsp, type JobRow } from '@forge/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobAnnotations } from '../cloudflare/names.js';
import { jobBranch, StepAbortedError } from './context.js';
import { PipelineError } from './errors.js';
import { createPipelineHandler } from './index.js';
import { StoreError } from './store.js';
import {
  CREATE_JOB_ID,
  jobContext,
  jobFixture,
  LAUNCHPAD_CONFIG,
  LAUNCHPAD_ID,
  makeJobsRoot,
  MODIFY_JOB_ID,
} from './test-fakes.js';
import {
  designAgent,
  makeHarness,
  modifyAgent,
  TEST_PROJECT_ENV,
  type Harness,
} from './test-harness.js';

/*
 * Release of a site on Cloudflare and its site host, with no race (CF-09): the creation flow
 * (building, onchain_setup, deploying) and a modification, on the fakes of test-fakes.ts.
 */

const REPO = 'lp-moonpad';
const SITE = 'lp-moonpad';
const WORKERS_DEV_HOST = 'lp-moonpad.forgesites.workers.dev';

vi.setConfig({ testTimeout: 120_000 });

let root: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ root, cleanup } = await makeJobsRoot());
});
afterEach(async () => {
  await cleanup();
});

function harness(): Harness {
  const h = makeHarness(root, { siteHosting: 'cloudflare' });
  h.runner.agent = designAgent;
  return h;
}

async function runStep(h: Harness, job: JobRow, signal?: AbortSignal) {
  const { ctx, events } = jobContext(signal);
  const outcome = await createPipelineHandler(h.deps).handle(job, ctx);
  return { outcome, events };
}

/** Builds the preview and runs the on-chain step; returns the `deploying` job, as stored. */
async function approvedCreation(h: Harness): Promise<JobRow> {
  const { outcome } = await runStep(h, jobFixture({ status: 'building' }));
  const previewUrl = outcome.patch!.preview_url!;
  await runStep(h, jobFixture({ status: 'onchain_setup', preview_url: previewUrl }));
  return jobFixture({ status: 'deploying', preview_url: previewUrl });
}

const previewScriptOf = (job: JobRow) => new URL(job.preview_url!).hostname.split('.')[0]!;

/** Calls of the fake account and the store, as `cf:<op>` and `store:<patched fields>`. */
function trace(h: Harness): string[] {
  const log: string[] = [];
  h.cloudflare.onCall = (op) => log.push(`cf:${op}`);
  h.store.beforeWrite = (_id, patch) => log.push(`store:${Object.keys(patch).sort().join(',')}`);
  return log;
}

describe('cloudflare: release of a new site', () => {
  it('deploys the release on lp-<slug> and records the host derived from the slug, without listing anything first', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    const preview = previewScriptOf(job);
    const log = trace(h);
    const packagedBefore = h.runner.stepsRun().filter((s) => s === 'package-worker').length;

    const { outcome, events } = await runStep(h, job);

    const main = h.github.repos.get(REPO)!.branches.get('main')!;
    const served = h.cloudflare.served(SITE)!;
    expect(served.annotations).toEqual(jobAnnotations(CREATE_JOB_ID, main));
    // Production: no preview flag, no noindex; the launchpad's pool keys are bound.
    const bound = new Map(served.bindings.map((b) => [b.name, b.text]));
    expect(bound.has('FORGE_SITE_PREVIEW')).toBe(false);
    expect(served.bindings.filter((b) => b.type === 'ratelimit').map((b) => b.name)).toEqual([
      'FORGE_RATE_LIMIT_COINS',
      'FORGE_RATE_LIMIT_UPLOAD',
    ]);
    expect(served.assets!.headers).not.toContain('X-Robots-Tag');
    expect(bound.get('POOL_CONFIG_KEY')).toContain(LAUNCHPAD_CONFIG);
    expect(h.cloudflare.scripts.get(SITE)!.subdomain).toEqual({
      enabled: true,
      previewsEnabled: false,
    });

    // The host, written at once and before anything is listed.
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    const written = log.indexOf('store:site_host');
    expect(written).toBeGreaterThan(log.indexOf('cf:deployVersion'));
    expect(log.slice(0, written).filter((e) => /list/i.test(e))).toEqual([]);
    expect(log.indexOf('store:status')).toBeGreaterThan(written);

    // Then the previews go, then the probe of the production host (alert only).
    expect(log.indexOf('cf:listPreviewScripts')).toBeGreaterThan(log.indexOf('store:status'));
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(h.cloudflare.deleted).toContain(preview);
    expect(h.cloudflare.probes.at(-1)).toEqual({
      origin: `https://${WORKERS_DEV_HOST}`,
      csp: buildSiteCsp(false, TEST_PROJECT_ENV),
      preview: false,
      assetPath: '/_next/static/chunks/main-0a1b2c.js',
    });
    expect(h.alerts).toEqual([]);
    expect(outcome).toEqual({ message: `Your launchpad is live at https://${WORKERS_DEV_HOST}` });
    expect(events).toContain('Connecting your domain');

    // Packaged once more, from the release commit; no Vercel call at all.
    expect(h.runner.stepsRun().filter((s) => s === 'package-worker').length).toBe(
      packagedBefore + 1,
    );
    expect(h.runner.packageEnvFiles.at(-1)!.content).toMatch(/^NEXT_PUBLIC_POOL_CONFIG_KEY=/m);
    expect(h.vercel.calls).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it('attaches the custom domain when a zone is configured, and records it', async () => {
    const h = harness();
    h.cloudflare.customDomains = true;
    const job = await approvedCreation(h);
    const { outcome } = await runStep(h, job);
    expect(h.cloudflare.domains).toMatchObject([
      { hostname: 'moonpad.clients.test', service: SITE, zoneId: h.cloudflare.zoneId },
    ]);
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe('moonpad.clients.test');
    // One host per site: workers.dev is off once the custom domain serves it.
    expect(h.cloudflare.scripts.get(SITE)!.subdomain.enabled).toBe(false);
    expect(h.cloudflare.probes.at(-1)!.origin).toBe('https://moonpad.clients.test');
    expect(outcome.message).toBe('Your launchpad is live at https://moonpad.clients.test');
  });

  it('refuses a custom domain read back with another service: no host recorded', async () => {
    const h = harness();
    h.cloudflare.customDomains = true;
    const job = await approvedCreation(h);
    h.cloudflare.domainServiceOnRead = 'lp-other';
    await expect(runStep(h, job)).rejects.toThrow(/does not route to the production Worker/);
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBeUndefined();
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('draft');
    expect(h.alerts.map((a) => [a.level, a.code])).toEqual([
      ['high', 'custom_domain_mismatch:moonpad'],
    ]);
  });

  it('records the host even when the production probe fails, and alerts', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.cloudflare.probeProblems = ['/: status 522, expected 200'];
    const { outcome } = await runStep(h, job);
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);
    expect(outcome.message).toContain(WORKERS_DEV_HOST);
    expect(h.alerts.map((a) => a.code)).toEqual(['site_unreachable:moonpad']);
  });

  it('keeps the guard against a site host held by another launchpad', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.store.beforeWrite = (_id, patch) => {
      if ('site_host' in patch) throw new StoreError('update_launchpad: HTTP 409 duplicate', 409);
    };
    await expect(runStep(h, job)).rejects.toBeInstanceOf(StoreError);
    expect(h.alerts.map((a) => a.code)).toEqual(['site_host_conflict:moonpad']);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('draft');
  });

  it('goes live even when a preview cannot be deleted, and alerts', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.cloudflare.fail('deleteScript');
    await runStep(h, job);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    expect(h.alerts.map((a) => a.code)).toEqual(['preview_cleanup_failed:moonpad']);
  });
});

describe('cloudflare: what a release refuses', () => {
  it('refuses a preview that belongs to another job', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    const other = 'pv-moonpad-abcdefghijkl';
    h.cloudflare.seedVersion(other, jobAnnotations(MODIFY_JOB_ID, 'b'.repeat(40)));
    const err = await runStep(h, {
      ...job,
      preview_url: `https://${other}.forgesites.workers.dev`,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as Error).message).toMatch(/belongs to another job/);
    expect(h.github.count('mergeBranch')).toBe(0);
    expect(h.cloudflare.scripts.has(SITE)).toBe(false);
  });

  it('refuses a preview URL that is not a preview Worker of this launchpad', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    const suffix = previewScriptOf(job).slice('pv-moonpad-'.length);
    for (const url of [
      null,
      `https://${WORKERS_DEV_HOST}`,
      `https://pv-other-${suffix}.forgesites.workers.dev`,
      `https://pv-moonpad-${suffix}.othersub.workers.dev`,
      `https://pv-moonpad-${suffix}.forgesites.workers.dev.evil.example`,
      `http://pv-moonpad-${suffix}.forgesites.workers.dev`,
    ]) {
      await expect(runStep(h, { ...job, preview_url: url }), String(url)).rejects.toBeInstanceOf(
        PipelineError,
      );
    }
    expect(h.github.count('mergeBranch')).toBe(0);
    expect(h.cloudflare.scripts.has(SITE)).toBe(false);
  });

  it('refuses a preview Worker that serves no FORGE build, or no longer exists', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.cloudflare.scripts.delete(previewScriptOf(job));
    await expect(runStep(h, job)).rejects.toThrow(/no longer serves anything/);
    expect(h.github.count('mergeBranch')).toBe(0);
  });

  it('never deploys a launchpad disabled between the version and the deployment', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    const deploys = h.cloudflare.count('deployVersion');
    h.cloudflare.onCall = (op) => {
      if (op === 'uploadVersion') h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    await expect(runStep(h, job)).rejects.toThrow(/disabled/);
    expect(h.cloudflare.count('deployVersion')).toBe(deploys);
    // The version exists but production still serves the stub; nothing recorded.
    expect(h.cloudflare.served(SITE)!.annotations['workers/tag']).toBe('forge-stub');
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBeUndefined();
  });

  it('cuts the site at once when the launchpad is disabled while the release goes out', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    const previews = h.cloudflare.previewsOf('moonpad');
    expect(previews).toHaveLength(1);
    let disabled = false;
    h.cloudflare.onCall = (op) => {
      // The team disables the launchpad right as the release is deployed.
      if (op === 'deployVersion' && !disabled) {
        disabled = true;
        h.store.setStatus(LAUNCHPAD_ID, 'disabled');
      }
    };
    const err = await runStep(h, job).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect((err as Error).message).toMatch(
      /disabled by FORGE during the release: the site was cut/,
    );
    // Production serves the FORGE maintenance version again, not the release.
    const served = h.cloudflare.served(SITE)!;
    expect(served.annotations['workers/tag']).toBe('forge-cut');
    expect(served.annotations['workers/message']).toBe(`forge1:cut:${LAUNCHPAD_ID}`);
    expect(served.bindings).toEqual([]);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(h.cloudflare.scripts.get(SITE)!.subdomain.previewsEnabled).toBe(false);
    // Nothing of the release is recorded; the launchpad stays disabled.
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBeUndefined();
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('disabled');
    expect(h.alerts.map((a) => a.code)).toContain('site_cut:moonpad');
  });

  it('cuts the site when the live status write finds the launchpad disabled', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.store.beforeWrite = (_id, patch) => {
      if (patch.status === 'live') h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    await expect(runStep(h, job)).rejects.toThrow(/disabled by FORGE during the release/);
    expect(h.cloudflare.served(SITE)!.annotations['workers/tag']).toBe('forge-cut');
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
  });

  it('keeps the release when the launchpad is still allowed after the deployment', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    await runStep(h, job);
    expect(h.cloudflare.served(SITE)!.annotations).toEqual(
      jobAnnotations(CREATE_JOB_ID, h.github.repos.get(REPO)!.branches.get('main')!),
    );
    expect(h.cloudflare.count('uploadMaintenanceVersion')).toBe(0);
  });

  it('never deploys while deploys_paused is set, or cannot be read', async () => {
    for (const flag of [true, new Error('db down')]) {
      const h = harness();
      const job = await approvedCreation(h);
      const deploys = h.cloudflare.count('deployVersion');
      h.cloudflare.onCall = (op) => {
        if (op === 'uploadVersion') h.flags.deploysPaused = flag;
      };
      await expect(runStep(h, job)).rejects.toThrow(/deploys_paused/);
      expect(h.cloudflare.count('deployVersion')).toBe(deploys);
      expect(h.store.siteHost(LAUNCHPAD_ID)).toBeUndefined();
    }
  });

  it('honours the abort signal before every Cloudflare side effect', async () => {
    const ops = ['ensureScript', 'uploadAssets', 'uploadVersion', 'deployVersion', 'setSubdomain'];
    for (const [i, op] of ops.entries()) {
      const h = harness();
      const job = await approvedCreation(h);
      const before = new Map(ops.map((o) => [o, h.cloudflare.count(o)]));
      const controller = new AbortController();
      h.cloudflare.onCall = (called) => {
        if (called === op) controller.abort('timeout');
      };
      const err = await runStep(h, job, controller.signal).catch((e: unknown) => e);
      expect(err, op).toBeInstanceOf(StepAbortedError);
      const next = ops[i + 1];
      if (next !== undefined) {
        expect(h.cloudflare.count(next) - before.get(next)!, `${op} -> ${next}`).toBe(0);
      }
      expect(h.store.siteHost(LAUNCHPAD_ID), op).toBeUndefined();
    }
  });
});

describe('cloudflare: release re-run after a crash', () => {
  it('ends a release whose deployment went through, without deploying again', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    // Crash right after the deployment: the site host write fails once.
    let crashed = false;
    h.store.beforeWrite = (_id, patch) => {
      if ('site_host' in patch && !crashed) {
        crashed = true;
        throw new Error('builder crashed');
      }
    };
    await expect(runStep(h, job)).rejects.toThrow('builder crashed');
    const served = h.cloudflare.served(SITE)!;
    const counts = {
      uploadVersion: h.cloudflare.count('uploadVersion'),
      deployVersion: h.cloudflare.count('deployVersion'),
      packaged: h.runner.stepsRun().length,
      merges: h.github.count('mergeBranch'),
    };

    const { outcome } = await runStep(h, job);
    expect(outcome.message).toContain(WORKERS_DEV_HOST);
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    expect(h.cloudflare.served(SITE)).toEqual(served);
    expect({
      uploadVersion: h.cloudflare.count('uploadVersion'),
      deployVersion: h.cloudflare.count('deployVersion'),
      packaged: h.runner.stepsRun().length,
      merges: h.github.count('mergeBranch'),
    }).toEqual(counts);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
  });

  it('converges after a crash once the previews are gone', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.cloudflare.fail('probe');
    await expect(runStep(h, job)).rejects.toThrow(/probe failed/);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    // The approved preview no longer exists: the release is recognised by production itself.
    const { outcome } = await runStep(h, job);
    expect(outcome.message).toContain(WORKERS_DEV_HOST);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
  });

  it('reads an ambiguous deployment back and never replays it', async () => {
    const applied = harness();
    const job = await approvedCreation(applied);
    const deploys = applied.cloudflare.count('deployVersion');
    applied.cloudflare.fail('deployVersion', 'after');
    await runStep(applied, job);
    expect(applied.cloudflare.count('deployVersion')).toBe(deploys + 1);
    expect(applied.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);

    const lost = harness();
    const lostJob = await approvedCreation(lost);
    const lostDeploys = lost.cloudflare.count('deployVersion');
    lost.cloudflare.fail('deployVersion', 'before');
    await expect(runStep(lost, lostJob)).rejects.toThrow(/deployVersion failed/);
    expect(lost.cloudflare.count('deployVersion')).toBe(lostDeploys + 1);
    expect(lost.cloudflare.served(SITE)!.annotations['workers/tag']).toBe('forge-stub');
    expect(lost.store.siteHost(LAUNCHPAD_ID)).toBeUndefined();
  });

  it('builds a new version when the crash came before the deployment', async () => {
    const h = harness();
    const job = await approvedCreation(h);
    h.cloudflare.fail('deployVersion');
    await expect(runStep(h, job)).rejects.toThrow(/deployVersion failed/);
    const { outcome } = await runStep(h, job);
    expect(outcome.message).toContain(WORKERS_DEV_HOST);
    const main = h.github.repos.get(REPO)!.branches.get('main')!;
    expect(h.cloudflare.served(SITE)!.annotations).toEqual(jobAnnotations(CREATE_JOB_ID, main));
    // Merged once: the re-run found the release already in the default branch.
    expect(h.github.count('mergeBranch')).toBe(1);
    expect(h.github.text(REPO, 'main', 'forge.config.json')).toContain('"onchain"');
  });
});

describe('cloudflare: release of a modification', () => {
  it('deploys the modification on the same Worker and keeps the site host', async () => {
    const h = harness();
    await runStep(h, await approvedCreation(h));
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);

    h.runner.agent = modifyAgent;
    const modify = (status: JobRow['status'], previewUrl: string | null = null) =>
      jobFixture({
        id: MODIFY_JOB_ID,
        type: 'modify_launchpad',
        status,
        request: 'Make the accent color green.',
        preview_url: previewUrl,
      });
    const { outcome: built } = await runStep(h, modify('building'));
    const previewUrl = built.patch!.preview_url!;
    const { outcome } = await runStep(h, modify('deploying', previewUrl));

    const main = h.github.repos.get(REPO)!.branches.get('main')!;
    expect(h.cloudflare.served(SITE)!.annotations).toEqual(jobAnnotations(MODIFY_JOB_ID, main));
    expect(JSON.parse(h.github.text(REPO, 'main', 'forge.config.json')!).theme.accentColor).toBe(
      '#00FF88',
    );
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(WORKERS_DEV_HOST);
    expect(h.cloudflare.previewsOf('moonpad')).toEqual([]);
    expect(outcome.message).toContain(WORKERS_DEV_HOST);
    // The modification's preview was taken from its own job branch.
    expect(h.github.repos.get(REPO)!.branches.has(jobBranch(MODIFY_JOB_ID))).toBe(true);
  });
});
