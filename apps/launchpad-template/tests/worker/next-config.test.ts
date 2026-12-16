import { afterEach, describe, expect, it, vi } from 'vitest';
import { siteSecurityHeaders } from '@forge/shared';
import { SITE_TARGET_ENV, forgeNextConfig, siteBuildTarget } from '@/forge/next-config';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const ENV = {
  R2_PUBLIC_URL: 'https://media.forge.example/launchpad',
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://app.forge.example/api/rpc',
} as NodeJS.ProcessEnv;

describe('build target switch', () => {
  it('builds for Vercel unless FORGE_SITE_TARGET is cloudflare', () => {
    expect(SITE_TARGET_ENV).toBe('FORGE_SITE_TARGET');
    expect(siteBuildTarget({})).toBe('vercel');
    expect(siteBuildTarget({ FORGE_SITE_TARGET: '' })).toBe('vercel');
    expect(siteBuildTarget({ FORGE_SITE_TARGET: 'vercel' })).toBe('vercel');
    expect(siteBuildTarget({ FORGE_SITE_TARGET: 'cloudflare' })).toBe('cloudflare');
    expect(siteBuildTarget({ FORGE_SITE_TARGET: ' cloudflare\n' })).toBe('cloudflare');
  });

  it('fails the build on any other value', () => {
    for (const value of ['Cloudflare', 'cf', 'workers', 'export', 'true']) {
      expect(() => siteBuildTarget({ FORGE_SITE_TARGET: value }), value).toThrow(
        /FORGE_SITE_TARGET must be "cloudflare" or "vercel"/,
      );
    }
  });

  it('exports the pages statically for Cloudflare, without image optimisation or headers()', () => {
    const config = forgeNextConfig('cloudflare', { isDev: false, env: ENV });
    expect(config.output).toBe('export');
    expect(config.images).toEqual({ unoptimized: true });
    expect(config.headers).toBeUndefined();
    expect(config.reactStrictMode).toBe(true);
    expect(config.poweredByHeader).toBe(false);
    expect(config.eslint).toEqual({ ignoreDuringBuilds: true });
  });

  it('keeps the Vercel build unchanged: server output and the security headers on every path', async () => {
    const config = forgeNextConfig('vercel', { isDev: false, env: ENV });
    expect(config.output).toBeUndefined();
    expect(config.images).toBeUndefined();
    expect(config.reactStrictMode).toBe(true);
    expect(config.poweredByHeader).toBe(false);
    expect(await config.headers?.()).toEqual([
      { source: '/:path*', headers: siteSecurityHeaders(false, ENV) },
    ]);
    const dev = forgeNextConfig('vercel', { isDev: true, env: ENV });
    expect(await dev.headers?.()).toEqual([
      { source: '/:path*', headers: siteSecurityHeaders(true, ENV) },
    ]);
  });

  it('next.config.ts follows FORGE_SITE_TARGET', async () => {
    vi.stubEnv('FORGE_SITE_TARGET', 'cloudflare');
    const cloudflare = (await import('../../next.config')).default;
    expect(cloudflare.output).toBe('export');
    vi.resetModules();
    vi.stubEnv('FORGE_SITE_TARGET', '');
    const vercel = (await import('../../next.config')).default;
    expect(vercel.output).toBeUndefined();
    expect(typeof vercel.headers).toBe('function');
    vi.resetModules();
    vi.stubEnv('FORGE_SITE_TARGET', 'cloudfare');
    await expect(import('../../next.config')).rejects.toThrow(/FORGE_SITE_TARGET/);
  });
});
