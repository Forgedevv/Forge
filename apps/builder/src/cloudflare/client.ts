/// <reference types="node" />
import {
  isClientsDomain,
  isWorkersSubdomain,
  siteRateLimitProblem,
  type SiteRateLimit,
} from '@forge/shared';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  createHttpClient,
  readApiError,
  redactSecrets,
  ServiceError,
  type HttpClient,
  type HttpResponse,
  type QueryValue,
  type RequestOptions,
  type RetryEvent,
  type ServiceErrorInit,
  type ServiceErrorKind,
} from '../http.js';
import { projectEnvProblem, siteBindingTypeFor, type SiteWorkerBinding } from '../site-env.js';
import {
  ASSET_HASH_RE,
  ASSET_LIMITS,
  assertAssetsConfig,
  uploadAssets as uploadAssetFiles,
  type AssetFile,
  type AssetManifestEntry,
  type AssetsSession,
  type BucketResult,
  type SiteAssetsConfig,
  type UploadedAssets,
  type WorkersPlan,
} from './assets.js';
import { MAINTENANCE_WORKER, STUB_WORKER, type WorkerModule } from './maintenance.js';
import {
  assertAnnotations,
  assertForgeScriptName,
  customHost,
  cutAnnotations,
  isForgeScriptName,
  isPreviewOf,
  previewSlugOf,
  siteScript,
  siteSlugOf,
  STUB_ANNOTATIONS,
  type VersionAnnotations,
} from './names.js';

/*
 * Client of the Cloudflare API for the client sites (SPEC-CLOUDFLARE section 2.12, design B:
 * static Next export served as Worker assets, plus a small FORGE-written API Worker).
 *
 * Called from the builder host only. The API token never enters a sandbox (sandbox/policy.ts
 * refuses it by name and by value, and the sandbox egress can never reach api.cloudflare.com),
 * never appears in an error message or a retry event (the HTTP layer puts no header in either,
 * and every error message of this client is scrubbed of the token), and is never logged.
 *
 * Every answer is the Cloudflare envelope `{ success, errors, result }`, validated with zod:
 * `success: false` (even with a 2xx status) is a typed `ServiceError` (`service: 'cloudflare'`,
 * `apiCode` = the first Cloudflare error code), and a `result` of an unexpected shape is
 * `invalid_response`. Only idempotent calls are replayed after a network error, a 5xx or a 429
 * (GET, DELETE, the upsert of a custom domain, the workers.dev setting, the assets session and the
 * content-addressed asset buckets). Creating a version, deploying one and creating a script are
 * never replayed: their callers read the state back and decide (the version annotations make that
 * reading exact). Every request carries a descriptive User-Agent.
 *
 * Model (spike CF-00): a script is created once with a FORGE stub (`PUT`, which deploys at once);
 * after that, a site only ever goes live through `POST .../versions` then `POST .../deployments`
 * (one version at 100 %). Versions cannot be deleted, so the native preview URLs of a script stay
 * disabled (`previews_enabled: false`, the only value this client sends). Every Worker name the
 * client accepts is a FORGE name (`lp-<slug>` or `pv-<slug>-<suffix>`): it can never touch another
 * script of the account.
 */

export const CLOUDFLARE_API_URL = 'https://api.cloudflare.com/client/v4';

/**
 * User-Agent of every request of the builder to Cloudflare (API calls and, later, the HTTPS probe
 * of a deployed site: the Browser Integrity Check of `workers.dev` refuses some default agents).
 */
export const FORGE_USER_AGENT = 'forge-builder/1.0 (+https://github.com/Forgedevv/Forge)';

/** Compatibility of every site version, unless configured (`CF_COMPATIBILITY_DATE`). */
export const DEFAULT_COMPATIBILITY_DATE = '2026-10-01';
export const SITE_COMPATIBILITY_FLAGS: readonly string[] = [
  'nodejs_compat',
  'global_fetch_strictly_public',
];

const MIB = 1024 * 1024;

/**
 * Limits of a Worker's modules: Cloudflare accepts 64 MiB uncompressed on both plans (spike V10);
 * FORGE keeps a hygiene cap well below it (the real API Worker is about 1.5 MiB).
 */
export const WORKER_LIMITS = {
  cloudflareMaxBytes: 64 * MIB,
  maxBytes: 20 * MIB,
  maxModules: 100,
  /** Startup time FORGE accepts for a version (Cloudflare refuses above 1 s). */
  maxStartupMs: 400,
} as const;

/** Name of the assets binding of a site version. */
export const ASSETS_BINDING = 'ASSETS';

/**
 * Binding that tells the FORGE site Worker it serves a preview (`X-Robots-Tag: noindex` on its own
 * responses). FORGE's own: never a site variable (site-env.ts refuses the name), added by this
 * client to every version of a preview Worker (`pv-*`) and never to a production Worker (`lp-*`).
 */
export const SITE_PREVIEW_BINDING = 'FORGE_SITE_PREVIEW';

/** `apiCode` of a refused version: modules above the FORGE size cap. */
export const SITE_BUNDLE_TOO_LARGE = 'forge_site_bundle_too_large';
/** `apiCode` of a version whose startup time is above the FORGE cap (it is never deployed). */
export const SITE_STARTUP_TOO_SLOW = 'forge_site_startup_too_slow';
/** Cloudflare: the Worker does not exist (spike V2, V6). */
export const CF_SCRIPT_NOT_FOUND = '10007';

function cfError(kind: ServiceErrorKind, message: string, init?: ServiceErrorInit): ServiceError {
  return new ServiceError('cloudflare', kind, message, init);
}

/** True for a Cloudflare error of this client, with that `apiCode` when given. */
export function isCloudflareError(err: unknown, apiCode?: string): err is ServiceError {
  return (
    err instanceof ServiceError &&
    err.service === 'cloudflare' &&
    (apiCode === undefined || err.apiCode === apiCode)
  );
}

/**
 * Requests the builder sends to the Cloudflare API at most: Cloudflare allows 1 200 requests per
 * 5 minutes per token; FORGE keeps 1 000, so the jobs, the sweeps and the sleep cycle together
 * never hit the limit (a 429 is only retried on idempotent calls). `burst` requests may go at
 * once; past it a call waits for its turn (it is never refused).
 */
export const API_REQUEST_BUDGET = { requests: 1_000, perMs: 5 * 60_000, burst: 200 } as const;

export interface RequestBudgetRule {
  requests: number;
  perMs: number;
  burst: number;
}

/** A token bucket shared by every call of one client: `take` waits until a request may go. */
export class RequestBudget {
  private tokens: number;
  private updated: number;
  private readonly rate: number;
  private readonly capacity: number;

  constructor(
    rule: RequestBudgetRule,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {
    if (
      !(rule.requests > 0) ||
      !(rule.perMs > 0) ||
      !(rule.burst >= 1) ||
      !Number.isFinite(rule.requests / rule.perMs)
    ) {
      throw cfError('invalid_input', 'invalid Cloudflare request budget');
    }
    this.rate = rule.requests / rule.perMs;
    this.tokens = rule.burst;
    this.capacity = rule.burst;
    this.updated = now();
  }

  /** Time added to `now()` when a wait went by on a clock that did not move (tests). */
  private skew = 0;

  private clock(): number {
    return this.now() + this.skew;
  }

  /**
   * Waits (when needed) until one more request fits in the budget, then spends it. Refills only
   * with the time that went by: concurrent waiters share it, never count it twice.
   */
  async take(): Promise<void> {
    for (;;) {
      const t = this.clock();
      this.tokens = Math.min(
        this.capacity,
        this.tokens + Math.max(0, t - this.updated) * this.rate,
      );
      this.updated = Math.max(this.updated, t);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const wait = Math.ceil((1 - this.tokens) / this.rate);
      await this.sleep(wait);
      // A clock that did not move during the wait (tests) still lets the wait count.
      const behind = t + wait - this.clock();
      if (behind > 0) this.skew += behind;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export interface CloudflareClientOptions {
  /** API token (`FORGE_CF_API_TOKEN`). Never log it. */
  token: string;
  /** `FORGE_CF_ACCOUNT_ID`, 32 hex characters. */
  accountId: string;
  /** Zone of `CLIENTS_DOMAIN` (`CF_CLIENTS_ZONE_ID`): custom domains are attached in it. */
  zoneId?: string;
  /** `CLIENTS_DOMAIN`: custom domains are `<slug>.<clientsDomain>`. */
  clientsDomain?: string;
  /** `CF_WORKERS_PLAN` (asset limits). Default free. */
  plan?: WorkersPlan;
  /** `CF_COMPATIBILITY_DATE` of every version. Default DEFAULT_COMPATIBILITY_DATE. */
  compatibilityDate?: string;
  /**
   * `CF_SITE_RATE_LIMITS`: add the per-client rate-limit bindings a site version asks for
   * (`VersionInput.rateLimits`). Default true; false drops them (the site Worker then keeps its
   * best-effort limits), an escape hatch should Cloudflare refuse the binding on the account.
   */
  siteRateLimits?: boolean;
  /** How the token is verified: a user token, an account token, or try both (default). */
  tokenKind?: TokenKind | 'auto';
  /** Overrides of `WORKER_LIMITS.maxBytes` / `maxStartupMs` (never above Cloudflare's limits). */
  maxWorkerBytes?: number;
  maxStartupMs?: number;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  maxAttempts?: number;
  retryBaseMs?: number;
  maxRetryWaitMs?: number;
  /** Per-request timeout. Default 60 s (a version upload carries the whole bundle). */
  timeoutMs?: number;
  /** Pacing of every call (`API_REQUEST_BUDGET` by default); null: none (tests). */
  requestBudget?: RequestBudgetRule | null;
  onRetry?: (event: RetryEvent) => void;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{30,200}$/;
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;
const ZONE_ID_RE = /^[0-9a-f]{32}$/;
const DATE_RE = /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const CloudflareEnvSchema = z.object({
  FORGE_CF_API_TOKEN: z.string().regex(TOKEN_RE),
  FORGE_CF_ACCOUNT_ID: z.string().regex(ACCOUNT_ID_RE),
  CF_WORKERS_SUBDOMAIN: z.string().refine(isWorkersSubdomain),
  CF_CLIENTS_ZONE_ID: z.string().regex(ZONE_ID_RE).optional(),
  CF_WORKERS_PLAN: z.enum(['free', 'paid']).default('free'),
  CF_COMPATIBILITY_DATE: z.string().regex(DATE_RE).default(DEFAULT_COMPATIBILITY_DATE),
  CF_SITE_RATE_LIMITS: z.enum(['on', 'off']).default('on'),
  CLIENTS_DOMAIN: z.string().refine(isClientsDomain).optional(),
});

/** The Cloudflare settings of the builder, read from its environment. */
export interface CloudflareSettings {
  token: string;
  accountId: string;
  workersSubdomain: string;
  zoneId: string | undefined;
  clientsDomain: string | undefined;
  plan: WorkersPlan;
  compatibilityDate: string;
  /** `CF_SITE_RATE_LIMITS` (default on): the rate-limit bindings of site versions. */
  siteRateLimits: boolean;
}

/**
 * Reads the Cloudflare settings (`BUILDER_CLOUDFLARE_ENV` of packages/shared, plus
 * `CLIENTS_DOMAIN`). Empty values count as unset. Errors name the variables, never their values.
 * `CF_CLIENTS_ZONE_ID` needs `CLIENTS_DOMAIN` (the zone must be that domain).
 */
export function cloudflareSettingsFromEnv(
  env: Record<string, string | undefined>,
): CloudflareSettings {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') cleaned[k] = v;
  const parsed = CloudflareEnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '?')))];
    throw cfError('invalid_input', `invalid Cloudflare environment: ${names.join(', ')}`);
  }
  const e = parsed.data;
  if (e.CF_CLIENTS_ZONE_ID !== undefined && e.CLIENTS_DOMAIN === undefined) {
    throw cfError(
      'invalid_input',
      'invalid Cloudflare environment: CF_CLIENTS_ZONE_ID needs CLIENTS_DOMAIN',
    );
  }
  return {
    token: e.FORGE_CF_API_TOKEN,
    accountId: e.FORGE_CF_ACCOUNT_ID,
    workersSubdomain: e.CF_WORKERS_SUBDOMAIN,
    zoneId: e.CF_CLIENTS_ZONE_ID,
    clientsDomain: e.CLIENTS_DOMAIN,
    plan: e.CF_WORKERS_PLAN,
    compatibilityDate: e.CF_COMPATIBILITY_DATE,
    siteRateLimits: e.CF_SITE_RATE_LIMITS === 'on',
  };
}

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

export type TokenKind = 'user' | 'account';

export interface TokenStatus {
  id: string;
  /** `active`, `disabled` or `expired`. */
  status: string;
  /** Which verify route answered (a user token and an account token have different routes). */
  kind: TokenKind;
}

export interface ZoneInfo {
  id: string;
  name: string;
  status: string;
  accountId: string | undefined;
}

export interface ScriptSummary {
  name: string;
  createdOn: string | undefined;
  modifiedOn: string | undefined;
}

/** The `workers.dev` setting of one script. */
export interface ScriptSubdomain {
  enabled: boolean;
  previewsEnabled: boolean;
}

export interface VersionInput {
  /**
   * Every module of the Worker (`WorkerModule` of maintenance.ts): `.js`/`.mjs` (ES module) or
   * `.wasm`; `mainModule` names the entry point.
   */
  modules: readonly WorkerModule[];
  mainModule: string;
  annotations: VersionAnnotations;
  /**
   * Text bindings of the site variables (`siteWorkerBindings` of site-env.ts), checked again
   * here: a forbidden, unknown or invalid variable is refused.
   */
  bindings?: readonly SiteWorkerBinding[];
  /** Assets of the version: the completion JWT and the configuration built by the host. */
  assets?: { jwt: string; config: SiteAssetsConfig };
  /**
   * Per-client rate limits of the site Worker (`SITE_RATE_LIMITS` of packages/shared): one
   * `ratelimit` binding each, checked here. Dropped when the client is built with
   * `siteRateLimits: false`.
   */
  rateLimits?: readonly SiteRateLimit[];
  /** Default SITE_COMPATIBILITY_FLAGS. */
  compatibilityFlags?: readonly string[];
  /** Workers Logs. Default true. */
  observability?: boolean;
}

export interface WorkerVersion {
  id: string;
  number: number | undefined;
  startupTimeMs: number | undefined;
}

export interface WorkerVersionDetail {
  id: string;
  number: number | undefined;
  annotations: { message: string | undefined; tag: string | undefined };
  /** Bindings of the version, by type and name only (never a value). */
  bindings: Array<{ type: string; name: string }>;
}

export interface WorkerDeployment {
  id: string;
  createdOn: string | undefined;
  strategy: string;
  versions: Array<{ versionId: string; percentage: number }>;
  message: string | undefined;
}

export interface CustomDomain {
  id: string;
  hostname: string;
  service: string;
  zoneId: string;
  zoneName: string | undefined;
  environment: string | undefined;
  /** Certificate Cloudflare issued for the hostname (left behind when the domain is deleted). */
  certId: string | undefined;
}

export interface CloudflareClient {
  readonly accountId: string;
  /** Verifies the token (`/user/tokens/verify`, else `/accounts/{a}/tokens/verify`). */
  verifyToken(): Promise<TokenStatus>;
  /** The `workers.dev` subdomain of the account (`<sub>` of `<script>.<sub>.workers.dev`). */
  getAccountSubdomain(): Promise<string>;
  /** A zone the token can read (name, status, owning account). */
  getZone(zoneId: string): Promise<ZoneInfo>;
  /**
   * FORGE Workers of the account, optionally only those whose name starts with `prefix`. Other
   * scripts of the account are never returned. Match the previews of a launchpad with
   * `listPreviewScripts`, never with a name prefix.
   */
  listScripts(opts?: { prefix?: string }): Promise<ScriptSummary[]>;
  /** The preview Workers `pv-<slug>-<suffix>` of one launchpad (exact form). */
  listPreviewScripts(slug: string): Promise<ScriptSummary[]>;
  scriptExists(name: string): Promise<boolean>;
  /**
   * Creates the script with the FORGE stub when it does not exist (the stub deploys at once and
   * serves 503 "coming soon"), then turns its `workers.dev` route and previews off. An existing
   * script is left as it is.
   */
  ensureScript(name: string): Promise<{ created: boolean }>;
  /** Deletes a script (`?force=true`); false when it did not exist. */
  deleteScript(name: string): Promise<boolean>;
  getSubdomain(name: string): Promise<ScriptSubdomain>;
  /**
   * Turns the `workers.dev` route of a script on or off. Native preview URLs are always turned
   * off (`previews_enabled: false`): this client never enables them. Verified on the answer.
   */
  setSubdomain(name: string, setting: { enabled: boolean }): Promise<ScriptSubdomain>;
  startAssetsSession(
    name: string,
    manifest: Readonly<Record<string, AssetManifestEntry>>,
  ): Promise<AssetsSession>;
  uploadAssetBucket(
    sessionJwt: string,
    parts: ReadonlyArray<{ hash: string; content: Uint8Array; contentType: string }>,
  ): Promise<BucketResult>;
  /** Manifest, session and buckets (assets.ts); returns the completion JWT of the version. */
  uploadAssets(name: string, files: readonly AssetFile[]): Promise<UploadedAssets>;
  /**
   * Uploads a new version (never deployed by this call). A preview Worker's version also gets the
   * `FORGE_SITE_PREVIEW=1` binding (`SITE_PREVIEW_BINDING`), a production Worker's never. Refused
   * before any request: modules
   * above the size cap (`SITE_BUNDLE_TOO_LARGE`), a module type other than ES module or wasm, a
   * forbidden binding, an invalid annotation or assets configuration. A version whose startup
   * time is above the cap is refused after the upload (`SITE_STARTUP_TOO_SLOW`): it exists but
   * must never be deployed.
   */
  uploadVersion(name: string, input: VersionInput): Promise<WorkerVersion>;
  /**
   * Uploads the FORGE maintenance version of a cut launchpad on its production Worker: the static
   * maintenance module only, no binding, no asset, annotated `forge-cut` /
   * `forge1:cut:<launchpadId>`. Not deployed by this call.
   */
  uploadMaintenanceVersion(name: string, launchpadId: string): Promise<WorkerVersion>;
  getVersion(name: string, versionId: string): Promise<WorkerVersionDetail>;
  /** Deployments of a script, newest first. */
  listDeployments(name: string): Promise<WorkerDeployment[]>;
  /** The newest deployment of a script, or null when it has none. */
  getActiveDeployment(name: string): Promise<WorkerDeployment | null>;
  /**
   * Deploys one version at 100 % (`strategy: percentage`), verified on the answer. Never
   * replayed: after a failure, read `getActiveDeployment` before trying again.
   */
  deployVersion(
    name: string,
    versionId: string,
    opts?: { message?: string },
  ): Promise<WorkerDeployment>;
  /**
   * Attaches `<slug>.<clientsDomain>` to `lp-<slug>` in the configured zone (upsert), verified on
   * the answer (hostname, service, zone).
   */
  attachCustomDomain(slug: string): Promise<CustomDomain>;
  /** Custom domains of the configured zone (all the account's when no zone is configured). */
  listCustomDomains(filter?: { hostname?: string; service?: string }): Promise<CustomDomain[]>;
  /** Detaches a custom domain by id; false when it did not exist. */
  detachCustomDomain(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Response schemas
// ---------------------------------------------------------------------------------------------

const EnvelopeSchema = z.object({
  success: z.boolean(),
  errors: z.array(z.unknown()).nullish(),
  result: z.unknown().optional(),
  result_info: z
    .object({
      total_count: z.number().optional(),
      total_pages: z.number().optional(),
      count: z.number().optional(),
    })
    .nullish(),
});

const TokenSchema = z.object({ id: z.string().min(1), status: z.string().min(1) });
const SubdomainSchema = z.object({ subdomain: z.string() });
const ZoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  account: z.object({ id: z.string() }).nullish(),
});
const ScriptListSchema = z.array(
  z.object({
    id: z.string(),
    created_on: z.string().nullish(),
    modified_on: z.string().nullish(),
  }),
);
const ScriptSubdomainSchema = z.object({ enabled: z.boolean(), previews_enabled: z.boolean() });
const AssetsSessionSchema = z.object({
  jwt: z.string().min(1),
  buckets: z.array(z.array(z.string())).nullish(),
});
const BucketResultSchema = z.object({ jwt: z.string().nullish() }).nullish();
const VersionSchema = z.object({
  id: z.string().min(1),
  number: z.number().nullish(),
  startup_time_ms: z.number().nullish(),
});
const VersionDetailSchema = z.object({
  id: z.string().min(1),
  number: z.number().nullish(),
  annotations: z
    .object({ 'workers/message': z.string().nullish(), 'workers/tag': z.string().nullish() })
    .nullish(),
  resources: z
    .object({
      bindings: z.array(z.object({ type: z.string(), name: z.string() })).nullish(),
    })
    .nullish(),
});
const DeploymentSchema = z.object({
  id: z.string().min(1),
  created_on: z.string().nullish(),
  strategy: z.string(),
  versions: z.array(z.object({ version_id: z.string(), percentage: z.number() })),
  annotations: z.object({ 'workers/message': z.string().nullish() }).nullish(),
});
const DeploymentListSchema = z.object({ deployments: z.array(DeploymentSchema) });
const CustomDomainSchema = z.object({
  id: z.string().min(1),
  hostname: z.string(),
  service: z.string(),
  zone_id: z.string(),
  zone_name: z.string().nullish(),
  environment: z.string().nullish(),
  cert_id: z.string().nullish(),
});

const VERSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DOMAIN_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SCRIPT_PREFIX_RE = /^(?:lp|pv)-[a-z0-9-]{0,40}$/;
const MODULE_NAME_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,4}$/;
const COMPAT_FLAG_RE = /^[a-z0-9_]{1,64}$/;

/** Multipart content type of a module, by extension: ES modules and wasm only. */
function moduleContentType(name: string): string | null {
  if (name.endsWith('.js') || name.endsWith('.mjs')) return 'application/javascript+module';
  if (name.endsWith('.wasm')) return 'application/wasm';
  return null;
}

function toBytes(content: string | Uint8Array): Uint8Array<ArrayBuffer> {
  return typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
}

/**
 * The multipart body of one assets bucket (`?base64=true`: each part is the base64 of one file,
 * named by its hash), written straight into one buffer of the exact size: no `FormData`, no
 * intermediate copy of the whole bucket (only one file's base64 text at a time). Same encoding
 * as a form of `File` parts (`name` and `filename` = the hash, the part's content type).
 */
export function encodeAssetBucket(
  parts: ReadonlyArray<{ hash: string; content: Uint8Array; contentType: string }>,
  boundary: string,
): { data: Uint8Array<ArrayBuffer>; contentType: string } {
  if (!/^[A-Za-z0-9-]{16,70}$/.test(boundary)) {
    throw cfError('invalid_input', 'invalid multipart boundary');
  }
  const CRLF = '\r\n';
  const heads = parts.map((part) => {
    if (!ASSET_HASH_RE.test(part.hash) || /[\r\n"]/.test(part.contentType)) {
      throw cfError('invalid_input', 'invalid asset part');
    }
    return Buffer.from(
      `--${boundary}${CRLF}` +
        `Content-Disposition: form-data; name="${part.hash}"; filename="${part.hash}"${CRLF}` +
        `Content-Type: ${part.contentType}${CRLF}${CRLF}`,
      'latin1',
    );
  });
  const tail = Buffer.from(`--${boundary}--${CRLF}`, 'latin1');
  let size = tail.byteLength;
  parts.forEach((part, i) => {
    size += heads[i]!.byteLength + 4 * Math.ceil(part.content.byteLength / 3) + CRLF.length;
  });
  const data = new Uint8Array(new ArrayBuffer(size));
  const out = Buffer.from(data.buffer, 0, size);
  let at = 0;
  parts.forEach((part, i) => {
    at += heads[i]!.copy(out, at);
    const view = Buffer.from(part.content.buffer, part.content.byteOffset, part.content.byteLength);
    at += out.write(view.toString('base64'), at, 'latin1');
    at += out.write(CRLF, at, 'latin1');
  });
  at += tail.copy(out, at);
  if (at !== size) throw cfError('unexpected', 'cannot encode an assets bucket');
  return { data, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Serializes a multipart form into bytes (replayed as they are on a retry). */
async function multipart(
  form: FormData,
): Promise<{ data: Uint8Array<ArrayBuffer>; contentType: string }> {
  const res = new Response(form);
  const contentType = res.headers.get('content-type');
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    throw cfError('unexpected', 'cannot encode a multipart body');
  }
  return { data: new Uint8Array(await res.arrayBuffer()), contentType };
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

export function createCloudflareClient(opts: CloudflareClientOptions): CloudflareClient {
  if (typeof opts.token !== 'string' || !TOKEN_RE.test(opts.token)) {
    throw cfError('invalid_input', 'invalid Cloudflare API token');
  }
  if (typeof opts.accountId !== 'string' || !ACCOUNT_ID_RE.test(opts.accountId)) {
    throw cfError('invalid_input', 'invalid Cloudflare account id');
  }
  if (opts.zoneId !== undefined && !ZONE_ID_RE.test(opts.zoneId)) {
    throw cfError('invalid_input', 'invalid Cloudflare zone id');
  }
  if (opts.clientsDomain !== undefined && !isClientsDomain(opts.clientsDomain)) {
    throw cfError('invalid_input', 'invalid clients domain');
  }
  const compatibilityDate = opts.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;
  if (!DATE_RE.test(compatibilityDate)) {
    throw cfError('invalid_input', 'invalid compatibility date');
  }
  const token = opts.token;
  const accountId = opts.accountId;
  const zoneId = opts.zoneId;
  const clientsDomain = opts.clientsDomain;
  const assetLimits = ASSET_LIMITS[opts.plan ?? 'free'];
  const maxWorkerBytes = Math.min(
    opts.maxWorkerBytes ?? WORKER_LIMITS.maxBytes,
    WORKER_LIMITS.cloudflareMaxBytes,
  );
  const maxStartupMs = Math.min(opts.maxStartupMs ?? WORKER_LIMITS.maxStartupMs, 1_000);
  const siteRateLimits = opts.siteRateLimits ?? true;
  const tokenKind = opts.tokenKind ?? 'auto';

  const http: HttpClient = createHttpClient({
    service: 'cloudflare',
    baseUrl: opts.apiBaseUrl ?? CLOUDFLARE_API_URL,
    defaultHeaders: { accept: 'application/json', 'user-agent': FORGE_USER_AGENT },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.random ? { random: opts.random } : {}),
    ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
    ...(opts.retryBaseMs !== undefined ? { retryBaseMs: opts.retryBaseMs } : {}),
    ...(opts.maxRetryWaitMs !== undefined ? { maxRetryWaitMs: opts.maxRetryWaitMs } : {}),
    timeoutMs: opts.timeoutMs ?? 60_000,
    ...(opts.onRetry ? { onRetry: opts.onRetry } : {}),
  });

  const bearer = async (): Promise<string> => `Bearer ${token}`;
  // One budget for every call of this client (the builder makes one client for the process).
  const budget =
    opts.requestBudget === null
      ? null
      : new RequestBudget(
          opts.requestBudget ?? API_REQUEST_BUDGET,
          opts.now ?? Date.now,
          opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        );

  /** Removes the token (and anything credential-shaped) from a text before it leaves the client. */
  function scrub(text: string, extra: readonly string[] = []): string {
    let out = text;
    for (const secret of [token, ...extra]) {
      if (secret.length >= 8) out = out.split(secret).join('[redacted]');
    }
    return redactSecrets(out);
  }

  type CallOptions = Omit<RequestOptions, 'authorization' | 'retryRateLimited'> & {
    /** Bearer of this call (the assets session JWT); default the API token. */
    sessionJwt?: string;
  };

  /** One request: API token (or session JWT), retries on idempotent calls only, scrubbed errors. */
  async function call(req: CallOptions): Promise<HttpResponse> {
    const { sessionJwt, ...rest } = req;
    const replayable =
      rest.method === 'GET' || rest.method === 'DELETE' || rest.idempotent === true;
    await budget?.take();
    try {
      return await http.request({
        ...rest,
        authorization: sessionJwt === undefined ? bearer : async () => `Bearer ${sessionJwt}`,
        retryRateLimited: replayable,
      });
    } catch (err) {
      if (err instanceof Error) {
        const extra = sessionJwt === undefined ? [] : [sessionJwt];
        err.message = scrub(err.message, extra);
        if (typeof err.stack === 'string') err.stack = scrub(err.stack, extra);
      }
      throw err;
    }
  }

  /** The envelope of an answer; `success: false` is a typed error. */
  function envelope(res: HttpResponse, what: string): z.infer<typeof EnvelopeSchema> {
    const parsed = EnvelopeSchema.safeParse(res.json);
    if (!parsed.success) {
      throw cfError('invalid_response', `unexpected Cloudflare response for ${what}`, {
        status: res.status,
      });
    }
    if (!parsed.data.success) {
      const api = readApiError(res.json);
      const detail = api.message ? `: ${scrub(api.message).slice(0, 200)}` : '';
      throw cfError(kindForApiCode(api.code), `Cloudflare ${what} failed${detail}`, {
        status: res.status,
        ...(api.code !== undefined ? { apiCode: api.code } : {}),
      });
    }
    return parsed.data;
  }

  function result<S extends z.ZodType>(schema: S, res: HttpResponse, what: string): z.infer<S> {
    const env = envelope(res, what);
    const parsed = schema.safeParse(env.result);
    if (!parsed.success) {
      throw cfError('invalid_response', `unexpected Cloudflare response for ${what}`, {
        status: res.status,
      });
    }
    return parsed.data;
  }

  /** The Cloudflare error code of a non-2xx answer kept by `allowStatus`. */
  function apiCodeOf(res: HttpResponse): string | undefined {
    return readApiError(res.json).code;
  }

  const accountPath = `/accounts/${accountId}`;

  function scriptPath(name: string, suffix = ''): string {
    assertForgeScriptName(name);
    return `${accountPath}/workers/scripts/${name}${suffix}`;
  }

  // --- token, account, zone -----------------------------------------------------------------

  async function verifyAt(kind: TokenKind): Promise<TokenStatus> {
    const path = kind === 'user' ? '/user/tokens/verify' : `${accountPath}/tokens/verify`;
    const res = await call({ method: 'GET', path });
    const body = result(TokenSchema, res, 'token verification');
    return { id: body.id, status: body.status, kind };
  }

  async function verifyToken(): Promise<TokenStatus> {
    if (tokenKind !== 'auto') return verifyAt(tokenKind);
    try {
      return await verifyAt('user');
    } catch (err) {
      // A user token and an account token each answer 401 on the other's route (spike V15).
      if (isCloudflareError(err) && (err.kind === 'auth' || err.kind === 'forbidden')) {
        return verifyAt('account');
      }
      throw err;
    }
  }

  async function getAccountSubdomain(): Promise<string> {
    const res = await call({ method: 'GET', path: `${accountPath}/workers/subdomain` });
    return result(SubdomainSchema, res, 'account subdomain').subdomain;
  }

  async function getZone(id: string): Promise<ZoneInfo> {
    if (typeof id !== 'string' || !ZONE_ID_RE.test(id)) {
      throw cfError('invalid_input', 'invalid Cloudflare zone id');
    }
    const res = await call({ method: 'GET', path: `/zones/${id}` });
    const zone = result(ZoneSchema, res, 'zone');
    return {
      id: zone.id,
      name: zone.name.toLowerCase(),
      status: zone.status,
      accountId: zone.account?.id ?? undefined,
    };
  }

  // --- scripts --------------------------------------------------------------------------------

  async function listScripts(o: { prefix?: string } = {}): Promise<ScriptSummary[]> {
    if (o.prefix !== undefined && !SCRIPT_PREFIX_RE.test(o.prefix)) {
      throw cfError('invalid_input', 'invalid script name prefix');
    }
    const res = await call({ method: 'GET', path: `${accountPath}/workers/scripts` });
    const env = envelope(res, 'script list');
    const list = ScriptListSchema.safeParse(env.result);
    if (!list.success) {
      throw cfError('invalid_response', 'unexpected Cloudflare response for script list', {
        status: res.status,
      });
    }
    const total = env.result_info?.total_count;
    if (
      (typeof total === 'number' && total > list.data.length) ||
      (env.result_info?.total_pages ?? 1) > 1
    ) {
      // A partial list would make a sweep miss scripts: refuse it.
      throw cfError('invalid_response', 'the Cloudflare script list is incomplete');
    }
    return list.data
      .filter(
        (s) => isForgeScriptName(s.id) && (o.prefix === undefined || s.id.startsWith(o.prefix)),
      )
      .map((s) => ({
        name: s.id,
        createdOn: s.created_on ?? undefined,
        modifiedOn: s.modified_on ?? undefined,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async function listPreviewScripts(slug: string): Promise<ScriptSummary[]> {
    siteScript(slug);
    const all = await listScripts({ prefix: 'pv-' });
    return all.filter((s) => isPreviewOf(s.name, slug));
  }

  async function scriptExists(name: string): Promise<boolean> {
    const res = await call({
      method: 'GET',
      path: scriptPath(name, '/settings'),
      allowStatus: [404],
    });
    if (res.status === 404) {
      const code = apiCodeOf(res);
      if (code === CF_SCRIPT_NOT_FOUND) return false;
      // Another 404 (a wrong account or route) is not "absent": creating a stub would be wrong.
      throw cfError('not_found', 'Cloudflare script settings failed with 404', {
        status: 404,
        ...(code !== undefined ? { apiCode: code } : {}),
      });
    }
    envelope(res, 'script settings');
    return true;
  }

  async function putStub(name: string): Promise<void> {
    assertAnnotations(STUB_ANNOTATIONS);
    const metadata = {
      main_module: STUB_WORKER.name,
      compatibility_date: compatibilityDate,
      compatibility_flags: [],
      bindings: [],
      annotations: { ...STUB_ANNOTATIONS },
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append(
      STUB_WORKER.name,
      new File([toBytes(STUB_WORKER.content)], STUB_WORKER.name, {
        type: 'application/javascript+module',
      }),
    );
    // Never replayed: a PUT deploys at once, a replay over a real site would replace it.
    const res = await call({
      method: 'PUT',
      path: scriptPath(name),
      rawBody: await multipart(form),
    });
    result(z.object({ id: z.string().nullish() }).nullish(), res, 'script creation');
  }

  async function ensureScript(name: string): Promise<{ created: boolean }> {
    assertForgeScriptName(name);
    if (await scriptExists(name)) return { created: false };
    await putStub(name);
    // A new script has workers.dev off by default (spike V16): set it explicitly anyway.
    await setSubdomain(name, { enabled: false });
    return { created: true };
  }

  async function deleteScript(name: string): Promise<boolean> {
    const res = await call({
      method: 'DELETE',
      path: scriptPath(name),
      query: { force: true },
      allowStatus: [404],
    });
    if (res.status === 404) {
      if (apiCodeOf(res) === CF_SCRIPT_NOT_FOUND) return false;
      throw cfError('not_found', 'Cloudflare script deletion failed with 404', {
        status: 404,
      });
    }
    envelope(res, 'script deletion');
    return true;
  }

  // --- workers.dev ---------------------------------------------------------------------------

  async function getSubdomain(name: string): Promise<ScriptSubdomain> {
    const res = await call({ method: 'GET', path: scriptPath(name, '/subdomain') });
    const body = result(ScriptSubdomainSchema, res, 'script subdomain');
    return { enabled: body.enabled, previewsEnabled: body.previews_enabled };
  }

  async function setSubdomain(
    name: string,
    setting: { enabled: boolean },
  ): Promise<ScriptSubdomain> {
    if (typeof setting?.enabled !== 'boolean') {
      throw cfError('invalid_input', 'invalid workers.dev setting');
    }
    if ((setting as { previewsEnabled?: unknown }).previewsEnabled !== undefined) {
      throw cfError('invalid_input', 'native preview URLs are never enabled');
    }
    const res = await call({
      method: 'POST',
      path: scriptPath(name, '/subdomain'),
      body: { enabled: setting.enabled, previews_enabled: false },
      idempotent: true,
    });
    const body = result(ScriptSubdomainSchema, res, 'script subdomain');
    if (body.enabled !== setting.enabled || body.previews_enabled !== false) {
      throw cfError('invalid_response', 'Cloudflare did not apply the workers.dev setting');
    }
    return { enabled: body.enabled, previewsEnabled: body.previews_enabled };
  }

  // --- assets --------------------------------------------------------------------------------

  async function startAssetsSession(
    name: string,
    manifest: Readonly<Record<string, AssetManifestEntry>>,
  ): Promise<AssetsSession> {
    const res = await call({
      method: 'POST',
      path: scriptPath(name, '/assets-upload-session'),
      body: { manifest },
      // Starting a session again only gives another session.
      idempotent: true,
    });
    const body = result(AssetsSessionSchema, res, 'assets upload session');
    return { jwt: body.jwt, buckets: body.buckets ?? [] };
  }

  async function uploadAssetBucket(
    sessionJwt: string,
    parts: ReadonlyArray<{ hash: string; content: Uint8Array; contentType: string }>,
  ): Promise<BucketResult> {
    if (typeof sessionJwt !== 'string' || sessionJwt.length < 8 || /\s/.test(sessionJwt)) {
      throw cfError('invalid_input', 'invalid assets session token');
    }
    if (parts.length === 0) throw cfError('invalid_input', 'empty assets bucket');
    for (const part of parts) {
      if (!ASSET_HASH_RE.test(part.hash)) {
        throw cfError('invalid_input', 'invalid asset hash');
      }
    }
    const res = await call({
      method: 'POST',
      path: `${accountPath}/workers/assets/upload`,
      query: { base64: true },
      // One buffer for the bucket, replayed as it is on a retry.
      rawBody: encodeAssetBucket(parts, `forge-assets-${randomBytes(12).toString('hex')}`),
      sessionJwt,
      // Content-addressed: uploading the same bytes again is harmless.
      idempotent: true,
    });
    const body = result(BucketResultSchema, res, 'assets upload');
    const jwt = body?.jwt ?? null;
    return { completionJwt: jwt !== null && jwt !== '' ? jwt : null };
  }

  async function uploadAssets(name: string, files: readonly AssetFile[]): Promise<UploadedAssets> {
    assertForgeScriptName(name);
    return uploadAssetFiles({ startAssetsSession, uploadAssetBucket }, name, files, {
      limits: assetLimits,
    });
  }

  // --- versions and deployments --------------------------------------------------------------

  /** Checks the text bindings of a site version (the same rules as site-env.ts). */
  function checkBindings(bindings: readonly SiteWorkerBinding[]): Array<Record<string, string>> {
    const seen = new Set<string>();
    return bindings.map((b) => {
      if (b === null || typeof b !== 'object' || typeof b.name !== 'string') {
        throw cfError('invalid_input', 'invalid binding');
      }
      const problem = projectEnvProblem(b.name, b.text);
      if (problem !== undefined) throw cfError('invalid_input', problem);
      if (b.type !== siteBindingTypeFor(b.name)) {
        throw cfError('invalid_input', `wrong binding type for ${b.name}`);
      }
      if (seen.has(b.name)) {
        throw cfError('invalid_input', `duplicate binding ${b.name}`);
      }
      seen.add(b.name);
      return { type: b.type, name: b.name, text: b.text };
    });
  }

  /**
   * The `ratelimit` bindings of a site version (wrangler's form: name, namespace id, simple
   * limit and period). Checked whether or not they are sent: a bad rule is a bug.
   */
  function checkRateLimits(rules: readonly SiteRateLimit[]): Array<Record<string, unknown>> {
    if (!Array.isArray(rules) || rules.length > 10) {
      throw cfError('invalid_input', 'invalid rate-limit bindings');
    }
    const names = new Set<string>();
    const namespaces = new Set<string>();
    return rules.map((rule) => {
      const problem = siteRateLimitProblem(rule);
      if (problem !== undefined) throw cfError('invalid_input', problem);
      if (names.has(rule.binding) || namespaces.has(rule.namespaceId)) {
        throw cfError('invalid_input', `duplicate rate-limit binding ${rule.binding}`);
      }
      names.add(rule.binding);
      namespaces.add(rule.namespaceId);
      return {
        type: 'ratelimit',
        name: rule.binding,
        namespace_id: rule.namespaceId,
        simple: { limit: rule.limit, period: rule.period },
      };
    });
  }

  async function uploadVersion(name: string, input: VersionInput): Promise<WorkerVersion> {
    assertForgeScriptName(name);
    assertAnnotations(input.annotations as unknown as Record<string, unknown>);
    if (!input.annotations['workers/message'] || !input.annotations['workers/tag']) {
      throw cfError('invalid_input', 'a version needs its message and tag');
    }
    const modules = input.modules;
    if (
      !Array.isArray(modules) ||
      modules.length === 0 ||
      modules.length > WORKER_LIMITS.maxModules
    ) {
      throw cfError('invalid_input', 'invalid module list');
    }
    const names = new Set<string>();
    let total = 0;
    const encoded = modules.map((m) => {
      if (typeof m.name !== 'string' || !MODULE_NAME_RE.test(m.name) || m.name.includes('..')) {
        throw cfError('invalid_input', 'invalid module name');
      }
      const type = moduleContentType(m.name);
      if (type === null) {
        throw cfError('invalid_input', `module type not allowed: ${m.name}`);
      }
      if (names.has(m.name)) throw cfError('invalid_input', 'duplicate module');
      names.add(m.name);
      const bytes = toBytes(m.content);
      total += bytes.byteLength;
      return { name: m.name, type, bytes };
    });
    if (
      !names.has(input.mainModule) ||
      moduleContentType(input.mainModule) !== 'application/javascript+module'
    ) {
      throw cfError('invalid_input', 'the main module must be an ES module of the version');
    }
    if (total > maxWorkerBytes) {
      throw cfError('invalid_input', `Worker modules too large (${total} bytes)`, {
        apiCode: SITE_BUNDLE_TOO_LARGE,
      });
    }
    const flags = input.compatibilityFlags ?? SITE_COMPATIBILITY_FLAGS;
    if (!flags.every((f) => COMPAT_FLAG_RE.test(f))) {
      throw cfError('invalid_input', 'invalid compatibility flag');
    }
    const bindings: Array<Record<string, string>> = checkBindings(input.bindings ?? []);
    if (previewSlugOf(name) !== null) {
      // Decided by the Worker name, never by the caller.
      bindings.push({ type: 'plain_text', name: SITE_PREVIEW_BINDING, text: '1' });
    }
    const rateLimitBindings = checkRateLimits(input.rateLimits ?? []);
    let assets: Record<string, unknown> | undefined;
    if (input.assets !== undefined) {
      if (typeof input.assets.jwt !== 'string' || input.assets.jwt.length < 8) {
        throw cfError('invalid_input', 'invalid assets completion token');
      }
      assertAssetsConfig(input.assets.config);
      bindings.push({ type: 'assets', name: ASSETS_BINDING });
      assets = {
        jwt: input.assets.jwt,
        config: {
          _headers: input.assets.config.headers,
          run_worker_first: [...input.assets.config.runWorkerFirst],
        },
      };
    }
    const metadata = {
      main_module: input.mainModule,
      compatibility_date: compatibilityDate,
      compatibility_flags: [...flags],
      bindings: [...bindings, ...(siteRateLimits ? rateLimitBindings : [])],
      annotations: { ...input.annotations },
      ...(assets !== undefined ? { assets } : {}),
      observability: { enabled: input.observability ?? true },
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    for (const m of encoded) form.append(m.name, new File([m.bytes], m.name, { type: m.type }));
    const res = await call({
      method: 'POST',
      path: scriptPath(name, '/versions'),
      rawBody: await multipart(form),
    });
    const body = result(VersionSchema, res, 'version upload');
    const version: WorkerVersion = {
      id: body.id,
      number: body.number ?? undefined,
      startupTimeMs: body.startup_time_ms ?? undefined,
    };
    if (version.startupTimeMs !== undefined && version.startupTimeMs > maxStartupMs) {
      throw cfError(
        'validation',
        `Worker startup takes ${version.startupTimeMs} ms, above ${maxStartupMs} ms (version ${version.id} must not be deployed)`,
        { apiCode: SITE_STARTUP_TOO_SLOW },
      );
    }
    return version;
  }

  async function uploadMaintenanceVersion(
    name: string,
    launchpadId: string,
  ): Promise<WorkerVersion> {
    if (siteSlugOf(name) === null) {
      throw cfError('invalid_input', 'the maintenance page goes on a production Worker only');
    }
    return uploadVersion(name, {
      modules: [MAINTENANCE_WORKER],
      mainModule: MAINTENANCE_WORKER.name,
      annotations: cutAnnotations(launchpadId),
      bindings: [],
      compatibilityFlags: [],
      observability: false,
    });
  }

  function assertVersionId(id: string): void {
    if (typeof id !== 'string' || !VERSION_ID_RE.test(id)) {
      throw cfError('invalid_input', 'invalid version id');
    }
  }

  async function getVersion(name: string, versionId: string): Promise<WorkerVersionDetail> {
    assertVersionId(versionId);
    const res = await call({ method: 'GET', path: scriptPath(name, `/versions/${versionId}`) });
    const body = result(VersionDetailSchema, res, 'version');
    if (body.id !== versionId) {
      throw cfError('invalid_response', 'Cloudflare answered another version');
    }
    return {
      id: body.id,
      number: body.number ?? undefined,
      annotations: {
        message: body.annotations?.['workers/message'] ?? undefined,
        tag: body.annotations?.['workers/tag'] ?? undefined,
      },
      bindings: (body.resources?.bindings ?? []).map((b) => ({ type: b.type, name: b.name })),
    };
  }

  function toDeployment(d: z.infer<typeof DeploymentSchema>): WorkerDeployment {
    return {
      id: d.id,
      createdOn: d.created_on ?? undefined,
      strategy: d.strategy,
      versions: d.versions.map((v) => ({ versionId: v.version_id, percentage: v.percentage })),
      message: d.annotations?.['workers/message'] ?? undefined,
    };
  }

  async function listDeployments(name: string): Promise<WorkerDeployment[]> {
    const res = await call({ method: 'GET', path: scriptPath(name, '/deployments') });
    const body = result(DeploymentListSchema, res, 'deployment list');
    const time = (d: WorkerDeployment): number => {
      const t = d.createdOn === undefined ? NaN : Date.parse(d.createdOn);
      return Number.isNaN(t) ? -Infinity : t;
    };
    // Newest first; the API already lists them so, a stable sort keeps its order on ties.
    return body.deployments.map(toDeployment).sort((a, b) => time(b) - time(a));
  }

  async function getActiveDeployment(name: string): Promise<WorkerDeployment | null> {
    return (await listDeployments(name))[0] ?? null;
  }

  async function deployVersion(
    name: string,
    versionId: string,
    o: { message?: string } = {},
  ): Promise<WorkerDeployment> {
    assertForgeScriptName(name);
    assertVersionId(versionId);
    const annotations = o.message === undefined ? undefined : { 'workers/message': o.message };
    if (annotations !== undefined) assertAnnotations(annotations);
    const res = await call({
      method: 'POST',
      path: scriptPath(name, '/deployments'),
      body: {
        strategy: 'percentage',
        versions: [{ version_id: versionId, percentage: 100 }],
        ...(annotations !== undefined ? { annotations } : {}),
      },
    });
    const deployment = toDeployment(result(DeploymentSchema, res, 'deployment'));
    const only = deployment.versions.length === 1 ? deployment.versions[0] : undefined;
    if (only?.versionId !== versionId || only.percentage !== 100) {
      throw cfError(
        'invalid_response',
        'Cloudflare deployed something else than the version at 100 %',
      );
    }
    return deployment;
  }

  // --- custom domains ------------------------------------------------------------------------

  function toCustomDomain(d: z.infer<typeof CustomDomainSchema>): CustomDomain {
    return {
      id: d.id,
      hostname: d.hostname.toLowerCase(),
      service: d.service,
      zoneId: d.zone_id,
      zoneName: d.zone_name ?? undefined,
      environment: d.environment ?? undefined,
      certId: d.cert_id ?? undefined,
    };
  }

  async function attachCustomDomain(slug: string): Promise<CustomDomain> {
    if (zoneId === undefined || clientsDomain === undefined) {
      throw cfError('invalid_input', 'custom domains need CF_CLIENTS_ZONE_ID and CLIENTS_DOMAIN');
    }
    const hostname = customHost(slug, clientsDomain);
    const service = siteScript(slug);
    const res = await call({
      method: 'PUT',
      path: `${accountPath}/workers/domains`,
      body: { hostname, service, zone_id: zoneId, environment: 'production' },
      // An upsert of the same record.
      idempotent: true,
    });
    const domain = toCustomDomain(result(CustomDomainSchema, res, 'custom domain'));
    if (domain.hostname !== hostname || domain.service !== service || domain.zoneId !== zoneId) {
      throw cfError('invalid_response', 'Cloudflare attached the custom domain to something else');
    }
    return domain;
  }

  async function listCustomDomains(
    filter: { hostname?: string; service?: string } = {},
  ): Promise<CustomDomain[]> {
    const query: Record<string, QueryValue> = {};
    if (zoneId !== undefined) query.zone_id = zoneId;
    if (filter.hostname !== undefined) {
      if (!/^[a-z0-9.-]{4,253}$/.test(filter.hostname)) {
        throw cfError('invalid_input', 'invalid hostname');
      }
      query.hostname = filter.hostname;
    }
    if (filter.service !== undefined) {
      assertForgeScriptName(filter.service);
      query.service = filter.service;
    }
    const res = await call({ method: 'GET', path: `${accountPath}/workers/domains`, query });
    const list = result(z.array(CustomDomainSchema), res, 'custom domain list').map(toCustomDomain);
    // The filters are applied again here: an API that ignored one must not widen the answer.
    return list.filter(
      (d) =>
        (zoneId === undefined || d.zoneId === zoneId) &&
        (filter.hostname === undefined || d.hostname === filter.hostname) &&
        (filter.service === undefined || d.service === filter.service),
    );
  }

  async function detachCustomDomain(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !DOMAIN_ID_RE.test(id)) {
      throw cfError('invalid_input', 'invalid custom domain id');
    }
    const res = await call({
      method: 'DELETE',
      path: `${accountPath}/workers/domains/${id}`,
      allowStatus: [404],
    });
    if (res.status === 404) return false;
    envelope(res, 'custom domain deletion');
    return true;
  }

  return {
    accountId,
    verifyToken,
    getAccountSubdomain,
    getZone,
    listScripts,
    listPreviewScripts,
    scriptExists,
    ensureScript,
    deleteScript,
    getSubdomain,
    setSubdomain,
    startAssetsSession,
    uploadAssetBucket,
    uploadAssets,
    uploadVersion,
    uploadMaintenanceVersion,
    getVersion,
    listDeployments,
    getActiveDeployment,
    deployVersion,
    attachCustomDomain,
    listCustomDomains,
    detachCustomDomain,
  };
}

/** Error kind of a `success: false` answer, from the first Cloudflare error code. */
function kindForApiCode(code: string | undefined): ServiceErrorKind {
  if (code === CF_SCRIPT_NOT_FOUND) return 'not_found';
  // 10000 Authentication error, 1000 Invalid API Token.
  if (code === '10000' || code === '1000') return 'auth';
  // 9109 Unauthorized to access requested resource.
  if (code === '9109') return 'forbidden';
  return 'unexpected';
}
