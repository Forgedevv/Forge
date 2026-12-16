/// <reference types="node" />
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  clientProjectVars,
  pickProjectEnv,
  PROJECT_ENV_ALLOWLIST,
  PROJECT_ENV_FORBIDDEN,
  PROJECT_ENV_REQUIRED,
  PROJECT_SERVER_SECRETS,
  projectEnvProblem,
  SITE_BINDING_LIMITS,
  siteBindingTypeFor,
  SiteEnvError,
  siteEnvProductionFile,
  siteWorkerBindings,
} from './site-env.js';
import * as vercel from './vercel.js';

const RELAY_SECRET = 'relay-secret-for-tests-0123456789abcdef';
/** The formula, computed independently of relay-token.ts. */
const expectedToken = (slug: string): string =>
  `v1.${slug}.${createHmac('sha256', RELAY_SECRET).update(`forge-rpc-relay:v1:${slug}`).digest('hex')}`;
/** A syntactically valid base58 address (public, test only). */
const ADDR = 'So11111111111111111111111111111111111111112';
const ADDR2 = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** What the builder host provides, secrets included: they must never reach a site. */
const HOST_ENV: Record<string, string> = {
  SOLANA_CLUSTER: 'devnet',
  RPC_URL: 'https://devnet.helius-rpc.com/?api-key=must-not-leak-1',
  JUPITER_API_KEY: 'must-not-leak-2',
  R2_ACCESS_KEY_ID: 'must-not-leak-3',
  R2_SECRET_ACCESS_KEY: 'must-not-leak-4',
  R2_ACCOUNT_ID: 'must-not-leak-5',
  R2_BUCKET: 'must-not-leak-6',
  RPC_RELAY_TOKEN_SECRET: RELAY_SECRET,
  SUPABASE_SERVICE_ROLE_KEY: 'must-not-leak-7',
  FORGE_CF_API_TOKEN: 'must-not-leak-8',
  FORGE_REVENUE_WALLET: ADDR,
  FORGE_METEORA_REFERRAL_ACCOUNT: ADDR2,
  FORGE_PLATFORM_FEE_WALLET: ADDR,
  FORGE_JUPITER_REFERRAL_ACCOUNT: ADDR2,
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://forge.example/api/rpc',
  R2_PUBLIC_URL: 'https://pub-abc123.r2.dev',
};

/** Variables of the site `moonpad`, as the pipeline computes them. */
function siteVars(): Record<string, string> {
  const picked = pickProjectEnv(HOST_ENV);
  expect(picked.missing).toEqual([]);
  expect(picked.invalid).toEqual([]);
  return clientProjectVars(picked.vars, {
    slug: 'moonpad',
    poolKeys: `${ADDR},${ADDR2}`,
    relayTokenSecret: RELAY_SECRET,
  });
}

const LEAKS = [/must-not-leak/, new RegExp(RELAY_SECRET)];

describe('env selection (moved from vercel.ts)', () => {
  it('regression: no secret can ever be allowlisted for a client project', () => {
    for (const key of [
      'RPC_URL',
      'JUPITER_API_KEY',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_ACCOUNT_ID',
      'R2_BUCKET',
      'GITHUB_PACKAGES_TOKEN',
      'NODE_AUTH_TOKEN',
      'NPM_TOKEN',
      'RPC_RELAY_TOKEN_SECRET',
    ]) {
      expect(PROJECT_ENV_ALLOWLIST.has(key)).toBe(false);
      expect(PROJECT_ENV_FORBIDDEN.has(key)).toBe(true);
    }
    for (const key of PROJECT_ENV_ALLOWLIST) {
      // Only the public pool config key, and the single server-only relay token, may carry a
      // credential-like word in their name.
      if (/KEY|SECRET|TOKEN|PRIVATE|PASSWORD/.test(key)) {
        expect(key).toMatch(/^(NEXT_PUBLIC_)?POOL_CONFIG_KEY$|^FORGE_RPC_RELAY_TOKEN$/);
      }
    }
    // The single allowed server-only secret: a secret binding, never NEXT_PUBLIC.
    expect([...PROJECT_SERVER_SECRETS]).toEqual(['FORGE_RPC_RELAY_TOKEN']);
    for (const key of PROJECT_ENV_ALLOWLIST) {
      const secret = PROJECT_SERVER_SECRETS.has(key);
      expect(siteBindingTypeFor(key), key).toBe(secret ? 'secret_text' : 'plain_text');
      if (secret) expect(key.startsWith('NEXT_PUBLIC_')).toBe(false);
    }
    for (const key of PROJECT_ENV_REQUIRED) expect(PROJECT_ENV_ALLOWLIST.has(key)).toBe(true);
  });

  it('picks only public variables, derives NEXT_PUBLIC twins and reports missing ones', () => {
    const { vars, missing, invalid } = pickProjectEnv({
      SOLANA_CLUSTER: 'devnet',
      RPC_URL: 'https://devnet.helius-rpc.com/?api-key=must-not-leak',
      JUPITER_API_KEY: 'must-not-leak',
      R2_ACCESS_KEY_ID: 'must-not-leak',
      R2_SECRET_ACCESS_KEY: 'must-not-leak',
      GITHUB_PACKAGES_TOKEN: 'must-not-leak',
      SUPABASE_SERVICE_ROLE_KEY: 'must-not-leak',
      ANTHROPIC_API_KEY: 'must-not-leak',
      SIGNER_HMAC_SECRET: 'must-not-leak',
      GITHUB_APP_ID: '1',
      FORGE_REVENUE_WALLET: ADDR,
      FORGE_JUPITER_REFERRAL_ACCOUNT: ADDR,
      NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://relay.forge.example/rpc',
      R2_PUBLIC_URL: '',
    });
    expect(Object.keys(vars).sort()).toEqual([
      'FORGE_JUPITER_REFERRAL_ACCOUNT',
      'FORGE_REVENUE_WALLET',
      'NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT',
      'NEXT_PUBLIC_FORGE_REVENUE_WALLET',
      'NEXT_PUBLIC_FORGE_RPC_RELAY_URL',
      'NEXT_PUBLIC_SOLANA_CLUSTER',
      'SOLANA_CLUSTER',
    ]);
    expect(JSON.stringify(vars)).not.toContain('must-not-leak');
    expect(vars['NEXT_PUBLIC_SOLANA_CLUSTER']).toBe('devnet');
    expect(missing).toContain('R2_PUBLIC_URL');
    expect(missing).toContain('FORGE_PLATFORM_FEE_WALLET');
    expect(missing).not.toContain('RPC_URL');
    expect(invalid).toEqual([]);
  });

  it('refuses a relay URL that is the raw RPC provider or carries a key', () => {
    const base = { SOLANA_CLUSTER: 'devnet', FORGE_REVENUE_WALLET: ADDR };
    const sameHost = pickProjectEnv({
      ...base,
      RPC_URL: 'https://devnet.helius-rpc.com/?api-key=abc',
      NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://devnet.helius-rpc.com/',
    });
    expect(sameHost.invalid).toEqual(['NEXT_PUBLIC_FORGE_RPC_RELAY_URL']);
    expect(sameHost.vars['NEXT_PUBLIC_FORGE_RPC_RELAY_URL']).toBeUndefined();
    expect(sameHost.missing).not.toContain('NEXT_PUBLIC_FORGE_RPC_RELAY_URL');
    for (const url of [
      'https://relay.example/?api-key=abc',
      'https://user:pass@relay.example/',
      'https://relay.example/v1/token/abc',
      'http://relay.example/',
      'not a url',
    ]) {
      expect(projectEnvProblem('NEXT_PUBLIC_FORGE_RPC_RELAY_URL', url)).toMatch(/invalid/);
    }
    expect(projectEnvProblem('NEXT_PUBLIC_FORGE_RPC_RELAY_URL', 'https://relay.example/rpc')).toBe(
      undefined,
    );
    expect(projectEnvProblem('FORGE_REVENUE_WALLET', 'not-an-address')).toMatch(/invalid/);
    expect(projectEnvProblem('NEXT_PUBLIC_POOL_CONFIG_KEY', `${ADDR},${ADDR}`)).toBe(undefined);
    expect(projectEnvProblem('SOLANA_CLUSTER', 'testnet')).toMatch(/invalid/);
  });
});

describe('vercel.ts re-exports (until CF-15)', () => {
  it('re-exports the same lists and functions', () => {
    expect(vercel.PROJECT_ENV_ALLOWLIST).toBe(PROJECT_ENV_ALLOWLIST);
    expect(vercel.PROJECT_SERVER_SECRETS).toBe(PROJECT_SERVER_SECRETS);
    expect(vercel.PROJECT_ENV_FORBIDDEN).toBe(PROJECT_ENV_FORBIDDEN);
    expect(vercel.PROJECT_ENV_REQUIRED).toBe(PROJECT_ENV_REQUIRED);
    expect(vercel.projectEnvProblem).toBe(projectEnvProblem);
    expect(vercel.pickProjectEnv).toBe(pickProjectEnv);
    expect(vercel.clientProjectVars).toBe(clientProjectVars);
  });
});

describe('siteWorkerBindings (Worker version metadata)', () => {
  it('binds the relay token as secret_text and every public variable as plain_text', () => {
    const vars = siteVars();
    const bindings = siteWorkerBindings(vars);
    expect(bindings.map((b) => b.name)).toEqual(Object.keys(vars).sort());
    for (const b of bindings) {
      expect(b.text, b.name).toBe(vars[b.name]);
      expect(b.type, b.name).toBe(
        b.name === 'FORGE_RPC_RELAY_TOKEN' ? 'secret_text' : 'plain_text',
      );
    }
    expect(bindings.find((b) => b.name === 'FORGE_RPC_RELAY_TOKEN')).toEqual({
      type: 'secret_text',
      name: 'FORGE_RPC_RELAY_TOKEN',
      text: expectedToken('moonpad'),
    });
    expect(bindings.filter((b) => b.type === 'secret_text')).toHaveLength(1);
    // The API routes of the template read some NEXT_PUBLIC_* names on the server.
    expect(bindings.find((b) => b.name === 'NEXT_PUBLIC_FORGE_RPC_RELAY_URL')?.type).toBe(
      'plain_text',
    );
    const text = JSON.stringify(bindings);
    for (const leak of LEAKS) expect(text).not.toMatch(leak);
    expect(bindings.length).toBeLessThanOrEqual(SITE_BINDING_LIMITS.maxCount);
  });

  it('is deterministic: the order of the variables does not matter', () => {
    const vars = siteVars();
    const reversed = Object.fromEntries(Object.entries(vars).reverse());
    expect(siteWorkerBindings(reversed)).toEqual(siteWorkerBindings(vars));
  });

  it('refuses a secret, an unknown name, an empty or invalid value, naming the variable only', () => {
    for (const [key, value] of [
      ['RPC_URL', 'https://devnet.helius-rpc.com/?api-key=must-not-leak-1'],
      ['JUPITER_API_KEY', 'must-not-leak-2'],
      ['RPC_RELAY_TOKEN_SECRET', RELAY_SECRET],
      ['FORGE_CF_API_TOKEN', 'must-not-leak-8'],
      ['NEXT_PUBLIC_FORGE_RPC_RELAY_TOKEN', expectedToken('moonpad')],
      ['FORGE_RPC_RELAY_TOKEN', 'not-a-token'],
      ['FORGE_REVENUE_WALLET', ''],
      ['NEXT_PUBLIC_FORGE_RPC_RELAY_URL', 'https://forge.example/api/rpc?api-key=must-not-leak-9'],
    ] as const) {
      let error: unknown;
      try {
        siteWorkerBindings({ ...siteVars(), [key]: value });
      } catch (err) {
        error = err;
      }
      expect(error, key).toBeInstanceOf(SiteEnvError);
      const message = (error as Error).message;
      expect(message, key).toContain(key);
      if (value !== '') expect(message, key).not.toContain(value);
      for (const leak of LEAKS) expect(message, key).not.toMatch(leak);
    }
  });

  it('keeps the Worker limits (64 variables of 5 KB)', () => {
    expect(SITE_BINDING_LIMITS).toEqual({ maxCount: 64, maxBytes: 5120 });
    expect(PROJECT_ENV_ALLOWLIST.size).toBeLessThan(SITE_BINDING_LIMITS.maxCount);
  });
});

describe('siteEnvProductionFile (.env.production of the static build)', () => {
  it('holds every public variable, sorted, and no secret at all', () => {
    const vars = siteVars();
    const file = siteEnvProductionFile(vars);
    const lines = file.split('\n');
    expect(lines[0]).toMatch(/^# /);
    expect(lines.at(-1)).toBe('');
    const entries = lines.slice(1, -1);
    const publicNames = Object.keys(vars)
      .filter((k) => !PROJECT_SERVER_SECRETS.has(k))
      .sort();
    expect(entries).toEqual(publicNames.map((k) => `${k}=${vars[k]}`));
    // No secret: neither the relay token (name or value) nor anything of the host environment.
    expect(file).not.toContain('FORGE_RPC_RELAY_TOKEN');
    expect(file).not.toContain(expectedToken('moonpad'));
    for (const leak of LEAKS) expect(file).not.toMatch(leak);
    for (const name of [...PROJECT_ENV_FORBIDDEN, ...PROJECT_SERVER_SECRETS]) {
      expect(file, name).not.toMatch(new RegExp(`^${name}=`, 'm'));
    }
    for (const entry of entries) {
      const name = entry.slice(0, entry.indexOf('='));
      expect(PROJECT_ENV_ALLOWLIST.has(name), name).toBe(true);
      expect(PROJECT_SERVER_SECRETS.has(name), name).toBe(false);
    }
    // The values the browser needs are there, for Next to inline them.
    expect(file).toContain('\nNEXT_PUBLIC_FORGE_RPC_RELAY_URL=https://forge.example/api/rpc\n');
    expect(file).toContain(`\nNEXT_PUBLIC_POOL_CONFIG_KEY=${ADDR},${ADDR2}\n`);
    expect(file).toContain('\nNEXT_PUBLIC_SOLANA_CLUSTER=devnet\n');
  });

  it('holds the same public values as the Worker bindings', () => {
    const vars = siteVars();
    const fromFile = siteEnvProductionFile(vars)
      .split('\n')
      .slice(1, -1)
      .map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      });
    const plain = siteWorkerBindings(vars)
      .filter((b) => b.type === 'plain_text')
      .map((b) => [b.name, b.text]);
    expect(fromFile).toEqual(plain);
  });

  it('is the same without the relay token: secrets are left out, never needed', () => {
    const vars = siteVars();
    const withoutToken = { ...vars };
    delete withoutToken.FORGE_RPC_RELAY_TOKEN;
    expect(siteEnvProductionFile(withoutToken)).toBe(siteEnvProductionFile(vars));
  });

  it('refuses a secret, an unknown name or an invalid value, naming the variable only', () => {
    for (const [key, value] of [
      ['RPC_URL', 'https://devnet.helius-rpc.com/?api-key=must-not-leak-1'],
      ['R2_SECRET_ACCESS_KEY', 'must-not-leak-4'],
      ['RPC_RELAY_TOKEN_SECRET', RELAY_SECRET],
      ['SUPABASE_SERVICE_ROLE_KEY', 'must-not-leak-7'],
      ['NEXT_PUBLIC_FORGE_RPC_RELAY_TOKEN', expectedToken('moonpad')],
      ['FORGE_RPC_RELAY_TOKEN', 'not-a-token'],
      ['SOLANA_CLUSTER', 'testnet'],
    ] as const) {
      let error: unknown;
      try {
        siteEnvProductionFile({ ...siteVars(), [key]: value });
      } catch (err) {
        error = err;
      }
      expect(error, key).toBeInstanceOf(SiteEnvError);
      const message = (error as Error).message;
      expect(message, key).toContain(key);
      expect(message, key).not.toContain(value);
    }
  });

  it('refuses a value the env file cannot hold verbatim (expansion, comments, quotes, lines)', () => {
    for (const url of [
      'https://forge.example/api/$RPC_URL',
      'https://forge.example/api/${RPC_URL}',
      'https://forge.example/a b',
      "https://forge.example/it's",
      'https://forge.example/a\\b',
      'https://forge.example/a\nRPC_URL=https://x.example',
      'https://forge.example/a"b',
    ]) {
      expect(() => siteEnvProductionFile({ ...siteVars(), R2_PUBLIC_URL: url }), url).toThrow(
        SiteEnvError,
      );
    }
  });

  it('refuses a public value that holds the relay token', () => {
    const vars = siteVars();
    const token = vars.FORGE_RPC_RELAY_TOKEN!;
    expect(() =>
      siteEnvProductionFile({ ...vars, R2_PUBLIC_URL: `https://pub-abc123.r2.dev/${token}` }),
    ).toThrow(/R2_PUBLIC_URL holds a server-only secret/);
  });
});
