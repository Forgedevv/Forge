import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { siteSecurityHeaders } from '@forge/shared';
import {
  MAX_WORKER_BYTES,
  WORKERS_NODE_MODULES,
  bundleWorker,
  disallowedInputs,
  nodeBuiltinOf,
  pagesBuildEnv,
  workerBuildOptions,
  workersNodeBuiltinsPlugin,
  // @ts-expect-error plain ES module without type declarations
} from '../../src/forge/worker/build.mjs';

/**
 * The FORGE site Worker bundle, built for real with esbuild (a few seconds, no network), then
 * loaded and called in Node: the same module Cloudflare runs, minus workerd.
 */

const appDir = fileURLToPath(new URL('../../', import.meta.url));
const CANARY_URL = 'https://canary-relay.invalid/api/rpc';
const CANARY_TOKEN = `v1.canary.${'cd'.repeat(32)}`;
const ENV_FILE = join(appDir, '.env.production');

type Summary = {
  bytes: number;
  gzipBytes: number;
  inputs: number;
  nodeImports: string[];
  warnings: number;
};
let bundle: { contents: Uint8Array; summary: Summary; metafile: { inputs: object } };
let text: string;
let workerModule: {
  default: { fetch: (r: Request, env: object, ctx?: object) => Promise<Response> };
};
const tmpDirs: string[] = [];
/** Variables the Worker copies from its bindings into `process.env`, restored after each call. */
const BOUND = ['SOLANA_CLUSTER', 'R2_PUBLIC_URL'] as const;
const savedBound = Object.fromEntries(BOUND.map((name) => [name, process.env[name]]));
function restoreBound(): void {
  for (const name of BOUND) {
    if (savedBound[name] === undefined) delete process.env[name];
    else process.env[name] = savedBound[name];
  }
}

beforeAll(async () => {
  // Values in the build environment and in a .env file must never reach the bundle.
  vi.stubEnv('NEXT_PUBLIC_FORGE_RPC_RELAY_URL', CANARY_URL);
  vi.stubEnv('FORGE_RPC_RELAY_TOKEN', CANARY_TOKEN);
  const wroteEnvFile = !existsSync(ENV_FILE);
  if (wroteEnvFile) writeFileSync(ENV_FILE, `FORGE_RPC_RELAY_TOKEN=${CANARY_TOKEN}\n`);
  try {
    bundle = await bundleWorker({ appDir, write: false });
  } finally {
    if (wroteEnvFile) rmSync(ENV_FILE, { force: true });
    vi.unstubAllEnvs();
  }
  text = Buffer.from(bundle.contents).toString('utf8');
  const dir = mkdtempSync(join(tmpdir(), 'forge-worker-'));
  tmpDirs.push(dir);
  const file = join(dir, 'worker.mjs');
  writeFileSync(file, bundle.contents);
  workerModule = await import(/* @vite-ignore */ pathToFileURL(file).href);
  // Printed for the record (sizes of the Worker the builder uploads).
  console.log(`forge-worker ${JSON.stringify(bundle.summary)}`);
}, 120_000);

afterAll(() => {
  restoreBound();
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

describe('FORGE site Worker bundle', () => {
  it('is one ES module under the size cap, importing Workers Node.js modules only', () => {
    expect(bundle.summary.bytes).toBe(bundle.contents.byteLength);
    expect(bundle.summary.bytes).toBeLessThan(MAX_WORKER_BYTES);
    expect(bundle.summary.gzipBytes).toBeLessThan(bundle.summary.bytes);
    expect(bundle.summary.nodeImports.length).toBeGreaterThan(0);
    for (const specifier of bundle.summary.nodeImports) {
      expect(specifier).toMatch(/^node:/);
      expect(WORKERS_NODE_MODULES).toContain(specifier.slice(5).split('/')[0]);
    }
    expect(text).toMatch(/export\s*\{[^}]*\bas default\b[^}]*\}/);
    expect(text).not.toMatch(/\brequire\(["']node:/);
  });

  it('holds only FORGE code and installed packages: no file of the free zones', () => {
    expect(disallowedInputs(bundle.metafile, appDir)).toEqual([]);
    const inputs = Object.keys(bundle.metafile.inputs);
    expect(inputs).toContain('src/forge/worker/index.ts');
    expect(inputs).toContain('src/pages/api/coins.ts');
    expect(inputs).toContain('src/pages/api/upload.ts');
    expect(
      inputs.filter((i) => /^src\/(components|content|theme|lib|hooks|contexts)\//.test(i)),
    ).toEqual([]);
    expect(inputs.filter((i) => /\.tsx$/.test(i))).toEqual([]);
  });

  it('inlines nothing from the environment or a .env file', () => {
    expect(text).not.toContain('canary-relay.invalid');
    expect(text).not.toContain(CANARY_TOKEN);
    // Read at run time from the bindings instead.
    expect(text).toContain('FORGE_RPC_RELAY_TOKEN');
    expect(text).toContain('NEXT_PUBLIC_FORGE_RPC_RELAY_URL');
  });

  it('serves the API routes, the coin page shell, assets and 404s', async () => {
    const worker = workerModule.default;
    const assets = {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === '/token/%5BtokenId%5D') return new Response('shell', { status: 200 });
        if (path === '/404') return new Response('<h1>404</h1>', { status: 200 });
        if (path === '/') return new Response('<h1>home</h1>', { status: 200 });
        return new Response(null, { status: 404 });
      },
    };
    const env = {
      ASSETS: assets,
      SOLANA_CLUSTER: 'devnet',
      R2_PUBLIC_URL: 'https://media.example',
    };
    const site = 'https://lp-example-pad.forgesites.workers.dev';
    const call = (path: string, init?: RequestInit) =>
      worker.fetch(new Request(`${site}${path}`, init), env, { waitUntil: () => undefined });
    try {
      const lists = await call('/api/coins');
      expect(lists.status).toBe(200);
      expect(await lists.json()).toEqual({
        source: 'none',
        recent: { pools: [] },
        aboutToGraduate: { pools: [] },
        graduated: { pools: [] },
      });
      for (const { key, value } of siteSecurityHeaders(false, env)) {
        expect(lists.headers.get(key), key).toBe(value);
      }
      expect((await call('/api/coins', { method: 'POST' })).status).toBe(405);
      const upload = await call('/api/upload', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      });
      expect(upload.status).toBe(503);
      expect(await upload.json()).toEqual({
        error: 'Coin creation is not configured on this site yet.',
      });
      expect((await call('/api/upload')).status).toBe(405);
      expect((await call('/api/other')).status).toBe(404);
      expect(await (await call('/token/So11111111111111111111111111111111111111112')).text()).toBe(
        'shell',
      );
      expect((await call('/')).status).toBe(200);
      const missing = await call('/nope');
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe('<h1>404</h1>');
    } finally {
      restoreBound();
    }
  });
});

describe('FORGE site Worker build script', () => {
  it('maps Node.js built-ins to node: imports, leaving npm packages alone', () => {
    expect(nodeBuiltinOf('crypto')).toBe('node:crypto');
    expect(nodeBuiltinOf('node:crypto')).toBe('node:crypto');
    expect(nodeBuiltinOf('stream/web')).toBe('node:stream/web');
    expect(nodeBuiltinOf('buffer/')).toBeNull();
    expect(nodeBuiltinOf('zod')).toBeNull();
    expect(nodeBuiltinOf('bn.js')).toBeNull();
  });

  it('fails the build on a Node.js module Workers does not provide', async () => {
    for (const source of [
      "import { execSync } from 'node:child_process'; export default execSync;",
      "const fs = require('fs'); export default fs;",
      "import net from 'net'; export default net;",
    ]) {
      await expect(
        build({
          stdin: { contents: source, resolveDir: appDir, loader: 'js' },
          bundle: true,
          write: false,
          format: 'esm',
          platform: 'browser',
          logLevel: 'silent',
          plugins: [workersNodeBuiltinsPlugin()],
        }),
      ).rejects.toThrow(/does not allow/);
    }
  });

  it('turns a require() of an allowed built-in into an import', async () => {
    const result = await build({
      stdin: {
        contents: "const { createHash } = require('crypto'); export default createHash;",
        resolveDir: appDir,
        loader: 'js',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      logLevel: 'silent',
      plugins: [workersNodeBuiltinsPlugin()],
    });
    const out = result.outputFiles[0]?.text ?? '';
    expect(out).toMatch(/import \w+ from "node:crypto"/);
    expect(out).not.toMatch(/require\("crypto"\)/);
  });

  it('refuses inputs outside the locked zone and unknown virtual modules', () => {
    const inputs = {
      'src/forge/worker/index.ts': {},
      'src/pages/api/coins.ts': {},
      'forge.config.json': {},
      'node_modules/zod/index.js': {},
      '../../node_modules/.pnpm/zod@3/node_modules/zod/index.js': {},
      '../../packages/core/dist/index.js': {},
      'forge-node-builtin:node:crypto': {},
      'src/components/Header.tsx': {},
      'src/lib/utils.ts': {},
      'src/pages/index.tsx': {},
      'src/forge/../components/x.ts': {},
      'package.json': {},
      'evil-ns:payload': {},
    };
    expect(disallowedInputs({ inputs }, appDir)).toEqual([
      'evil-ns:payload',
      'package.json',
      'src/components/Header.tsx',
      'src/components/x.ts',
      'src/lib/utils.ts',
      'src/pages/index.tsx',
    ]);
  });

  it('bundles for Workers: browser conditions, one file, no source map, NODE_ENV only', () => {
    const options = workerBuildOptions(appDir);
    expect(options.conditions).toEqual(['workerd', 'worker', 'browser']);
    expect(options.format).toBe('esm');
    expect(options.splitting).toBe(false);
    expect(options.sourcemap).toBe(false);
    expect(options.write).toBe(false);
    expect(Object.keys(options.define)).toEqual([
      'process.env.NODE_ENV',
      'global.process.env.NODE_ENV',
      'globalThis.process.env.NODE_ENV',
    ]);
    expect(Object.values(options.define)).toEqual(['"production"', '"production"', '"production"']);
  });

  it('runs the static export with the Cloudflare target and no telemetry', () => {
    const env = pagesBuildEnv({ PATH: '/bin', FORGE_SITE_TARGET: 'vercel' });
    expect(env).toEqual({
      PATH: '/bin',
      FORGE_SITE_TARGET: 'cloudflare',
      NEXT_TELEMETRY_DISABLED: '1',
    });
  });
});
