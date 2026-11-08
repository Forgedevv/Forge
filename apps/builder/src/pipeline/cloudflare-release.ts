import type { JobRow } from '@forge/shared';
import { isPreviewHostFor, jobAnnotations, siteScript } from '../cloudflare/names.js';
import { cutIfDisabledAfterDeploy, type CutDeps } from '../disable.js';
import type { JobContext, JobOutcome } from '../worker.js';
import { assertCloudflarePackagingOf } from './cloudflare-packaging.js';
import {
  activeVersionOf,
  deployVersionOnce,
  packageCommit,
  probeAssetPath,
  probeExpectation,
  publicVariables,
  siteVariables,
  uploadSiteVersion,
} from './cloudflare-site.js';
import {
  assertDeploysAllowed,
  cloudflareOf,
  guard,
  jobFields,
  loadLaunchpad,
  safeAlert,
  say,
  type LaunchpadContext,
  type PipelineDeps,
} from './context.js';
import { PipelineError } from './errors.js';
import { STEP_EVENTS } from './messages.js';
import { cloudflareSiteHost } from './site-host.js';
import { LaunchpadStatusChangedError, StoreError } from './store.js';

/*
 * Release of a client site on Cloudflare (SPEC-CLOUDFLARE sections 2.3, 2.5, 2.6 and 4, ticket
 * CF-09), after the checks of deploy.ts (configuration, release scan, approved commit, merge,
 * mode commit) settled the release commit:
 *
 *   release commit read back from GitHub -> packaged in a fresh folder (sandbox/package.ts)
 *   -> lp-<slug> (FORGE stub when absent) -> assets -> version annotated forge1:<jobId>:<sha>
 *   -> the launchpad read again (never disabled) and deploys_paused read again
 *   -> deployment at 100 % (never replayed blindly) -> read back: it serves this version
 *   -> workers.dev on (devnet), or the custom domain attached and read back, workers.dev off
 *   -> site_host = the host decided in advance from the slug, written at once (no listing, no
 *      wait: nothing is read from a list that fills in later)
 *   -> launchpad live -> the launchpad's preview Workers deleted -> HTTPS probe (alert only)
 *
 * Re-run after a crash: when production already serves this job's version
 * (`forge1:<jobId>:<sha>`, an annotation only the builder's token can write), the release
 * already passed every check: only the end (domain, site host, status, previews) runs again.
 *
 * Race with the cut: the launchpad is read again right after the deployment (and when the `live`
 * status write finds it changed). Disabled meanwhile, the site is cut at once
 * (disable.ts `cutIfDisabledAfterDeploy`: the FORGE maintenance version is deployed again) and the
 * step fails, instead of serving the release until the next disabled sweep.
 */

/** The deps of the cut, from the pipeline's (the job's logger). */
function cutDepsOf(deps: PipelineDeps, jobCtx: JobContext): CutDeps {
  const cf = cloudflareOf(deps);
  return {
    store: deps.store,
    github: deps.github,
    cloudflare: { client: cf.client },
    projectEnv: deps.config.projectEnv,
    rpcRelayTokenSecret: deps.config.rpcRelayTokenSecret,
    logger: jobCtx.logger,
    ...(deps.isPaused !== undefined ? { isPaused: deps.isPaused } : {}),
    ...(deps.alerter !== undefined ? { alerter: deps.alerter } : {}),
  };
}

/** Throws (after the cut) when the launchpad was disabled while its release went out. */
async function stopIfDisabledMeanwhile(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
): Promise<void> {
  if (await cutIfDisabledAfterDeploy(cutDepsOf(deps, jobCtx), job.launchpad_id, 'release')) {
    throw new PipelineError(
      'the launchpad was disabled by FORGE during the release: the site was cut again',
    );
  }
}

/** URL of a preview the build step stored (`https://<host>`). */
const PREVIEW_URL_RE = /^https:\/\/[a-z0-9.-]+\/?$/;

/**
 * The commit the client approved: `jobs.preview_url` must be exactly the host of a preview Worker
 * of this launchpad, and the version that Worker serves must carry this job's annotation. Fails
 * closed on anything else (another job's preview, a deleted one, an unannotated one).
 */
export async function approvedCloudflarePreview(
  deps: PipelineDeps,
  job: JobRow,
  slug: string,
): Promise<string> {
  const cf = cloudflareOf(deps);
  const url = job.preview_url;
  if (url === null || !PREVIEW_URL_RE.test(url)) {
    throw new PipelineError('the job has no preview deployment: nothing was approved');
  }
  const host = new URL(url).hostname;
  if (!isPreviewHostFor(host, slug, cf.workersSubdomain)) {
    throw new PipelineError('the approved preview is not a preview Worker of this launchpad');
  }
  const script = host.slice(0, host.indexOf('.'));
  const active = await activeVersionOf(cf.client, script);
  if (active === null) {
    throw new PipelineError('the approved preview Worker no longer serves anything');
  }
  const parsed = active.parsed;
  if (parsed?.kind !== 'job') {
    throw new PipelineError('the approved preview does not serve a version built by FORGE');
  }
  if (parsed.jobId !== job.id) {
    throw new PipelineError('the approved preview belongs to another job');
  }
  return parsed.sha;
}

/**
 * The commit this job already released, when production serves this job's own version (a re-run
 * after a crash past the deployment), else null.
 */
export async function releasedByJob(
  deps: PipelineDeps,
  job: JobRow,
  slug: string,
): Promise<string | null> {
  const active = await activeVersionOf(cloudflareOf(deps).client, siteScript(slug));
  const parsed = active?.parsed;
  return parsed?.kind === 'job' && parsed.jobId === job.id ? parsed.sha : null;
}

export interface CloudflareReleaseInput {
  /** `lp-<slug>`, the repository. */
  repo: string;
  /** The commit to publish (default branch head after the merge and the mode commit). */
  releaseSha: string;
  /** `POOL_CONFIG_KEY` of the launchpad. */
  poolKeys: string | undefined;
}

/** Packages, uploads and deploys the release commit on `lp-<slug>`, then ends the release. */
export async function releaseOnCloudflare(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
  lp: LaunchpadContext,
  input: CloudflareReleaseInput,
): Promise<JobOutcome> {
  const cf = cloudflareOf(deps);
  const { client } = cf;
  const { signal } = jobCtx;
  const slug = lp.spec.slug;
  const script = siteScript(slug);
  const annotations = jobAnnotations(job.id, input.releaseSha);
  const vars = siteVariables(deps, slug, input.poolKeys);
  // Decided now, before anything changes: only the host the slug gives is ever recorded.
  cloudflareSiteHost(slug, {
    workersSubdomain: cf.workersSubdomain,
    clientsDomain: deps.config.clientsDomain,
    customDomains: cf.customDomains,
  });

  // 1. Exactly the release commit, read back from GitHub, packaged in a fresh folder.
  const snapshot = await deps.repoSource.snapshot(input.repo, input.releaseSha);
  if (snapshot.commitSha !== input.releaseSha) {
    throw new PipelineError('the release commit read back is not the one released');
  }
  assertCloudflarePackagingOf(snapshot.files);
  const site = await packageCommit(deps, job, jobCtx, snapshot.files, vars);

  // 2. Production Worker, assets and version: nothing public changes yet.
  guard(signal);
  await client.ensureScript(script);
  const version = await uploadSiteVersion(client, signal, script, site, vars, annotations, false);

  // 3. The packaging took minutes: read the launchpad (refused when disabled) and the kill switch
  // again right before production changes.
  const current = await loadLaunchpad(deps, job);
  await assertDeploysAllowed(deps);
  guard(signal);
  const deployed = await deployVersionOnce(
    client,
    script,
    version.id,
    annotations['workers/message'],
  );
  // Disabled while the version went out (after the read above): cut at once.
  await stopIfDisabledMeanwhile(deps, job, jobCtx);
  const active = await activeVersionOf(client, script);
  if (active?.versionId !== version.id) {
    throw new PipelineError('production does not serve the released version');
  }
  jobCtx.logger.info(
    jobFields(job, {
      script,
      version: version.id,
      sha: input.releaseSha,
      workerSha256: site.workerSha256,
      assets: site.assets.length,
      readBack: deployed.readBack,
    }),
    'production version deployed',
  );
  return finishCloudflareRelease(deps, job, jobCtx, current, {
    sha: input.releaseSha,
    assetPath: probeAssetPath(site.assets),
  });
}

/**
 * The end of a release, once production serves the job's version: the domain, the site host, the
 * status, the previews, the probe. Every call is idempotent (a re-run after a crash runs it again).
 */
export async function finishCloudflareRelease(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
  lp: LaunchpadContext,
  released: { sha: string; assetPath: string | null },
): Promise<JobOutcome> {
  const cf = cloudflareOf(deps);
  const { client } = cf;
  const { signal } = jobCtx;
  const slug = lp.spec.slug;
  const script = siteScript(slug);
  const siteHost = cloudflareSiteHost(slug, {
    workersSubdomain: cf.workersSubdomain,
    clientsDomain: deps.config.clientsDomain,
    customDomains: cf.customDomains,
  });

  await say(jobCtx, STEP_EVENTS.connectDomain);
  if (cf.customDomains) {
    guard(signal);
    await client.attachCustomDomain(slug);
    // Read back: the hostname must route to this launchpad's production Worker, in our zone.
    const found = await client.listCustomDomains({ hostname: siteHost });
    if (found.length !== 1 || found[0]!.service !== script) {
      await safeAlert(
        deps,
        'high',
        `custom_domain_mismatch:${slug}`,
        'The custom domain of a released site does not route to its production Worker: site host not recorded',
        {
          jobId: job.id,
          launchpad: slug,
          hostname: siteHost,
          services: found.map((d) => d.service).join(', ') || 'none',
        },
      );
      throw new PipelineError(
        'the custom domain does not route to the production Worker of the launchpad',
      );
    }
    // One host per site: workers.dev off once the custom domain serves it.
    guard(signal);
    await client.setSubdomain(script, { enabled: false });
  } else {
    guard(signal);
    await client.setSubdomain(script, { enabled: true });
  }

  // The site host, written right away: derived from the slug, never read from a list.
  guard(signal);
  try {
    await deps.store.updateLaunchpad(lp.launchpad.id, { site_host: siteHost });
  } catch (err) {
    if (err instanceof StoreError && err.status === 409) {
      await safeAlert(
        deps,
        'high',
        `site_host_conflict:${slug}`,
        'The released site host is already recorded for another launchpad: not recorded for this one',
        { jobId: job.id, launchpad: slug, siteHost, sha: released.sha },
      );
    }
    throw err;
  }
  if (lp.launchpad.status !== 'live') {
    guard(signal);
    // Conditional: never applies to a launchpad disabled in the meantime (fails the step, after
    // the cut of the site that now serves the release).
    try {
      await deps.store.updateLaunchpad(lp.launchpad.id, { status: 'live' });
    } catch (err) {
      if (err instanceof LaunchpadStatusChangedError)
        await stopIfDisabledMeanwhile(deps, job, jobCtx);
      throw err;
    }
  }

  // The launchpad's previews stop answering now that the site is live.
  await deletePreviews(deps, job, jobCtx, slug);

  // Non-blocking proof that the site answers with FORGE's headers.
  const probed = await cf.probe(
    probeExpectation(
      `https://${siteHost}`,
      publicVariables(siteVariables(deps, slug, undefined)),
      false,
      released.assetPath,
    ),
  );
  if (!probed.ok) {
    await safeAlert(
      deps,
      'normal',
      `site_unreachable:${slug}`,
      'A released client site does not answer its HTTPS probe as expected yet',
      { jobId: job.id, launchpad: slug, siteHost, problem: probed.problem ?? 'unknown' },
    );
  }
  jobCtx.logger.info(
    jobFields(job, { script, sha: released.sha, siteHost, probe: probed.ok }),
    'launchpad released',
  );
  return { message: STEP_EVENTS.live(siteHost) };
}

/** Deletes every preview Worker of the launchpad; what fails is left to the preview sweep. */
async function deletePreviews(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
  slug: string,
): Promise<void> {
  const { client } = cloudflareOf(deps);
  const failed: string[] = [];
  let names: string[] = [];
  try {
    names = (await client.listPreviewScripts(slug)).map((s) => s.name);
  } catch {
    failed.push('(list)');
  }
  for (const name of names) {
    guard(jobCtx.signal);
    try {
      await client.deleteScript(name);
    } catch {
      failed.push(name);
    }
  }
  if (names.length > 0) {
    jobCtx.logger.info(
      jobFields(job, { deleted: names.length - failed.length }),
      'previews deleted',
    );
  }
  if (failed.length > 0) {
    await safeAlert(
      deps,
      'normal',
      `preview_cleanup_failed:${slug}`,
      'Some preview Workers of a released launchpad could not be deleted (the sweep will retry)',
      { jobId: job.id, launchpad: slug, failed: failed.slice(0, 5).join(', ') },
    );
  }
}
