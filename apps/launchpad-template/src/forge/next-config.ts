import type { NextConfig } from 'next';
import { securityHeaders } from './security-headers';

/**
 * LOCKED ZONE. The Next.js configuration of the site (`next.config.ts` only calls this), for the
 * host the build targets.
 *
 * The target is chosen by the build environment variable `FORGE_SITE_TARGET`, set by FORGE's
 * packaging step only (`src/forge/worker/build.mjs pages`), never by the site's code:
 *
 * - unset or `vercel`: the Vercel build, unchanged until the Vercel host is removed (CF-15). Next
 *   serves the pages and the two API routes, and applies the security headers (`headers()`).
 * - `cloudflare` (design B): a static export of the pages into `out/` (`output: 'export'`), served
 *   as Workers static assets. Images are not optimised (no image service), `headers()` is left
 *   out (an export cannot apply it: the builder sends the same headers for the assets in the
 *   version metadata, built from `siteHeadersFile` of `@forge/shared`, and the FORGE site Worker
 *   sets them on its own responses). The API routes are not exported: Next skips `pages/api` in
 *   an export, and the FORGE site Worker (`src/forge/worker/`) serves `/api/coins` and
 *   `/api/upload` with the same handlers. A page that needs a server (`getServerSideProps`, a
 *   fallback `getStaticPaths`) fails this build: nothing of the site's own code runs on a server.
 *
 * Any other value fails the build: a typo must never silently produce the other kind of site.
 */

export const SITE_TARGET_ENV = 'FORGE_SITE_TARGET';

export type SiteBuildTarget = 'vercel' | 'cloudflare';

export function siteBuildTarget(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SiteBuildTarget {
  const raw = env[SITE_TARGET_ENV]?.trim();
  if (!raw || raw === 'vercel') return 'vercel';
  if (raw === 'cloudflare') return 'cloudflare';
  throw new Error(`${SITE_TARGET_ENV} must be "cloudflare" or "vercel" (or unset).`);
}

export function forgeNextConfig(
  target: SiteBuildTarget,
  options: { isDev: boolean; env?: NodeJS.ProcessEnv },
): NextConfig {
  const base: NextConfig = {
    reactStrictMode: true,
    poweredByHeader: false,
    eslint: {
      // Linting runs through `pnpm lint` (root flat config), not through `next build`.
      ignoreDuringBuilds: true,
    },
  };
  if (target === 'cloudflare') {
    return { ...base, output: 'export', images: { unoptimized: true } };
  }
  const env = options.env ?? process.env;
  return {
    ...base,
    async headers() {
      return [{ source: '/:path*', headers: securityHeaders(options.isDev, env) }];
    },
  };
}
