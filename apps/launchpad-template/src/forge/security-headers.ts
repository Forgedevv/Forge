/**
 * LOCKED ZONE. HTTP security headers applied by next.config.ts.
 *
 * The policy itself lives in `@forge/shared` (site-csp.ts): FORGE computes the same headers for
 * the static assets and checks them on every deployed site, so there is one implementation only.
 * This module re-exports it under its former names, reading `process.env` by default.
 *
 * The Content-Security-Policy is an allowlist. Every origin in it is a deliberate decision:
 * adding one is a security change and must go through FORGE, never through the site builder.
 */
import {
  buildSiteCsp,
  buildSiteCspDirectives,
  siteCspOriginOf,
  siteSecurityHeaders,
  type SiteCspDirectives,
  type SiteHeader,
} from '@forge/shared';

/**
 * Origin of a configured URL env variable, or nothing when unset/invalid. Only https is accepted
 * (plus http on localhost in development), so a malformed or hostile value cannot widen the CSP.
 */
export const originOf: (value: string | undefined, isDev?: boolean) => string[] = siteCspOriginOf;

export function buildCspDirectives(
  isDev: boolean,
  env: NodeJS.ProcessEnv = process.env,
): SiteCspDirectives {
  return buildSiteCspDirectives(isDev, env);
}

export function buildCsp(isDev: boolean, env: NodeJS.ProcessEnv = process.env): string {
  return buildSiteCsp(isDev, env);
}

export function securityHeaders(
  isDev: boolean,
  env: NodeJS.ProcessEnv = process.env,
): SiteHeader[] {
  return siteSecurityHeaders(isDev, env);
}
