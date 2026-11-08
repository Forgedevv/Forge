import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientIp, ipBucket, type RateLimiter } from '@/forge/create/server-guards';
import { createPrepareHandler } from '@/forge/create/prepare-handler';
import { siteRuntime } from '@/forge/site-runtime';
import { runApiHandler } from '@/forge/worker/adapter';

afterEach(() => {
  vi.unstubAllGlobals();
});

const SPOOFED = {
  'x-forwarded-for': '1.1.1.1, 2.2.2.2',
  'x-real-ip': '3.3.3.3',
  'true-client-ip': '4.4.4.4',
  'x-vercel-forwarded-for': '5.5.5.5',
};

describe('siteRuntime', () => {
  it('is cloudflare only when the runtime says it is Workers', () => {
    expect(siteRuntime({ userAgent: 'Cloudflare-Workers' })).toBe('cloudflare');
    expect(siteRuntime({ userAgent: 'Node.js/22' })).toBe('vercel');
    expect(siteRuntime({ userAgent: 'cloudflare-workers' })).toBe('vercel');
    expect(siteRuntime(undefined)).toBe('vercel');
    // Under Node (tests, Vercel) the default is vercel.
    expect(siteRuntime()).toBe('vercel');
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    expect(siteRuntime()).toBe('cloudflare');
  });
});

describe('ipBucket', () => {
  it('keeps an IPv4 address, buckets IPv6 by /64 and maps IPv4-mapped addresses', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:DB8:1:2::ffff')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(ipBucket('64:ff9b::203.0.113.7')).toBe('64:ff9b:0:0::/64');
  });

  it('refuses anything that is not an address', () => {
    for (const value of [
      '',
      'unknown',
      '1.2.3',
      '1.2.3.4.5',
      '256.1.1.1',
      '01.2.3.4',
      '1.2.3.4, 5.6.7.8',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      ':1::2',
      '12345::1',
      'fe80::1%eth0',
      '[::1]',
      '::ffff:999.1.1.1',
      'g::1',
      'x'.repeat(46),
    ]) {
      expect(ipBucket(value), value).toBeNull();
    }
  });
});

describe('clientIp on Cloudflare Workers', () => {
  it('reads cf-connecting-ip only, never the forgeable headers or the socket', () => {
    expect(
      clientIp({ ...SPOOFED, 'cf-connecting-ip': '198.51.100.9' }, '10.0.0.1', 'cloudflare'),
    ).toBe('198.51.100.9');
    expect(
      clientIp({ 'cf-connecting-ip': '2001:db8:aa:bb:1:2:3:4' }, undefined, 'cloudflare'),
    ).toBe('2001:db8:aa:bb::/64');
  });

  it('falls back to one shared key when cf-connecting-ip is missing or invalid', () => {
    expect(clientIp(SPOOFED, '10.0.0.1', 'cloudflare')).toBe('unknown');
    expect(clientIp({ 'cf-connecting-ip': 'evil' }, '10.0.0.1', 'cloudflare')).toBe('unknown');
    expect(clientIp({ 'cf-connecting-ip': ['1.2.3.4', '5.6.7.8'] }, undefined, 'cloudflare')).toBe(
      '1.2.3.4',
    );
  });

  it('applies the Cloudflare rule by default inside Workers', () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    expect(clientIp({ ...SPOOFED, 'cf-connecting-ip': '198.51.100.9' })).toBe('198.51.100.9');
  });

  it('keeps the Vercel rule elsewhere until CF-15', () => {
    expect(clientIp({ ...SPOOFED, 'cf-connecting-ip': '198.51.100.9' }, '10.0.0.1')).toBe(
      '1.1.1.1',
    );
    expect(clientIp({ 'x-real-ip': '8.8.8.8' }, '127.0.0.1', 'vercel')).toBe('8.8.8.8');
    expect(clientIp({}, '127.0.0.1', 'vercel')).toBe('127.0.0.1');
  });
});

describe('the coin preparation route behind the site Worker', () => {
  function keysOf() {
    const keys: string[] = [];
    const limiter: RateLimiter = {
      take(key) {
        keys.push(key);
        return { allowed: true, retryAfterSeconds: 0 };
      },
    };
    return { keys, limiter };
  }

  it('limits per cf-connecting-ip: a spoofed X-Forwarded-For changes nothing', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const { keys, limiter } = keysOf();
    // Not configured: the route answers 503 right after the coarse limit.
    const handler = createPrepareHandler({
      mode: 'live',
      slug: 'moon',
      launchBuilder: null,
      uploadClient: null,
      requestLimiter: limiter,
    });
    for (const spoof of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
      const response = await runApiHandler(
        handler,
        new Request('https://lp-moon.forgesites.workers.dev/api/upload', {
          method: 'POST',
          headers: {
            'cf-connecting-ip': '198.51.100.9',
            'x-forwarded-for': spoof,
            'true-client-ip': spoof,
          },
        }),
      );
      expect(response.status).toBe(503);
    }
    expect(keys).toEqual(['198.51.100.9', '198.51.100.9', '198.51.100.9']);
  });

  it('keys on the cf-connecting-ip given to the socket even if the runtime check failed', async () => {
    // Defense in depth: the adapter drops the forgeable headers, so the Vercel rule falls back to
    // the socket address, which is cf-connecting-ip.
    const { keys, limiter } = keysOf();
    const handler = createPrepareHandler({
      mode: 'live',
      slug: 'moon',
      launchBuilder: null,
      uploadClient: null,
      requestLimiter: limiter,
    });
    await runApiHandler(
      handler,
      new Request('https://lp-moon.forgesites.workers.dev/api/upload', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '198.51.100.9', 'x-forwarded-for': '1.1.1.1' },
      }),
    );
    expect(keys).toEqual(['198.51.100.9']);
  });
});
