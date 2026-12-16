import { isSiteHost, isVercelAppHost, siteCustomHost, siteWorkersDevHost } from '@forge/shared';
import { projectNameForSlug, subdomainFor } from '../vercel.js';
import { PipelineError } from './errors.js';

/**
 * The host of a client site on Cloudflare Workers (SPEC-CLOUDFLARE section 4), decided in advance
 * from the slug alone, never read from a list that fills in later:
 *
 * - custom domains configured (`CF_CLIENTS_ZONE_ID`, zone of `CLIENTS_DOMAIN`):
 *   `<slug>.<CLIENTS_DOMAIN>`;
 * - otherwise (devnet): `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev`.
 *
 * A `*.<our subdomain>.workers.dev` name can only be created by FORGE's account, and the name is
 * derived from the slug, which is unique: the host can serve no other launchpad. The release
 * records it right after the deployment and the domain setting succeed.
 */
export function cloudflareSiteHost(
  slug: string,
  config: { workersSubdomain: string; clientsDomain: string; customDomains: boolean },
): string {
  let host: string;
  try {
    host = config.customDomains
      ? siteCustomHost(slug, config.clientsDomain)
      : siteWorkersDevHost(slug, config.workersSubdomain);
  } catch (err) {
    throw new PipelineError(
      `no valid site host for the launchpad: ${err instanceof Error ? err.message : 'invalid'}`,
    );
  }
  if (!isSiteHost(host, slug)) throw new PipelineError('no valid site host for the launchpad');
  return host;
}

/**
 * The canonical host of a released client site (`launchpads.site_host`, migration 0011), chosen
 * from what Vercel reports, never from a name pattern: anyone can create a `*.vercel.app` project
 * with a look-alike name, so only hosts read from the API for OUR project count.
 *
 * Order of preference:
 * 1. `<slug>.<CLIENTS_DOMAIN>`, exactly, once Vercel verified it on the project (`attachSubdomain`);
 * 2. a `*.vercel.app` production alias of the project's promoted deployment
 *    (`listProductionHosts`, project and deployment checked on every alias record):
 *    `lp-<slug>.vercel.app` first (Vercel only gives it when the name is free everywhere), then
 *    the other `lp-<slug>-*` aliases (`lp-<slug>-<team>.vercel.app`), then any other one, each
 *    group shortest first, then in alphabetical order, so a re-run picks the same host;
 * 3. none (null): nothing verified serves the site yet.
 *
 * Any other host the project may hold (a custom domain added by hand) is never recorded.
 */
export interface SiteHostInput {
  slug: string;
  /** `CLIENTS_DOMAIN`: the only domain a client subdomain may live under. */
  clientsDomain: string;
  /** Result of `attachSubdomain`: the client subdomain and whether Vercel verified it. */
  subdomain: { domain: string; verified: boolean } | null;
  /** Production hosts of the promoted deployment of the launchpad's own project. */
  productionHosts: readonly string[];
}

function byLengthThenName(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/** `<slug>.<clientsDomain>`, or null when either part is not valid. */
function expectedSubdomain(slug: string, clientsDomain: string): string | null {
  try {
    return subdomainFor(slug, clientsDomain);
  } catch {
    return null;
  }
}

export function chooseSiteHost(input: SiteHostInput): string | null {
  const { slug, subdomain } = input;
  // Exactly the subdomain FORGE asked for, under CLIENTS_DOMAIN: never another name, even one
  // Vercel reports as verified.
  const expected = expectedSubdomain(slug, input.clientsDomain);
  if (
    expected !== null &&
    subdomain !== null &&
    subdomain.verified &&
    subdomain.domain === expected &&
    subdomain.domain.endsWith(`.${input.clientsDomain}`) &&
    isSiteHost(subdomain.domain) &&
    !isVercelAppHost(subdomain.domain)
  ) {
    return subdomain.domain;
  }
  const project = projectNameForSlug(slug);
  const aliases = [...new Set(input.productionHosts)].filter(isVercelAppHost);
  const exact = `${project}.vercel.app`;
  if (aliases.includes(exact)) return exact;
  const ownNamed = aliases.filter((h) => h.startsWith(`${project}-`)).sort(byLengthThenName);
  const others = aliases.filter((h) => !h.startsWith(`${project}-`)).sort(byLengthThenName);
  return ownNamed[0] ?? others[0] ?? null;
}
