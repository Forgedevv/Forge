import {
  PREVIEW_ROBOTS_HEADER,
  siteRateLimitFor,
  siteRateLimitKey,
  siteSecurityHeaders,
  type SiteHeader,
  type SiteRateLimit,
} from '@forge/shared';
import { ipBucket } from '../ip-bucket';
import { CLIENT_ADDRESS_HEADER, runApiHandler, type ApiHandler } from './adapter';

/**
 * LOCKED ZONE. SERVER ONLY. The FORGE site Worker (Cloudflare Workers, design B): the pages of the
 * site are a static export served as Workers static assets, and this Worker only sees what is not
 * an asset. Only FORGE code runs here (this folder, the two locked API routes and what they
 * import from `src/forge/`, and npm packages; checked on every bundle by `build.mjs`): no code of
 * the site's free zones.
 *
 * Routing (`run_worker_first: ["/api/*"]` in the version's assets config):
 * - `/api/coins`, `/api/upload`: first the per-client rate limit of the route (`SITE_RATE_LIMITS`
 *   of `@forge/shared`, a Cloudflare Rate Limiting binding the FORGE builder adds to the version,
 *   keyed on the site host and the `cf-connecting-ip` bucket: IPv4 as is, IPv6 by /64): over it,
 *   429 and the handler never runs. Without the binding (or when it fails) the request goes on and
 *   the route keeps its best-effort in-memory limits; this is logged once per isolate. Then the
 *   handlers of `src/pages/api/`, unchanged, through the request/response adapter (`adapter.ts`).
 *   Their modules are loaded on the first API request of an isolate, after the bindings are
 *   copied into `process.env`;
 * - any other `/api` path: 404 `{ error }`;
 * - `/token/<id>`: the static shell of the coin page (`/token/%5BtokenId%5D`, the exported
 *   `token/[tokenId].html`; the page reads the mint from the URL in the browser). The encoded
 *   path is requested directly: the literal `[tokenId]` path answers a redirect that would lose
 *   the mint;
 * - anything else: the static assets (`ASSETS`), and the exported `404` page with status 404 when
 *   nothing matches.
 *
 * Every response of this Worker carries the security headers of `siteSecurityHeaders(false, env)`
 * (`@forge/shared`, the same values the builder sends for the assets), plus `X-Robots-Tag: noindex`
 * when the `FORGE_SITE_PREVIEW` binding is `1`, and never a `Set-Cookie` (all client sites share
 * one registrable domain under `workers.dev`: a cookie of one would reach every other).
 *
 * `GET /api/coins` answers are kept in the Cloudflare cache (`caches.default`) for the
 * `s-maxage` the handler sets (lists 15 s, one coin 10 s): Workers responses are not cached by
 * the CDN, and the handler's in-memory cache is per isolate (it stays: it is the only cache when
 * the Cache API stores nothing). Cloudflare documents the Cache API as a no-op on `workers.dev`
 * hosts; the spike (CF-00, V12) saw it store on `workers.dev` in one location, so FORGE does not
 * rely on it there. On a custom domain (`<slug>.<CLIENTS_DOMAIN>`, a zone of the account) the
 * Cache API is documented to work: that is the setup where this cache is effective everywhere.
 * Never "Workers Cache" (it would bill every asset request).
 *
 * Environment: the Worker's text bindings (`plain_text` and `secret_text`, built by the FORGE
 * builder) are copied into `process.env` on every request, where the handlers and `@forge/core`
 * read them. Nothing is read from a bundled `.env`.
 */

export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

export interface SiteWorkerEnv {
  ASSETS: AssetsBinding;
  [binding: string]: unknown;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CacheLike {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

/** A Cloudflare Workers Rate Limiting binding (`type: "ratelimit"`). */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Loads the module of an API route (lazily, so a page request never evaluates it). */
export type ApiRouteLoader = () => Promise<{ default: ApiHandler }>;

export interface SiteWorkerOptions {
  /** API routes by exact path (`/api/coins`, `/api/upload`). */
  routes: Readonly<Record<string, ApiRouteLoader>>;
  log?: (message: string) => void;
  /** Where the bindings are copied (defaults to `process.env`). */
  processEnv?: Record<string, string | undefined>;
  /** The Cloudflare cache (defaults to `caches.default`, absent outside Workers). */
  cache?: () => CacheLike | undefined;
}

export interface SiteWorker {
  fetch(request: Request, env: SiteWorkerEnv, ctx?: ExecutionContextLike): Promise<Response>;
}

/** Binding that marks a preview Worker (`pv-*`): every response also gets `noindex`. */
export const PREVIEW_BINDING = 'FORGE_SITE_PREVIEW';

/** The exported shell of the coin page (`token/[tokenId].html`), path-encoded. */
export const TOKEN_SHELL_PATH = '/token/%5BtokenId%5D';
const TOKEN_PAGE_RE = /^\/token\/[^/]+\/?$/;
const NOT_FOUND_PAGE_PATH = '/404';
/** The route whose GET answers are cached. */
export const COINS_ROUTE = '/api/coins';

/** Names of the bindings copied into `process.env`: upper-case variable names only. */
const BINDING_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/** String bindings of the Worker (the `ASSETS` binding and any other object are left out). */
export function textBindings(env: SiteWorkerEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === 'string' && BINDING_NAME_RE.test(name)) out[name] = value;
  }
  return out;
}

/** The security headers of every response of the Worker. */
export function workerSecurityHeaders(bindings: Readonly<Record<string, string>>): SiteHeader[] {
  const headers = siteSecurityHeaders(false, bindings);
  if (bindings[PREVIEW_BINDING] === '1') headers.push({ ...PREVIEW_ROBOTS_HEADER });
  return headers;
}

/**
 * Response headers never sent by the site Worker: every client site shares one registrable domain
 * (`<sub>.workers.dev`), so a cookie set by one would reach all the others.
 */
export const DROPPED_RESPONSE_HEADERS: readonly string[] = ['set-cookie', 'set-cookie2'];

/**
 * A copy of `response` (whose headers may be immutable) with the security headers set and no
 * `Set-Cookie` (`DROPPED_RESPONSE_HEADERS`), whatever produced it (an asset, a handler).
 */
export function withSecurityHeaders(response: Response, headers: readonly SiteHeader[]): Response {
  const out = new Response(response.body, response);
  for (const name of DROPPED_RESPONSE_HEADERS) out.headers.delete(name);
  for (const { key, value } of headers) out.headers.set(key, value);
  return out;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * Cache key of a `GET /api/coins` request, or null when it is not cacheable. The handler reads
 * the `mint` parameter only: the key keeps that one (when given once), so extra parameters cannot
 * multiply the cached entries. A repeated `mint` is not cached (the handler answers 400).
 */
export function coinsCacheKey(url: URL): string | null {
  const mints = url.searchParams.getAll('mint');
  if (mints.length > 1) return null;
  const base = `${url.origin}${COINS_ROUTE}`;
  return mints.length === 1 ? `${base}?mint=${encodeURIComponent(mints[0] as string)}` : base;
}

/** The binding of `rule` in `env`, or null when the version has none (or not a usable one). */
export function rateLimitBindingOf(
  env: SiteWorkerEnv,
  rule: SiteRateLimit,
): RateLimitBinding | null {
  const binding = env[rule.binding] as { limit?: unknown } | null | undefined;
  return binding !== null && typeof binding === 'object' && typeof binding.limit === 'function'
    ? (binding as RateLimitBinding)
    : null;
}

/** Rate-limit key of the client of `request`: the site host and its address bucket. */
export function rateLimitKeyOf(request: Request, url: URL): string {
  const address = request.headers.get(CLIENT_ADDRESS_HEADER);
  // No address (never seen on Workers): one shared key, so the limit still applies.
  return siteRateLimitKey(url.hostname, (address ? ipBucket(address) : null) ?? 'unknown');
}

/** A body-less request for another static page, with the original request's headers. */
function pageRequest(path: string, url: URL, request: Request): Request {
  return new Request(new URL(path, url), {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: request.headers,
  });
}

const S_MAXAGE_RE = /(?:^|,)\s*s-maxage=\d+/i;

function defaultCache(): CacheLike | undefined {
  const storage = (globalThis as { caches?: { default?: CacheLike } }).caches;
  return storage?.default;
}

export function createSiteWorker(options: SiteWorkerOptions): SiteWorker {
  const log = options.log ?? ((message: string) => console.error(message));
  const cacheOf = options.cache ?? defaultCache;
  const handlers = new Map<string, Promise<ApiHandler>>();
  /** Problems already logged by this isolate (each is logged once). */
  const logged = new Set<string>();
  const logOnce = (key: string, message: string): void => {
    if (logged.has(key)) return;
    logged.add(key);
    log(message);
  };

  /**
   * The per-client rate limit of an API route: a 429 response when the client is over it, null
   * to go on. Fails open without the binding or when it throws (the route's own in-memory limits
   * still apply), logged once per isolate.
   */
  async function rateLimited(
    request: Request,
    url: URL,
    env: SiteWorkerEnv,
  ): Promise<Response | null> {
    const rule = siteRateLimitFor(url.pathname);
    if (!rule) return null;
    const binding = rateLimitBindingOf(env, rule);
    if (binding === null) {
      logOnce(
        `absent:${rule.binding}`,
        `site-worker: no ${rule.binding} binding: per-client limits of ${url.pathname} are best effort (per isolate)`,
      );
      return null;
    }
    let outcome: { success?: unknown };
    try {
      outcome = await binding.limit({ key: rateLimitKeyOf(request, url) });
    } catch (error) {
      logOnce(
        `failed:${rule.binding}`,
        `site-worker: the ${rule.binding} binding failed, requests are let through: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return null;
    }
    if (outcome?.success !== false) return null;
    const response = jsonResponse(429, { error: 'Too many requests. Try again in a minute.' });
    response.headers.set('retry-after', String(rule.period));
    return response;
  }

  function copyBindings(bindings: Record<string, string>): void {
    const target = options.processEnv ?? process.env;
    for (const [name, value] of Object.entries(bindings)) target[name] = value;
  }

  function loadHandler(path: string, loader: ApiRouteLoader): Promise<ApiHandler> {
    let pending = handlers.get(path);
    if (!pending) {
      pending = loader().then((module) => {
        if (typeof module.default !== 'function') {
          throw new Error(`the route module of ${path} has no default handler`);
        }
        return module.default;
      });
      // A failed load is retried on the next request.
      pending.catch(() => handlers.delete(path));
      handlers.set(path, pending);
    }
    return pending;
  }

  async function api(
    request: Request,
    url: URL,
    env: SiteWorkerEnv,
    ctx: ExecutionContextLike | undefined,
  ): Promise<Response> {
    const path = url.pathname;
    const loader = Object.hasOwn(options.routes, path) ? options.routes[path] : undefined;
    if (!loader) return jsonResponse(404, { error: 'Not found.' });
    // Before the cache and the handler: every request of a client counts.
    const limited = await rateLimited(request, url, env);
    if (limited) return limited;
    const run = async (): Promise<Response> => {
      let handler: ApiHandler;
      try {
        handler = await loadHandler(path, loader);
      } catch (error) {
        log(
          `site-worker: ${path} could not be loaded: ${error instanceof Error ? error.message : 'unknown'}`,
        );
        return jsonResponse(500, { error: 'Internal error.' });
      }
      return runApiHandler(handler, request, {
        log,
        waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : undefined,
      });
    };
    if (path !== COINS_ROUTE || request.method !== 'GET') return run();
    const cache = cacheOf();
    const key = cache ? coinsCacheKey(url) : null;
    if (!cache || !key) return run();
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return hit;
    const response = await run();
    if (response.status === 200 && S_MAXAGE_RE.test(response.headers.get('cache-control') ?? '')) {
      const stored = cache.put(key, response.clone()).catch(() => undefined);
      if (ctx) ctx.waitUntil(stored);
      else await stored;
    }
    return response;
  }

  async function notFound(env: SiteWorkerEnv, url: URL, request: Request): Promise<Response> {
    const page = await env.ASSETS.fetch(pageRequest(NOT_FOUND_PAGE_PATH, url, request));
    if (page.status !== 200) {
      return new Response('Not found.', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response(page.body, { status: 404, headers: page.headers });
  }

  async function route(
    request: Request,
    env: SiteWorkerEnv,
    ctx: ExecutionContextLike | undefined,
  ): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/api' || path.startsWith('/api/')) return api(request, url, env, ctx);
    if (TOKEN_PAGE_RE.test(path)) {
      const shell = await env.ASSETS.fetch(pageRequest(TOKEN_SHELL_PATH, url, request));
      return shell.status === 404 ? notFound(env, url, request) : shell;
    }
    const asset = await env.ASSETS.fetch(request);
    return asset.status === 404 ? notFound(env, url, request) : asset;
  }

  return {
    async fetch(request, env, ctx) {
      const bindings = textBindings(env);
      copyBindings(bindings);
      const headers = workerSecurityHeaders(bindings);
      let response: Response;
      try {
        response = await route(request, env, ctx);
      } catch (error) {
        log(`site-worker: request failed: ${error instanceof Error ? error.message : 'unknown'}`);
        response = jsonResponse(500, { error: 'Internal error.' });
      }
      return withSecurityHeaders(response, headers);
    },
  };
}
