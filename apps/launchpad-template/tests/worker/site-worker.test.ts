import { describe, expect, it, vi } from 'vitest';
import { siteSecurityHeaders } from '@forge/shared';
import type { ApiRequest, ApiResponse } from '@/forge/worker/adapter';
import {
  COINS_ROUTE,
  TOKEN_SHELL_PATH,
  coinsCacheKey,
  createSiteWorker,
  textBindings,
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

/** Static assets of a small export: `/`, the token shell and the 404 page. */
function assets(files: Record<string, string> = {}) {
  const all: Record<string, string> = {
    '/': '<h1>home</h1>',
    [TOKEN_SHELL_PATH]: '<h1>coin shell</h1>',
    '/404': '<h1>not found</h1>',
    ...files,
  };
  const fetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    // Like Workers static assets: the literal brackets redirect to the encoded path.
    if (path === '/token/[tokenId]') {
      return new Response(null, { status: 307, headers: { location: TOKEN_SHELL_PATH } });
    }
    const body = all[path];
    return body === undefined
      ? new Response(null, { status: 404 })
      : new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  });
  return { fetch };
}

function envWith(extra: Record<string, unknown> = {}, files?: Record<string, string>) {
  return { ASSETS: assets(files), ...PUBLIC_ENV, ...extra } as SiteWorkerEnv & {
    ASSETS: ReturnType<typeof assets>;
  };
}

function handlerModule(
  answer: (req: ApiRequest, res: ApiResponse) => unknown = (_req, res) =>
    res.status(200).json({ ok: true }),
) {
  const handler = vi.fn(answer);
  const loader = vi.fn(async () => ({ default: handler }));
  return { handler, loader: loader as unknown as ApiRouteLoader & typeof loader };
}

function worker(
  routes: Record<string, ApiRouteLoader>,
  options: { cache?: CacheLike; processEnv?: Record<string, string | undefined> } = {},
) {
  return createSiteWorker({
    routes,
    log: () => undefined,
    processEnv: options.processEnv ?? {},
    cache: () => options.cache,
  });
}

function expectSecurityHeaders(response: Response, env = PUBLIC_ENV) {
  for (const { key, value } of siteSecurityHeaders(false, env)) {
    expect(response.headers.get(key), key).toBe(value);
  }
}

describe('FORGE site Worker: routing', () => {
  it('serves /api/coins and /api/upload through their handlers', async () => {
    const coins = handlerModule((req, res) =>
      res.status(200).json({ route: 'coins', ...req.query }),
    );
    const upload = handlerModule((req, res) =>
      res.status(201).json({ route: 'upload', method: req.method }),
    );
    const site = worker({ '/api/coins': coins.loader, '/api/upload': upload.loader });
    const env = envWith();
    const a = await site.fetch(new Request(`${SITE}/api/coins?mint=abc`), env);
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual({ route: 'coins', mint: 'abc' });
    const b = await site.fetch(
      new Request(`${SITE}/api/upload`, { method: 'POST', body: '{}' }),
      env,
    );
    expect(b.status).toBe(201);
    expect(await b.json()).toEqual({ route: 'upload', method: 'POST' });
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('answers 404 JSON for any other /api path, never reaching the assets', async () => {
    const coins = handlerModule();
    const site = worker({ '/api/coins': coins.loader });
    const env = envWith();
    for (const path of [
      '/api',
      '/api/',
      '/api/nope',
      '/api/coins/',
      '/api/coins/extra',
      '/api/%63oins',
      '/api/constructor',
      '/api/__proto__',
    ]) {
      const response = await site.fetch(new Request(`${SITE}${path}`), env);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not found.' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
    }
    expect(coins.loader).not.toHaveBeenCalled();
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('serves pages and files from the static assets, without loading any API module', async () => {
    const coins = handlerModule();
    const site = worker({ '/api/coins': coins.loader });
    const env = envWith({}, { '/about': '<h1>about</h1>' });
    const response = await site.fetch(new Request(`${SITE}/about`), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>about</h1>');
    expectSecurityHeaders(response);
    expect(coins.loader).not.toHaveBeenCalled();
  });

  it('serves the exported 404 page with status 404 when nothing matches', async () => {
    const site = worker({});
    const env = envWith();
    const response = await site.fetch(new Request(`${SITE}/no/such/page`), env);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('<h1>not found</h1>');
    expectSecurityHeaders(response);
    const withoutPage = await site.fetch(
      new Request(`${SITE}/missing`),
      envWith({}, { '/404': undefined as unknown as string }),
    );
    expect(withoutPage.status).toBe(404);
  });

  it('serves the coin page shell for /token/<mint> from the encoded path (no redirect)', async () => {
    const site = worker({});
    const env = envWith();
    for (const path of ['/token/So11111111111111111111111111111111111111112', '/token/abc/']) {
      const response = await site.fetch(new Request(`${SITE}${path}`), env);
      expect(response.status, path).toBe(200);
      expect(await response.text()).toBe('<h1>coin shell</h1>');
      expectSecurityHeaders(response);
    }
    const requested = env.ASSETS.fetch.mock.calls.map(([r]) => new URL(r.url).pathname);
    expect(new Set(requested)).toEqual(new Set([TOKEN_SHELL_PATH]));
    // A POST is answered with the page, never forwarded with its body.
    const post = await site.fetch(
      new Request(`${SITE}/token/abc`, { method: 'POST', body: 'x' }),
      env,
    );
    expect(post.status).toBe(200);
    expect(env.ASSETS.fetch.mock.calls.at(-1)?.[0].method).toBe('GET');
    // Deeper paths are not the coin page.
    const deeper = await site.fetch(new Request(`${SITE}/token/abc/def`), env);
    expect(deeper.status).toBe(404);
  });
});

describe('FORGE site Worker: headers and environment', () => {
  it('sets the shared security headers on every response, API errors included', async () => {
    const site = worker({
      '/api/coins': handlerModule(() => {
        throw new Error('boom');
      }).loader,
    });
    const response = await site.fetch(new Request(`${SITE}/api/coins`), envWith());
    expect(response.status).toBe(500);
    expectSecurityHeaders(response);
    expect(response.headers.get('x-robots-tag')).toBeNull();
  });

  it('never sends a Set-Cookie, from an asset or a handler (one registrable domain for all sites)', async () => {
    const cookie = 'a=1; Domain=forgesites.workers.dev; Path=/';
    const site = worker({
      '/api/coins': handlerModule((_req, res) => {
        res.setHeader('Set-Cookie', [cookie, 'b=2']);
        res.status(200).json({ ok: true });
      }).loader,
    });
    const env = {
      ...envWith(),
      ASSETS: {
        fetch: vi.fn(
          async () =>
            new Response('<h1>home</h1>', {
              status: 200,
              headers: { 'content-type': 'text/html', 'set-cookie': cookie, 'set-cookie2': 'c=3' },
            }),
        ),
      },
    } as SiteWorkerEnv;
    for (const path of ['/', '/about', '/token/abc', '/api/coins']) {
      const response = await site.fetch(new Request(`${SITE}${path}`), env);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('set-cookie'), path).toBeNull();
      expect(response.headers.get('set-cookie2'), path).toBeNull();
      expectSecurityHeaders(response);
    }
  });

  it('adds noindex on a preview Worker only', async () => {
    const site = worker({});
    const preview = await site.fetch(new Request(`${SITE}/`), envWith({ FORGE_SITE_PREVIEW: '1' }));
    expect(preview.headers.get('x-robots-tag')).toBe('noindex');
    const prod = await site.fetch(new Request(`${SITE}/`), envWith({ FORGE_SITE_PREVIEW: '0' }));
    expect(prod.headers.get('x-robots-tag')).toBeNull();
  });

  it('copies the text bindings into process.env before a handler runs, never the ASSETS binding', async () => {
    const processEnv: Record<string, string | undefined> = {};
    let seen: Record<string, string | undefined> = {};
    const coins = handlerModule((_req, res) => {
      seen = { ...processEnv };
      res.status(200).json({});
    });
    const site = worker({ '/api/coins': coins.loader }, { processEnv });
    const env = envWith({
      FORGE_RPC_RELAY_TOKEN: 'v1.moon.secret',
      lowercase: 'ignored',
      NUMBER: 3,
    });
    await site.fetch(new Request(`${SITE}/api/coins`), env);
    expect(seen).toEqual({ ...PUBLIC_ENV, FORGE_RPC_RELAY_TOKEN: 'v1.moon.secret' });
    expect(textBindings(env)).not.toHaveProperty('ASSETS');
  });

  it('loads each API module once, on first use, and retries a failed load', async () => {
    const coins = handlerModule();
    const site = worker({ '/api/coins': coins.loader });
    const env = envWith();
    await site.fetch(new Request(`${SITE}/api/coins`), env);
    await site.fetch(new Request(`${SITE}/api/coins`), env);
    expect(coins.loader).toHaveBeenCalledTimes(1);
    expect(coins.handler).toHaveBeenCalledTimes(2);

    let attempts = 0;
    const flaky = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('startup failure');
      return { default: (_req: ApiRequest, res: ApiResponse) => res.status(200).json({}) };
    });
    const retrying = worker({ '/api/upload': flaky as unknown as ApiRouteLoader });
    expect((await retrying.fetch(new Request(`${SITE}/api/upload`), env)).status).toBe(500);
    expect((await retrying.fetch(new Request(`${SITE}/api/upload`), env)).status).toBe(200);
  });

  it('answers 500 when a route module has no default handler', async () => {
    const site = worker({
      '/api/coins': (async () => ({ default: undefined })) as unknown as ApiRouteLoader,
    });
    const response = await site.fetch(new Request(`${SITE}/api/coins`), envWith());
    expect(response.status).toBe(500);
  });
});

describe('FORGE site Worker: cache of GET /api/coins', () => {
  function memoryCache() {
    const entries = new Map<string, Response>();
    const cache: CacheLike & { entries: Map<string, Response> } = {
      entries,
      match: vi.fn(async (key: string) => entries.get(key)?.clone()),
      put: vi.fn(async (key: string, response: Response) => {
        entries.set(key, response);
      }),
    };
    return cache;
  }

  const listHandler = () =>
    handlerModule((_req, res) => {
      res.setHeader('Cache-Control', LIST_CACHE_CONTROL);
      res.status(200).json({ source: 'chain' });
    });

  it('keeps a cacheable answer and serves it again without running the handler', async () => {
    const cache = memoryCache();
    const coins = listHandler();
    const site = worker({ [COINS_ROUTE]: coins.loader }, { cache });
    const env = envWith();
    const waitUntil = vi.fn();
    const first = await site.fetch(new Request(`${SITE}/api/coins`), env, { waitUntil });
    expect(first.status).toBe(200);
    await waitUntil.mock.calls[0]?.[0];
    expect(cache.entries.has(`${SITE}/api/coins`)).toBe(true);
    const second = await site.fetch(new Request(`${SITE}/api/coins`), env);
    expect(await second.json()).toEqual({ source: 'chain' });
    expectSecurityHeaders(second);
    expect(coins.handler).toHaveBeenCalledTimes(1);
  });

  it('never caches an uncacheable answer, a POST or a repeated mint', async () => {
    const cache = memoryCache();
    const noStore = handlerModule((_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ source: 'none' });
    });
    const site = worker({ [COINS_ROUTE]: noStore.loader }, { cache });
    const env = envWith();
    await site.fetch(new Request(`${SITE}/api/coins`), env);
    await site.fetch(new Request(`${SITE}/api/coins`, { method: 'POST' }), env);
    await site.fetch(new Request(`${SITE}/api/coins?mint=a&mint=b`), env);
    expect(cache.put).not.toHaveBeenCalled();
    expect(noStore.handler).toHaveBeenCalledTimes(3);
  });

  it('keys on the mint only', () => {
    expect(coinsCacheKey(new URL(`${SITE}/api/coins`))).toBe(`${SITE}/api/coins`);
    expect(coinsCacheKey(new URL(`${SITE}/api/coins?x=1&mint=abc&y=2`))).toBe(
      `${SITE}/api/coins?mint=abc`,
    );
    expect(coinsCacheKey(new URL(`${SITE}/api/coins?mint=a%26b`))).toBe(
      `${SITE}/api/coins?mint=a%26b`,
    );
    expect(coinsCacheKey(new URL(`${SITE}/api/coins?mint=a&mint=b`))).toBeNull();
  });

  it('serves the handler answer when the cache fails', async () => {
    const coins = listHandler();
    const broken: CacheLike = {
      match: async () => {
        throw new Error('cache down');
      },
      put: async () => {
        throw new Error('cache down');
      },
    };
    const site = worker({ [COINS_ROUTE]: coins.loader }, { cache: broken });
    const response = await site.fetch(new Request(`${SITE}/api/coins`), envWith());
    expect(response.status).toBe(200);
  });
});
