import { describe, expect, it } from 'vitest';
import {
  SITE_RATE_LIMITS,
  siteRateLimitFor,
  siteRateLimitKey,
  siteRateLimitProblem,
  type SiteRateLimit,
} from './site-limits.js';

describe('site rate limits', () => {
  it('covers both API routes of a client site, each once', () => {
    expect(siteRateLimitFor('/api/coins')?.binding).toBe('FORGE_RATE_LIMIT_COINS');
    expect(siteRateLimitFor('/api/upload')?.binding).toBe('FORGE_RATE_LIMIT_UPLOAD');
    expect(siteRateLimitFor('/api/other')).toBeUndefined();
    expect(siteRateLimitFor('/api/coins/')).toBeUndefined();
    const routes = SITE_RATE_LIMITS.flatMap((r) => r.routes);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('declares valid, distinct bindings that a real visitor never reaches', () => {
    for (const rule of SITE_RATE_LIMITS)
      expect(siteRateLimitProblem(rule), rule.binding).toBe(undefined);
    const names = SITE_RATE_LIMITS.map((r) => r.binding);
    const namespaces = SITE_RATE_LIMITS.map((r) => r.namespaceId);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(namespaces).size).toBe(namespaces.length);
    const perMinute = (path: string) => {
      const rule = siteRateLimitFor(path)!;
      return (rule.limit * 60) / rule.period;
    };
    // A tab polls /api/coins every few seconds at most; a creation is a few uploads.
    expect(perMinute('/api/coins')).toBeGreaterThanOrEqual(120);
    expect(perMinute('/api/upload')).toBeGreaterThanOrEqual(10);
    expect(Object.isFrozen(SITE_RATE_LIMITS)).toBe(true);
    expect(Object.isFrozen(SITE_RATE_LIMITS[0])).toBe(true);
  });

  it('keys a client per site', () => {
    expect(siteRateLimitKey('LP-Moon.forgesites.workers.dev', '203.0.113.7')).toBe(
      'lp-moon.forgesites.workers.dev|203.0.113.7',
    );
    expect(siteRateLimitKey('a.example', '2001:db8:1:2::/64')).not.toBe(
      siteRateLimitKey('b.example', '2001:db8:1:2::/64'),
    );
  });

  it('refuses a malformed rule', () => {
    const base = SITE_RATE_LIMITS[0] as SiteRateLimit;
    const bad: Array<[Partial<SiteRateLimit>, RegExp]> = [
      [{ binding: 'ASSETS' }, /binding name/],
      [{ binding: 'FORGE_RATE_LIMIT_' }, /binding name/],
      [{ namespaceId: '0' }, /namespace/],
      [{ namespaceId: 'abc' }, /namespace/],
      [{ limit: 0 }, /rate limit/],
      [{ limit: 1.5 }, /rate limit/],
      [{ period: 30 as 60 }, /period/],
      [{ routes: [] }, /routes/],
      [{ routes: ['/coins'] }, /routes/],
    ];
    for (const [patch, message] of bad) {
      expect(siteRateLimitProblem({ ...base, ...patch }), JSON.stringify(patch)).toMatch(message);
    }
  });
});
