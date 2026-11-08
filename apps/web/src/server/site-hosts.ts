import { isClientsDomain, isWorkersSubdomain, type SiteHostTrust } from '@forge/shared';

/*
 * Which client-site hosts this server trusts (decision D30, SPEC-CLOUDFLARE section 4.2). One
 * reading of the environment for every reader of `launchpads.site_host` and `jobs.preview_url`:
 * the RPC relay (browser origins of client sites and previews), the coin uploads (`auth.host`),
 * the dashboard summary and the coin metadata (`siteUrl`, `external_url`). The trust itself is
 * `trustedSiteHost` of @forge/shared, given the `SiteHostTrust` read here.
 *
 *   CLIENTS_DOMAIN            optional. Client sites at `<slug>.<CLIENTS_DOMAIN>` (Workers custom
 *                             domains). A lowercase host name of at least two labels, not under
 *                             vercel.app or workers.dev, without a reserved (`xn--`) label
 *                             (isClientsDomain).
 *   CF_WORKERS_SUBDOMAIN      optional. The workers.dev subdomain of the Cloudflare account of the
 *                             client sites: one DNS label (isWorkersSubdomain). Trusts exactly
 *                             `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev` for the launchpad
 *                             `<slug>`, and `pv-<slug>-<12 x [a-z2-7]>.<CF_WORKERS_SUBDOMAIN>.workers.dev`
 *                             as the shape of its previews. Unset: no workers.dev host is trusted.
 *   FORGE_TRUST_VERCEL_HOSTS  `on` or `off`. Also trust the `<one label>.vercel.app` hosts recorded
 *                             before the move to Cloudflare, and Vercel previews (devnet transition,
 *                             removed with migration 0019). Default: `off` as soon as
 *                             CF_WORKERS_SUBDOMAIN is set (the client sites are on Cloudflare: a
 *                             `*.vercel.app` name is then nobody FORGE knows), `on` on devnet
 *                             without it (Vercel hosting), `off` on mainnet-beta. An explicit `on`
 *                             is still allowed on devnet (the transition window, both forms
 *                             trusted); with SOLANA_CLUSTER=mainnet-beta it is a configuration
 *                             error: Vercel is never trusted on mainnet.
 *
 * Strict mode (NODE_ENV=production or SOLANA_CLUSTER=mainnet-beta): a configuration that trusts no
 * client-site host at all (none of the three) is a configuration error too, since no client site
 * could then call the relay or create a coin.
 *
 * Errors name variables, never values. Readers that must not fail on a bad value (public coin
 * metadata) use `readSiteHostTrustLenient`, which drops what is invalid (fail closed).
 */

export type Env = Readonly<Record<string, string | undefined>>;

/** Trusts nothing: the fail-closed value. */
export const NO_SITE_HOST_TRUST: SiteHostTrust = Object.freeze({
  clientsDomain: null,
  workersSubdomain: null,
  trustVercelApp: false,
});

export class SiteHostConfigError extends Error {
  constructor(
    /** The variables at fault (names only). */
    readonly variables: string[],
    message: string,
  ) {
    super(message);
    this.name = 'SiteHostConfigError';
  }
}

type Cluster = 'devnet' | 'mainnet-beta';

interface Problem {
  variable: string;
  message: string;
}

function trimmed(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** Same message as the other readers of SOLANA_CLUSTER (the readiness list holds it once). */
const CLUSTER_MESSAGE = 'SOLANA_CLUSTER must be devnet or mainnet-beta';

function readCluster(env: Env): Cluster | Problem {
  const value = trimmed(env, 'SOLANA_CLUSTER') ?? 'devnet';
  if (value === 'devnet' || value === 'mainnet-beta') return value;
  return { variable: 'SOLANA_CLUSTER', message: CLUSTER_MESSAGE };
}

function readClientsDomain(env: Env): string | null | Problem {
  const value = trimmed(env, 'CLIENTS_DOMAIN')?.toLowerCase();
  if (value === undefined) return null;
  if (isClientsDomain(value)) return value;
  return {
    variable: 'CLIENTS_DOMAIN',
    message:
      'CLIENTS_DOMAIN must be a bare domain such as forge-sites.app (not under vercel.app or workers.dev)',
  };
}

function readWorkersSubdomain(env: Env): string | null | Problem {
  const value = trimmed(env, 'CF_WORKERS_SUBDOMAIN')?.toLowerCase();
  if (value === undefined) return null;
  if (isWorkersSubdomain(value)) return value;
  return {
    variable: 'CF_WORKERS_SUBDOMAIN',
    message: 'CF_WORKERS_SUBDOMAIN must be one DNS label (the workers.dev subdomain, no dot)',
  };
}

function readTrustVercel(
  env: Env,
  cluster: Cluster | null,
  cloudflare: boolean,
): boolean | Problem {
  const raw = trimmed(env, 'FORGE_TRUST_VERCEL_HOSTS')?.toLowerCase();
  // An unknown cluster counts as mainnet: Vercel stays untrusted (fail closed).
  const mainnet = cluster !== 'devnet';
  // Unset: trusted only in Vercel mode (devnet, client sites not on Cloudflare).
  if (raw === undefined) return !mainnet && !cloudflare;
  if (raw === 'off') return false;
  if (raw !== 'on') {
    return {
      variable: 'FORGE_TRUST_VERCEL_HOSTS',
      message: 'FORGE_TRUST_VERCEL_HOSTS must be on or off',
    };
  }
  if (mainnet) {
    return {
      variable: 'FORGE_TRUST_VERCEL_HOSTS',
      message:
        'FORGE_TRUST_VERCEL_HOSTS=on is refused on mainnet-beta (vercel.app hosts are never trusted there)',
    };
  }
  return true;
}

function isProblem(value: unknown): value is Problem {
  return typeof value === 'object' && value !== null && 'variable' in value;
}

/** True when `trust` trusts at least one form of client-site host. */
export function trustsAnySiteHost(trust: SiteHostTrust): boolean {
  return (
    isClientsDomain(trust.clientsDomain) ||
    isWorkersSubdomain(trust.workersSubdomain) ||
    trust.trustVercelApp === true
  );
}

function read(env: Env): { trust: SiteHostTrust; problems: Problem[] } {
  const problems: Problem[] = [];
  const cluster = readCluster(env);
  if (isProblem(cluster)) problems.push(cluster);
  const clientsDomain = readClientsDomain(env);
  if (isProblem(clientsDomain)) problems.push(clientsDomain);
  const workersSubdomain = readWorkersSubdomain(env);
  if (isProblem(workersSubdomain)) problems.push(workersSubdomain);
  // Any CF_WORKERS_SUBDOMAIN value, even an invalid one, means Cloudflare hosting (fail closed).
  const cloudflare = trimmed(env, 'CF_WORKERS_SUBDOMAIN') !== undefined;
  const trustVercelApp = readTrustVercel(env, isProblem(cluster) ? null : cluster, cloudflare);
  if (isProblem(trustVercelApp)) problems.push(trustVercelApp);
  const trust: SiteHostTrust = {
    clientsDomain: isProblem(clientsDomain) ? null : clientsDomain,
    workersSubdomain: isProblem(workersSubdomain) ? null : workersSubdomain,
    trustVercelApp: trustVercelApp === true,
  };
  const strict = env.NODE_ENV === 'production' || cluster === 'mainnet-beta';
  if (problems.length === 0 && strict && !trustsAnySiteHost(trust)) {
    problems.push({
      variable: 'CF_WORKERS_SUBDOMAIN',
      message:
        'CF_WORKERS_SUBDOMAIN or CLIENTS_DOMAIN is required in production: no client site host is trusted',
    });
  }
  return { trust, problems };
}

/**
 * The site-host trust of this server. Throws `SiteHostConfigError` (every problem, by variable
 * name) when a value is invalid or not allowed on the cluster.
 */
export function readSiteHostTrust(env: Env = process.env): SiteHostTrust {
  const { trust, problems } = read(env);
  if (problems.length > 0) {
    throw new SiteHostConfigError(
      [...new Set(problems.map((p) => p.variable))],
      problems.map((p) => p.message).join('; '),
    );
  }
  return trust;
}

/**
 * The site-host trust without failing: an invalid or refused value is dropped (an invalid
 * CLIENTS_DOMAIN or CF_WORKERS_SUBDOMAIN trusts nothing, Vercel stays untrusted).
 */
export function readSiteHostTrustLenient(env: Env = process.env): SiteHostTrust {
  return read(env).trust;
}
