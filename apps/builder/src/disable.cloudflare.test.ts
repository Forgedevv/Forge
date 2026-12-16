/// <reference types="node" />
import type { SiteMode } from '@forge/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuildSlots } from './build-slots.js';
import { MAINTENANCE_WORKER } from './cloudflare/maintenance.js';
import { cutAnnotations, jobAnnotations, modeAnnotations } from './cloudflare/names.js';
import {
  cutDisabledLaunchpad,
  enforceDisabledLaunchpads,
  reenableLaunchpad,
  type DisableDeps,
  type ReenableDeps,
} from './disable.js';
import {
  initialSiteConfig,
  onchainBlock,
  serializeSiteConfig,
  withMode,
  withOnchain,
} from './pipeline/site-config.js';
import {
  CREATE_JOB_ID,
  FakeCloudflare,
  FakeGithub,
  FakeRunner,
  FakeStore,
  LAUNCHPAD_COIN_CONFIG,
  LAUNCHPAD_COIN_MINT,
  LAUNCHPAD_CONFIG,
  LAUNCHPAD_ID,
  launchpadFixture,
  makeJobsRoot,
  MODIFY_JOB_ID,
  silentLogger,
  specFixture,
  templateFiles,
} from './pipeline/test-fakes.js';
import { TEST_PROJECT_ENV, TEST_RELAY_SECRET } from './pipeline/test-harness.js';
import { packageSite } from './sandbox/index.js';
import { DeploysPausedError, setLaunchpadMode } from './sleep.js';

/*
 * The cut of a disabled launchpad on Cloudflare (CF-11, decision D24) and the team's re-enable:
 * the FORGE maintenance version (no build, no client code, no binding), native preview URLs off,
 * every preview Worker deleted, `mode: disabled` on the default branch when deploys are not
 * paused. Idempotent, allowed under `deploys_paused`.
 */

vi.setConfig({ testTimeout: 60_000 });

const REPO = 'lp-moonpad';
const SITE = 'lp-moonpad';
const OTHER_ID = '22222222-2222-4333-8444-555555555555';
const PREVIEW_A = 'pv-moonpad-aaaaaaaaaaaa';
const PREVIEW_B = 'pv-moonpad-bbbbbbbbbbbb';
const STUB_PREVIEW = 'pv-moonpad-cccccccccccc';
const FOREIGN_PREVIEW = 'pv-otherpad-dddddddddddd';

let root: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ root, cleanup } = await makeJobsRoot());
});
afterEach(async () => {
  await cleanup();
});

function siteConfig(mode: SiteMode, slug = 'moonpad'): string {
  const spec = { ...specFixture(), slug };
  const onchain = onchainBlock({
    cluster: 'devnet',
    launchpadConfig: LAUNCHPAD_CONFIG,
    launchpadCoinConfig: LAUNCHPAD_COIN_CONFIG,
    launchpadCoinMint: LAUNCHPAD_COIN_MINT,
    spec,
  });
  return serializeSiteConfig(withMode(withOnchain(initialSiteConfig(spec), onchain), mode));
}

interface Setup {
  github: FakeGithub;
  cf: FakeCloudflare;
  store: FakeStore;
  deps: DisableDeps;
  alerts: Array<{ level: string; code: string; details?: Record<string, unknown> }>;
  flags: { paused: boolean | Error };
}

/**
 * A released launchpad (lp-moonpad serves a job's release), with two previews of jobs and a
 * stub-only preview left by a crash, then disabled by the team. Another launchpad's preview lives
 * in the same account.
 */
async function setup(opts: { released?: boolean; previews?: boolean } = {}): Promise<Setup> {
  const github = new FakeGithub();
  const cf = new FakeCloudflare();
  const store = new FakeStore();
  const files = templateFiles();
  files.set('forge.config.json', {
    content: Buffer.from(siteConfig('live')),
    executable: false,
  });
  github.seedRepo('moonpad', files);
  const head = github.repos.get(REPO)!.branches.get('main')!;
  if (opts.released !== false) cf.seedVersion(SITE, jobAnnotations(CREATE_JOB_ID, head));
  if (opts.previews !== false) {
    cf.seedVersion(PREVIEW_A, jobAnnotations(CREATE_JOB_ID, head));
    cf.seedVersion(PREVIEW_B, jobAnnotations(MODIFY_JOB_ID, head));
    await cf.ensureScript(STUB_PREVIEW);
  }
  cf.seedVersion(FOREIGN_PREVIEW, jobAnnotations(MODIFY_JOB_ID, head));
  cf.calls.length = 0;
  store.add(launchpadFixture({ status: 'disabled', github_repo: REPO, last_trade_at: null }));
  const alerts: Setup['alerts'] = [];
  const flags: Setup['flags'] = { paused: false };
  const deps: DisableDeps = {
    store,
    github,
    cloudflare: { client: cf },
    projectEnv: TEST_PROJECT_ENV,
    rpcRelayTokenSecret: TEST_RELAY_SECRET,
    logger: silentLogger(),
    isPaused: async () => {
      if (flags.paused instanceof Error) throw flags.paused;
      return flags.paused;
    },
    alerter: {
      alert: async (level, code, _message, details) => {
        alerts.push({ level, code, ...(details ? { details } : {}) });
      },
    },
    modeChecked: new Set(),
  };
  return { github, cf, store, deps, alerts, flags };
}

const mode = (h: Pick<Setup, 'github'>): string =>
  JSON.parse(h.github.text(REPO, 'main', 'forge.config.json')!).mode;

/** The cut is complete: maintenance served, previews off, none of the launchpad's left. */
function expectCut(h: Setup): void {
  const served = h.cf.served(SITE)!;
  expect(served.annotations).toEqual(cutAnnotations(LAUNCHPAD_ID));
  expect(served.annotations['workers/tag']).toBe('forge-cut');
  // FORGE's static page only: no client code, no binding (no relay token), no asset.
  expect(served.modules).toEqual([
    { name: MAINTENANCE_WORKER.name, content: String(MAINTENANCE_WORKER.content) },
  ]);
  expect(served.bindings).toEqual([]);
  expect(served.assets).toBeNull();
  const deployment = h.cf.scripts.get(SITE)!.deployments[0]!;
  expect(deployment.versions).toEqual([{ versionId: served.id, percentage: 100 }]);
  expect(h.cf.scripts.get(SITE)!.subdomain.previewsEnabled).toBe(false);
  expect(h.cf.previewsOf('moonpad')).toEqual([]);
}

describe('cloudflare: cut of a disabled launchpad', () => {
  it('deploys the FORGE maintenance version, deletes every preview, commits mode disabled', async () => {
    const h = await setup();
    const order: string[] = [];
    h.cf.onCall = (op) => order.push(`cf:${op}`);
    h.github.onCall = (op) => order.push(`github:${op}`);
    const result = await enforceDisabledLaunchpads(h.deps);
    expect(result).toMatchObject({ cut: [{ slug: 'moonpad', how: 'maintenance' }], failed: [] });
    expectCut(h);
    // Stub-only previews (a crash before a version was deployed) go too; other launchpads' stay.
    expect(h.cf.deleted.sort()).toEqual([PREVIEW_A, PREVIEW_B, STUB_PREVIEW]);
    expect(h.cf.scripts.has(FOREIGN_PREVIEW)).toBe(true);
    // workers.dev as it was (the devnet host serves the maintenance page).
    expect(h.cf.scripts.get(SITE)!.subdomain.enabled).toBe(true);
    expect(mode(h)).toBe('disabled');
    expect(h.github.commits.get(h.github.repos.get(REPO)!.branches.get('main')!)!.message).toBe(
      'Disable the site (cut by FORGE)',
    );
    expect(h.alerts).toEqual([
      { level: 'normal', code: 'site_cut:moonpad', details: { launchpad: 'moonpad' } },
    ]);
    // The site goes down first; the previews next; the commit last.
    expect(order.indexOf('cf:deployVersion')).toBeLessThan(order.indexOf('cf:deleteScript'));
    expect(order.lastIndexOf('cf:deleteScript')).toBeLessThan(order.indexOf('github:commitFiles'));
    // No build: nothing ran in a sandbox, no site file was read.
    expect(order.filter((o) => o.startsWith('cf:upload'))).toEqual(['cf:uploadMaintenanceVersion']);
  });

  it('is idempotent: an already cut site is left alone, with no commit, version or alert', async () => {
    const h = await setup();
    await enforceDisabledLaunchpads(h.deps);
    const versions = h.cf.versionsOf(SITE).length;
    const commits = h.github.count('commitFiles');
    h.alerts.length = 0;
    h.github.calls.length = 0;
    const again = await enforceDisabledLaunchpads(h.deps);
    expect(again).toMatchObject({ cut: [], alreadyCut: 1, failed: [] });
    expect(h.cf.versionsOf(SITE)).toHaveLength(versions);
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
    expect(h.cf.count('deployVersion')).toBe(1);
    expect(commits).toBe(1);
    // The mode was checked once by this process: no GitHub call at all.
    expect(h.github.calls).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  it('is not "already cut" when the cut version carries another launchpad id', async () => {
    const h = await setup({ previews: false });
    h.cf.seedVersion(SITE, cutAnnotations(OTHER_ID));
    const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(outcome).toMatchObject({ state: 'cut', how: 'maintenance' });
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
    expectCut(h);
  });

  it('is not "already cut" when native preview URLs are on: they are turned off, nothing rebuilt', async () => {
    const h = await setup({ previews: false });
    await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    h.cf.scripts.get(SITE)!.subdomain = { enabled: true, previewsEnabled: true };
    const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(outcome).toMatchObject({ state: 'cut', how: 'maintenance' });
    expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({ enabled: true, previewsEnabled: false });
    // Production already served this launchpad's cut: no second maintenance version.
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
    expect(h.cf.count('deployVersion')).toBe(1);
  });

  it('is not "already cut" while a preview Worker is left (one published after the cut)', async () => {
    const h = await setup({ previews: false });
    await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    h.cf.seedVersion(PREVIEW_A, jobAnnotations(CREATE_JOB_ID, 'a'.repeat(40)));
    const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(outcome).toMatchObject({ state: 'cut' });
    expect(h.cf.scripts.has(PREVIEW_A)).toBe(false);
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
  });

  describe('under deploys_paused (D24)', () => {
    it('cuts the site anyway, without the mode commit, which follows once deploys resume', async () => {
      const h = await setup();
      h.flags.paused = true;
      const result = await enforceDisabledLaunchpads(h.deps);
      expect(result.cut).toEqual([
        {
          slug: 'moonpad',
          how: 'maintenance',
          reason: 'mode commit skipped: deploys_paused is set',
        },
      ]);
      expectCut(h);
      expect(h.github.count('commitFiles')).toBe(0);
      expect(mode(h)).toBe('live');
      // Still paused: already cut, still no commit.
      expect(await enforceDisabledLaunchpads(h.deps)).toMatchObject({ alreadyCut: 1 });
      expect(h.github.count('commitFiles')).toBe(0);
      h.flags.paused = false;
      expect(await enforceDisabledLaunchpads(h.deps)).toMatchObject({ alreadyCut: 1, cut: [] });
      expect(mode(h)).toBe('disabled');
      expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
    });

    it('cuts the site when the switch cannot be read either', async () => {
      const h = await setup();
      h.flags.paused = new Error('flags unreadable');
      const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
      expect(outcome).toMatchObject({
        state: 'cut',
        reason: 'mode commit skipped: deploys_paused could not be read',
      });
      expectCut(h);
    });
  });

  it('never lets GitHub stop the cut: a failed mode commit is reported and retried', async () => {
    const h = await setup();
    h.github.fail('commitFiles');
    const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(outcome).toMatchObject({
      state: 'cut',
      reason: expect.stringMatching(/^mode commit failed/),
    });
    expectCut(h);
    expect(mode(h)).toBe('live');
    expect(await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID)).toMatchObject({
      state: 'already-cut',
    });
    expect(mode(h)).toBe('disabled');
  });

  it('works when the site build is broken or the repository is gone: nothing is built', async () => {
    const h = await setup();
    h.github.repos.delete(REPO);
    const outcome = await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(outcome).toMatchObject({ state: 'cut', how: 'maintenance' });
    expectCut(h);
  });

  it('does not deploy the maintenance version when the team re-enabled the launchpad meanwhile', async () => {
    const h = await setup();
    const before = h.cf.served(SITE)!.id;
    h.cf.onCall = (op) => {
      if (op === 'uploadMaintenanceVersion') h.store.setStatus(LAUNCHPAD_ID, 'live');
    };
    expect(await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID)).toEqual({ state: 'not-disabled' });
    expect(h.cf.count('deployVersion')).toBe(0);
    expect(h.cf.served(SITE)!.id).toBe(before);
  });

  it('cuts the previews of a launchpad never released, and leaves one with nothing deployed', async () => {
    const h = await setup({ released: false });
    expect(await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID)).toMatchObject({
      state: 'cut',
      how: 'previews',
    });
    expect(h.cf.previewsOf('moonpad')).toEqual([]);
    expect(h.cf.scripts.has(SITE)).toBe(false);
    expect(await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID)).toEqual({
      state: 'nothing-deployed',
    });
  });

  it('leaves the custom domain in place: it serves the maintenance page', async () => {
    const h = await setup({ previews: false });
    h.cf.customDomains = true;
    await h.cf.attachCustomDomain('moonpad');
    h.cf.scripts.get(SITE)!.subdomain = { enabled: false, previewsEnabled: false };
    await cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(h.cf.domains.map((d) => [d.hostname, d.service])).toEqual([
      ['moonpad.clients.test', SITE],
    ]);
    expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({ enabled: false, previewsEnabled: false });
    expectCut(h);
  });

  it('a deployment whose answer is lost is read back; a refused one is retried at the next sweep', async () => {
    const lost = await setup();
    lost.cf.fail('deployVersion', 'after');
    expect(await cutDisabledLaunchpad(lost.deps, LAUNCHPAD_ID)).toMatchObject({ state: 'cut' });
    expectCut(lost);

    const refused = await setup();
    refused.cf.fail('deployVersion', 'before');
    const first = await enforceDisabledLaunchpads(refused.deps);
    expect(first.failed).toEqual([{ slug: 'moonpad', error: expect.any(String) }]);
    expect(refused.alerts.map((a) => [a.level, a.code])).toEqual([
      ['high', 'site_cut_failed:moonpad'],
    ]);
    const second = await enforceDisabledLaunchpads(refused.deps);
    expect(second.cut).toHaveLength(1);
    expectCut(refused);
  });

  it('fails (high alert) while a preview cannot be deleted, then finishes at the next sweep', async () => {
    const h = await setup();
    h.cf.fail('deleteScript');
    const first = await enforceDisabledLaunchpads(h.deps);
    expect(first.failed[0]?.error).toMatch(
      /preview Worker\(s\) of the launchpad could not be deleted/,
    );
    expect(h.alerts.map((a) => a.code)).toEqual(['site_cut_failed:moonpad']);
    // The maintenance version already serves the site.
    expect(h.cf.served(SITE)!.annotations).toEqual(cutAnnotations(LAUNCHPAD_ID));
    await enforceDisabledLaunchpads(h.deps);
    expectCut(h);
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(1);
  });

  it('goes through every disabled launchpad: one failure does not stop the others', async () => {
    const h = await setup({ previews: false });
    h.store.add(launchpadFixture({ id: OTHER_ID, slug: 'otherpad', status: 'disabled' }));
    h.cf.seedVersion('lp-otherpad', jobAnnotations(MODIFY_JOB_ID, 'b'.repeat(40)));
    h.cf.fail('uploadMaintenanceVersion');
    h.deps.pageSize = 1;
    const result = await enforceDisabledLaunchpads(h.deps);
    expect(result.failed.map((f) => f.slug)).toEqual(['moonpad']);
    expect(result.cut.map((c) => c.slug)).toEqual(['otherpad']);
    expect(h.cf.served('lp-otherpad')!.annotations).toEqual(cutAnnotations(OTHER_ID));
    // FOREIGN_PREVIEW belongs to otherpad: deleted with its cut.
    expect(h.cf.scripts.has(FOREIGN_PREVIEW)).toBe(false);
  });

  it('lists the preview Workers of the account once per pass, shared by every cut', async () => {
    const h = await setup();
    h.store.add(launchpadFixture({ id: OTHER_ID, slug: 'otherpad', status: 'disabled' }));
    h.cf.seedVersion('lp-otherpad', jobAnnotations(MODIFY_JOB_ID, 'b'.repeat(40)));
    h.deps.pageSize = 1;
    const result = await enforceDisabledLaunchpads(h.deps);
    expect(result.cut.map((c) => c.slug).sort()).toEqual(['moonpad', 'otherpad']);
    expect(h.cf.count('listScripts')).toBe(1);
    expect(h.cf.count('listPreviewScripts')).toBe(0);
    expectCut(h);
    // Each cut got its own previews from the one listing.
    expect(h.cf.deleted.sort()).toEqual(
      [PREVIEW_A, PREVIEW_B, STUB_PREVIEW, FOREIGN_PREVIEW].sort(),
    );
    // A pass with nothing disabled lists nothing.
    for (const id of [LAUNCHPAD_ID, OTHER_ID]) h.store.setStatus(id, 'live');
    await enforceDisabledLaunchpads(h.deps);
    expect(h.cf.count('listScripts')).toBe(1);
  });

  it('lets each cut list its own previews when the pass listing fails', async () => {
    const h = await setup();
    h.cf.fail('listScripts');
    const result = await enforceDisabledLaunchpads(h.deps);
    expect(result).toMatchObject({ cut: [{ slug: 'moonpad', how: 'maintenance' }], failed: [] });
    expectCut(h);
    expect(h.cf.count('listPreviewScripts')).toBeGreaterThan(0);
  });

  it('stops before the next side effect when aborted', async () => {
    const h = await setup();
    const controller = new AbortController();
    h.cf.onCall = (op) => {
      if (op === 'uploadMaintenanceVersion') controller.abort('shutdown');
    };
    await expect(cutDisabledLaunchpad(h.deps, LAUNCHPAD_ID, controller.signal)).rejects.toThrow(
      /aborted/,
    );
    expect(h.cf.count('deployVersion')).toBe(0);
    expect(h.cf.count('deleteScript')).toBe(0);
  });
});

describe('cloudflare: --reenable after a cut', () => {
  async function cutThenReenableSetup() {
    const h = await setup();
    await enforceDisabledLaunchpads(h.deps);
    expectCut(h);
    const runner = new FakeRunner(root);
    const slots = new BuildSlots(1);
    const deps: ReenableDeps = {
      store: h.store,
      github: h.github,
      cloudflare: {
        client: h.cf,
        workersSubdomain: h.cf.workersSubdomain,
        customDomains: false,
        packageSite,
        repoSource: h.github,
        runner,
        slots,
      },
      projectEnv: TEST_PROJECT_ENV,
      rpcRelayTokenSecret: TEST_RELAY_SECRET,
      logger: silentLogger(),
      isPaused: async () => {
        if (h.flags.paused instanceof Error) throw h.flags.paused;
        return h.flags.paused;
      },
    };
    return { ...h, runner, slots, reenable: deps };
  }

  it('brings the site back once the team set the status to live: mode commit, build, deployment', async () => {
    const h = await cutThenReenableSetup();
    h.store.setStatus(LAUNCHPAD_ID, 'live');
    const result = await reenableLaunchpad(h.reenable, 'moonpad');
    expect(result).toMatchObject({ slug: 'moonpad', mode: 'live', committed: true });
    expect(mode(h)).toBe('live');
    const main = h.github.repos.get(REPO)!.branches.get('main')!;
    expect(h.github.commits.get(main)!.message).toBe('Re-enable the site (FORGE team)');
    const served = h.cf.served(SITE)!;
    expect(served.annotations).toEqual(modeAnnotations('live', main));
    expect(served.bindings.find((b) => b.name === 'FORGE_RPC_RELAY_TOKEN')?.type).toBe(
      'secret_text',
    );
    expect(served.assets).not.toBeNull();
    // Native preview URLs stay off: the old versions (the cut, the designs before) never serve.
    expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({ enabled: true, previewsEnabled: false });
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    expect(h.slots.inUse).toBe(0);
    // A live launchpad is not swept again.
    expect(await enforceDisabledLaunchpads(h.deps)).toMatchObject({ cut: [], alreadyCut: 0 });
  });

  it('is idempotent: run again, it builds nothing', async () => {
    const h = await cutThenReenableSetup();
    h.store.setStatus(LAUNCHPAD_ID, 'live');
    const first = await reenableLaunchpad(h.reenable, 'moonpad');
    const second = await reenableLaunchpad(h.reenable, 'moonpad');
    expect(second).toMatchObject({ committed: false, deploymentId: first.deploymentId });
    expect(h.runner.stepsRun().filter((s) => s === 'package-worker')).toHaveLength(1);
  });

  it('is refused while the launchpad is still disabled, or not live, or unknown', async () => {
    const h = await cutThenReenableSetup();
    await expect(reenableLaunchpad(h.reenable, 'moonpad')).rejects.toThrow(/still disabled/);
    h.store.setStatus(LAUNCHPAD_ID, 'sleeping');
    await expect(reenableLaunchpad(h.reenable, 'moonpad')).rejects.toThrow(/only a live launchpad/);
    await expect(reenableLaunchpad(h.reenable, 'ghostpad')).rejects.toThrow(/no launchpad/);
    expect(mode(h)).toBe('disabled');
    expect(h.runner.runs).toEqual([]);
    expectCut(h);
  });

  it('is refused while deploys are paused: no commit, no deployment', async () => {
    const h = await cutThenReenableSetup();
    h.store.setStatus(LAUNCHPAD_ID, 'live');
    h.flags.paused = true;
    await expect(reenableLaunchpad(h.reenable, 'moonpad')).rejects.toBeInstanceOf(
      DeploysPausedError,
    );
    expect(mode(h)).toBe('disabled');
    expect(h.runner.runs).toEqual([]);
    expectCut(h);
  });

  it('a site cut by FORGE is never brought back by a wake-up, only by the re-enable', async () => {
    const h = await cutThenReenableSetup();
    h.store.setStatus(LAUNCHPAD_ID, 'live');
    await expect(setLaunchpadMode(h.reenable, LAUNCHPAD_ID, 'live')).rejects.toThrow(
      /disabled by FORGE/,
    );
    await expect(
      setLaunchpadMode(h.reenable, LAUNCHPAD_ID, 'sleeping', undefined, { reenable: true }),
    ).rejects.toThrow(/re-enable/);
    expectCut(h);
  });
});
