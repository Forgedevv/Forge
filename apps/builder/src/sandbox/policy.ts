/**
 * What may enter a sandbox container, and what it may reach. Only one secret ever does: the
 * job's short-lived AI gateway token. There is no registry token (`@forge/core` and
 * `@forge/shared` are public npm aliases, decision D26). The Anthropic key, the Supabase service
 * key, the GitHub App key, the Cloudflare API token, the Vercel token, any registry token and
 * every other host secret are refused, by name and by value, and redacted from the output.
 *
 * The hosting APIs are called by the builder host only (SPEC-CLOUDFLARE section 6): no egress
 * preset of a sandbox may reach `api.cloudflare.com` (nor any other Cloudflare, Vercel or GitHub
 * API host), whatever the operator configures (`egressHostProblem`).
 */
import { SandboxError } from './errors.js';

/** Env var name the sandbox receives its only secret under. */
export const SECRET_ENV = {
  gatewayToken: 'ANTHROPIC_AUTH_TOKEN',
} as const;

/** Host variables that must never reach a container, whatever their value looks like. */
export const NEVER_IN_SANDBOX = [
  'ANTHROPIC_API_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_JWT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  // Cloudflare API token of the builder (client sites on Workers), under its FORGE name and the
  // names wrangler and other tools read; the account-wide global key too.
  'FORGE_CF_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'CLOUDFLARE_API_KEY',
  // Removed with the Vercel code (CF-15).
  'VERCEL_TOKEN',
  'SIGNER_HMAC_SECRET',
  'SIGNER_KEYSTORE_PASSPHRASE',
  'TELEGRAM_BOT_TOKEN',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'JUPITER_API_KEY',
  'SESSION_SECRET',
  'RPC_URL',
  // Registry tokens: no install needs one (decision D26), so none may reach a container.
  'GITHUB_PACKAGES_TOKEN',
  'NODE_AUTH_TOKEN',
  'NPM_TOKEN',
] as const;

/** A name that looks like a credential. Such values only enter through `secrets`. */
export const SENSITIVE_NAME_RE =
  /KEY|SECRET|TOKEN|PRIVATE|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|COOKIE|SESSION|MNEMONIC|SEED/i;

/** Names set by the runner itself, or that would change the docker CLI's behaviour. */
const RESERVED_NAMES = new Set([
  'HOME',
  'PATH',
  'USER',
  'SHELL',
  'PWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HOSTNAME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'FTP_PROXY',
  'NODE_USE_ENV_PROXY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
]);
const RESERVED_PREFIXES = ['DOCKER_', 'BUILDKIT_', 'COMPOSE_', 'NPM_CONFIG_', 'PNPM_', 'COREPACK_'];

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
const MAX_ENV_VALUE = 32 * 1024;
const MAX_ENV_COUNT = 64;

/** Format of the tokens issued by apps/builder/src/gateway (`forge_gw_` + base64url). */
const GATEWAY_TOKEN_RE = /^forge_gw_[A-Za-z0-9_-]{20,200}$/;

/** Secret formats that must never appear in a value given to a container. */
const FORBIDDEN_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/, 'an Anthropic API key'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, 'a private key'],
  [/\bsb_secret_[A-Za-z0-9_-]{8,}/, 'a Supabase secret key'],
  [/\bghs_[A-Za-z0-9]{20,}/, 'a GitHub App installation token'],
  [/\bgh[our]_[A-Za-z0-9]{20,}/, 'a GitHub OAuth/user token'],
  [/\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, 'a GitHub personal access token'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'an npm token'],
];

const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.([A-Za-z0-9_-]{5,})\.[A-Za-z0-9_-]{5,}/g;

/** True if `value` contains a JWT whose payload grants the Supabase service role. */
function containsServiceRoleJwt(value: string): boolean {
  for (const match of value.matchAll(JWT_RE)) {
    try {
      const payload = Buffer.from(match[1]!, 'base64url').toString('utf8');
      if (/"role"\s*:\s*"service_role"/.test(payload)) return true;
    } catch {
      // not a JWT
    }
  }
  return false;
}

export interface SandboxSecrets {
  gatewayToken?: string | undefined;
}

/** Validates the non-secret environment of a run. */
export function assertSafeEnv(env: Record<string, string>): void {
  const names = Object.keys(env);
  if (names.length > MAX_ENV_COUNT) {
    throw new SandboxError('unsafe_option', `too many env variables (max ${MAX_ENV_COUNT})`);
  }
  for (const name of names) {
    if (!ENV_NAME_RE.test(name)) {
      throw new SandboxError('unsafe_option', `env name "${name.slice(0, 64)}" is not allowed`);
    }
    if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
      throw new SandboxError('unsafe_option', `env name "${name}" is reserved by the sandbox`);
    }
    if (SENSITIVE_NAME_RE.test(name)) {
      throw new SandboxError(
        'unsafe_option',
        `env name "${name}" looks like a credential: secrets only enter through \`secrets\``,
      );
    }
    const value = env[name]!;
    if (value.length > MAX_ENV_VALUE || value.includes('\u0000')) {
      throw new SandboxError('unsafe_option', `env value of "${name}" is too long or invalid`);
    }
  }
}

/** Validates the secret and checks it matches the network it needs. */
export function assertSafeSecrets(
  secrets: SandboxSecrets,
  network: 'none' | 'allowlist',
  allow: readonly string[],
): void {
  if (secrets.gatewayToken !== undefined) {
    if (!GATEWAY_TOKEN_RE.test(secrets.gatewayToken)) {
      throw new SandboxError('unsafe_option', 'gatewayToken is not an AI gateway token');
    }
    if (network !== 'allowlist' || !allow.includes('gateway')) {
      throw new SandboxError('unsafe_option', 'gatewayToken requires the "gateway" egress preset');
    }
  }
}

/** Values of host variables that look like credentials (min 8 chars). */
export function collectHostSecrets(
  hostEnv: NodeJS.ProcessEnv,
  extra: readonly string[] = [],
): { never: string[]; sensitive: string[] } {
  const never: string[] = [];
  const sensitive: string[] = [];
  const neverNames = new Set<string>(NEVER_IN_SANDBOX);
  for (const [name, value] of Object.entries(hostEnv)) {
    if (typeof value !== 'string' || value.length < 8) continue;
    const upper = name.toUpperCase();
    if (neverNames.has(upper)) never.push(value);
    else if (SENSITIVE_NAME_RE.test(upper)) sensitive.push(value);
  }
  for (const value of extra) if (value.length >= 8) never.push(value);
  return { never, sensitive };
}

/**
 * Refuses a run if any value given to the container (env values, command arguments,
 * secrets) carries a host secret or a known secret format.
 */
export function assertNoHostSecrets(input: {
  env: Record<string, string>;
  command: readonly string[];
  secrets: SandboxSecrets;
  hostSecrets: { never: readonly string[]; sensitive: readonly string[] };
}): void {
  const provided = [input.secrets.gatewayToken].filter((v): v is string => typeof v === 'string');
  const values: Array<[string, string]> = [
    ...Object.entries(input.env).map(([k, v]): [string, string] => [`env ${k}`, v]),
    ...input.command.map((v, i): [string, string] => [`command[${i}]`, v]),
    ...provided.map((v, i): [string, string] => [`secret #${i + 1}`, v]),
  ];
  // The designated secret may also live in the host env under a sensitive name: that alone
  // is fine. The NEVER_IN_SANDBOX values are never exempt.
  const sensitive = input.hostSecrets.sensitive.filter((s) => !provided.includes(s));
  for (const [where, value] of values) {
    for (const secret of input.hostSecrets.never) {
      if (value.includes(secret)) {
        throw new SandboxError('unsafe_option', `${where} contains a host secret`);
      }
    }
    for (const secret of sensitive) {
      if (value.includes(secret)) {
        throw new SandboxError('unsafe_option', `${where} contains a host secret`);
      }
    }
    for (const [pattern, label] of FORBIDDEN_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        throw new SandboxError('unsafe_option', `${where} contains ${label}`);
      }
    }
    if (containsServiceRoleJwt(value)) {
      throw new SandboxError('unsafe_option', `${where} contains a Supabase service role key`);
    }
  }
}

/**
 * Domains only the builder host talks to: the Cloudflare API and dashboard (the token that can
 * rewrite every client site), the Vercel API (until CF-15) and the GitHub API (the GitHub App).
 * A sandbox egress host may never be, sit under, or cover one of them.
 */
export const HOST_ONLY_DOMAINS: readonly string[] = [
  'cloudflare.com',
  'vercel.com',
  'api.github.com',
];

/**
 * Why an egress host pattern (`host` or `*.suffix`) cannot be given to a sandbox, or undefined.
 * `*.com` style patterns that would cover a host-only domain are refused too.
 */
export function egressHostProblem(pattern: string): string | undefined {
  const p = pattern.trim().toLowerCase().replace(/\.$/, '');
  const wildcard = p.startsWith('*.');
  const base = wildcard ? p.slice(2) : p;
  const hit = HOST_ONLY_DOMAINS.find(
    (d) => base === d || base.endsWith(`.${d}`) || (wildcard && d.endsWith(`.${base}`)),
  );
  return hit === undefined
    ? undefined
    : `egress host ${p.slice(0, 80)} reaches ${hit}, which only the builder host may call`;
}
