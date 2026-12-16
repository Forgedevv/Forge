/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { empty, stubFetch, type Route } from '../http-mock.js';
import { FORGE_USER_AGENT } from './client.js';
import {
  createSiteProbe,
  probeSite,
  PROBE_DEFAULT_ATTEMPTS,
  PROBE_WORKER_PATH,
  type SiteProbeExpectation,
} from './probe.js';

const CSP = "default-src 'self'; script-src 'self'; frame-ancestors 'none'";
const ORIGIN = 'https://pv-moon-abcdefgh2345.forgesites.workers.dev';
const ASSET = '/_next/static/chunks/main-0a1b2c.js';

const expectation = (over: Partial<SiteProbeExpectation> = {}): SiteProbeExpectation => ({
  origin: ORIGIN,
  csp: CSP,
  preview: true,
  assetPath: ASSET,
  ...over,
});

function headers(over: Record<string, string | null> = {}): Record<string, string> {
  const base: Record<string, string | null> = {
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex',
    ...over,
  };
  return Object.fromEntries(
    Object.entries(base).filter((e): e is [string, string] => e[1] !== null),
  );
}

function site(over: Partial<Record<'/' | 'asset' | 'worker', () => Response>> = {}): Route[] {
  return [
    { method: 'GET', path: '/', handler: over['/'] ?? (() => empty(200, headers())) },
    { method: 'GET', path: ASSET, handler: over.asset ?? (() => empty(200, headers())) },
    {
      method: 'GET',
      path: PROBE_WORKER_PATH,
      handler: over.worker ?? (() => empty(404, headers())),
    },
  ];
}

const noSleep = async () => undefined;

describe('probeSite', () => {
  it('checks the page, an asset and the Worker, with the FORGE User-Agent and no redirect', async () => {
    const stub = stubFetch(site());
    const result = await probeSite(expectation(), { fetch: stub.fetch, sleep: noSleep });
    expect(result).toEqual({ ok: true, problem: null, attempts: 1 });
    expect(stub.calls.map((c) => c.path)).toEqual(['/', ASSET, PROBE_WORKER_PATH]);
    for (const call of stub.calls) {
      expect(call.method).toBe('GET');
      expect(call.headers['user-agent']).toBe(FORGE_USER_AGENT);
    }
  });

  it('skips the asset when none is known', async () => {
    const stub = stubFetch(site());
    const result = await probeSite(expectation({ assetPath: null }), {
      fetch: stub.fetch,
      sleep: noSleep,
    });
    expect(result.ok).toBe(true);
    expect(stub.calls.map((c) => c.path)).toEqual(['/', PROBE_WORKER_PATH]);
  });

  const failures: Array<[string, Parameters<typeof site>[0], RegExp]> = [
    [
      'another CSP',
      { '/': () => empty(200, headers({ 'content-security-policy': 'default-src *' })) },
      /^\/: content-security-policy differs/,
    ],
    [
      'no CSP on an asset',
      { asset: () => empty(200, headers({ 'content-security-policy': null })) },
      /content-security-policy differs/,
    ],
    [
      'no nosniff',
      { '/': () => empty(200, headers({ 'x-content-type-options': null })) },
      /nosniff/,
    ],
    [
      'no noindex on a preview',
      { worker: () => empty(404, headers({ 'x-robots-tag': null })) },
      /noindex is missing/,
    ],
    ['a redirect', { '/': () => empty(307, { location: 'https://evil.example/' }) }, /status 307/],
    ['a Worker that does not run', { worker: () => empty(500, headers()) }, /status 500/],
  ];
  for (const [what, over, expected] of failures) {
    it(`fails on ${what}, after every attempt`, async () => {
      const stub = stubFetch(site(over));
      const sleeps: number[] = [];
      const result = await probeSite(expectation(), {
        fetch: stub.fetch,
        sleep: async (ms) => void sleeps.push(ms),
        attempts: 3,
        intervalMs: 500,
      });
      expect(result.ok).toBe(false);
      expect(result.attempts).toBe(3);
      expect(result.problem).toMatch(expected);
      // The problem names the header, never a value the site sent.
      expect(result.problem).not.toContain('evil.example');
      expect(result.problem).not.toContain('default-src *');
      expect(sleeps).toEqual([500, 500]);
    });
  }

  it('does not require noindex on a production site', async () => {
    const stub = stubFetch(
      site({
        '/': () => empty(200, headers({ 'x-robots-tag': null })),
        asset: () => empty(200, headers({ 'x-robots-tag': null })),
        worker: () => empty(404, headers({ 'x-robots-tag': null })),
      }),
    );
    const result = await probeSite(expectation({ preview: false }), {
      fetch: stub.fetch,
      sleep: noSleep,
    });
    expect(result.ok).toBe(true);
  });

  it('waits for a new route to answer', async () => {
    let calls = 0;
    const stub = stubFetch(
      site({
        '/': () => {
          calls += 1;
          if (calls === 1) throw new TypeError('fetch failed');
          return calls === 2 ? empty(404, {}) : empty(200, headers());
        },
      }),
    );
    const result = await probeSite(expectation(), { fetch: stub.fetch, sleep: noSleep });
    expect(result).toEqual({ ok: true, problem: null, attempts: 3 });
  });

  it('refuses an origin or asset path it would not build itself, before any request', async () => {
    const stub = stubFetch(site());
    for (const over of [
      { origin: 'http://pv-moon-abcdefgh2345.forgesites.workers.dev' },
      { origin: `${ORIGIN}/path` },
      { origin: 'https://user@evil.example' },
      { assetPath: 'https://evil.example/x.js' },
      { assetPath: '/a b.js' },
    ]) {
      expect((await probeSite(expectation(over), { fetch: stub.fetch })).ok).toBe(false);
    }
    expect(stub.calls).toEqual([]);
  });

  it('keeps probing a new host for at least a minute before giving up', async () => {
    const sleeps: number[] = [];
    const stub = stubFetch(site({ '/': () => empty(404, {}) }));
    const result = await probeSite(expectation(), {
      fetch: stub.fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(PROBE_DEFAULT_ATTEMPTS);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(60_000);
  });

  it('is bound to its transport by createSiteProbe', async () => {
    const stub = stubFetch(site());
    const probe = createSiteProbe({ fetch: stub.fetch, sleep: noSleep });
    expect((await probe(expectation())).ok).toBe(true);
  });
});
