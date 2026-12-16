import { describe, expect, it, vi } from 'vitest';
import { SITE_RATE_LIMITS, siteSecurityHeaders } from '@forge/shared';
import type { ApiRequest, ApiResponse } from '@/forge/worker/adapter';
import {
  COINS_ROUTE,
  TOKEN_SHELL_PATH,
  createSiteWorker,
  rateLimitBindingOf,
  rateLimitKeyOf,
  type ApiRouteLoader,
  type CacheLike,
  type SiteWorkerEnv,
} from '@/forge/worker/site-worker';
import { LIST_CACHE_CONTROL } from '@/forge/data/onchain/handler';

const SITE = 'https://lp-moon.forgesites.workers.dev';
const PUBLIC_ENV = {
  R2_PUBLIC_URL: 'https://media.forge.example/launchpad',
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://app.forge.example/api/rpc',
  SOLANA_CLUSTER: 'devnet',
};

function envWith(extra: Record<string, unknown> = {}): SiteWorkerEnv {
  const pages: Record<string, string> = {
    '/': '<h1>home</h1>',
    [TOKEN_SHELL_PATH]: '<h1>coin shell</h1>',
    '/404': '<h1>not found</h1>',
  };
  const fetch = vi.fn(async (request: Request) => {
    const body = pages[new URL(request.url).pathname];
    return body === undefined
      ? new Response(null, { status: 404 })
      : new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  return { ASSETS: { fetch }, ...PUBLIC_ENV, ...extra } as SiteWorkerEnv;
}

function handlerModule(
  answer: (req: ApiRequest, res: ApiResponse) => unknown = (_req, res) =>
    res.status(200).json({ ok: true }),
) {
  const handler = vi.fn(answer);
  const loader = vi.fn(async () => ({ default: handler }));
  return { handler, loader: loader as unknown as ApiRouteLoader & typeof loader };
}

/** A Rate Limiting binding that allows `allowed` calls per key. */
function limiter(allowed: number) {
  const counts = new Map<string, number>();
  const limit = vi.fn(async ({ key }: { key: string }) => {
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return { success: next <= allowed };
  });
  return { limit };
}

function siteWorker(routes: Record<string, ApiRouteLoader>, cache?: CacheLike) {
  const lines: string[] = [];
  const site = createSiteWorker({
    routes,
    log: (line) => lines.push(line),
    processEnv: {},
    cache: () => cache,
  });
  return { site, lines };
}

const fromIp = (path: string, ip: string, init: RequestInit = {}) =>
  new Request(`${SITE}${path}`, { ...init, headers: { 'cf-connecting-ip': ip } });

describe('FORGE site Worker: per-client rate limits', () => {
  it('declares one binding per API route, shared with the builder', () => {
    expect(SITE_RATE_LIMITS.map((r) => [r.binding, ...r.routes])).toEqual([
      ['FORGE_RATE_LIMIT_COINS', '/api/coins'],
      ['FORGE_RATE_LIMIT_UPLOAD', '/api/upload'],
    ]);
  });

  it('answers 429 before the handler once a client is over the limit', async () => {
    const coins = handlerModule();
    const binding = limiter(2);
    const { site } = siteWorker({ [COINS_ROUTE]: coins.loader });
    const env = envWith({ FORGE_RATE_LIMIT_COINS: binding });
    for (let i = 0; i < 2; i += 1) {
      expect((await site.fetch(fromIp('/api/coins', '203.0.113.7'), env)).status).toBe(200);
    }
    const refused = await site.fetch(fromIp('/api/coins', '203.0.113.7'), env);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(await refused.json()).toEqual({ error: 'Too many requests. Try again in a minute.' });
    for (const { key, value } of siteSecurityHeaders(false, PUBLIC_ENV)) {
      expect(refused.headers.get(key), key).toBe(value);
    }
    expect(coins.handler).toHaveBeenCalledTimes(2);
    // Another client of the same site is not affected.
    expect((await site.fetch(fromIp('/api/coins', '198.51.100.1'), env)).status).toBe(200);
    expect(coins.handler).toHaveBeenCalledTimes(3);
  });

  it('keys on the site host and the client bucket (IPv6 by /64), never on forgeable headers', async () => {
    const binding = limiter(1000);
    const { site } = siteWorker({ [COINS_ROUTE]: handlerModule().loader });
    const env = envWith({ FORGE_RATE_LIMIT_COINS: binding });
    await site.fetch(fromIp('/api/coins', '2001:db8:1:2:3:4:5:6'), env);
    await site.fetch(fromIp('/api/coins', '2001:db8:1:2:ffff::1'), env);
    await site.fetch(
      new Request(`${SITE}/api/coins`, {
        headers: { 'x-forwarded-for': '1.2.3.4', 'true-client-ip': '5.6.7.8' },
      }),
      env,
    );
    expect(binding.limit.mock.calls.map(([o]) => o.key)).toEqual([
      'lp-moon.forgesites.workers.dev|2001:db8:1:2::/64',
      'lp-moon.forgesites.workers.dev|2001:db8:1:2::/64',
      'lp-moon.forgesites.workers.dev|unknown',
    ]);
    expect(rateLimitKeyOf(fromIp('/api/coins', '::ffff:203.0.113.7'), new URL(SITE))).toBe(
      'lp-moon.forgesites.workers.dev|203.0.113.7',
    );
  });

  it('counts uploads on their own binding, and coins cache hits too', async () => {
    const coins = handlerModule((_req, res) => {
      res.setHeader('Cache-Control', LIST_CACHE_CONTROL);
      res.status(200).json({ ok: true });
    });
    const upload = handlerModule();
    const coinsLimit = limiter(1);
    const uploadLimit = limiter(1);
    const stored = new Map<string, Response>();
    const cache: CacheLike = {
      match: async (key) => stored.get(key)?.clone(),
      put: async (key, response) => {
        stored.set(key, response);
      },
    };
    const { site } = siteWorker(
      { [COINS_ROUTE]: coins.loader, '/api/upload': upload.loader },
      cache,
    );
    const env = envWith({
      FORGE_RATE_LIMIT_COINS: coinsLimit,
      FORGE_RATE_LIMIT_UPLOAD: uploadLimit,
    });
    expect((await site.fetch(fromIp('/api/coins', '203.0.113.7'), env)).status).toBe(200);
    // Cached now, but this client is over its limit.
    expect((await site.fetch(fromIp('/api/coins', '203.0.113.7'), env)).status).toBe(429);
    const post = { method: 'POST', body: '{}' };
    expect((await site.fetch(fromIp('/api/upload', '203.0.113.7', post), env)).status).toBe(200);
    expect((await site.fetch(fromIp('/api/upload', '203.0.113.7', post), env)).status).toBe(429);
    expect(upload.handler).toHaveBeenCalledTimes(1);
    expect(coinsLimit.limit).toHaveBeenCalledTimes(2);
    expect(uploadLimit.limit).toHaveBeenCalledTimes(2);
  });

  it('never rate-limits pages, assets or unknown API paths', async () => {
    const binding = limiter(0);
    const { site } = siteWorker({ [COINS_ROUTE]: handlerModule().loader });
    const env = envWith({ FORGE_RATE_LIMIT_COINS: binding, FORGE_RATE_LIMIT_UPLOAD: binding });
    expect((await site.fetch(fromIp('/', '203.0.113.7'), env)).status).toBe(200);
    expect((await site.fetch(fromIp('/token/abc', '203.0.113.7'), env)).status).toBe(200);
    expect((await site.fetch(fromIp('/api/nope', '203.0.113.7'), env)).status).toBe(404);
    expect(binding.limit).not.toHaveBeenCalled();
  });

  it('falls back to the best-effort limits without the binding, and logs it once', async () => {
    const coins = handlerModule();
    const { site, lines } = siteWorker({ [COINS_ROUTE]: coins.loader });
    for (const env of [envWith(), envWith({ FORGE_RATE_LIMIT_COINS: 'not a binding' })]) {
      for (let i = 0; i < 3; i += 1) {
        expect((await site.fetch(fromIp('/api/coins', '203.0.113.7'), env)).status).toBe(200);
      }
    }
    expect(coins.handler).toHaveBeenCalledTimes(6);
    expect(lines).toEqual([
      'site-worker: no FORGE_RATE_LIMIT_COINS binding: per-client limits of /api/coins are best effort (per isolate)',
    ]);
    expect(rateLimitBindingOf(envWith(), SITE_RATE_LIMITS[0]!)).toBeNull();
  });

  it('lets requests through when the binding fails, and logs it once', async () => {
    const coins = handlerModule();
    const { site, lines } = siteWorker({ [COINS_ROUTE]: coins.loader });
    const env = envWith({
      FORGE_RATE_LIMIT_COINS: {
        limit: async () => {
          throw new Error('rate limiter unavailable');
        },
      },
    });
    for (let i = 0; i < 2; i += 1) {
      expect((await site.fetch(fromIp('/api/coins', '203.0.113.7'), env)).status).toBe(200);
    }
    expect(coins.handler).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([
      'site-worker: the FORGE_RATE_LIMIT_COINS binding failed, requests are let through: rate limiter unavailable',
    ]);
  });
});
