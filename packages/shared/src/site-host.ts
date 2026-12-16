import { Slug } from './spec.js';

/*
 * Hosts of the client sites (decision D30, SPEC-CLOUDFLARE section 4). Pure functions shared by
 * the builder (names, recorded host), apps/web (relay origins, upload `auth.host`, links) and the
 * database (migration 0018 holds the same CHECK as `isSiteHost`).
 *
 * On Cloudflare Workers every launchpad has one production Worker, `lp-<slug>`, and one preview
 * Worker per job, `pv-<slug>-<12 random base32 characters>`. Their hosts are derived, never read
 * from a list:
 *
 * - production during devnet: `lp-<slug>.<workers subdomain>.workers.dev`;
 * - production later: `<slug>.<CLIENTS_DOMAIN>` (a Workers custom domain);
 * - preview: `pv-<slug>-<random>.<workers subdomain>.workers.dev`, never a site host.
 *
 * A `*.<workers subdomain>.workers.dev` name can only be created by the FORGE account, and the
 * production host is derived from the slug itself: a wrong row cannot point at another site.
 * `<one label>.vercel.app` (the Vercel aliases recorded before the migration) stays a valid shape
 * and is trusted only when the caller asks for it (`trustVercelApp`), until migration 0019.
 */

/** One DNS label: lowercase letters, digits and inner dashes, 1 to 63 characters. */
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_LABEL_RE = new RegExp(`^${HOST_LABEL}$`);
const HOST_NAME_RE = new RegExp(`^(?=.{4,253}$)(?:${HOST_LABEL}\\.)+[a-z]{2,63}$`);
const VERCEL_APP_HOST_RE = new RegExp(`^${HOST_LABEL}\\.vercel\\.app$`);
/**
 * Labels with `--` in third and fourth position are reserved (RFC 5891 section 4.2.3.1), `xn--`
 * (punycode) among them. Never part of a configured Workers subdomain or clients domain.
 */
const RESERVED_LABEL_RE = /^[a-z0-9]{2}--/;

/** Parent domain of every `workers.dev` host. */
export const WORKERS_DEV_DOMAIN = 'workers.dev';
const VERCEL_APP_DOMAIN = 'vercel.app';

/** Prefix of the production Worker of a launchpad (also the name of its GitHub repository). */
export const SITE_SCRIPT_PREFIX = 'lp-';
/** Prefix of the preview Workers of a launchpad. */
export const PREVIEW_SCRIPT_PREFIX = 'pv-';
/** Random suffix of a preview Worker: 12 lowercase base32 characters (60 bits). */
export const PREVIEW_SUFFIX_LENGTH = 12;
export const PREVIEW_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const PREVIEW_SUFFIX_RE = /^[a-z2-7]{12}$/;

/** Longest `<slug>.` a clients domain must leave room for (slug of 32 characters). */
const MAX_SLUG_PREFIX = 33;

function isSlug(value: unknown): value is string {
  return Slug.safeParse(value).success;
}

function assertSlug(slug: string): void {
  if (!isSlug(slug)) throw new Error('invalid launchpad slug');
}

/** Under `vercel.app` or `workers.dev`, or one of them (platform domains shared by all users). */
function isPlatformDomain(host: string): boolean {
  return [VERCEL_APP_DOMAIN, WORKERS_DEV_DOMAIN].some((d) => host === d || host.endsWith(`.${d}`));
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

/**
 * The `workers.dev` subdomain of the FORGE Cloudflare account (`CF_WORKERS_SUBDOMAIN`): one
 * lowercase DNS label, not reserved (no `xn--`), no dot and no trailing dot.
 */
export function isWorkersSubdomain(value: unknown): value is string {
  return typeof value === 'string' && HOST_LABEL_RE.test(value) && !RESERVED_LABEL_RE.test(value);
}

/**
 * The domain the client sites live under (`CLIENTS_DOMAIN`, for example `forge-sites.app`): a
 * lowercase host name of at least two labels, no reserved label (no `xn--`), not under
 * `vercel.app` or `workers.dev`, short enough for `<slug>.<domain>`.
 */
export function isClientsDomain(value: unknown): value is string {
  if (typeof value !== 'string' || !HOST_NAME_RE.test(value)) return false;
  if (value.length > 253 - MAX_SLUG_PREFIX) return false;
  if (value.split('.').some((label) => RESERVED_LABEL_RE.test(label))) return false;
  return !isPlatformDomain(value);
}

// ---------------------------------------------------------------------------------------------
// Worker names
// ---------------------------------------------------------------------------------------------

/** `lp-<slug>`: the production Worker of a launchpad. Throws on an invalid slug. */
export function siteScriptName(slug: string): string {
  assertSlug(slug);
  return `${SITE_SCRIPT_PREFIX}${slug}`;
}

/** A preview suffix: exactly 12 characters of `[a-z2-7]`. */
export function isPreviewSuffix(value: unknown): value is string {
  return typeof value === 'string' && PREVIEW_SUFFIX_RE.test(value);
}

/**
 * `pv-<slug>-<suffix>`: a preview Worker of a launchpad (48 characters at most). The suffix is
 * random (`isPreviewSuffix`), drawn by the builder. Throws on an invalid slug or suffix.
 */
export function previewScriptName(slug: string, suffix: string): string {
  assertSlug(slug);
  if (!isPreviewSuffix(suffix)) throw new Error('invalid preview suffix');
  return `${PREVIEW_SCRIPT_PREFIX}${slug}-${suffix}`;
}

/**
 * The slug of a preview Worker name, or null when `name` is not exactly `pv-<slug>-<suffix>`.
 * The suffix has no dash, so the split is unique: `pv-moon-pad-<suffix>` belongs to `moon-pad`,
 * never to `moon`. Match previews of a launchpad with this (or `isPreviewScriptOf`), never with
 * a name prefix.
 */
export function previewScriptSlug(name: unknown): string | null {
  if (typeof name !== 'string' || !name.startsWith(PREVIEW_SCRIPT_PREFIX)) return null;
  const dash = name.length - PREVIEW_SUFFIX_LENGTH - 1;
  if (dash <= PREVIEW_SCRIPT_PREFIX.length || name[dash] !== '-') return null;
  const slug = name.slice(PREVIEW_SCRIPT_PREFIX.length, dash);
  return isSlug(slug) && isPreviewSuffix(name.slice(dash + 1)) ? slug : null;
}

/** True when `name` is a preview Worker of the launchpad `slug` (exact form). */
export function isPreviewScriptOf(name: unknown, slug: string): boolean {
  return isSlug(slug) && previewScriptSlug(name) === slug;
}

// ---------------------------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------------------------

/** `lp-<slug>.<workersSubdomain>.workers.dev`. Throws on an invalid slug or subdomain. */
export function siteWorkersDevHost(slug: string, workersSubdomain: string): string {
  const script = siteScriptName(slug);
  if (!isWorkersSubdomain(workersSubdomain)) throw new Error('invalid workers.dev subdomain');
  return `${script}.${workersSubdomain}.${WORKERS_DEV_DOMAIN}`;
}

/** `<slug>.<clientsDomain>`. Throws on an invalid slug or clients domain. */
export function siteCustomHost(slug: string, clientsDomain: string): string {
  assertSlug(slug);
  if (!isClientsDomain(clientsDomain)) throw new Error('invalid clients domain');
  return `${slug}.${clientsDomain}`;
}

/** `pv-<slug>-<suffix>.<workersSubdomain>.workers.dev`. Throws on any invalid part. */
export function previewWorkersDevHost(
  slug: string,
  suffix: string,
  workersSubdomain: string,
): string {
  const script = previewScriptName(slug, suffix);
  if (!isWorkersSubdomain(workersSubdomain)) throw new Error('invalid workers.dev subdomain');
  return `${script}.${workersSubdomain}.${WORKERS_DEV_DOMAIN}`;
}

/**
 * True when `host` is exactly the host of a preview Worker of the launchpad `slug` on the
 * configured subdomain: `pv-<slug>-<12 x [a-z2-7]>.<workersSubdomain>.workers.dev`. False when
 * the subdomain is not configured (null) or invalid.
 */
export function isPreviewHostOf(
  host: unknown,
  slug: string,
  workersSubdomain: string | null,
): boolean {
  if (typeof host !== 'string' || !isSlug(slug) || !isWorkersSubdomain(workersSubdomain)) {
    return false;
  }
  const tail = `.${workersSubdomain}.${WORKERS_DEV_DOMAIN}`;
  if (!host.endsWith(tail)) return false;
  return isPreviewScriptOf(host.slice(0, -tail.length), slug);
}

/**
 * The `lp-<slug>` of a `lp-<slug>.<one label>.workers.dev` host, with the slug it names (exactly
 * four labels, a valid slug, a valid and unreserved subdomain label), or null.
 */
function workersDevSiteHostSlug(value: string): string | null {
  const labels = value.split('.');
  if (labels.length !== 4 || labels[2] !== 'workers' || labels[3] !== 'dev') return null;
  const [script = '', subdomain] = labels;
  if (!script.startsWith(SITE_SCRIPT_PREFIX) || !isWorkersSubdomain(subdomain)) return null;
  const slug = script.slice(SITE_SCRIPT_PREFIX.length);
  return isSlug(slug) ? slug : null;
}

/**
 * Shape of `launchpads.site_host` (migrations 0011 and 0018 hold the same CHECK): a lowercase DNS
 * name without scheme, port, path or trailing dot, never `vercel.app` or `workers.dev` itself.
 * Under `vercel.app`, exactly one label. Under `workers.dev`, exactly
 * `lp-<slug>.<one label>.workers.dev` with an unreserved label (no `xn--`); with `slug` (the slug
 * of the row), that slug and no other. A preview host (`pv-*`) is never a site host.
 */
export function isSiteHost(value: unknown, slug?: string): value is string {
  if (typeof value !== 'string' || !HOST_NAME_RE.test(value)) return false;
  if (value === VERCEL_APP_DOMAIN || value === WORKERS_DEV_DOMAIN) return false;
  if (value.endsWith(`.${VERCEL_APP_DOMAIN}`)) return VERCEL_APP_HOST_RE.test(value);
  if (value.endsWith(`.${WORKERS_DEV_DOMAIN}`)) {
    const named = workersDevSiteHostSlug(value);
    return named !== null && (slug === undefined || named === slug);
  }
  return true;
}

/** A site host on `vercel.app` (`<one label>.vercel.app`). Removed with migration 0019. */
export function isVercelAppHost(value: unknown): value is string {
  return isSiteHost(value) && value.endsWith(`.${VERCEL_APP_DOMAIN}`);
}

/** A site host on `workers.dev` (`lp-<slug>.<one label>.workers.dev`). */
export function isWorkersDevHost(value: unknown): value is string {
  return isSiteHost(value) && value.endsWith(`.${WORKERS_DEV_DOMAIN}`);
}

/** Which recorded site hosts a reader trusts (`trustedSiteHost`). */
export interface SiteHostTrust {
  /** `CLIENTS_DOMAIN`, lowercase, or null when the sites have no custom domain yet. */
  clientsDomain: string | null;
  /** `CF_WORKERS_SUBDOMAIN`, or null when the sites are not on Cloudflare. */
  workersSubdomain: string | null;
  /**
   * `FORGE_TRUST_VERCEL_HOSTS`: also trust `<one label>.vercel.app` (devnet transition only,
   * false by default, refused on mainnet by the reader's configuration).
   */
  trustVercelApp: boolean;
}

/**
 * The recorded `site_host` of the launchpad `slug`, when a reader may trust it (relay origins,
 * upload `auth.host`, links to the site), else null. Trusted, exactly:
 *
 * - `<slug>.<clientsDomain>`;
 * - `lp-<slug>.<workersSubdomain>.workers.dev`;
 * - `<one label>.vercel.app`, only with `trustVercelApp`.
 *
 * A configuration value that is not valid (`isClientsDomain`, `isWorkersSubdomain`) trusts
 * nothing; an invalid slug trusts nothing. Any other host, however well formed (another domain,
 * the host of another launchpad, a preview), is ignored.
 *
 * Legacy form, until apps/web passes a `SiteHostTrust` (CF-03): a clients domain (or null) as the
 * third argument keeps the behaviour from before Cloudflare exactly, `<one label>.vercel.app` or
 * `<slug>.<clientsDomain>`, and never trusts a `workers.dev` host.
 */
export function trustedSiteHost(
  siteHost: unknown,
  slug: string,
  trust: SiteHostTrust | string | null,
): string | null {
  if (trust === null || typeof trust === 'string') {
    if (!isSiteHost(siteHost)) return null;
    if (isVercelAppHost(siteHost)) return siteHost;
    return trust !== null && siteHost === `${slug}.${trust}` ? siteHost : null;
  }
  if (!isSlug(slug) || !isSiteHost(siteHost, slug)) return null;
  if (trust.trustVercelApp === true && isVercelAppHost(siteHost)) return siteHost;
  const { clientsDomain, workersSubdomain } = trust;
  if (isWorkersSubdomain(workersSubdomain)) {
    if (siteHost === siteWorkersDevHost(slug, workersSubdomain)) return siteHost;
  }
  if (isClientsDomain(clientsDomain)) {
    if (siteHost === siteCustomHost(slug, clientsDomain)) return siteHost;
  }
  return null;
}
