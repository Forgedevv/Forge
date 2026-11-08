/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import {
  MAINTENANCE_HTML,
  MAINTENANCE_WORKER,
  STATIC_PAGE_CSP,
  STUB_HTML,
  STUB_WORKER,
  type WorkerModule,
} from './maintenance.js';

type FetchModule = { default: { fetch(request: Request): Response | Promise<Response> } };

/** Evaluates a static Worker module the way workerd would (an ES module with a default export). */
async function load(worker: WorkerModule): Promise<FetchModule> {
  const source = typeof worker.content === 'string' ? worker.content : '';
  return (await import(
    /* @vite-ignore */ `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`
  )) as FetchModule;
}

describe('FORGE static Workers', () => {
  for (const [label, worker, html] of [
    ['maintenance page', MAINTENANCE_WORKER, MAINTENANCE_HTML],
    ['stub', STUB_WORKER, STUB_HTML],
  ] as const) {
    it(`${label}: answers every request with a static 503 page and the FORGE headers`, async () => {
      const mod = await load(worker);
      for (const url of [
        'https://lp-moon.forgesites.workers.dev/',
        'https://x.test/api/upload?x=1',
      ]) {
        const res = await mod.default.fetch(new Request(url, { method: 'GET' }));
        expect(res.status).toBe(503);
        expect(await res.text()).toBe(html);
        expect(res.headers.get('content-security-policy')).toBe(STATIC_PAGE_CSP);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('x-robots-tag')).toBe('noindex');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('x-frame-options')).toBe('DENY');
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      }
      const post = await mod.default.fetch(
        new Request('https://x.test/api/upload', { method: 'POST', body: 'x' }),
      );
      expect(post.status).toBe(503);
      const head = await mod.default.fetch(new Request('https://x.test/', { method: 'HEAD' }));
      expect(head.status).toBe(503);
      expect(await head.text()).toBe('');
    });

    it(`${label}: holds no client code, binding, secret or outgoing request`, () => {
      const source = String(worker.content);
      expect(worker.name).toMatch(/^[a-z]+\.js$/);
      // The handler takes the request only: no `env` (bindings), no `ctx`.
      expect(source).toMatch(/fetch\(request\) \{/);
      for (const forbidden of [
        /\benv\b/,
        /\bfetch\(\s*['"`h]/,
        /\bimport\b/,
        /process\./,
        /RELAY|TOKEN|SECRET/,
        /<script/i,
        /https?:\/\//,
      ]) {
        expect(source).not.toMatch(forbidden);
      }
    });
  }

  it('uses a CSP that loads nothing and forbids framing', () => {
    expect(STATIC_PAGE_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    expect(MAINTENANCE_HTML).toContain('<meta name="robots" content="noindex">');
  });
});
