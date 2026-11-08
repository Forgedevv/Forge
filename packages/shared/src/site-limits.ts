/**
 * Per-client rate limits of the FORGE site Worker (client sites on Cloudflare Workers, design B).
 *
 * The API routes of a client site (`/api/coins`, `/api/upload`) call the FORGE RPC relay with the
 * site's server token: a flood of one site's routes spends that launchpad's relay budget (and,
 * with enough sites, the relay's whole server budget). Before any route handler runs, the site
 * Worker (apps/launchpad-template/src/forge/worker/site-worker.ts) counts the request against a
 * Cloudflare Workers Rate Limiting binding, keyed on the client: the site host and the client's
 * address bucket (`cf-connecting-ip`, IPv4 as is, IPv6 by its /64). Over the limit it answers 429
 * and the handler never runs.
 *
 * The FORGE builder adds one `ratelimit` binding per entry to every site version it uploads
 * (apps/builder/src/cloudflare/client.ts), never read from the site's files; the site Worker reads
 * the same entries. Both sides import this list, so the names and limits cannot drift apart.
 *
 * The limits are far above what a real visitor sends (a page polls `/api/coins` a few times a
 * minute per open tab; a coin creation is one to three `/api/upload` calls), with room for many
 * visitors behind one carrier address. Cloudflare counts per location and the count is eventually
 * consistent: a limit, not an exact quota. `namespaceId` is shared by every site Worker of the
 * account; the key holds the site host, so each site has its own counters. Without the binding (an
 * older version, or the builder's `CF_SITE_RATE_LIMITS=off`) the site Worker logs it once and keeps
 * the best-effort in-memory limits of the route handlers.
 */

export interface SiteRateLimit {
  /** Name of the binding in the Worker (`env.<binding>`). */
  readonly binding: string;
  /** API routes counted against it (exact paths). */
  readonly routes: readonly string[];
  /** Namespace of the counters in the Cloudflare account: a positive integer, as text. */
  readonly namespaceId: string;
  /** Requests allowed per key and per period. */
  readonly limit: number;
  /** Length of the period in seconds: 10 or 60, the only values Cloudflare accepts. */
  readonly period: 10 | 60;
}

export const SITE_RATE_LIMITS: readonly SiteRateLimit[] = Object.freeze([
  Object.freeze({
    binding: 'FORGE_RATE_LIMIT_COINS',
    routes: Object.freeze(['/api/coins']),
    namespaceId: '7301',
    // 5 per second per client address and site: a visitor's tabs poll a few times a minute.
    limit: 300,
    period: 60,
  } as const),
  Object.freeze({
    binding: 'FORGE_RATE_LIMIT_UPLOAD',
    routes: Object.freeze(['/api/upload']),
    namespaceId: '7302',
    // A coin creation is one to three calls (prepare, then a rebuild if the wallet was slow).
    limit: 30,
    period: 60,
  } as const),
]);

/** Name of a rate-limit binding: upper case, `FORGE_RATE_LIMIT_` prefix. */
export const SITE_RATE_LIMIT_BINDING_RE = /^FORGE_RATE_LIMIT_[A-Z0-9_]{1,40}$/;

/** The rate limit an API route is counted against, or undefined. */
export function siteRateLimitFor(path: string): SiteRateLimit | undefined {
  return SITE_RATE_LIMITS.find((rule) => rule.routes.includes(path));
}

/** Key of one client of one site: `<host>|<address bucket>` (the namespace is account-wide). */
export function siteRateLimitKey(host: string, addressBucket: string): string {
  return `${host.toLowerCase()}|${addressBucket}`;
}

/** Why `rule` is not a valid rate-limit binding, or undefined (checked before an upload). */
export function siteRateLimitProblem(rule: SiteRateLimit): string | undefined {
  if (!SITE_RATE_LIMIT_BINDING_RE.test(rule.binding)) return 'invalid rate-limit binding name';
  if (!/^[1-9]\d{0,9}$/.test(rule.namespaceId)) return 'invalid rate-limit namespace id';
  if (!Number.isInteger(rule.limit) || rule.limit < 1 || rule.limit > 100_000) {
    return 'invalid rate limit';
  }
  if (rule.period !== 10 && rule.period !== 60) return 'invalid rate-limit period';
  if (
    !Array.isArray(rule.routes) ||
    rule.routes.length === 0 ||
    !rule.routes.every((r) => /^\/api\/[a-z0-9-]{1,40}$/.test(r))
  ) {
    return 'invalid rate-limit routes';
  }
  return undefined;
}
