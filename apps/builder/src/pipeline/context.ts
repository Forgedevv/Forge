import { LaunchpadSpec, type JobRow, type SolanaCluster } from '@forge/shared';
import type { Alerter } from '../alerts.js';
import type { CloudflareClient } from '../cloudflare/client.js';
import type { SiteProbe } from '../cloudflare/probe.js';
import { repoNameForSlug, type GithubClient } from '../github.js';
import type {
  BuildSiteOptions,
  BuildSiteResult,
  PackageSiteOptions,
  PackageSiteResult,
  SandboxRunner,
} from '../sandbox/index.js';
import type { ChangedFile, ScanOptions, ScanResult } from '../scan/index.js';
import type { SignerClient } from '../signer-client.js';
import { clientProjectVars, type VercelClient } from '../vercel.js';
import type { JobContext, WorkerLogger } from '../worker.js';
import type { AgentConfig, AgentGateway } from './agent.js';
import { PipelineError } from './errors.js';
import type { RepoSource } from './repo-snapshot.js';
import type { VisualReviewConfig } from './review/config.js';
import type { OnchainConfig } from './site-config.js';
import type { LaunchpadRecord, LaunchpadStore } from './store.js';

/** GitHub calls the pipeline makes (github.ts implements them). */
export type PipelineGithub = Pick<
  GithubClient,
  | 'ensureRepoFromTemplate'
  | 'getRepo'
  | 'protectDefaultBranch'
  | 'getBranchHead'
  | 'resetJobBranch'
  | 'commitFiles'
  | 'readFile'
  | 'mergeBranch'
  | 'compareCommits'
>;

/** Vercel calls the pipeline makes (vercel.ts implements them). */
export type PipelineVercel = Pick<
  VercelClient,
  | 'ensureProject'
  | 'getProject'
  | 'setEnv'
  | 'pruneEnv'
  | 'createDeployment'
  | 'getDeployment'
  | 'waitForDeployment'
  | 'cancelDeployment'
  | 'restorePlaceholder'
  | 'pauseProject'
  | 'promoteToProduction'
  | 'attachSubdomain'
  | 'listProductionHosts'
>;

/** Cloudflare calls the pipeline makes (cloudflare/client.ts implements them). */
export type PipelineCloudflareClient = Pick<
  CloudflareClient,
  | 'listPreviewScripts'
  | 'ensureScript'
  | 'deleteScript'
  | 'setSubdomain'
  | 'uploadAssets'
  | 'uploadVersion'
  | 'getVersion'
  | 'getActiveDeployment'
  | 'deployVersion'
  | 'attachCustomDomain'
  | 'listCustomDomains'
  // The cut of a launchpad disabled during a release (disable.ts `cutIfDisabledAfterDeploy`).
  | 'uploadMaintenanceVersion'
  | 'getSubdomain'
  | 'listScripts'
>;

export type PackageSiteFn = (
  runner: SandboxRunner,
  workdir: string,
  options: PackageSiteOptions,
) => Promise<PackageSiteResult>;

/**
 * Cloudflare hosting of the client sites (`BUILDER_SITE_HOSTING=cloudflare`, SPEC-CLOUDFLARE
 * design B): the API client, the sandbox packaging and the HTTPS probe.
 */
export interface PipelineCloudflare {
  client: PipelineCloudflareClient;
  /** `CF_WORKERS_SUBDOMAIN`, checked against the account at start-up. */
  workersSubdomain: string;
  /**
   * Custom domains are configured (`CF_CLIENTS_ZONE_ID`, zone of `CLIENTS_DOMAIN`): a site lives at
   * `<slug>.<clientsDomain>`, else at `lp-<slug>.<workersSubdomain>.workers.dev`.
   */
  customDomains: boolean;
  packageSite: PackageSiteFn;
  probe: SiteProbe;
  /** Test seam: random bytes of the preview names (default `crypto.randomBytes`). */
  randomBytes?: (n: number) => Uint8Array;
}

/** Host of the client sites (`BUILDER_SITE_HOSTING`). */
export type SiteHosting = 'vercel' | 'cloudflare';

export type PipelineSigner = Pick<SignerClient, 'createConfigs' | 'prepareLaunchCoin'>;

export type ScanFn = (files: ChangedFile[], options?: ScanOptions) => ScanResult;

export type BuildSiteFn = (
  runner: SandboxRunner,
  workdir: string,
  options: BuildSiteOptions,
) => Promise<BuildSiteResult>;

export interface PipelineConfig {
  cluster: SolanaCluster;
  /**
   * Host of the client sites. Default `vercel` (vercel.ts, until CF-15); `cloudflare` needs
   * `PipelineDeps.cloudflare`.
   */
  siteHosting?: SiteHosting;
  /**
   * Domain of client sites (`CLIENTS_DOMAIN`): a site's host is `<slug>.<clientsDomain>` once
   * Vercel verified it (site-host.ts), never any other name Vercel reports. On Cloudflare, only
   * when custom domains are configured (`PipelineCloudflare.customDomains`).
   */
  clientsDomain: string;
  /** Public variables of every client Vercel project (`pickProjectEnv` of vercel.ts). */
  projectEnv: Readonly<Record<string, string>>;
  /** Signs the per-launchpad relay token of each project (relay-token.ts). Never sent anywhere. */
  rpcRelayTokenSecret: string;
  /** Options of the blocking scan (RPC relay host, R2 public host...). */
  scanOptions: ScanOptions;
  agent: AgentConfig;
  /** Owner of job folders when the builder runs as root (the sandbox writes as this uid). */
  sandboxUid?: number;
  sandboxGid?: number;
  /**
   * Vercel: wait for a deployment to be READY. Cloudflare: the time one packaging and upload may
   * take (the visual review keeps it free at the end of the building step).
   */
  deploymentTimeoutMs: number;
  /** Wait for a promotion to production to apply (Vercel). */
  promotionTimeoutMs: number;
  /**
   * Visual review of new sites (second agent pass on screenshots). Absent: off, the building step
   * is exactly one agent pass.
   */
  review?: VisualReviewConfig;
}

export const PIPELINE_DEFAULTS = {
  deploymentTimeoutMs: 15 * 60_000,
  promotionTimeoutMs: 5 * 60_000,
} as const;

export interface PipelineDeps {
  github: PipelineGithub;
  /** Vercel hosting (`siteHosting` `vercel`, the default). */
  vercel?: PipelineVercel;
  /** Cloudflare hosting (`siteHosting` `cloudflare`). */
  cloudflare?: PipelineCloudflare;
  /**
   * The `deploys_paused` kill switch, read again right before a production deployment
   * (Cloudflare). A read error counts as set.
   */
  isPaused?: () => Promise<boolean>;
  /**
   * The current status of a job (`jobs.status`), null when it does not exist. Read again by the
   * Cloudflare preview before its Worker is created and before it goes public: a job that left
   * `building` meanwhile (refunded, failed, taken over) publishes nothing. Absent: not checked.
   */
  jobStatus?: (jobId: string) => Promise<string | null>;
  /** Reads a repository branch into memory to prepare the job folder. */
  repoSource: RepoSource;
  runner: SandboxRunner;
  buildSite: BuildSiteFn;
  gateway: AgentGateway;
  scan: ScanFn;
  signer: PipelineSigner;
  store: LaunchpadStore;
  alerter?: Pick<Alerter, 'alert'>;
  config: PipelineConfig;
  /** System prompt of the agent (default: prompts/builder.md). */
  systemPrompt?: string;
  /** Clock (tests). Default `Date.now`. */
  now?: () => number;
}

/** The hosting of the client sites this pipeline publishes to. */
export function siteHostingOf(deps: Pick<PipelineDeps, 'config'>): SiteHosting {
  return deps.config.siteHosting ?? 'vercel';
}

/** The Vercel client; a configuration error when the pipeline has none. */
export function vercelOf(deps: Pick<PipelineDeps, 'vercel'>): PipelineVercel {
  if (!deps.vercel) throw new PipelineError('Vercel hosting is not configured');
  return deps.vercel;
}

/** The Cloudflare hosting; a configuration error when the pipeline has none. */
export function cloudflareOf(deps: Pick<PipelineDeps, 'cloudflare'>): PipelineCloudflare {
  if (!deps.cloudflare) throw new PipelineError('Cloudflare hosting is not configured');
  return deps.cloudflare;
}

/**
 * Throws when `deploys_paused` is set or cannot be read (fails closed). Called right before a
 * production deployment.
 */
export async function assertDeploysAllowed(deps: Pick<PipelineDeps, 'isPaused'>): Promise<void> {
  if (!deps.isPaused) return;
  let paused: boolean;
  try {
    paused = await deps.isPaused();
  } catch {
    throw new PipelineError('deploys_paused could not be read: nothing is deployed');
  }
  if (paused) throw new PipelineError('deploys_paused is set: nothing is deployed');
}

/** Branch holding the work of one job. */
export function jobBranch(jobId: string): string {
  return `forge/${jobId}`;
}

/** Thrown right before a side effect when the worker aborted the job. */
export class StepAbortedError extends Error {
  constructor(reason: unknown) {
    super(`step aborted (${typeof reason === 'string' ? reason : 'aborted'})`);
    this.name = 'StepAbortedError';
  }
}

/**
 * Must be called right before every external side effect (worker.ts abort contract): once the
 * signal is aborted, the worker has already recorded the job's outcome or someone else owns it.
 */
export function guard(signal: AbortSignal): void {
  if (signal.aborted) throw new StepAbortedError(signal.reason);
}

export interface LaunchpadContext {
  launchpad: LaunchpadRecord;
  spec: LaunchpadSpec;
  /** `lp-<slug>`. */
  repoName: string;
}

/** Reads the job's launchpad and checks its spec. Never trusts the jsonb blindly. */
export async function loadLaunchpad(deps: PipelineDeps, job: JobRow): Promise<LaunchpadContext> {
  const launchpad = await deps.store.getLaunchpad(job.launchpad_id);
  if (!launchpad) throw new PipelineError('launchpad not found');
  const parsed = LaunchpadSpec.safeParse(launchpad.spec);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))];
    throw new PipelineError(`launchpad spec is invalid: ${fields.join(', ')}`);
  }
  const spec = parsed.data;
  if (spec.slug !== launchpad.slug)
    throw new PipelineError('spec slug does not match the launchpad');
  if (spec.ownerWallet !== launchpad.owner_wallet) {
    throw new PipelineError('spec owner wallet does not match the launchpad owner');
  }
  if (launchpad.status === 'disabled') {
    throw new PipelineError('launchpad is disabled by FORGE: nothing is built or deployed');
  }
  const repoName = repoNameForSlug(spec.slug);
  if (launchpad.github_repo !== null && launchpad.github_repo !== repoName) {
    throw new PipelineError('recorded repository does not match the launchpad slug');
  }
  return { launchpad, spec, repoName };
}

/** `POOL_CONFIG_KEY` of a launchpad: the config its coins are created on, then its own coin's. */
export function poolConfigKeys(onchain: OnchainConfig | undefined): string | undefined {
  if (!onchain) return undefined;
  return [onchain.launchpadConfig, onchain.launchpadCoinConfig].join(',');
}

/**
 * Pushes the project variables (public ones, pool keys, the launchpad's relay token) before every
 * deployment, and prunes the rest.
 */
export async function syncProjectEnv(
  deps: PipelineDeps,
  signal: AbortSignal,
  projectId: string,
  slug: string,
  poolKeys: string | undefined,
): Promise<void> {
  const vars = clientProjectVars(deps.config.projectEnv, {
    slug,
    poolKeys,
    relayTokenSecret: deps.config.rpcRelayTokenSecret,
  });
  const vercel = vercelOf(deps);
  guard(signal);
  await vercel.setEnv(projectId, vars);
  guard(signal);
  await vercel.pruneEnv(projectId);
}

/**
 * Appends a client-visible event, unless the job was aborted (the job may belong to someone else
 * by then). Never throws.
 */
export async function say(ctx: JobContext, message: string): Promise<void> {
  if (ctx.signal.aborted) return;
  await ctx.event(message);
}

/** Sends an alert; never throws. */
export async function safeAlert(
  deps: PipelineDeps,
  level: 'immediate' | 'high' | 'normal',
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Promise<void> {
  if (!deps.alerter) return;
  try {
    await deps.alerter.alert(level, code, message, details);
  } catch {
    /* alerting must never break a job */
  }
}

/**
 * Records the launchpad's Vercel project when it differs from the stored one. A project that
 * replaces another one (D30) also drops the recorded site host in the same write: that host was
 * read for the old project and never speaks for the new one (the next release records its own).
 */
export async function recordVercelProject(
  store: Pick<LaunchpadStore, 'updateLaunchpad'>,
  launchpad: Pick<LaunchpadRecord, 'id' | 'vercel_project_id'>,
  projectId: string,
): Promise<void> {
  if (launchpad.vercel_project_id === projectId) return;
  await store.updateLaunchpad(launchpad.id, {
    vercel_project_id: projectId,
    ...(launchpad.vercel_project_id !== null ? { site_host: null } : {}),
  });
}

/** Logger fields shared by every line of a job. */
export function jobFields(
  job: JobRow,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jobId: job.id,
    launchpadId: job.launchpad_id,
    type: job.type,
    status: job.status,
    ...extra,
  };
}

export type { WorkerLogger };
