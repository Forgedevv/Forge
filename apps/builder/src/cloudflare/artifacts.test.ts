/// <reference types="node" />
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARTIFACT_LIMITS,
  readPagesArtifact,
  readWorkerArtifact,
  SiteArtifactError,
} from './artifacts.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'forge-artifacts-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(rel: string, content: string | Buffer = 'x'): Promise<void> {
  const target = path.join(root, ...rel.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

/** Creates a symlink, or skips the test where the OS refuses (Windows without the privilege). */
async function link(
  target: string,
  rel: string,
  ctx: { skip: () => void },
  type?: 'dir' | 'file',
): Promise<void> {
  const at = path.join(root, ...rel.split('/'));
  await mkdir(path.dirname(at), { recursive: true });
  try {
    await symlink(target, at, type);
  } catch {
    ctx.skip();
  }
}

async function problem(read: Promise<unknown>): Promise<string> {
  const err = await read.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SiteArtifactError);
  return (err as Error).message;
}

describe('readWorkerArtifact', () => {
  it('reads .forge-worker/worker.js, its size and sha256', async () => {
    const code = 'export default { fetch() { return new Response("ok"); } };\n';
    await put('.forge-worker/worker.js', code);
    const out = await readWorkerArtifact(root);
    expect(out.module.name).toBe('worker.js');
    expect(Buffer.from(out.module.content).toString('utf8')).toBe(code);
    expect(out.bytes).toBe(Buffer.byteLength(code));
    expect(out.sha256).toBe(createHash('sha256').update(code).digest('hex'));
  });

  it('refuses a missing folder, an extra file, an empty or too large bundle', async () => {
    expect(await problem(readWorkerArtifact(root))).toMatch(/\.forge-worker\/ is missing/);
    await put('.forge-worker/worker.js', '');
    expect(await problem(readWorkerArtifact(root))).toMatch(/empty/);
    await put('.forge-worker/worker.js', 'x'.repeat(2048));
    expect(await problem(readWorkerArtifact(root, { maxWorkerBytes: 1024 }))).toMatch(
      /above the 1024-byte cap/,
    );
    await put('.forge-worker/worker.js.map', '{}');
    expect(await problem(readWorkerArtifact(root))).toMatch(/worker\.js and nothing else/);
  });

  it('refuses a Worker folder flooded with entries at the second one', async () => {
    await put('.forge-worker/worker.js', 'export default {};');
    for (let i = 0; i < 50; i++) await put(`.forge-worker/extra-${i}.js`, 'x');
    expect(await problem(readWorkerArtifact(root))).toMatch(/worker\.js and nothing else/);
  });

  it('refuses a linked folder or a linked bundle without following it', async (ctx) => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'forge-elsewhere-'));
    try {
      await writeFile(path.join(elsewhere, 'worker.js'), 'export default {};');
      await link(elsewhere, '.forge-worker', ctx, 'dir');
      expect(await problem(readWorkerArtifact(root))).toMatch(/not a real directory/);
      await rm(path.join(root, '.forge-worker'), { recursive: true, force: true });
      await link(path.join(elsewhere, 'worker.js'), '.forge-worker/worker.js', ctx, 'file');
      expect(await problem(readWorkerArtifact(root))).toMatch(/not a regular file/);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});

describe('readPagesArtifact', () => {
  async function exportFiles(): Promise<void> {
    await put('out/index.html', '<html>home</html>');
    await put('out/404.html', '<html>404</html>');
    await put('out/about.html', '<html>about</html>');
    await put('out/token/[tokenId].html', '<html>coin</html>');
    await put('out/_next/static/chunks/main-0a1b2c.js', 'console.log(1)');
    await put('out/_next/static/css/app-3d4e.css', 'body{}');
    await put('out/coins/unknown.svg', '<svg/>');
  }

  it('reads every file as an asset path, sorted, bytes as they are', async () => {
    await exportFiles();
    const out = await readPagesArtifact(root);
    expect(out.assets.map((a) => a.path)).toEqual([
      '/404.html',
      '/_next/static/chunks/main-0a1b2c.js',
      '/_next/static/css/app-3d4e.css',
      '/about.html',
      '/coins/unknown.svg',
      '/index.html',
      '/token/[tokenId].html',
    ]);
    const home = out.assets.find((a) => a.path === '/index.html')!;
    expect(Buffer.from(home.content).toString('utf8')).toBe('<html>home</html>');
    expect(out.bytes).toBe(out.assets.reduce((n, a) => n + a.content.byteLength, 0));
  });

  const refused: Array<[string, string, RegExp]> = [
    ['a _headers file', 'out/_headers', /hosting configuration entry \(_headers\)/],
    ['a nested _redirects file', 'out/docs/_redirects', /hosting configuration entry/],
    ['a _routes.json file', 'out/_routes.json', /hosting configuration entry/],
    ['a _worker.js folder', 'out/_worker.js/index.js', /hosting configuration entry/],
    ['a hidden file', 'out/.env', /hidden file/],
    ['an .assetsignore file', 'out/.assetsignore', /hidden file/],
    ['a hidden folder', 'out/_next/.cache/x.js', /hidden file/],
    ['an api folder', 'out/api/coins.html', /api entry/],
    ['an api page', 'out/api.html', /api entry/],
    ['an API folder in capitals', 'out/API/x', /api entry/],
    ['an unsafe name', 'out/about me.html', /unsafe asset path/],
  ];
  for (const [what, rel, expected] of refused) {
    it(`refuses ${what}`, async () => {
      await exportFiles();
      await put(rel);
      expect(await problem(readPagesArtifact(root))).toMatch(expected);
    });
  }

  it('keeps an api folder below the top (a page named so is harmless)', async () => {
    await exportFiles();
    await put('out/docs/api.html');
    expect((await readPagesArtifact(root)).assets.map((a) => a.path)).toContain('/docs/api.html');
  });

  it('refuses too many files, a file too large, too many bytes, too deep a tree', async () => {
    await exportFiles();
    expect(await problem(readPagesArtifact(root, { maxFiles: 3 }))).toMatch(/more than 3 files/);
    expect(await problem(readPagesArtifact(root, { maxFileBytes: 10 }))).toMatch(/too large/);
    expect(await problem(readPagesArtifact(root, { maxTotalBytes: 40 }))).toMatch(
      /export is too large/,
    );
    expect(await problem(readPagesArtifact(root, { maxDepth: 2 }))).toMatch(/nested too deeply/);
  });

  it('counts every entry, folders included, and stops at the first one over the cap', async () => {
    await exportFiles();
    for (let i = 0; i < 30; i++) await mkdir(path.join(root, 'out', `empty-${i}`));
    // 7 files and their folders fit in 20 entries; 30 more empty folders do not.
    expect(await problem(readPagesArtifact(root, { maxEntries: 20 }))).toMatch(
      /more than 20 entries \(files and folders\)/,
    );
    expect((await readPagesArtifact(root, { maxEntries: 100 })).assets).toHaveLength(7);
  });

  it('keeps at most 32 MiB of export in memory by default', async () => {
    expect(ARTIFACT_LIMITS.maxTotalBytes).toBe(32 * 1024 * 1024);
    expect(ARTIFACT_LIMITS.maxEntries).toBeGreaterThanOrEqual(ARTIFACT_LIMITS.maxFiles);
    await exportFiles();
    await put('out/big-1.bin', Buffer.alloc(20 * 1024 * 1024));
    await put('out/big-2.bin', Buffer.alloc(20 * 1024 * 1024));
    expect(await problem(readPagesArtifact(root))).toMatch(/export is too large/);
  });

  it('refuses an export without index.html, and a missing out/', async () => {
    expect(await problem(readPagesArtifact(root))).toMatch(/out\/ is missing/);
    await put('out/about.html');
    expect(await problem(readPagesArtifact(root))).toMatch(/no index\.html/);
  });

  it('refuses links (file, folder, out/ itself) without following them', async (ctx) => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'forge-elsewhere-'));
    try {
      await writeFile(path.join(elsewhere, 'secret.txt'), 'host file');
      await exportFiles();
      await link(path.join(elsewhere, 'secret.txt'), 'out/leak.txt', ctx, 'file');
      expect(await problem(readPagesArtifact(root))).toMatch(/symbolic link/);
      await rm(path.join(root, 'out', 'leak.txt'));
      await link(elsewhere, 'out/assets', ctx, 'dir');
      expect(await problem(readPagesArtifact(root))).toMatch(/symbolic link/);
      await rm(path.join(root, 'out'), { recursive: true, force: true });
      await link(elsewhere, 'out', ctx, 'dir');
      expect(await problem(readPagesArtifact(root))).toMatch(/not a real directory/);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});
