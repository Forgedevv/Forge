import type { JobRow } from '@forge/shared';
import { jobAnnotations, newPreviewScript } from '../cloudflare/names.js';
import type { RepoFile } from '../github.js';
import type { JobContext } from '../worker.js';
import {
  activeVersionOf,
  deleteScriptQuietly,
  deployVersionOnce,
  packageCommit,
  probeAssetPath,
  probeExpectation,
  publicVariables,
  siteVariables,
  uploadSiteVersion,
  workersDevOrigin,
} from './cloudflare-site.js';
import {
  cloudflareOf,
  guard,
  jobFields,
  loadLaunchpad,
  safeAlert,
  type LaunchpadContext,
  type PipelineCloudflare,
  type PipelineDeps,
} from './context.js';
import { PipelineError } from './errors.js';

/*
 * The preview of a job on Cloudflare (SPEC-CLOUDFLARE sections 2.3 to 2.5, ticket CF-08): a
 * Worker of its own, `pv-<slug>-<12 random base32>`, never the production Worker `lp-<slug>`, so
 * an unapproved site can never serve the production host (no `containPublicPreview` here).
 *
 *   packaging of the committed bytes (fresh folder, sandbox/package.ts)
 *   -> script pv-<slug>-<r> (FORGE stub, workers.dev off) -> assets -> version annotated
 *      forge1:<jobId>:<sha> (site bindings + FORGE_SITE_PREVIEW=1, `_headers` with noindex)
 *   -> deployment at 100 % (never replayed: read back after a failure)
 *   -> workers.dev on (native preview URLs always off)
 *   -> HTTPS probe (status, exact CSP, nosniff, noindex, the Worker answering): BLOCKING
 *   -> preview_url = https://pv-<slug>-<r>.<CF_WORKERS_SUBDOMAIN>.workers.dev
 *
 * Re-run safe: a preview an earlier attempt of the same job published for the same commit is
 * reused (once it passes the probe again); one of the same job for another commit is deleted.
 * Previews of other jobs are left alone. Any failure after the script was created deletes it
 * (not guarded by the abort signal: the job's own Worker is cleanup, never someone else's work).
 *
 * The packaging takes minutes: the launchpad (`loadLaunchpad`, refused once disabled by FORGE)
 * and the job's status (`PipelineDeps.jobStatus`, still `building`) are read again right before
 * the preview Worker is created and again right before its workers.dev route is turned on (also
 * for a reused preview). A launchpad cut meanwhile, or a job refunded or failed meanwhile, gets
 * no public preview: the Worker is deleted and the step stops. A cut that lands after the last
 * check is caught by the cut itself, which deletes every preview Worker of the launchpad.
 */

/** Throws unless the launchpad is still not disabled and the job still `building`. */
export async function assertPreviewStillWanted(deps: PipelineDeps, job: JobRow): Promise<void> {
  await loadLaunchpad(deps, job);
  if (deps.jobStatus === undefined) return;
  let status: string | null;
  try {
    status = await deps.jobStatus(job.id);
  } catch {
    throw new PipelineError('the job status could not be read again: the preview is not published');
  }
  if (status !== 'building') {
    throw new PipelineError(
      `the job left the building step (${status ?? 'gone'}): the preview is not published`,
    );
  }
}

export interface CloudflarePreviewInput {
  /** The committed (scanned) files. */
  files: readonly RepoFile[];
  /** Commit of the job branch that holds them. */
  commitSha: string;
  /** `POOL_CONFIG_KEY` of the launchpad, once on-chain (a modification). */
  poolKeys: string | undefined;
}

interface JobPreview {
  name: string;
  sha: string;
}

/** Previews of the launchpad whose served version an attempt of this job published. */
async function previewsOfJob(
  cf: PipelineCloudflare,
  slug: string,
  jobId: string,
): Promise<JobPreview[]> {
  const out: JobPreview[] = [];
  for (const script of await cf.client.listPreviewScripts(slug)) {
    const active = await activeVersionOf(cf.client, script.name);
    const parsed = active?.parsed;
    if (parsed?.kind === 'job' && parsed.jobId === jobId) {
      out.push({ name: script.name, sha: parsed.sha });
    }
  }
  return out;
}

/** Publishes the preview of the job's commit; returns its URL (`jobs.preview_url`). */
export async function publishCloudflarePreview(
  deps: PipelineDeps,
  job: JobRow,
  jobCtx: JobContext,
  lp: LaunchpadContext,
  input: CloudflarePreviewInput,
): Promise<string> {
  const cf = cloudflareOf(deps);
  const { client } = cf;
  const { signal } = jobCtx;
  const log = jobCtx.logger;
  const slug = lp.spec.slug;
  const vars = siteVariables(deps, slug, input.poolKeys);
  const publicVars = publicVariables(vars);
  const annotations = jobAnnotations(job.id, input.commitSha);

  // 1. What an earlier attempt of this job left behind.
  const earlier = await previewsOfJob(cf, slug, job.id);
  const reuse = earlier.find((p) => p.sha === input.commitSha) ?? null;
  for (const stale of earlier) {
    if (stale === reuse) continue;
    guard(signal);
    await client.deleteScript(stale.name);
    log.info(jobFields(job, { script: stale.name }), 'stale preview of the job deleted');
  }
  if (reuse !== null) {
    try {
      await assertPreviewStillWanted(deps, job);
    } catch (err) {
      await deleteScriptQuietly(client, jobCtx, job, reuse.name);
      throw err;
    }
    guard(signal);
    await client.setSubdomain(reuse.name, { enabled: true });
    const origin = workersDevOrigin(reuse.name, cf.workersSubdomain);
    const probed = await cf.probe(probeExpectation(origin, publicVars, true, null));
    if (probed.ok) {
      log.info(jobFields(job, { script: reuse.name }), 'preview of an earlier attempt reused');
      return origin;
    }
    log.warn(
      jobFields(job, { script: reuse.name, problem: probed.problem }),
      'the preview of an earlier attempt failed the probe: replaced',
    );
    guard(signal);
    await client.deleteScript(reuse.name);
  }

  // 2. A new preview Worker. Packaged first: a failed packaging leaves nothing on Cloudflare.
  const site = await packageCommit(deps, job, jobCtx, input.files, vars);
  const script = newPreviewScript(slug, cf.randomBytes);
  // The packaging took minutes: nothing is created for a launchpad cut or a job gone meanwhile.
  await assertPreviewStillWanted(deps, job);
  guard(signal);
  const ensured = await client.ensureScript(script);
  if (!ensured.created) {
    // 60 random bits: never expected. Whatever that Worker is, it is not this job's.
    throw new PipelineError('the new preview Worker name is already taken');
  }
  try {
    const version = await uploadSiteVersion(client, signal, script, site, vars, annotations, true);
    guard(signal);
    const deployed = await deployVersionOnce(
      client,
      script,
      version.id,
      annotations['workers/message'],
    );
    // Right before the preview becomes reachable: read the launchpad and the job again.
    await assertPreviewStillWanted(deps, job);
    guard(signal);
    await client.setSubdomain(script, { enabled: true });
    const origin = workersDevOrigin(script, cf.workersSubdomain);
    guard(signal);
    const probed = await cf.probe(
      probeExpectation(origin, publicVars, true, probeAssetPath(site.assets)),
    );
    if (!probed.ok) {
      await safeAlert(
        deps,
        'normal',
        `preview_probe_failed:${job.id}`,
        'A preview failed its HTTPS probe: it is deleted, never shown to the client',
        { jobId: job.id, launchpad: slug, script, problem: probed.problem ?? 'unknown' },
      );
      throw new PipelineError(
        `the preview did not pass its HTTPS probe (${probed.problem ?? 'unknown problem'})`,
      );
    }
    log.info(
      jobFields(job, {
        script,
        version: version.id,
        sha: input.commitSha,
        workerSha256: site.workerSha256,
        assets: site.assets.length,
        readBack: deployed.readBack,
      }),
      'preview published',
    );
    return origin;
  } catch (err) {
    await deleteScriptQuietly(client, jobCtx, job, script);
    throw err;
  }
}
