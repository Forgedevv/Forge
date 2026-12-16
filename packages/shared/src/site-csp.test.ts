import { describe, expect, it } from 'vitest';
import {
  buildSiteCsp,
  buildSiteCspDirectives,
  PREVIEW_ROBOTS_HEADER,
  SITE_HEADERS_MAX_LINE,
  siteCspOriginOf,
  siteHeadersFile,
  siteSecurityHeaders,
} from './site-csp.js';

const ENV = {
  R2_PUBLIC_URL: 'https://pub-abc123.r2.dev/launchpad',
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://forge.example/api/rpc',
};

/*
 * Output of the template's own implementation (apps/launchpad-template/src/forge/
 * security-headers.ts before it moved here), recorded for these inputs. The policy must stay
 * byte-for-byte the same: the builder's probe compares the deployed header with it.
 */
const GOLDEN_PROD = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://plugin.jup.ag https://static.jup.ag",
  "style-src 'self' 'unsafe-inline' https://plugin.jup.ag https://static.jup.ag https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://wsrv.nl https://pub-abc123.r2.dev https://plugin.jup.ag https://static.jup.ag https://jup.ag",
  "font-src 'self' data: https://plugin.jup.ag https://static.jup.ag https://fonts.gstatic.com",
  "connect-src 'self' https://forge.example https://datapi.jup.ag https://ultra-api.jup.ag https://worker.jup.ag wss://trench-stream.jup.ag",
  'frame-src blob:',
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const GOLDEN_BARE = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://plugin.jup.ag https://static.jup.ag",
  "style-src 'self' 'unsafe-inline' https://plugin.jup.ag https://static.jup.ag https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://wsrv.nl https://plugin.jup.ag https://static.jup.ag https://jup.ag",
  "font-src 'self' data: https://plugin.jup.ag https://static.jup.ag https://fonts.gstatic.com",
  "connect-src 'self' https://datapi.jup.ag https://ultra-api.jup.ag https://worker.jup.ag wss://trench-stream.jup.ag",
  'frame-src blob:',
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const GOLDEN_DEV = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://plugin.jup.ag https://static.jup.ag",
  "style-src 'self' 'unsafe-inline' https://plugin.jup.ag https://static.jup.ag https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://wsrv.nl https://pub-abc123.r2.dev https://plugin.jup.ag https://static.jup.ag https://jup.ag",
  "font-src 'self' data: https://plugin.jup.ag https://static.jup.ag https://fonts.gstatic.com",
  "connect-src 'self' http://localhost:3000 https://datapi.jup.ag https://ultra-api.jup.ag https://worker.jup.ag wss://trench-stream.jup.ag ws://localhost:* http://localhost:*",
  'frame-src blob:',
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const OTHER_HEADERS = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
];
const HSTS = {
  key: 'Strict-Transport-Security',
  value: 'max-age=63072000; includeSubDomains; preload',
};

describe('site CSP (moved from the template, unchanged)', () => {
  it('is byte-for-byte the policy the template produced', () => {
    expect(buildSiteCsp(false, ENV)).toBe(GOLDEN_PROD);
    expect(buildSiteCsp(false, {})).toBe(GOLDEN_BARE);
    expect(
      buildSiteCsp(true, { ...ENV, NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'http://localhost:3000/api' }),
    ).toBe(GOLDEN_DEV);
    expect(GOLDEN_PROD).toHaveLength(725);
  });

  it('gives exactly the headers the template gave, HSTS in production only', () => {
    expect(siteSecurityHeaders(false, ENV)).toEqual([
      { key: 'Content-Security-Policy', value: GOLDEN_PROD },
      ...OTHER_HEADERS,
      HSTS,
    ]);
    expect(siteSecurityHeaders(true, ENV)).toEqual([
      { key: 'Content-Security-Policy', value: buildSiteCsp(true, ENV) },
      ...OTHER_HEADERS,
    ]);
  });

  it('reads only the storage and relay origins, https only, and cannot be widened', () => {
    expect(siteCspOriginOf(undefined)).toEqual([]);
    expect(siteCspOriginOf('not a url')).toEqual([]);
    expect(siteCspOriginOf('http://evil.example')).toEqual([]);
    expect(siteCspOriginOf('javascript:alert(1)')).toEqual([]);
    expect(siteCspOriginOf('https://ok.example/path?q=1')).toEqual(['https://ok.example']);
    expect(siteCspOriginOf('http://localhost:3000/api/rpc', false)).toEqual([]);
    expect(siteCspOriginOf('http://localhost:3000/api/rpc', true)).toEqual([
      'http://localhost:3000',
    ]);
    const hostile = {
      NEXT_PUBLIC_FORGE_RPC_RELAY_URL: "https://x.example; script-src 'unsafe-eval'",
    };
    expect(buildSiteCsp(false, hostile)).not.toContain('unsafe-eval');
    expect(buildSiteCsp(false, { ...ENV, RPC_URL: 'https://rpc.example' })).toBe(GOLDEN_PROD);
    expect(buildSiteCspDirectives(false, {})['connect-src']).toEqual([
      "'self'",
      'https://datapi.jup.ag',
      'https://ultra-api.jup.ag',
      'https://worker.jup.ag',
      'wss://trench-stream.jup.ag',
    ]);
  });
});

describe('siteHeadersFile (_headers rules of the static assets)', () => {
  const rules = (headers: { key: string; value: string }[]) =>
    ['/*', ...headers.map((h) => `  ${h.key}: ${h.value}`)].join('\n');
  const immutable = '/_next/static/*\n  Cache-Control: public, max-age=31536000, immutable\n';

  it('applies the production headers to every path and caches the build files', () => {
    expect(siteHeadersFile(ENV, { preview: false })).toBe(
      `${rules(siteSecurityHeaders(false, ENV))}\n${immutable}`,
    );
    expect(siteHeadersFile(ENV, { preview: false })).toContain(
      `  Content-Security-Policy: ${GOLDEN_PROD}\n`,
    );
    expect(siteHeadersFile(ENV, { preview: false })).not.toContain('X-Robots-Tag');
  });

  it('marks every preview path noindex', () => {
    expect(siteHeadersFile(ENV, { preview: true })).toBe(
      `${rules([...siteSecurityHeaders(false, ENV), { ...PREVIEW_ROBOTS_HEADER }])}\n${immutable}`,
    );
    expect(PREVIEW_ROBOTS_HEADER).toEqual({ key: 'X-Robots-Tag', value: 'noindex' });
  });

  it('never uses the development policy and stays within the line limit', () => {
    const text = siteHeadersFile(ENV, { preview: true });
    expect(text).not.toContain('unsafe-eval');
    expect(text).not.toContain('localhost');
    for (const line of text.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(SITE_HEADERS_MAX_LINE);
    }
  });

  it('refuses a policy line longer than Cloudflare accepts', () => {
    // The URL parser puts no limit on the host length: a huge configured origin would make the
    // CSP line too long, and Cloudflare would refuse the rules.
    const huge = `https://${'a'.repeat(SITE_HEADERS_MAX_LINE)}.example/rpc`;
    expect(siteCspOriginOf(huge)).toHaveLength(1);
    expect(() =>
      siteHeadersFile({ ...ENV, NEXT_PUBLIC_FORGE_RPC_RELAY_URL: huge }, { preview: false }),
    ).toThrow(/longer than 2000/);
  });
});
