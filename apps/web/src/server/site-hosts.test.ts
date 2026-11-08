// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  NO_SITE_HOST_TRUST,
  readSiteHostTrust,
  readSiteHostTrustLenient,
  SiteHostConfigError,
  trustsAnySiteHost,
} from './site-hosts';

function errorOf(env: Record<string, string>): SiteHostConfigError {
  try {
    readSiteHostTrust(env);
  } catch (error) {
    expect(error).toBeInstanceOf(SiteHostConfigError);
    return error as SiteHostConfigError;
  }
  throw new Error('expected a SiteHostConfigError');
}

describe('readSiteHostTrust', () => {
  it('trusts Vercel on devnet by default (transition), never on mainnet-beta', () => {
    expect(readSiteHostTrust({})).toEqual({
      clientsDomain: null,
      workersSubdomain: null,
      trustVercelApp: true,
    });
    expect(
      readSiteHostTrust({ SOLANA_CLUSTER: 'devnet', FORGE_TRUST_VERCEL_HOSTS: 'OFF' }),
    ).toEqual(NO_SITE_HOST_TRUST);
    expect(
      readSiteHostTrust({ SOLANA_CLUSTER: 'mainnet-beta', CF_WORKERS_SUBDOMAIN: 'forgesites' }),
    ).toEqual({ clientsDomain: null, workersSubdomain: 'forgesites', trustVercelApp: false });
    expect(
      readSiteHostTrust({
        SOLANA_CLUSTER: 'mainnet-beta',
        CLIENTS_DOMAIN: 'forge-sites.app',
        FORGE_TRUST_VERCEL_HOSTS: 'off',
      }).trustVercelApp,
    ).toBe(false);
    const refused = errorOf({
      SOLANA_CLUSTER: 'mainnet-beta',
      CF_WORKERS_SUBDOMAIN: 'forgesites',
      FORGE_TRUST_VERCEL_HOSTS: ' on ',
    });
    expect(refused.variables).toEqual(['FORGE_TRUST_VERCEL_HOSTS']);
    expect(refused.message).toContain('refused on mainnet-beta');
  });

  it('defaults to Vercel off once the client sites are on Cloudflare (CF_WORKERS_SUBDOMAIN)', () => {
    expect(readSiteHostTrust({ CF_WORKERS_SUBDOMAIN: 'forgesites' })).toEqual({
      clientsDomain: null,
      workersSubdomain: 'forgesites',
      trustVercelApp: false,
    });
    expect(
      readSiteHostTrust({
        SOLANA_CLUSTER: 'devnet',
        NODE_ENV: 'production',
        CLIENTS_DOMAIN: 'forge-sites.app',
        CF_WORKERS_SUBDOMAIN: 'forgesites',
        FORGE_TRUST_VERCEL_HOSTS: '',
      }).trustVercelApp,
    ).toBe(false);
    // The devnet transition window: an explicit on still trusts both.
    expect(
      readSiteHostTrust({ CF_WORKERS_SUBDOMAIN: 'forgesites', FORGE_TRUST_VERCEL_HOSTS: 'on' })
        .trustVercelApp,
    ).toBe(true);
    // CLIENTS_DOMAIN alone is not Cloudflare (Vercel attached it too): Vercel mode on devnet.
    expect(readSiteHostTrust({ CLIENTS_DOMAIN: 'forge-sites.app' }).trustVercelApp).toBe(true);
    // An invalid subdomain still means Cloudflare hosting: Vercel stays off (fail closed).
    expect(readSiteHostTrustLenient({ CF_WORKERS_SUBDOMAIN: 'a.b' }).trustVercelApp).toBe(false);
    // Mainnet: refused whatever the hosting.
    expect(
      errorOf({
        SOLANA_CLUSTER: 'mainnet-beta',
        CF_WORKERS_SUBDOMAIN: 'forgesites',
        FORGE_TRUST_VERCEL_HOSTS: 'on',
      }).variables,
    ).toEqual(['FORGE_TRUST_VERCEL_HOSTS']);
  });

  it('reads both Cloudflare forms, trimmed and lowercased', () => {
    expect(
      readSiteHostTrust({
        CLIENTS_DOMAIN: ' Forge-Sites.App ',
        CF_WORKERS_SUBDOMAIN: ' ForgeSites ',
        FORGE_TRUST_VERCEL_HOSTS: 'on',
      }),
    ).toEqual({
      clientsDomain: 'forge-sites.app',
      workersSubdomain: 'forgesites',
      trustVercelApp: true,
    });
  });

  it('refuses invalid values, naming every variable and no value', () => {
    for (const value of ['a.b', 'forge_sites', '-forge', 'forge-', 'xn--forge', 'x'.repeat(64)]) {
      expect(errorOf({ CF_WORKERS_SUBDOMAIN: value }).variables, value).toEqual([
        'CF_WORKERS_SUBDOMAIN',
      ]);
    }
    for (const value of [
      'https://forge-sites.app',
      'forge-sites',
      'sites.workers.dev',
      'workers.dev',
      'sites.vercel.app',
      'xn--sites.app',
      'forge-sites.app.',
    ]) {
      expect(errorOf({ CLIENTS_DOMAIN: value }).variables, value).toEqual(['CLIENTS_DOMAIN']);
    }
    expect(errorOf({ FORGE_TRUST_VERCEL_HOSTS: 'true' }).variables).toEqual([
      'FORGE_TRUST_VERCEL_HOSTS',
    ]);
    const all = errorOf({
      SOLANA_CLUSTER: 'testnet',
      CLIENTS_DOMAIN: 'secret-value.workers.dev',
      CF_WORKERS_SUBDOMAIN: 'secret.value',
      FORGE_TRUST_VERCEL_HOSTS: 'on',
    });
    expect(all.variables).toEqual([
      'SOLANA_CLUSTER',
      'CLIENTS_DOMAIN',
      'CF_WORKERS_SUBDOMAIN',
      'FORGE_TRUST_VERCEL_HOSTS',
    ]);
    expect(all.message).not.toContain('secret');
  });

  it('requires a trusted form of client-site host in production and on mainnet', () => {
    const envs: Record<string, string>[] = [
      { NODE_ENV: 'production', FORGE_TRUST_VERCEL_HOSTS: 'off' },
      { SOLANA_CLUSTER: 'mainnet-beta' },
    ];
    for (const env of envs) {
      expect(errorOf(env).message).toContain('CF_WORKERS_SUBDOMAIN or CLIENTS_DOMAIN is required');
    }
    expect(readSiteHostTrust({ NODE_ENV: 'production' }).trustVercelApp).toBe(true);
    expect(readSiteHostTrust({ NODE_ENV: 'test', FORGE_TRUST_VERCEL_HOSTS: 'off' })).toEqual(
      NO_SITE_HOST_TRUST,
    );
  });
});

describe('readSiteHostTrustLenient', () => {
  it('drops what is invalid or refused instead of failing (fail closed)', () => {
    expect(
      readSiteHostTrustLenient({
        SOLANA_CLUSTER: 'mainnet-beta',
        CLIENTS_DOMAIN: 'forge-sites.app',
        CF_WORKERS_SUBDOMAIN: 'a.b',
        FORGE_TRUST_VERCEL_HOSTS: 'on',
      }),
    ).toEqual({ clientsDomain: 'forge-sites.app', workersSubdomain: null, trustVercelApp: false });
    // An unknown cluster counts as mainnet for Vercel.
    expect(readSiteHostTrustLenient({ SOLANA_CLUSTER: 'testnet' }).trustVercelApp).toBe(false);
    expect(readSiteHostTrustLenient({ SOLANA_CLUSTER: 'mainnet-beta' })).toEqual(
      NO_SITE_HOST_TRUST,
    );
  });
});

describe('trustsAnySiteHost', () => {
  it('is true when one form of client-site host is trusted', () => {
    expect(trustsAnySiteHost(NO_SITE_HOST_TRUST)).toBe(false);
    expect(trustsAnySiteHost({ ...NO_SITE_HOST_TRUST, trustVercelApp: true })).toBe(true);
    expect(trustsAnySiteHost({ ...NO_SITE_HOST_TRUST, workersSubdomain: 'forgesites' })).toBe(true);
    expect(trustsAnySiteHost({ ...NO_SITE_HOST_TRUST, clientsDomain: 'forge-sites.app' })).toBe(
      true,
    );
    // Invalid values trust nothing.
    expect(trustsAnySiteHost({ ...NO_SITE_HOST_TRUST, workersSubdomain: 'a.b' })).toBe(false);
    expect(trustsAnySiteHost({ ...NO_SITE_HOST_TRUST, clientsDomain: 'x.workers.dev' })).toBe(
      false,
    );
  });
});
