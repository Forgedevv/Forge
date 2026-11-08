/// <reference types="node" />
import { createHash } from 'node:crypto';
import { siteHeadersFile } from '@forge/shared';
import { describe, expect, it } from 'vitest';
import { ServiceError } from '../http.js';
import {
  ASSET_LIMITS,
  assertAssetsConfig,
  assetContentType,
  assetHash,
  assetPathProblem,
  buildAssetManifest,
  siteAssetsConfig,
  uploadAssets,
  type AssetFile,
  type AssetsApi,
} from './assets.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const FILES: AssetFile[] = [
  { path: '/index.html', content: bytes('<!doctype html><p>home</p>') },
  { path: '/about.html', content: bytes('<!doctype html><p>about</p>') },
  { path: '/token/[tokenId].html', content: bytes('<!doctype html><p>token</p>') },
  { path: '/_next/static/chunks/main-abc123.js', content: bytes('console.log(1)') },
  { path: '/_next/static/css/app.css', content: bytes('body{margin:0}') },
  { path: '/coins/unknown.svg', content: bytes('<svg xmlns="http://www.w3.org/2000/svg"/>') },
];

const ENV = {
  R2_PUBLIC_URL: 'https://cdn.forge.test',
  NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://forge.test/api/rpc',
};

describe('asset manifest', () => {
  it('hashes the content with its extension: 32 hex characters of sha256', () => {
    const content = bytes('same bytes');
    const html = assetHash('/a.html', content);
    expect(html).toMatch(/^[0-9a-f]{32}$/);
    expect(html).toBe(
      createHash('sha256')
        .update(content)
        .update(Buffer.from([0]))
        .update('html')
        .digest('hex')
        .slice(0, 32),
    );
    // Same bytes under another extension: another hash (another content type).
    expect(assetHash('/b.txt', content)).not.toBe(html);
    // The path itself does not matter, only the extension.
    expect(assetHash('/x/y/c.html', content)).toBe(html);
  });

  it('lists every path with its hash and size, and each distinct content once', () => {
    const dup: AssetFile = { path: '/copy/index.html', content: FILES[0]!.content };
    const built = buildAssetManifest([...FILES, dup]);
    expect(built.count).toBe(FILES.length + 1);
    expect(Object.keys(built.manifest).sort()).toEqual(
      [...FILES.map((f) => f.path), dup.path].sort(),
    );
    expect(built.manifest['/index.html']).toEqual({
      hash: assetHash('/index.html', FILES[0]!.content),
      size: FILES[0]!.content.byteLength,
    });
    expect(built.manifest['/copy/index.html']!.hash).toBe(built.manifest['/index.html']!.hash);
    expect(built.files.size).toBe(FILES.length);
    expect(built.files.get(built.manifest['/coins/unknown.svg']!.hash)!.contentType).toBe(
      'image/svg+xml',
    );
    expect(built.totalBytes).toBe([...FILES, dup].reduce((n, f) => n + f.content.byteLength, 0));
  });

  it('gives each extension its content type', () => {
    expect(assetContentType('/a.html')).toBe('text/html; charset=utf-8');
    expect(assetContentType('/a.JS')).toBe('text/javascript; charset=utf-8');
    expect(assetContentType('/f.woff2')).toBe('font/woff2');
    expect(assetContentType('/noext')).toBe('application/octet-stream');
    expect(assetContentType('/x.exe')).toBe('application/octet-stream');
  });

  it('refuses unsafe paths and the files Cloudflare reads as configuration', () => {
    for (const path of [
      'index.html',
      '/',
      '/a//b.html',
      '/a/../b.html',
      '/./a.html',
      '/a\\b.html',
      '/a b.html',
      '/.env',
      '/.well-known/x.txt',
      '/_headers',
      '/_redirects',
      '/sub/_routes.json',
      '/_worker.js',
      '/.assetsignore',
      `/${'a'.repeat(520)}.html`,
    ]) {
      expect(assetPathProblem(path), path).toBeDefined();
      expect(() => buildAssetManifest([{ path, content: bytes('x') }]), path).toThrow(ServiceError);
    }
    expect(assetPathProblem('/token/[tokenId].html')).toBeUndefined();
    expect(assetPathProblem('/_next/static/chunks/pages/_app-1f2e.js')).toBeUndefined();
  });

  it('refuses duplicates, oversized files, too many files and an empty list', () => {
    expect(() => buildAssetManifest([])).toThrow(/at least one asset/);
    expect(() => buildAssetManifest([FILES[0]!, FILES[0]!])).toThrow(/duplicate/);
    const limits = { maxFiles: 2, maxFileBytes: 10, maxTotalBytes: 15 };
    expect(() =>
      buildAssetManifest([{ path: '/a.txt', content: new Uint8Array(11) }], limits),
    ).toThrow(/too large/);
    expect(() =>
      buildAssetManifest(
        [
          { path: '/a.txt', content: new Uint8Array(10) },
          { path: '/b.txt', content: new Uint8Array(10) },
        ],
        limits,
      ),
    ).toThrow(/too large in total/);
    expect(() =>
      buildAssetManifest(
        ['/a.txt', '/b.txt', '/c.txt'].map((path) => ({ path, content: new Uint8Array(1) })),
        limits,
      ),
    ).toThrow(/too many assets/);
    expect(ASSET_LIMITS.free.maxFiles).toBe(20_000);
    expect(ASSET_LIMITS.paid.maxFiles).toBe(100_000);
  });
});

describe('assets configuration', () => {
  it('carries the shared security headers and runs the Worker first on the API routes', () => {
    const live = siteAssetsConfig(ENV, { preview: false });
    expect(live.headers).toBe(siteHeadersFile(ENV, { preview: false }));
    expect(live.headers).not.toContain('X-Robots-Tag');
    expect(live.runWorkerFirst).toEqual(['/api/*']);
    const preview = siteAssetsConfig(ENV, { preview: true });
    expect(preview.headers).toContain('X-Robots-Tag: noindex');
    expect(() => assertAssetsConfig(live)).not.toThrow();
    expect(() => assertAssetsConfig(preview)).not.toThrow();
  });

  it('refuses rules Cloudflare would refuse, and odd routes', () => {
    const live = siteAssetsConfig(ENV, { preview: false });
    expect(() => assertAssetsConfig({ ...live, headers: '' })).toThrow(/needs its _headers/);
    expect(() =>
      assertAssetsConfig({ ...live, headers: `/*\n  X-A: ${'a'.repeat(2_000)}\n` }),
    ).toThrow(/longer than 2000/);
    expect(() => assertAssetsConfig({ ...live, headers: '/*\r\n  X-A: b\r\n' })).toThrow(/invalid/);
    const many = Array.from({ length: 101 }, (_, i) => `/p${i}\n  X-A: b`).join('\n');
    expect(() => assertAssetsConfig({ ...live, headers: many })).toThrow(/more than 100/);
    for (const route of ['api/*', '/api/../x', '/api/* ', 'https://x/']) {
      expect(() => assertAssetsConfig({ ...live, runWorkerFirst: [route] }), route).toThrow(
        /run_worker_first/,
      );
    }
  });
});

function fakeApi(opts: {
  buckets: (manifest: Record<string, { hash: string; size: number }>) => string[][];
  completeOn?: 'last' | 'none';
}) {
  const sessions: Array<Record<string, { hash: string; size: number }>> = [];
  const uploads: Array<
    Array<{ hash: string; content: Uint8Array; contentType: string; jwt: string }>
  > = [];
  let remaining = 0;
  const api: AssetsApi = {
    async startAssetsSession(_script, manifest) {
      sessions.push({ ...manifest });
      const buckets = opts.buckets({ ...manifest });
      remaining = buckets.filter((b) => b.length > 0).length;
      return { jwt: 'session.jwt.value', buckets };
    },
    async uploadAssetBucket(jwt, parts) {
      uploads.push(parts.map((p) => ({ ...p, jwt })));
      remaining -= 1;
      return {
        completionJwt:
          remaining === 0 && opts.completeOn !== 'none' ? 'completion.jwt.value' : null,
      };
    },
  };
  return { api, sessions, uploads };
}

describe('assets upload', () => {
  it('uploads the buckets Cloudflare asks for with the session token, and returns the completion token', async () => {
    const f = fakeApi({
      buckets: (m) => {
        const hashes = [...new Set(Object.values(m).map((e) => e.hash))];
        return [hashes.slice(0, 2), hashes.slice(2, 4), []];
      },
    });
    const out = await uploadAssets(f.api, 'pv-moon-abcdefgh2345', FILES, { concurrency: 1 });
    expect(out).toEqual({ jwt: 'completion.jwt.value', files: FILES.length, uploaded: 4 });
    expect(f.sessions).toHaveLength(1);
    expect(Object.keys(f.sessions[0]!)).toHaveLength(FILES.length);
    expect(f.uploads).toHaveLength(2);
    for (const part of f.uploads.flat()) {
      expect(part.jwt).toBe('session.jwt.value');
      const file = FILES.find((x) => assetHash(x.path, x.content) === part.hash)!;
      expect(Buffer.from(part.content).equals(Buffer.from(file.content))).toBe(true);
      expect(part.contentType).toBe(assetContentType(file.path));
    }
  });

  it('uses the session token as the completion token when Cloudflare holds every file', async () => {
    const f = fakeApi({ buckets: () => [] });
    const out = await uploadAssets(f.api, 'lp-moon', FILES);
    expect(out).toEqual({ jwt: 'session.jwt.value', files: FILES.length, uploaded: 0 });
    expect(f.uploads).toEqual([]);
  });

  it('refuses a bucket asking for a file outside the manifest', async () => {
    const f = fakeApi({ buckets: () => [['f'.repeat(32)]] });
    await expect(uploadAssets(f.api, 'lp-moon', FILES)).rejects.toMatchObject({
      kind: 'invalid_response',
      message: expect.stringMatching(/outside the manifest/),
    });
    expect(f.uploads).toEqual([]);
  });

  it('fails when the upload ends without a completion token', async () => {
    const f = fakeApi({
      buckets: (m) => [[Object.values(m)[0]!.hash]],
      completeOn: 'none',
    });
    await expect(uploadAssets(f.api, 'lp-moon', FILES)).rejects.toMatchObject({
      kind: 'invalid_response',
      message: expect.stringMatching(/without a completion token/),
    });
  });

  it('checks the files before opening a session', async () => {
    const f = fakeApi({ buckets: () => [] });
    await expect(
      uploadAssets(f.api, 'lp-moon', [...FILES, { path: '/_headers', content: bytes('/*') }]),
    ).rejects.toThrow(/reserved file _headers/);
    expect(f.sessions).toEqual([]);
  });
});
