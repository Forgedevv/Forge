/// <reference types="node" />
import {
  RELAY_TOKEN_ENV,
  RELAY_TOKEN_RE,
  RELAY_TOKEN_SECRET_ENV,
  rpcRelayToken,
} from './relay-token.js';

/*
 * Environment of a client site, whatever hosts it (Vercel project variables today, Cloudflare
 * Worker bindings and the public `.env.production` of the static build next).
 *
 * A client site runs code generated from user input and is served to the public: anything in
 * its environment must be assumed readable by anyone (`NEXT_PUBLIC_*` is inlined in the browser
 * bundle, and a server route of a generated site can echo any other variable). So a client site
 * only ever receives public values:
 *
 * - `NEXT_PUBLIC_*` values the browser needs (cluster, RPC relay origin, Jupiter referral account,
 *   platform fee wallet and Meteora referral account of the curve swap, public bucket URL, pool
 *   config keys). The template reads them as literal `process.env.NEXT_PUBLIC_*` (inlined at
 *   build time): a name the builder does not set is `undefined` in the browser, and trading
 *   breaks (site-env.template-env.test.ts checks the template source against this list);
 * - the public on-chain FORGE addresses and the cluster, which `@forge/core` reads from
 *   `process.env` on the server (addresses, not credentials);
 * - the public R2 URL and the pool config key read by server routes.
 *
 * Never: `RPC_URL` (raw provider key), R2 write credentials, `JUPITER_API_KEY`,
 * a registry token (`GITHUB_PACKAGES_TOKEN`, `NODE_AUTH_TOKEN`, `NPM_TOKEN`: client sites install
 * `@forge/core` from the public npm registry with no token), `RPC_RELAY_TOKEN_SECRET`, or any other
 * credential. RPC traffic goes through the FORGE relay and uploads must go through a FORGE-side
 * presigned-URL endpoint.
 *
 * One exception, the only server-only secret a client site holds: `FORGE_RPC_RELAY_TOKEN`
 * (relay-token.ts), the token of the RPC relay and upload routes for this launchpad only. Derived
 * per slug by the builder, stored as a secret (a `sensitive` Vercel variable, a `secret_text`
 * Worker binding), never `NEXT_PUBLIC_*`, never in a `.env*` file of the build, never taken from
 * the builder's own environment. A leak only exposes that launchpad's own relay quota.
 *
 * `TEMPLATE_ENV` (packages/shared) still lists RPC_URL, JUPITER_API_KEY and the R2 write keys:
 * this module deliberately does not follow it.
 *
 * On Cloudflare (design B: static export of the pages, FORGE site Worker for `/api/*`), the
 * variables reach the site twice:
 *
 * - at build time, `siteEnvProductionFile`: the `.env.production` the builder writes in the
 *   packaging folder after the scan, so that `next build` inlines the `NEXT_PUBLIC_*` values (and
 *   prerendering reads the same public values as the server). Public variables only, the relay
 *   token never;
 * - at run time, `siteWorkerBindings`: the bindings of each Worker version (`plain_text` for
 *   every public variable, `secret_text` for the relay token). `NEXT_PUBLIC_*` names are bound
 *   too: the API routes of the template read some of them on the server, and the Worker bundle is
 *   not built by Next, so nothing inlines them there.
 */

/** Variables a client site may receive (all public but the relay token). Anything else is refused. */
export const PROJECT_ENV_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'SOLANA_CLUSTER',
  'NEXT_PUBLIC_SOLANA_CLUSTER',
  'FORGE_REVENUE_WALLET',
  'FORGE_METEORA_REFERRAL_ACCOUNT',
  'FORGE_PLATFORM_FEE_WALLET',
  'FORGE_JUPITER_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_PLATFORM_FEE_WALLET',
  'NEXT_PUBLIC_FORGE_METEORA_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_REVENUE_WALLET',
  'NEXT_PUBLIC_FORGE_RPC_RELAY_URL',
  'R2_PUBLIC_URL',
  'NEXT_PUBLIC_R2_PUBLIC_URL',
  'POOL_CONFIG_KEY',
  'NEXT_PUBLIC_POOL_CONFIG_KEY',
  RELAY_TOKEN_ENV,
]);

/** Allowlisted variables that are secrets: server-only, set per launchpad. */
export const PROJECT_SERVER_SECRETS: ReadonlySet<string> = new Set<string>([RELAY_TOKEN_ENV]);

/**
 * Secrets that earlier code (and `TEMPLATE_ENV`) sent to client projects. Refused with an
 * explicit message; the Vercel `pruneEnv` removes them (and anything else not allowlisted).
 */
export const PROJECT_ENV_FORBIDDEN: ReadonlySet<string> = new Set<string>([
  'RPC_URL',
  'JUPITER_API_KEY',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_ACCOUNT_ID',
  'R2_BUCKET',
  'GITHUB_PACKAGES_TOKEN',
  'NODE_AUTH_TOKEN',
  // The operator's npm publish token (scripts/publish-core.mjs).
  'NPM_TOKEN',
  RELAY_TOKEN_SECRET_ENV,
]);

/** Variables a client site cannot work without (the pool config key is added per launchpad). */
export const PROJECT_ENV_REQUIRED: readonly string[] = [
  'SOLANA_CLUSTER',
  'NEXT_PUBLIC_SOLANA_CLUSTER',
  'FORGE_REVENUE_WALLET',
  'FORGE_METEORA_REFERRAL_ACCOUNT',
  'FORGE_PLATFORM_FEE_WALLET',
  'FORGE_JUPITER_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_PLATFORM_FEE_WALLET',
  'NEXT_PUBLIC_FORGE_METEORA_REFERRAL_ACCOUNT',
  'NEXT_PUBLIC_FORGE_REVENUE_WALLET',
  'NEXT_PUBLIC_FORGE_RPC_RELAY_URL',
  'R2_PUBLIC_URL',
];

/**
 * Public `NEXT_PUBLIC_*` twins derived from a FORGE-side variable when not given explicitly. A twin
 * given explicitly must equal its source: the browser and the server must use the same accounts.
 */
const DERIVED_ENV: ReadonlyArray<readonly [string, string]> = [
  ['NEXT_PUBLIC_SOLANA_CLUSTER', 'SOLANA_CLUSTER'],
  ['NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT', 'FORGE_JUPITER_REFERRAL_ACCOUNT'],
  ['NEXT_PUBLIC_FORGE_PLATFORM_FEE_WALLET', 'FORGE_PLATFORM_FEE_WALLET'],
  ['NEXT_PUBLIC_FORGE_METEORA_REFERRAL_ACCOUNT', 'FORGE_METEORA_REFERRAL_ACCOUNT'],
  // The browser checks that the Meteora referral account is held by the revenue wallet and
  // that the platform fee wallet is that wallet (D34).
  ['NEXT_PUBLIC_FORGE_REVENUE_WALLET', 'FORGE_REVENUE_WALLET'],
  ['NEXT_PUBLIC_R2_PUBLIC_URL', 'R2_PUBLIC_URL'],
  ['NEXT_PUBLIC_POOL_CONFIG_KEY', 'POOL_CONFIG_KEY'],
];

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ADDRESS_LIST = /^[1-9A-HJ-NP-Za-km-z]{32,44}(,[1-9A-HJ-NP-Za-km-z]{32,44}){0,19}$/;
const CLUSTER = /^(devnet|mainnet-beta)$/;

/**
 * Public https URL without credentials, query or fragment. RPC providers carry their key in the
 * query string (or the path), so any query is refused, as is a path that names a key or token.
 */
function isPublicUrl(value: string): boolean {
  if (value.includes('?') || value.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    !/api[-_]?key|token|secret/i.test(url.pathname)
  );
}

const VALUE_CHECKS: Readonly<Record<string, (value: string) => boolean>> = {
  SOLANA_CLUSTER: (v) => CLUSTER.test(v),
  NEXT_PUBLIC_SOLANA_CLUSTER: (v) => CLUSTER.test(v),
  FORGE_REVENUE_WALLET: (v) => BASE58_ADDRESS.test(v),
  FORGE_METEORA_REFERRAL_ACCOUNT: (v) => BASE58_ADDRESS.test(v),
  FORGE_PLATFORM_FEE_WALLET: (v) => BASE58_ADDRESS.test(v),
  FORGE_JUPITER_REFERRAL_ACCOUNT: (v) => BASE58_ADDRESS.test(v),
  NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT: (v) => BASE58_ADDRESS.test(v),
  NEXT_PUBLIC_FORGE_PLATFORM_FEE_WALLET: (v) => BASE58_ADDRESS.test(v),
  NEXT_PUBLIC_FORGE_METEORA_REFERRAL_ACCOUNT: (v) => BASE58_ADDRESS.test(v),
  NEXT_PUBLIC_FORGE_REVENUE_WALLET: (v) => BASE58_ADDRESS.test(v),
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: isPublicUrl,
  R2_PUBLIC_URL: isPublicUrl,
  NEXT_PUBLIC_R2_PUBLIC_URL: isPublicUrl,
  POOL_CONFIG_KEY: (v) => ADDRESS_LIST.test(v),
  NEXT_PUBLIC_POOL_CONFIG_KEY: (v) => ADDRESS_LIST.test(v),
  [RELAY_TOKEN_ENV]: (v) => RELAY_TOKEN_RE.test(v),
};

/**
 * Why a variable cannot go to a client site, or undefined when it can. The reason names the
 * variable, never its value.
 */
export function projectEnvProblem(key: string, value: unknown): string | undefined {
  if (PROJECT_ENV_FORBIDDEN.has(key)) {
    return `${key} is a secret and must never reach a client project`;
  }
  if (!PROJECT_ENV_ALLOWLIST.has(key)) {
    return `environment variable not allowed: ${key.slice(0, 60)}`;
  }
  if (typeof value !== 'string' || value === '') return `empty value for ${key}`;
  const check = VALUE_CHECKS[key];
  if (!check || !check(value)) return `invalid public value for ${key}`;
  return undefined;
}

/**
 * Picks the allowed variables out of `source` (for example `process.env`) and derives the public
 * `NEXT_PUBLIC_*` twins when absent. Missing and invalid ones are reported rather than silently
 * dropped, so a half-configured site is never deployed. Secrets present in `source` are
 * ignored; a relay URL on the same host as `RPC_URL` (the raw provider) is reported as invalid.
 */
export function pickProjectEnv(
  source: Record<string, string | undefined>,
  required: readonly string[] = PROJECT_ENV_REQUIRED,
): { vars: Record<string, string>; missing: string[]; invalid: string[] } {
  const vars: Record<string, string> = {};
  for (const key of PROJECT_ENV_ALLOWLIST) {
    // Per-launchpad secrets are derived for each site, never copied from an environment.
    if (PROJECT_SERVER_SECRETS.has(key)) continue;
    const v = source[key];
    if (typeof v === 'string' && v !== '') vars[key] = v;
  }
  const invalid = new Set<string>();
  for (const [target, from] of DERIVED_ENV) {
    const v = vars[from];
    if (vars[target] === undefined && v !== undefined) vars[target] = v;
    else if (vars[target] !== undefined && v !== undefined && vars[target] !== v) {
      // An explicit twin that disagrees with its source: the browser would use other accounts.
      invalid.add(target);
    }
  }
  for (const [key, value] of Object.entries(vars)) {
    if (projectEnvProblem(key, value) !== undefined) invalid.add(key);
  }
  const relay = vars['NEXT_PUBLIC_FORGE_RPC_RELAY_URL'];
  const rpc = source['RPC_URL'];
  if (relay !== undefined && rpc && sameHost(relay, rpc)) {
    // The relay must be a FORGE endpoint, never the provider itself.
    invalid.add('NEXT_PUBLIC_FORGE_RPC_RELAY_URL');
  }
  for (const key of invalid) delete vars[key];
  const missing = required.filter((k) => vars[k] === undefined && !invalid.has(k));
  return { vars, missing, invalid: [...invalid].sort() };
}

/**
 * Variables of one client site: the shared public ones, its pool config keys and its own relay
 * token (derived here, never taken from `base`).
 */
export function clientProjectVars(
  base: Readonly<Record<string, string>>,
  opts: { slug: string; poolKeys?: string | undefined; relayTokenSecret: string },
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (!PROJECT_SERVER_SECRETS.has(k)) vars[k] = v;
  if (opts.poolKeys) {
    vars.POOL_CONFIG_KEY = opts.poolKeys;
    vars.NEXT_PUBLIC_POOL_CONFIG_KEY = opts.poolKeys;
  }
  vars[RELAY_TOKEN_ENV] = rpcRelayToken(opts.relayTokenSecret, opts.slug);
  return vars;
}

function sameHost(a: string, b: string): boolean {
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Cloudflare: Worker bindings and the public build environment
// ---------------------------------------------------------------------------------------------

/** A site variable refused for a Worker version or the build environment (names, never values). */
export class SiteEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SiteEnvError';
  }
}

/** Binding of one variable in the metadata of a Worker version. */
export interface SiteWorkerBinding {
  type: 'plain_text' | 'secret_text';
  name: string;
  text: string;
}

/**
 * Limits of the text bindings of one Worker (Workers Free: 64 variables of 5 KB at most; Paid
 * allows 128). A site uses about 16.
 */
export const SITE_BINDING_LIMITS = { maxCount: 64, maxBytes: 5 * 1024 } as const;

/** `secret_text` for the server-only secret (the relay token), `plain_text` for the rest. */
export function siteBindingTypeFor(key: string): SiteWorkerBinding['type'] {
  return PROJECT_SERVER_SECRETS.has(key) ? 'secret_text' : 'plain_text';
}

/** Every variable checked by `projectEnvProblem` (forbidden, unknown, empty or invalid: refused). */
function checkedEntries(vars: Readonly<Record<string, string>>): Array<[string, string]> {
  const entries = Object.entries(vars).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    const problem = projectEnvProblem(key, value);
    if (problem !== undefined) throw new SiteEnvError(problem);
  }
  return entries;
}

/**
 * Bindings of a site Worker version from the variables of the site (`clientProjectVars`):
 * `secret_text` for the relay token, `plain_text` for every public variable, sorted by name. The
 * same checks as the Vercel variables: a forbidden, unknown, empty or invalid variable is refused
 * (`SiteEnvError`, naming the variable only), never dropped. Metadata (bindings included) is
 * always built by the host, never read from the output of the sandbox.
 */
export function siteWorkerBindings(vars: Readonly<Record<string, string>>): SiteWorkerBinding[] {
  const entries = checkedEntries(vars);
  if (entries.length > SITE_BINDING_LIMITS.maxCount) {
    throw new SiteEnvError(`too many site variables (${entries.length})`);
  }
  return entries.map(([name, text]) => {
    if (Buffer.byteLength(text, 'utf8') > SITE_BINDING_LIMITS.maxBytes) {
      throw new SiteEnvError(`value too long for ${name}`);
    }
    return { type: siteBindingTypeFor(name), name, text };
  });
}

/**
 * Characters a value may hold in the `.env.production` file: no space, quote, `#`, `$` or
 * backslash, so Next's dotenv parser (with variable expansion) reads every value back exactly.
 * Every valid public value (addresses, cluster, https URLs without query) fits.
 */
const ENV_FILE_VALUE_RE = /^[A-Za-z0-9._~:/,%+=-]+$/;

/** First line of the file. */
const ENV_FILE_HEADER = '# Written by the FORGE builder: public values only, never a secret.';

/**
 * Content of the `.env.production` the builder writes in the packaging folder of a site, from
 * the variables of the site (`clientProjectVars`): every public variable, sorted by name, one
 * `KEY=value` line each. Server-only secrets (the relay token) are left out, and a public value
 * that holds a secret value is refused. A forbidden, unknown, empty or invalid variable is refused
 * (`SiteEnvError`, naming the variable only), as is a value the env file cannot hold verbatim.
 */
export function siteEnvProductionFile(vars: Readonly<Record<string, string>>): string {
  const entries = checkedEntries(vars);
  const secrets = entries.filter(([key]) => PROJECT_SERVER_SECRETS.has(key)).map(([, v]) => v);
  const lines = [ENV_FILE_HEADER];
  for (const [key, value] of entries) {
    if (PROJECT_SERVER_SECRETS.has(key)) continue;
    if (!ENV_FILE_VALUE_RE.test(value)) {
      throw new SiteEnvError(`value of ${key} cannot be written to the build environment`);
    }
    if (secrets.some((secret) => value.includes(secret))) {
      throw new SiteEnvError(`value of ${key} holds a server-only secret`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join('\n')}\n`;
}
