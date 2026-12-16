/// <reference types="node" />
import type { SiteMode } from '@forge/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuildSlots } from './build-slots.js';
import { jobAnnotations, modeAnnotations } from './cloudflare/names.js';
import type { SiteCloudflare } from './pipeline/cloudflare-mode.js';
import { SiteUpgradeRequiredError } from './pipeline/cloudflare-packaging.js';
import { StepAbortedError } from './pipeline/context.js';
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
  silentLogger,
  specFixture,
  templateFiles,
} from './pipeline/test-fakes.js';
import { TEST_PROJECT_ENV, TEST_RELAY_SECRET } from './pipeline/test-harness.js';
import { packageSite, type PackageSiteOptions } from './sandbox/index.js';
import type { SandboxRunner } from './sandbox/index.js';
import {
  DeploysPausedError,
  runSleepCycle,
  setLaunchpadMode,
  sleepLaunchpad,
  wakeLaunchpad,
  type SleepDeps,
} from './sleep.js';

/*
 * Sleep and wake-up with Cloudflare hosting (CF-10): the mode commit, the packaging of that
 * commit in a fresh folder holding a build slot, the version annotated `forge1:mode-<mode>:<sha>`
 * on lp-<slug> with the live site's bindings, the deployment, the status; `deploys_paused` read
 * again before the commit, the version and the deployment.
 */

vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.UTC(2026, 5, 1);
const DAY = 86_400_000;
const REPO = 'lp-moonpad';
const SITE = 'lp-moonpad';
const SITE_HOST = 'lp-moonpad.forgesites.workers.dev';
const OTHER_ID = '22222222-2222-4333-8444-555555555555';

let root: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ root, cleanup } = await makeJobsRoot());
});
afterEach(async () => {
  await cleanup();
});

function siteConfig(mode: SiteMode, slug = 'moonpad', name = 'MoonPad'): string {
  const spec = { ...specFixture(), slug, name };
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
  runner: FakeRunner;
  slots: BuildSlots;
  site: SiteCloudflare;
  deps: SleepDeps;
  alerts: string[];
  pause: () => void;
  /** Packagings in flight at most at the same time (all launchpads). */
  packaging: { inFlight: number; most: number; count: number };
}

/** Seeds a released launchpad: its repo, and lp-<slug> serving the head commit. */
function seedLaunchpad(
  h: Pick<Setup, 'github' | 'cf' | 'store'>,
  opts: { id?: string; slug?: string; mode?: SiteMode; lastTradeDaysAgo?: number | null } = {},
): void {
  const slug = opts.slug ?? 'moonpad';
  const mode = opts.mode ?? 'live';
  const files = templateFiles();
  files.set('forge.config.json', {
    content: Buffer.from(siteConfig(mode, slug, slug === 'moonpad' ? 'MoonPad' : `Pad ${slug}`)),
    executable: false,
  });
  h.github.seedRepo(slug, files);
  const head = h.github.repos.get(`lp-${slug}`)!.branches.get('main')!;
  h.cf.seedVersion(
    `lp-${slug}`,
    mode === 'sleeping' ? modeAnnotations('sleeping', head) : jobAnnotations(CREATE_JOB_ID, head),
  );
  const days = opts.lastTradeDaysAgo === undefined ? 40 : opts.lastTradeDaysAgo;
  h.store.add(
    launchpadFixture({
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      slug,
      spec: { ...specFixture(), slug, name: slug === 'moonpad' ? 'MoonPad' : `Pad ${slug}` },
      status: mode === 'sleeping' ? 'sleeping' : 'live',
      github_repo: `lp-${slug}`,
      last_trade_at: days === null ? null : new Date(NOW - days * DAY).toISOString(),
      created_at: new Date(NOW - 90 * DAY).toISOString(),
    }),
  );
}

async function setup(
  opts: { mode?: SiteMode; lastTradeDaysAgo?: number | null; slots?: number } = {},
): Promise<Setup> {
  const github = new FakeGithub();
  const cf = new FakeCloudflare();
  const store = new FakeStore();
  const runner = new FakeRunner(root);
  seedLaunchpad({ github, cf, store }, opts);
  await store.updateLaunchpad(LAUNCHPAD_ID, { site_host: SITE_HOST });
  store.calls.length = 0;
  const slots = new BuildSlots(opts.slots ?? 1);
  const packaging = { inFlight: 0, most: 0, count: 0 };
  const site: SiteCloudflare = {
    client: cf,
    workersSubdomain: cf.workersSubdomain,
    get customDomains() {
      return cf.customDomains;
    },
    packageSite: async (r: SandboxRunner, workdir: string, o: PackageSiteOptions) => {
      packaging.inFlight += 1;
      packaging.count += 1;
      packaging.most = Math.max(packaging.most, packaging.inFlight);
      try {
        return await packageSite(r, workdir, o);
      } finally {
        packaging.inFlight -= 1;
      }
    },
    repoSource: github,
    runner,
    slots,
  };
  const alerts: string[] = [];
  let paused = false;
  const deps: SleepDeps = {
    store,
    github,
    cloudflare: site,
    projectEnv: TEST_PROJECT_ENV,
    rpcRelayTokenSecret: TEST_RELAY_SECRET,
    logger: silentLogger(),
    isPaused: async () => paused,
    alerter: {
      alert: async (_level, code) => {
        alerts.push(code);
      },
    },
    now: () => NOW,
    slotYieldMs: 0,
  };
  return {
    github,
    cf,
    store,
    runner,
    slots,
    site,
    deps,
    alerts,
    pause: () => (paused = true),
    packaging,
  };
}

const head = (h: Pick<Setup, 'github'>, repo = REPO) =>
  h.github.repos.get(repo)!.branches.get('main')!;
const mode = (h: Pick<Setup, 'github'>, repo = REPO): string =>
  JSON.parse(h.github.text(repo, 'main', 'forge.config.json')!).mode;
const packaged = (h: Setup) => h.runner.stepsRun().filter((s) => s === 'package-worker').length;

describe('cloudflare: sleep mode', () => {
  it('puts a dormant launchpad to sleep: mode commit, packaging, annotated version, deployment, status', async () => {
    const h = await setup();
    const result = await runSleepCycle(h.deps);
    expect(result).toMatchObject({ paused: false, slept: ['moonpad'], woken: [], failed: [] });
    expect(mode(h)).toBe('sleeping');
    // The commit of the mode change was packaged (fresh folder) and deployed on lp-<slug>.
    expect(h.runner.stepsRun()).toEqual(['install', 'package-worker', 'package-pages']);
    const served = h.cf.served(SITE)!;
    expect(served.annotations).toEqual(modeAnnotations('sleeping', head(h)));
    // The same bindings as the live site: the claim widget goes through the relay (D29).
    const binding = (name: string) => served.bindings.find((b) => b.name === name);
    expect(binding('POOL_CONFIG_KEY')?.text).toBe(`${LAUNCHPAD_CONFIG},${LAUNCHPAD_COIN_CONFIG}`);
    expect(binding('FORGE_RPC_RELAY_TOKEN')).toMatchObject({ type: 'secret_text' });
    expect(binding('FORGE_RPC_RELAY_TOKEN')?.text).toMatch(/^v1\.moonpad\.[0-9a-f]{64}$/);
    expect(binding('NEXT_PUBLIC_FORGE_RPC_RELAY_URL')?.text).toBe(
      TEST_PROJECT_ENV.NEXT_PUBLIC_FORGE_RPC_RELAY_URL,
    );
    expect(binding('ASSETS')).toBeDefined();
    expect(binding('FORGE_SITE_PREVIEW')).toBeUndefined();
    // The relay token never reaches the build environment.
    for (const seen of h.runner.packageEnvFiles) expect(seen.content ?? '').not.toContain('v1.');
    // Production headers (no noindex), workers.dev on, native preview URLs off.
    expect(served.assets?.headers).not.toContain('X-Robots-Tag');
    expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({ enabled: true, previewsEnabled: false });
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('sleeping');
    // Same Worker, same host.
    expect(h.store.siteHost(LAUNCHPAD_ID)).toBe(SITE_HOST);
    expect(h.slots.inUse).toBe(0);
  });

  it('keeps workers.dev off when custom domains serve the site', async () => {
    const h = await setup();
    h.cf.customDomains = true;
    h.cf.scripts.get(SITE)!.subdomain = { enabled: false, previewsEnabled: false };
    await sleepLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({ enabled: false, previewsEnabled: false });
    expect(h.cf.count('attachCustomDomain')).toBe(0);
  });

  it('leaves recently traded launchpads and launchpads with a job alone', async () => {
    const recent = await setup({ lastTradeDaysAgo: 3 });
    expect((await runSleepCycle(recent.deps)).slept).toEqual([]);
    expect(recent.runner.runs).toEqual([]);
    for (const job of [
      { status: 'building', updatedAt: new Date(NOW - 60 * DAY).toISOString() },
      {
        status: 'failed',
        failedStage: 'deploy',
        updatedAt: new Date(NOW - 300 * DAY).toISOString(),
      },
    ]) {
      const h = await setup();
      h.store.jobs.push({ launchpadId: LAUNCHPAD_ID, ...job });
      expect(await runSleepCycle(h.deps)).toMatchObject({ slept: [], skipped: ['moonpad'] });
      expect(h.runner.runs).toEqual([]);
      expect(h.cf.count('uploadVersion')).toBe(0);
      expect(mode(h)).toBe('live');
    }
  });

  it('wakes a sleeping launchpad that traded again', async () => {
    const h = await setup({ mode: 'sleeping', lastTradeDaysAgo: 1 });
    const result = await runSleepCycle(h.deps);
    expect(result.woken).toEqual(['moonpad']);
    expect(mode(h)).toBe('live');
    expect(h.cf.served(SITE)!.annotations).toEqual(modeAnnotations('live', head(h)));
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
  });

  it('wakes on request and is idempotent: the second call builds nothing', async () => {
    const h = await setup({ mode: 'sleeping', lastTradeDaysAgo: 60 });
    const first = await wakeLaunchpad(h.deps, LAUNCHPAD_ID);
    const second = await wakeLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(first.committed).toBe(true);
    expect(second.committed).toBe(false);
    expect(second.deploymentId).toBe(first.deploymentId);
    expect(h.github.count('commitFiles')).toBe(1);
    expect(packaged(h)).toBe(1);
    expect(h.cf.count('uploadVersion')).toBe(1);
    expect(h.cf.count('deployVersion')).toBe(1);
  });

  it('refuses, before any commit, a launchpad whose site was never released on Cloudflare', async () => {
    const h = await setup();
    h.cf.scripts.delete(SITE);
    await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toThrow(
      /never released on Cloudflare/,
    );
    expect(h.github.count('commitFiles')).toBe(0);
    expect(h.runner.runs).toEqual([]);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
  });

  it('refuses, before any commit, a repository from before the Cloudflare packaging', async () => {
    const h = await setup();
    const old = new Map(
      [...h.github.commits.get(head(h))!.files].filter(
        ([path]) => !path.startsWith('src/forge/worker/'),
      ),
    );
    h.github.forceBranch(REPO, 'main', old, 'Old template');
    const before = head(h);
    const err = await sleepLaunchpad(h.deps, LAUNCHPAD_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SiteUpgradeRequiredError);
    expect(head(h)).toBe(before);
    expect(mode(h)).toBe('live');
    expect(packaged(h)).toBe(0);
    expect(h.cf.count('uploadVersion')).toBe(0);
  });

  it('never touches a disabled launchpad or a disabled site', async () => {
    const a = await setup();
    a.store.setStatus(LAUNCHPAD_ID, 'disabled');
    await expect(sleepLaunchpad(a.deps, LAUNCHPAD_ID)).rejects.toThrow(/disabled/);
    expect((await runSleepCycle(a.deps)).slept).toEqual([]);
    const b = await setup({ mode: 'disabled' });
    await expect(sleepLaunchpad(b.deps, LAUNCHPAD_ID)).rejects.toThrow(/disabled/);
    for (const h of [a, b]) {
      expect(h.github.count('commitFiles')).toBe(0);
      expect(h.runner.runs).toEqual([]);
      expect(h.cf.count('uploadVersion')).toBe(0);
    }
  });

  it('does not deploy when the launchpad is disabled while the site packages', async () => {
    const h = await setup();
    const before = h.cf.served(SITE)!.id;
    h.runner.duringPackage = (step) => {
      if (step === 'pages') h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    };
    await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toThrow(/disabled/);
    expect(h.cf.count('deployVersion')).toBe(0);
    expect(h.cf.served(SITE)!.id).toBe(before);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('disabled');
  });

  it('never overwrites a disabled status set right before the status write', async () => {
    const h = await setup();
    h.store.beforeWrite = () => h.store.setStatus(LAUNCHPAD_ID, 'disabled');
    await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toThrow(/status changed/);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('disabled');
    // The sleeping build it had just deployed is replaced by the cut at once.
    expect(h.cf.served(SITE)!.annotations['workers/tag']).toBe('forge-cut');
  });

  it('cuts the site at once when the launchpad is disabled while the mode build goes out', async () => {
    const h = await setup();
    let disabled = false;
    h.cf.onCall = (op) => {
      if (op === 'deployVersion' && !disabled) {
        disabled = true;
        h.store.setStatus(LAUNCHPAD_ID, 'disabled');
      }
    };
    await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toThrow(
      /disabled by FORGE during the mode change: the site was cut/,
    );
    const served = h.cf.served(SITE)!;
    expect(served.annotations['workers/tag']).toBe('forge-cut');
    expect(served.annotations['workers/message']).toBe(`forge1:cut:${LAUNCHPAD_ID}`);
    expect(served.bindings).toEqual([]);
    expect(h.store.get(LAUNCHPAD_ID).status).toBe('disabled');
    expect(h.alerts).toContain('site_cut:moonpad');
    // The mode commit of the cut follows (deploys_paused is not set).
    expect(mode(h)).toBe('disabled');
  });

  it('keeps the mode build when the launchpad is still allowed after the deployment', async () => {
    const h = await setup();
    await sleepLaunchpad(h.deps, LAUNCHPAD_ID);
    expect(h.cf.count('uploadMaintenanceVersion')).toBe(0);
    expect(h.cf.served(SITE)!.annotations['workers/message']).toMatch(/^forge1:mode-sleeping:/);
  });

  describe('deploys_paused is read again before the commit, the version and the deployment', () => {
    const cases: Array<{
      at: string;
      arm: (h: Setup) => void;
      commit: boolean;
      packaged: number;
      version: boolean;
    }> = [
      {
        at: 'before the commit',
        arm: (h) => (h.github.onCall = (op) => op === 'getBranchHead' && h.pause()),
        commit: false,
        packaged: 0,
        version: false,
      },
      {
        at: 'before the version (paused while packaging)',
        arm: (h) => (h.runner.duringPackage = (step) => void (step === 'pages' && h.pause())),
        commit: true,
        packaged: 1,
        version: false,
      },
      {
        at: 'before the deployment (paused while the version uploads)',
        arm: (h) => (h.cf.onCall = (op) => op === 'uploadVersion' && h.pause()),
        commit: true,
        packaged: 1,
        version: true,
      },
    ];
    for (const c of cases) {
      it(`stops ${c.at}`, async () => {
        const h = await setup();
        const before = h.cf.served(SITE)!.id;
        c.arm(h);
        await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toBeInstanceOf(
          DeploysPausedError,
        );
        expect(h.github.count('commitFiles')).toBe(c.commit ? 1 : 0);
        expect(packaged(h)).toBe(c.packaged);
        expect(h.cf.count('uploadVersion')).toBe(c.version ? 1 : 0);
        expect(h.cf.count('deployVersion')).toBe(0);
        expect(h.cf.served(SITE)!.id).toBe(before);
        expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
      });
    }

    it('stops the cycle as soon as the switch is set', async () => {
      const h = await setup();
      seedLaunchpad(h, { id: OTHER_ID, slug: 'secondpad' });
      h.cf.onCall = (op) => {
        if (op === 'deployVersion') h.pause();
      };
      const result = await runSleepCycle(h.deps);
      expect(result).toMatchObject({ paused: true, slept: ['moonpad'], failed: [] });
      expect(h.store.get(OTHER_ID).status).toBe('live');
      expect(mode(h, 'lp-secondpad')).toBe('live');
      expect(packaged(h)).toBe(1);
    });

    it('fails closed when the switch cannot be read', async () => {
      const h = await setup();
      let reads = 0;
      h.deps.isPaused = async () => {
        reads += 1;
        if (reads > 2) throw new Error('flags unreadable');
        return false;
      };
      await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toBeInstanceOf(DeploysPausedError);
      expect(h.cf.count('deployVersion')).toBe(0);
    });
  });

  describe('re-run after a crash at each step', () => {
    const ops: Array<['github' | 'cf' | 'store', string]> = [
      ['github', 'commitFiles'],
      ['cf', 'uploadAssets'],
      ['cf', 'uploadVersion'],
      ['cf', 'deployVersion'],
      ['cf', 'setSubdomain'],
      ['store', 'updateLaunchpad'],
    ];
    for (const [fake, op] of ops) {
      for (const when of ['before', 'after'] as const) {
        it(`${fake}.${op} (${when})`, async () => {
          const h = await setup();
          h[fake].fail(op, when);
          // A crash past the deployment's own read-back may not even fail the first run.
          await sleepLaunchpad(h.deps, LAUNCHPAD_ID).catch(() => undefined);
          await sleepLaunchpad(h.deps, LAUNCHPAD_ID);
          expect(mode(h)).toBe('sleeping');
          const modeCommits = [...h.github.commits.values()].filter(
            (c) => c.message === 'Put the site to sleep',
          );
          expect(modeCommits).toHaveLength(1);
          expect(h.cf.served(SITE)!.annotations).toEqual(modeAnnotations('sleeping', head(h)));
          expect(h.cf.scripts.get(SITE)!.subdomain).toEqual({
            enabled: true,
            previewsEnabled: false,
          });
          expect(h.store.get(LAUNCHPAD_ID).status).toBe('sleeping');
          expect(h.slots.inUse).toBe(0);
          // Once deployed, a re-run never builds or deploys again.
          if (
            ['deployVersion', 'setSubdomain', 'updateLaunchpad'].includes(op) &&
            when === 'after'
          ) {
            expect(packaged(h)).toBe(1);
            expect(h.cf.count('deployVersion')).toBe(1);
          }
        });
      }
    }
  });

  describe('build slots shared with the job worker', () => {
    it('waits for a slot held by a job before packaging, then goes on', async () => {
      const h = await setup();
      const job = h.slots.tryAcquire()!;
      const sleeping = sleepLaunchpad(h.deps, LAUNCHPAD_ID);
      for (let i = 0; i < 50 && h.slots.waiting === 0; i++)
        await new Promise((r) => setTimeout(r, 5));
      expect(h.slots.waiting).toBe(1);
      // The mode commit is made; nothing runs in the sandbox until the job gives the slot back.
      expect(h.github.count('commitFiles')).toBe(1);
      expect(h.runner.runs).toEqual([]);
      job.release();
      await sleeping;
      expect(packaged(h)).toBe(1);
      expect(h.store.get(LAUNCHPAD_ID).status).toBe('sleeping');
      expect(h.slots.inUse).toBe(0);
    });

    it('never runs more packagings at once than the slots', async () => {
      const h = await setup({ slots: 1 });
      seedLaunchpad(h, { id: OTHER_ID, slug: 'secondpad' });
      await Promise.all([sleepLaunchpad(h.deps, LAUNCHPAD_ID), sleepLaunchpad(h.deps, OTHER_ID)]);
      expect(h.packaging.count).toBe(2);
      expect(h.packaging.most).toBe(1);
      const two = await setup({ slots: 2 });
      seedLaunchpad(two, { id: OTHER_ID, slug: 'secondpad' });
      await Promise.all([
        sleepLaunchpad(two.deps, LAUNCHPAD_ID),
        sleepLaunchpad(two.deps, OTHER_ID),
      ]);
      expect(two.packaging.most).toBeLessThanOrEqual(2);
      expect(two.store.get(OTHER_ID).status).toBe('sleeping');
    });

    it('gives the slot back when the packaging fails', async () => {
      const h = await setup();
      h.runner.packagePagesExitCode = 1;
      await expect(sleepLaunchpad(h.deps, LAUNCHPAD_ID)).rejects.toThrow();
      expect(h.slots.inUse).toBe(0);
      expect(h.cf.count('uploadVersion')).toBe(0);
      expect(h.store.get(LAUNCHPAD_ID).status).toBe('live');
    });

    it('stops waiting for a slot when aborted (shutdown)', async () => {
      const h = await setup();
      const job = h.slots.tryAcquire()!;
      const controller = new AbortController();
      const sleeping = setLaunchpadMode(h.deps, LAUNCHPAD_ID, 'sleeping', controller.signal);
      for (let i = 0; i < 50 && h.slots.waiting === 0; i++)
        await new Promise((r) => setTimeout(r, 5));
      controller.abort('shutdown');
      await expect(sleeping).rejects.toBeInstanceOf(StepAbortedError);
      expect(h.runner.runs).toEqual([]);
      expect(h.slots.waiting).toBe(0);
      job.release();
      expect(h.slots.inUse).toBe(0);
    });
  });

  it('reports a failure, alerts and carries on with the next launchpad', async () => {
    const h = await setup();
    // A second dormant launchpad never released on Cloudflare.
    seedLaunchpad(h, { id: OTHER_ID, slug: 'ghostpad' });
    h.cf.scripts.delete('lp-ghostpad');
    const result = await runSleepCycle(h.deps);
    expect(result.slept).toEqual(['moonpad']);
    expect(result.failed).toEqual([
      { slug: 'ghostpad', error: expect.stringMatching(/never released on Cloudflare/) },
    ]);
    expect(h.alerts).toEqual(['sleep_failed:ghostpad']);
  });

  it('stops before the next side effect when aborted', async () => {
    const h = await setup();
    const controller = new AbortController();
    h.github.onCall = (op) => {
      if (op === 'commitFiles') controller.abort('shutdown');
    };
    await expect(
      setLaunchpadMode(h.deps, LAUNCHPAD_ID, 'sleeping', controller.signal),
    ).rejects.toThrow(/aborted/);
    expect(h.runner.runs).toEqual([]);
    expect(h.cf.count('uploadVersion')).toBe(0);
    expect(h.cf.count('deployVersion')).toBe(0);
  });
});
