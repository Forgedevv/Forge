import { describe, expect, it } from 'vitest';
import { SiteHost } from './db.js';
import {
  isClientsDomain,
  isPreviewHostOf,
  isPreviewScriptOf,
  isPreviewSuffix,
  isSiteHost,
  isVercelAppHost,
  isWorkersDevHost,
  isWorkersSubdomain,
  PREVIEW_SUFFIX_ALPHABET,
  PREVIEW_SUFFIX_LENGTH,
  previewScriptName,
  previewScriptSlug,
  previewWorkersDevHost,
  siteCustomHost,
  siteScriptName,
  siteWorkersDevHost,
  trustedSiteHost,
  type SiteHostTrust,
} from './site-host.js';

const SUB = 'forgesites';
const DOMAIN = 'forge-sites.app';
const SUFFIX = 'abcdefgh2345';
const SLUG32 = `a${'b'.repeat(30)}c`;

describe('isSiteHost (launchpads.site_host)', () => {
  it('accepts lowercase host names and one label under vercel.app', () => {
    for (const host of [
      'lp-moonpad.vercel.app',
      'lp-moonpad-forge-team.vercel.app',
      'moonpad.forge-sites.app',
      'a.b.example.com',
    ]) {
      expect(isSiteHost(host), host).toBe(true);
      expect(SiteHost.safeParse(host).success, host).toBe(true);
    }
  });

  it('refuses schemes, ports, paths, upper case, trailing dots and nested vercel.app names', () => {
    for (const value of [
      '',
      'vercel.app',
      'a.b.vercel.app',
      'https://lp-moonpad.vercel.app',
      'lp-moonpad.vercel.app:443',
      'lp-moonpad.vercel.app/',
      'LP-moonpad.vercel.app',
      'lp-moonpad.vercel.app.',
      'lp-moonpad.vercel.app\n',
      '-lp.vercel.app',
      'lp-.vercel.app',
      'localhost',
      '127.0.0.1',
      `${'a'.repeat(64)}.vercel.app`,
      'lp moonpad.vercel.app',
      42,
      null,
    ]) {
      expect(isSiteHost(value), String(value)).toBe(false);
    }
  });

  it('tells vercel.app hosts apart', () => {
    expect(isVercelAppHost('lp-moonpad.vercel.app')).toBe(true);
    expect(isVercelAppHost('moonpad.forge-sites.app')).toBe(false);
    expect(isVercelAppHost('a.b.vercel.app')).toBe(false);
    expect(isVercelAppHost('lp-moonpad.vercel.app.evil.com')).toBe(false);
    expect(isVercelAppHost('lp-a1c.forgesites.workers.dev')).toBe(false);
  });
});

describe('isSiteHost under workers.dev (migration 0018)', () => {
  it('accepts exactly lp-<slug>.<one label>.workers.dev', () => {
    for (const host of [
      'lp-a1c.forgesites.workers.dev',
      'lp-moon-pad.forge-sites.workers.dev',
      `lp-${SLUG32}.${'s'.repeat(63)}.workers.dev`,
    ]) {
      expect(isSiteHost(host), host).toBe(true);
      expect(isWorkersDevHost(host), host).toBe(true);
      expect(isVercelAppHost(host), host).toBe(false);
      expect(SiteHost.safeParse(host).success, host).toBe(true);
    }
  });

  it('with the slug of the row, accepts that slug only', () => {
    expect(isSiteHost('lp-a1c.forgesites.workers.dev', 'a1c')).toBe(true);
    expect(isSiteHost('lp-autre.forgesites.workers.dev', 'a1c')).toBe(false);
    expect(isSiteHost('lp-a1c.forgesites.workers.dev', 'a1')).toBe(false);
    expect(isSiteHost('lp-a1c.forgesites.workers.dev', 'a1c-2')).toBe(false);
    // The slug only constrains workers.dev hosts, as in the SQL CHECK.
    expect(isSiteHost('moonpad.forge-sites.app', 'a1c')).toBe(true);
    expect(isSiteHost('lp-moonpad.vercel.app', 'a1c')).toBe(true);
    // An invalid slug of the row matches no workers.dev host.
    expect(isSiteHost('lp-a--c.forgesites.workers.dev', 'a--c')).toBe(false);
  });

  it('refuses every other name under workers.dev', () => {
    for (const value of [
      'workers.dev',
      'forgesites.workers.dev',
      'a.b.c.workers.dev',
      'x.lp-a1c.forgesites.workers.dev',
      'lp-a1c.workers.dev',
      'pv-a1c-abcdefgh2345.forgesites.workers.dev',
      'a1c.forgesites.workers.dev',
      'LP-a1c.forgesites.workers.dev',
      'lp-a1c.Forgesites.workers.dev',
      'lp-a1c.forgesites.workers.dev.',
      'lp-a1c.forgesites.workers.dev:443',
      'https://lp-a1c.forgesites.workers.dev',
      'lp-a1c.xn--frgesites-q9a.workers.dev',
      'lp-a1c.ab--sites.workers.dev',
      'lp-a1c.-forgesites.workers.dev',
      'lp-a1c..workers.dev',
      'lp-a--c.forgesites.workers.dev',
      'lp-a1c-.forgesites.workers.dev',
      'lp-ab.forgesites.workers.dev',
      `lp-${SLUG32}d.forgesites.workers.dev`,
      `lp-a1c.${'s'.repeat(64)}.workers.dev`,
    ]) {
      expect(isSiteHost(value), value).toBe(false);
      expect(isWorkersDevHost(value), value).toBe(false);
    }
  });

  it('keeps a look-alike under another domain a plain host name, never a workers.dev host', () => {
    expect(isSiteHost('lp-a1c.forgesites.workers.dev.evil.com')).toBe(true);
    expect(isWorkersDevHost('lp-a1c.forgesites.workers.dev.evil.com')).toBe(false);
  });
});

describe('configured subdomain and clients domain', () => {
  it('accepts one unreserved lowercase label as the workers.dev subdomain', () => {
    for (const value of ['forgesites', 'a', 'forge-sites', 'f0rge', 's'.repeat(63)]) {
      expect(isWorkersSubdomain(value), value).toBe(true);
    }
    for (const value of [
      '',
      'Forgesites',
      'forgesites.',
      'forge.sites',
      'xn--frgesites-q9a',
      'ab--sites',
      '-forgesites',
      'forgesites-',
      'forge_sites',
      's'.repeat(64),
      ' forgesites',
      null,
      42,
    ]) {
      expect(isWorkersSubdomain(value), String(value)).toBe(false);
    }
  });

  it('accepts a lowercase domain of two labels or more, never a platform domain', () => {
    for (const value of [DOMAIN, 'sites.forge.dev', 'x.co']) {
      expect(isClientsDomain(value), value).toBe(true);
    }
    for (const value of [
      '',
      'app',
      'forge-sites.app.',
      'Forge-sites.app',
      'xn--frge-sites-q9a.app',
      'sites.ab--forge.app',
      'vercel.app',
      'sites.vercel.app',
      'workers.dev',
      'forgesites.workers.dev',
      'https://forge-sites.app',
      `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(26)}.app`,
      null,
    ]) {
      expect(isClientsDomain(value), String(value)).toBe(false);
    }
  });
});

describe('Worker names', () => {
  it('names the production Worker lp-<slug>, like the repository', () => {
    expect(siteScriptName('moonpad')).toBe('lp-moonpad');
    expect(siteScriptName(SLUG32)).toHaveLength(35);
    for (const slug of ['Bad_Slug', 'a--b', 'ab', '-ab', 'ab-', `${SLUG32}d`, '']) {
      expect(() => siteScriptName(slug), slug).toThrow(/slug/);
    }
  });

  it('names a preview Worker pv-<slug>-<12 base32 characters>, 48 characters at most', () => {
    expect(PREVIEW_SUFFIX_ALPHABET).toHaveLength(32);
    expect(isPreviewSuffix(PREVIEW_SUFFIX_ALPHABET.slice(0, PREVIEW_SUFFIX_LENGTH))).toBe(true);
    expect(isPreviewSuffix(PREVIEW_SUFFIX_ALPHABET.slice(-PREVIEW_SUFFIX_LENGTH))).toBe(true);
    expect(previewScriptName('moonpad', SUFFIX)).toBe('pv-moonpad-abcdefgh2345');
    expect(previewScriptName(SLUG32, SUFFIX)).toHaveLength(48);
    for (const suffix of [
      'abcdefgh234',
      'abcdefgh23456',
      'abcdefgh2341',
      'abcdefgh2348',
      'abcdefgh2340',
      'Abcdefgh2345',
      'abcdefgh-345',
      '',
    ]) {
      expect(isPreviewSuffix(suffix), suffix).toBe(false);
      expect(() => previewScriptName('moonpad', suffix), suffix).toThrow(/suffix/);
    }
    expect(() => previewScriptName('a--b', SUFFIX)).toThrow(/slug/);
  });

  it('finds the launchpad of a preview Worker by its exact name, never by a prefix', () => {
    expect(previewScriptSlug('pv-moonpad-abcdefgh2345')).toBe('moonpad');
    expect(previewScriptSlug('pv-moon-pad-abcdefgh2345')).toBe('moon-pad');
    expect(isPreviewScriptOf('pv-moon-pad-abcdefgh2345', 'moon-pad')).toBe(true);
    // `pv-moon-` is a prefix of the previews of `moon-pad`: they are not previews of `moon`.
    expect(isPreviewScriptOf('pv-moon-pad-abcdefgh2345', 'moon')).toBe(false);
    for (const name of [
      'lp-moonpad',
      'pv-moonpad',
      'pv-moonpad-',
      'pv-moonpad-abcdefgh234',
      'pv-moonpad-abcdefgh23451',
      'pv-moonpad-abcdefgh2341',
      'pv--abcdefgh2345',
      'pv-ab-abcdefgh2345',
      'pv-a--b-abcdefgh2345',
      'pv-moonpad_abcdefgh2345',
      'PV-moonpad-abcdefgh2345',
      'pv-moonpad-abcdefgh2345.forgesites.workers.dev',
      42,
      null,
    ]) {
      expect(previewScriptSlug(name), String(name)).toBeNull();
      expect(isPreviewScriptOf(name, 'moonpad'), String(name)).toBe(false);
    }
    expect(isPreviewScriptOf('pv-a--b-abcdefgh2345', 'a--b')).toBe(false);
  });
});

describe('derived hosts', () => {
  it('derives the production hosts from the slug', () => {
    expect(siteWorkersDevHost('a1c', SUB)).toBe('lp-a1c.forgesites.workers.dev');
    expect(siteCustomHost('moonpad', DOMAIN)).toBe('moonpad.forge-sites.app');
    for (const slug of ['a1c', 'moon-pad', SLUG32]) {
      expect(isSiteHost(siteWorkersDevHost(slug, SUB), slug), slug).toBe(true);
      expect(isSiteHost(siteCustomHost(slug, DOMAIN), slug), slug).toBe(true);
    }
    expect(() => siteWorkersDevHost('a1c', 'xn--frgesites-q9a')).toThrow(/subdomain/);
    expect(() => siteWorkersDevHost('a1c', 'forge.sites')).toThrow(/subdomain/);
    expect(() => siteWorkersDevHost('A1C', SUB)).toThrow(/slug/);
    expect(() => siteCustomHost('moonpad', 'forgesites.workers.dev')).toThrow(/domain/);
    expect(() => siteCustomHost('moonpad', 'Forge-sites.app')).toThrow(/domain/);
    expect(() => siteCustomHost('moon_pad', DOMAIN)).toThrow(/slug/);
  });

  it('derives preview hosts, which are never site hosts', () => {
    const host = previewWorkersDevHost('a1c', SUFFIX, SUB);
    expect(host).toBe('pv-a1c-abcdefgh2345.forgesites.workers.dev');
    expect(isSiteHost(host)).toBe(false);
    expect(isPreviewHostOf(host, 'a1c', SUB)).toBe(true);
    expect(() => previewWorkersDevHost('a1c', SUFFIX, 'Forgesites')).toThrow(/subdomain/);
  });

  it('recognises the exact preview host of a launchpad only', () => {
    const host = 'pv-a1c-abcdefgh2345.forgesites.workers.dev';
    expect(isPreviewHostOf(host, 'a1c', SUB)).toBe(true);
    expect(isPreviewHostOf(host, 'a1c', null)).toBe(false);
    expect(isPreviewHostOf(host, 'a1c', 'othersites')).toBe(false);
    expect(isPreviewHostOf(host, 'a1c', 'xn--frgesites-q9a')).toBe(false);
    expect(isPreviewHostOf(host, 'other', SUB)).toBe(false);
    expect(isPreviewHostOf('pv-moon-pad-abcdefgh2345.forgesites.workers.dev', 'moon', SUB)).toBe(
      false,
    );
    for (const value of [
      'lp-a1c.forgesites.workers.dev',
      'pv-a1c-abcdefgh2345.forgesites.workers.dev.',
      'PV-a1c-abcdefgh2345.forgesites.workers.dev',
      'x.pv-a1c-abcdefgh2345.forgesites.workers.dev',
      'pv-a1c-abcdefgh2345.x.forgesites.workers.dev',
      'pv-a1c-abcdefgh2345.forgesites.workers.dev.evil.com',
      'pv-a1c-abcdefgh234.forgesites.workers.dev',
      'pv-a1c-abcdefgh2345-ab.forgesites.workers.dev',
      'https://pv-a1c-abcdefgh2345.forgesites.workers.dev',
      'pv-a1c-abcdefgh2345.forgesites.workers.dev:443',
      null,
    ]) {
      expect(isPreviewHostOf(value, 'a1c', SUB), String(value)).toBe(false);
    }
  });
});

describe('trustedSiteHost (reading launchpads.site_host)', () => {
  const cloudflare: SiteHostTrust = {
    clientsDomain: null,
    workersSubdomain: SUB,
    trustVercelApp: false,
  };
  const transition: SiteHostTrust = { ...cloudflare, trustVercelApp: true };
  const production: SiteHostTrust = { ...cloudflare, clientsDomain: DOMAIN };

  it('trusts the workers.dev host derived from the slug', () => {
    const host = 'lp-a1c.forgesites.workers.dev';
    expect(trustedSiteHost(host, 'a1c', cloudflare)).toBe(host);
    expect(trustedSiteHost(host, 'a1c', production)).toBe(host);
    expect(trustedSiteHost(host, 'a1c', { ...cloudflare, workersSubdomain: null })).toBeNull();
    expect(trustedSiteHost(host, 'a1c', { ...cloudflare, workersSubdomain: 'other' })).toBeNull();
    expect(trustedSiteHost(host, 'autre', cloudflare)).toBeNull();
    expect(trustedSiteHost('lp-autre.forgesites.workers.dev', 'a1c', cloudflare)).toBeNull();
  });

  it('trusts exactly the own subdomain of the clients domain', () => {
    expect(trustedSiteHost('moonpad.forge-sites.app', 'moonpad', production)).toBe(
      'moonpad.forge-sites.app',
    );
    expect(trustedSiteHost('moonpad.forge-sites.app', 'moonpad', cloudflare)).toBeNull();
    expect(
      trustedSiteHost('moonpad.forge-sites.app', 'moonpad', {
        ...production,
        clientsDomain: 'other-sites.app',
      }),
    ).toBeNull();
  });

  it('trusts one label under vercel.app only with trustVercelApp', () => {
    expect(trustedSiteHost('lp-moonpad.vercel.app', 'moonpad', transition)).toBe(
      'lp-moonpad.vercel.app',
    );
    expect(trustedSiteHost('lp-moonpad.vercel.app', 'moonpad', cloudflare)).toBeNull();
    expect(trustedSiteHost('lp-moonpad.vercel.app', 'moonpad', production)).toBeNull();
    expect(trustedSiteHost('a.b.vercel.app', 'moonpad', transition)).toBeNull();
    // The transition flag does not widen the workers.dev rule.
    expect(trustedSiteHost('lp-moonpad.forgesites.workers.dev', 'moonpad', transition)).toBe(
      'lp-moonpad.forgesites.workers.dev',
    );
    expect(trustedSiteHost('lp-other.forgesites.workers.dev', 'moonpad', transition)).toBeNull();
  });

  it('ignores any other host, however well formed', () => {
    const all: SiteHostTrust = {
      clientsDomain: DOMAIN,
      workersSubdomain: SUB,
      trustVercelApp: true,
    };
    for (const host of [
      'evil.example',
      'moonpad.evil.example',
      'other-pad.forge-sites.app',
      'www.moonpad.forge-sites.app',
      'vercel.app',
      'workers.dev',
      'forgesites.workers.dev',
      'moonpad.forgesites.workers.dev',
      'lp-moonpad.forgesites.workers.dev.evil.com',
      'lp-moonpad.other.workers.dev',
      'x.lp-moonpad.forgesites.workers.dev',
      'pv-moonpad-abcdefgh2345.forgesites.workers.dev',
      'LP-moonpad.forgesites.workers.dev',
      'lp-moonpad.forgesites.workers.dev.',
      'https://lp-moonpad.forgesites.workers.dev',
      'lp-moonpad.forgesites.workers.dev/',
      '',
      null,
      42,
    ]) {
      expect(trustedSiteHost(host, 'moonpad', all), String(host)).toBeNull();
    }
  });

  it('trusts nothing with an invalid slug or an invalid configuration', () => {
    expect(trustedSiteHost('lp-a1c.forgesites.workers.dev', 'A1C', cloudflare)).toBeNull();
    expect(
      trustedSiteHost('lp-a1c.xn--frgesites-q9a.workers.dev', 'a1c', {
        ...cloudflare,
        workersSubdomain: 'xn--frgesites-q9a',
      }),
    ).toBeNull();
    // A well-formed host under a clients domain that is not valid configuration.
    expect(isSiteHost('moonpad.xn--frge-sites-q9a.app')).toBe(true);
    expect(
      trustedSiteHost('moonpad.xn--frge-sites-q9a.app', 'moonpad', {
        ...production,
        clientsDomain: 'xn--frge-sites-q9a.app',
      }),
    ).toBeNull();
    expect(
      trustedSiteHost('moonpad.forge-sites.app', 'moonpad', {
        ...production,
        clientsDomain: 'forge-sites.app.',
      }),
    ).toBeNull();
  });

  describe('legacy form (a clients domain or null, until apps/web moves to SiteHostTrust)', () => {
    it('trusts one label under vercel.app, or exactly the own subdomain', () => {
      expect(trustedSiteHost('lp-moonpad.vercel.app', 'moonpad', DOMAIN)).toBe(
        'lp-moonpad.vercel.app',
      );
      expect(trustedSiteHost('lp-moonpad.vercel.app', 'moonpad', null)).toBe(
        'lp-moonpad.vercel.app',
      );
      expect(trustedSiteHost('moonpad.forge-sites.app', 'moonpad', DOMAIN)).toBe(
        'moonpad.forge-sites.app',
      );
    });

    // Before: any well-formed host was trusted, so a wrong row spoke for a foreign site.
    it('ignores any other host, however well formed, and every workers.dev host', () => {
      for (const [host, clientsDomain] of [
        ['evil.example', DOMAIN],
        ['moonpad.evil.example', DOMAIN],
        ['other-pad.forge-sites.app', DOMAIN],
        ['www.moonpad.forge-sites.app', DOMAIN],
        ['moonpad.forge-sites.app', null],
        ['moonpad.forge-sites.app', 'other-sites.app'],
        ['a.b.vercel.app', DOMAIN],
        ['vercel.app', DOMAIN],
        ['https://lp-moonpad.vercel.app', DOMAIN],
        ['lp-moonpad.forgesites.workers.dev', DOMAIN],
        ['lp-moonpad.forgesites.workers.dev', null],
        [null, DOMAIN],
      ] as const) {
        expect(
          trustedSiteHost(host, 'moonpad', clientsDomain),
          `${host} ${clientsDomain}`,
        ).toBeNull();
      }
    });
  });
});
