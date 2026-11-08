/*
 * Which browser origins may call the relay (CORS), and the cached launchpad directory behind it.
 *
 * Allowed origins:
 * - the FORGE site (origin of NEXT_PUBLIC_APP_URL);
 * - outside production only: http://localhost:<port>, http://127.0.0.1:<port>, http://[::1]:<port>;
 * - client sites: exactly `https://<slug>.<CLIENTS_DOMAIN>` (one label, default port) where `slug`
 *   is an active launchpad (status draft or live), or a sleeping one (kind `sleeping`): a sleeping
 *   site serves a static page whose one action is the creator fee claim (decision D29), so the
 *   relay serves it the claim's methods only (handler.ts, SLEEPING_SITE_METHODS). Disabled sites
 *   are cut off. `<CLIENTS_DOMAIN>` is a zone of the FORGE Cloudflare account, whose names only
 *   the builder creates (Workers custom domains, no wildcard record);
 * - client sites at their recorded host: exactly `https://<site_host>` (default port), where
 *   `launchpads.site_host` is the production host the builder recorded when the site went live
 *   (migrations 0011 and 0018), when it is a host that launchpad may have (trustedSiteHost,
 *   site-hosts.ts): `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev` (derived from the slug itself:
 *   a wrong row cannot point at another site), `<slug>.<CLIENTS_DOMAIN>`, or, while
 *   FORGE_TRUST_VERCEL_HOSTS is on (devnet transition), the `*.vercel.app` alias recorded before
 *   the move to Cloudflare. Same status rules as the slug: draft and live sites get every method,
 *   sleeping ones the claim's methods only, disabled ones nothing; a host only ever speaks for its
 *   own launchpad. A cleared host stops being trusted within 2 TTLs, even when the database cannot
 *   be read (CachedDirectoryOptions.siteOriginsMaxStaleMs);
 * - client previews: the exact origin of `jobs.preview_url` for jobs waiting for the client's
 *   approval (`preview_ready`), when its host is a preview of that launchpad:
 *   `pv-<slug>-<12 x [a-z2-7]>.<CF_WORKERS_SUBDOMAIN>.workers.dev` (or a Vercel preview while
 *   FORGE_TRUST_VERCEL_HOSTS is on). Previews are never matched by pattern alone: the URL must be
 *   the one the builder recorded for a job awaiting approval, and the job leaving `preview_ready`
 *   revokes it.
 *
 * Everything else, including `Origin: null`, is refused. Origins are compared after exact
 * canonicalisation (`new URL(origin).origin === origin`).
 */

export interface DirectorySnapshot {
  /** Slugs of launchpads whose site may call the relay (draft or live). */
  activeSlugs: ReadonlySet<string>;
  /**
   * Slugs of sleeping launchpads: their site may call the relay from the browser for the creator
   * fee claim only. Never used by the server-token tier (no uploads while sleeping).
   */
  sleepingSlugs: ReadonlySet<string>;
  /**
   * Exact site origin `https://<site_host>` -> slug of its launchpad, for listed launchpads (active
   * or sleeping) with a recorded host. Which tier the origin gets is decided by the slug's status
   * (activeSlugs / sleepingSlugs), exactly as for `https://<slug>.<CLIENTS_DOMAIN>`.
   */
  siteOrigins: ReadonlyMap<string, string>;
  /** Exact preview origin -> slug of its launchpad. */
  previewOrigins: ReadonlyMap<string, string>;
  loadedAt: number;
}

export interface LaunchpadDirectory {
  /**
   * The current snapshot (cached). Throws DirectoryUnavailableError when no snapshot fresh
   * enough could be loaded: client origins are then refused (fail closed).
   */
  snapshot(): Promise<DirectorySnapshot>;
  /**
   * A fresh snapshot for an origin the current one does not allow: a site that went live or a
   * preview published since the last load would otherwise be refused until the TTL runs out. It
   * reloads only when the current snapshot is older than the recheck interval (unknown origins
   * cost at most one load per interval) and resolves to null when it did not reload or failed.
   */
  recheck?(): Promise<DirectorySnapshot | null>;
}

export class DirectoryUnavailableError extends Error {
  constructor() {
    super('launchpad directory unavailable');
    this.name = 'DirectoryUnavailableError';
  }
}

export type SnapshotLoader = () => Promise<Omit<DirectorySnapshot, 'loadedAt'>>;

export interface CachedDirectoryOptions {
  /** A snapshot younger than this is served without a refresh. */
  ttlMs?: number;
  /** When refreshing fails, an older snapshot is still served up to this age. */
  maxStaleMs?: number;
  /**
   * Shorter limit for the recorded site hosts (`siteOrigins`): a host cleared in the database
   * (a deleted Vercel project, whose `*.vercel.app` name anyone may then claim, or a deleted
   * Worker) must stop being trusted quickly. Past this age a snapshot is refreshed before it is served, and when that
   * fails it is served without its site hosts (slugs and previews kept up to `maxStaleMs`).
   * Default: twice the TTL, at most `maxStaleMs`.
   */
  siteOriginsMaxStaleMs?: number;
  /** After a failed load, no new attempt before this delay (protects a struggling database). */
  failureBackoffMs?: number;
  /** `recheck` reloads only a snapshot at least this old (default 10 s, at most the TTL). */
  recheckMinAgeMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

const NO_SITE_ORIGINS: ReadonlyMap<string, string> = new Map();

/** Snapshot cache with single-flight refresh and stale-on-error. */
export class CachedLaunchpadDirectory implements LaunchpadDirectory {
  private current: DirectorySnapshot | null = null;
  private pending: Promise<DirectorySnapshot> | null = null;
  private lastFailureAt = Number.NEGATIVE_INFINITY;
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly siteOriginsMaxStaleMs: number;
  private readonly failureBackoffMs: number;
  private readonly recheckMinAgeMs: number;
  private readonly now: () => number;

  constructor(
    private readonly loader: SnapshotLoader,
    private readonly options: CachedDirectoryOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxStaleMs = options.maxStaleMs ?? 15 * 60_000;
    this.siteOriginsMaxStaleMs = Math.min(
      options.siteOriginsMaxStaleMs ?? 2 * this.ttlMs,
      this.maxStaleMs,
    );
    this.failureBackoffMs = options.failureBackoffMs ?? 5_000;
    this.recheckMinAgeMs = Math.min(options.recheckMinAgeMs ?? 10_000, this.ttlMs);
    this.now = options.now ?? Date.now;
  }

  async snapshot(): Promise<DirectorySnapshot> {
    const now = this.now();
    const current = this.current;
    if (current && now - current.loadedAt < this.ttlMs) return current;
    const usableStale = current && now - current.loadedAt < this.maxStaleMs ? current : null;
    if (now - this.lastFailureAt < this.failureBackoffMs) {
      if (usableStale) return this.servable(usableStale, now);
      throw new DirectoryUnavailableError();
    }
    const refresh = this.refresh();
    // A stale snapshot whose site hosts are still recent enough is served while a refresh runs
    // in the background; an older one waits for the refresh.
    if (usableStale && now - usableStale.loadedAt < this.siteOriginsMaxStaleMs) {
      refresh.catch(() => undefined);
      return usableStale;
    }
    try {
      return await refresh;
    } catch {
      if (usableStale) return this.servable(usableStale, this.now());
      throw new DirectoryUnavailableError();
    }
  }

  async recheck(): Promise<DirectorySnapshot | null> {
    const now = this.now();
    const current = this.current;
    if (!current || now - current.loadedAt < this.recheckMinAgeMs) return null;
    if (now - this.lastFailureAt < this.failureBackoffMs) return null;
    try {
      return await this.refresh();
    } catch {
      return null;
    }
  }

  /** A stale snapshot as it may be served at `now`: without its site hosts once too old. */
  private servable(snapshot: DirectorySnapshot, now: number): DirectorySnapshot {
    if (now - snapshot.loadedAt < this.siteOriginsMaxStaleMs) return snapshot;
    return { ...snapshot, siteOrigins: NO_SITE_ORIGINS };
  }

  private refresh(): Promise<DirectorySnapshot> {
    if (this.pending) return this.pending;
    const run = (async () => {
      try {
        const loaded = await this.loader();
        const snapshot: DirectorySnapshot = { ...loaded, loadedAt: this.now() };
        this.current = snapshot;
        return snapshot;
      } catch (error) {
        this.lastFailureAt = this.now();
        this.options.onError?.(error);
        throw error;
      } finally {
        this.pending = null;
      }
    })();
    this.pending = run;
    return run;
  }
}

export interface OriginPolicy {
  appOrigin: string | null;
  clientsDomain: string | null;
  allowLocalhost: boolean;
}

export type OriginDecision =
  | { allowed: true; kind: 'forge' | 'local'; origin: string }
  | { allowed: true; kind: 'client' | 'sleeping' | 'preview'; origin: string; slug: string }
  | { allowed: false; reason: 'malformed' | 'unknown' | 'directory_unavailable' };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SLUG_RE = /^[a-z0-9-]{3,32}$/;

/** Canonical origin or null when the header is not exactly `scheme://host[:port]`. */
export function canonicalOrigin(raw: string): URL | null {
  if (raw.length > 300 || raw === 'null') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.origin !== raw) return null;
  return url;
}

/** Slug of a client-site origin `https://<slug>.<clientsDomain>`, or null. */
export function clientSlugOf(url: URL, clientsDomain: string | null): string | null {
  if (!clientsDomain || url.protocol !== 'https:' || url.port !== '') return null;
  const suffix = `.${clientsDomain}`;
  const host = url.hostname;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  return SLUG_RE.test(label) ? label : null;
}

/** Draft and live: every tier of a client site; sleeping: the claim only; anything else: refused. */
function bySlugStatus(snapshot: DirectorySnapshot, origin: string, slug: string): OriginDecision {
  if (snapshot.activeSlugs.has(slug)) return { allowed: true, kind: 'client', origin, slug };
  if (snapshot.sleepingSlugs.has(slug)) return { allowed: true, kind: 'sleeping', origin, slug };
  return { allowed: false, reason: 'unknown' };
}

export async function decideOrigin(
  raw: string,
  policy: OriginPolicy,
  directory: LaunchpadDirectory | null,
): Promise<OriginDecision> {
  const url = canonicalOrigin(raw);
  if (!url) return { allowed: false, reason: 'malformed' };
  const origin = url.origin;
  if (policy.appOrigin !== null && origin === policy.appOrigin) {
    return { allowed: true, kind: 'forge', origin };
  }
  if (policy.allowLocalhost && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) {
    return { allowed: true, kind: 'local', origin };
  }
  const slug = clientSlugOf(url, policy.clientsDomain);
  const maybePreview = url.protocol === 'https:';
  if (slug === null && !maybePreview) return { allowed: false, reason: 'unknown' };
  if (!directory) return { allowed: false, reason: 'directory_unavailable' };
  let snapshot: DirectorySnapshot;
  try {
    snapshot = await directory.snapshot();
  } catch {
    return { allowed: false, reason: 'directory_unavailable' };
  }
  const decide = (current: DirectorySnapshot): OriginDecision =>
    slug !== null ? bySlugStatus(current, origin, slug) : byRecordedOrigin(current, url, origin);
  const decision = decide(snapshot);
  if (decision.allowed || !directory.recheck) return decision;
  // Not in this snapshot: maybe a site that just went live, or a preview just published.
  const fresh = await directory.recheck();
  return fresh ? decide(fresh) : decision;
}

/** A recorded site host (exact origin, https, default port) or a preview waiting for approval. */
function byRecordedOrigin(snapshot: DirectorySnapshot, url: URL, origin: string): OriginDecision {
  const siteSlug = url.port === '' ? snapshot.siteOrigins.get(origin) : undefined;
  if (siteSlug !== undefined) return bySlugStatus(snapshot, origin, siteSlug);
  const previewSlug = snapshot.previewOrigins.get(origin);
  return previewSlug !== undefined
    ? { allowed: true, kind: 'preview', origin, slug: previewSlug }
    : { allowed: false, reason: 'unknown' };
}
