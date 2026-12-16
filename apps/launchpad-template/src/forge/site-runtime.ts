/**
 * LOCKED ZONE. SERVER ONLY. Which host runs the server code of this site.
 *
 * - `cloudflare`: the FORGE site Worker (`src/forge/worker/`), on Cloudflare Workers. The pages
 *   are static assets; only `/api/coins` and `/api/upload` run here.
 * - `vercel`: `next start` on Vercel (and in development, tests and the builder's visual review).
 *   Kept until the Vercel host is removed (ticket CF-15).
 *
 * Detected from the runtime itself, never from a request or an environment variable: workerd sets
 * `navigator.userAgent` to `Cloudflare-Workers` (the documented way to recognise Workers, on by
 * default since compatibility date 2022-03-21), Node.js sets `Node.js/<version>`.
 */

export type SiteRuntime = 'vercel' | 'cloudflare';

/** `navigator.userAgent` of Cloudflare Workers. */
export const WORKERS_USER_AGENT = 'Cloudflare-Workers';

export function siteRuntime(
  navigatorLike: { userAgent?: unknown } | undefined = (
    globalThis as { navigator?: { userAgent?: unknown } }
  ).navigator,
): SiteRuntime {
  return navigatorLike?.userAgent === WORKERS_USER_AGENT ? 'cloudflare' : 'vercel';
}
