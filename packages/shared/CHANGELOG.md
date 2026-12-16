# Changelog — @forge/shared

All notable changes to `@forge/shared`, published on npm as `@forgedevv/shared` together with
`@forgedevv/core` (same version). Versions follow semantic versioning. Changes before 0.3.0 are
listed in the `@forge/core` changelog.

## 0.4.0 — 2026-11-08

Released with `@forgedevv/core` 0.4.0. Publish it before preparing the template repository:
the template imports `site-csp.ts`, and `prepare-template-repo` refuses a pin below 0.4.0.

### Added (client sites on Cloudflare Workers)

- `site-host.ts`: host contract of the client sites. Worker names `lp-<slug>` and
  `pv-<slug>-<12 x [a-z2-7]>` (`siteScriptName`, `previewScriptName`, `previewScriptSlug`,
  `isPreviewScriptOf`), derived hosts (`siteWorkersDevHost`, `siteCustomHost`,
  `previewWorkersDevHost`, `isPreviewHostOf`), configuration checks (`isWorkersSubdomain`,
  `isClientsDomain`) and `isWorkersDevHost`. `isSiteHost`, `isVercelAppHost` and
  `trustedSiteHost` moved here from `db.ts` (same exports).
- `isSiteHost(value, slug?)` accepts exactly `lp-<slug>.<one label>.workers.dev` under
  `workers.dev` (migration 0018 holds the same CHECK); `workers.dev` itself and every other name
  under it are refused.
- `trustedSiteHost(siteHost, slug, { clientsDomain, workersSubdomain, trustVercelApp })`. The
  former third argument (a clients domain or null) still works and keeps the former behaviour.
- `site-csp.ts`: the client site CSP and security headers, moved from the template
  (`buildSiteCsp`, `buildSiteCspDirectives`, `siteSecurityHeaders`, `siteCspOriginOf`, same
  output), and `siteHeadersFile`, the `_headers` rules of the static assets.
- `site-limits.ts`: the per-client rate limits of the FORGE site Worker (`SITE_RATE_LIMITS`: one
  Cloudflare Rate Limiting binding per API route, `/api/coins` 300 and `/api/upload` 30 requests
  per minute per client address and site), `siteRateLimitFor`, `siteRateLimitKey` and
  `siteRateLimitProblem`. The builder adds the bindings to every site version; the site Worker
  reads them.
- `BUILDER_SITE_INJECTED_ENV` (former `BUILDER_VERCEL_INJECTED_ENV`, kept as a deprecated alias),
  `BUILDER_CLOUDFLARE_ENV` (with `CF_SITE_RATE_LIMITS`); `CF_WORKERS_SUBDOMAIN` and
  `FORGE_TRUST_VERCEL_HOSTS` in `WEB_ENV`.

### Changed

- `exports["."]` uses the `default` condition (was `import`), like `@forge/core`, so that the
  template's `next.config.ts` (compiled to CommonJS by Next) can load the package.
- The template imports the CSP from this package: a template published with
  `prepare-template-repo` needs a release of `@forgedevv/shared` that contains `site-csp.ts`.

## 0.3.1 — 2026-10-17

No change; released with `@forgedevv/core` 0.3.1.

## 0.3.0 — 2026-10-17

### Changed (Jupiter fixes)

- `FEES.jupiterIntegratorFeeBps` is 50 bps, was 30. It is the Jupiter Plugin `referralFee` after
  graduation; Jupiter Ultra refuses any value outside 50..255 bps (checked by `@forge/core`
  `assertJupiterReferralFeeBps`), and keeps 20% of it. `FEES.platformFeeBps` (30 bps, FORGE's own
  buy button) is unchanged.
