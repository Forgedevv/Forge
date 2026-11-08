#!/usr/bin/env node
/**
 * LOCKED ZONE. Packaging of the site for Cloudflare Workers (design B): the FORGE site Worker
 * bundle and the static export of the pages. Runs offline (no network, no token, no wrangler).
 *
 *   node src/forge/worker/build.mjs worker   bundle `src/forge/worker/index.ts` into
 *                                            `.forge-worker/worker.js` (one ES module, esbuild)
 *   node src/forge/worker/build.mjs pages    static export of the pages into `out/`
 *                                            (`next build` with FORGE_SITE_TARGET=cloudflare)
 *   node src/forge/worker/build.mjs          both, the Worker first
 *
 * Each step prints one summary line: `forge-worker {json}` and `forge-pages {json}`.
 *
 * The Worker step never runs code of the site: esbuild only reads files. It fails when the bundle
 * would hold a file of the site's free zones (only `src/forge/`, `src/pages/api/`,
 * `forge.config.json` and installed packages are allowed), a Node.js module Workers does not
 * provide, more than one output file, or more than `MAX_WORKER_BYTES`. Nothing is inlined from
 * the environment or from a `.env` file (esbuild reads none): the Worker reads its configuration
 * from its bindings at run time. `process.env.NODE_ENV` is the only constant (`production`).
 *
 * The pages step runs `next build`, which executes the site's code (prerendering): it can write
 * anywhere in the folder. Packaging must take the Worker bundle from a run of the Worker step
 * that no pages step could have touched (run it first, or in its own folder or sandbox run).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const WORKER_ENTRY = 'src/forge/worker/index.ts';
export const WORKER_OUT_DIR = '.forge-worker';
export const WORKER_FILE = 'worker.js';
export const PAGES_OUT_DIR = 'out';
/** FORGE's own cap on the Worker size, in bytes before compression (Cloudflare allows 64 MiB). */
export const MAX_WORKER_BYTES = 20 * 1024 * 1024;
export const SITE_TARGET_ENV = 'FORGE_SITE_TARGET';

/**
 * Node.js modules the bundle may import, provided natively by Workers under `nodejs_compat`
 * (compatibility date 2025-04-01 or later). Any other built-in fails the build: an import
 * Workers lacks would only fail when the Worker starts.
 */
export const WORKERS_NODE_MODULES = Object.freeze([
  'assert',
  'async_hooks',
  'buffer',
  'crypto',
  'diagnostics_channel',
  'events',
  'path',
  'process',
  'stream',
  'string_decoder',
  'timers',
  'url',
  'util',
  'zlib',
]);

/** Paths of the app (relative, `/` separated) whose files may be bundled. */
export const ALLOWED_APP_PATHS = Object.freeze(['src/forge/', 'src/pages/api/']);
export const ALLOWED_APP_FILES = Object.freeze(['forge.config.json']);

const BUILTIN_NAMESPACE = 'forge-node-builtin';
const BUILTIN_NAMES = new Set(builtinModules.filter((name) => !name.startsWith('_')));

export class WorkerBuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkerBuildError';
  }
}

/** `node:<module>` for a Node.js built-in specifier (`crypto`, `node:crypto`, `stream/web`), else null. */
export function nodeBuiltinOf(specifier) {
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  // `buffer/` (trailing slash) names the npm package on purpose, never the built-in.
  if (!specifier.startsWith('node:') && bare.endsWith('/')) return null;
  const base = bare.split('/')[0];
  if (!specifier.startsWith('node:') && !BUILTIN_NAMES.has(base) && !BUILTIN_NAMES.has(bare)) {
    return null;
  }
  return `node:${bare}`;
}

/**
 * esbuild plugin for Node.js built-ins: every import of one (`crypto` or `node:crypto`) stays an
 * external `node:` import, provided by Workers, when it is in `WORKERS_NODE_MODULES`; any other
 * fails the build. A `require()` of one becomes an import (the bundle is an ES module, without
 * `require`).
 */
export function workersNodeBuiltinsPlugin(allowed = WORKERS_NODE_MODULES) {
  const allowedSet = new Set(allowed);
  return {
    name: 'forge-workers-node-builtins',
    setup(build) {
      build.onResolve({ filter: /^[a-z0-9_:/]+$/ }, (args) => {
        if (args.namespace === BUILTIN_NAMESPACE) return { path: args.path, external: true };
        const specifier = nodeBuiltinOf(args.path);
        if (!specifier) return undefined;
        const base = specifier.slice(5).split('/')[0];
        if (!allowedSet.has(base)) {
          return {
            errors: [
              {
                text: `"${args.path}" is a Node.js module the FORGE site Worker does not allow (imported by ${args.importer || 'the entry'}).`,
              },
            ],
          };
        }
        if (args.kind === 'require-call') return { path: specifier, namespace: BUILTIN_NAMESPACE };
        return { path: specifier, external: true };
      });
      build.onLoad({ filter: /.*/, namespace: BUILTIN_NAMESPACE }, (args) => ({
        contents: `import builtin from ${JSON.stringify(args.path)};\nmodule.exports = builtin;\n`,
        loader: 'js',
      }));
    },
  };
}

/** esbuild options of the Worker bundle (no output written: `bundleWorker` writes it). */
export function workerBuildOptions(appDir = APP_DIR, { minify = true } = {}) {
  return {
    absWorkingDir: appDir,
    entryPoints: [WORKER_ENTRY],
    bundle: true,
    write: false,
    outfile: join(WORKER_OUT_DIR, WORKER_FILE),
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    // Same resolution as Cloudflare's own tooling: Workers builds of packages first.
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['browser', 'module', 'main'],
    // tsconfig keeps `jsx: preserve` for Next; nothing in the Worker should be JSX, but if a
    // module were, it must not be emitted raw.
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      'global.process.env.NODE_ENV': '"production"',
      'globalThis.process.env.NODE_ENV': '"production"',
    },
    minify,
    sourcemap: false,
    splitting: false,
    metafile: true,
    charset: 'utf8',
    logLevel: 'silent',
    plugins: [workersNodeBuiltinsPlugin()],
  };
}

function toPosix(path) {
  return path.split(sep).join('/');
}

/**
 * Inputs of the bundle that are not allowed: anything inside the app folder but outside
 * `ALLOWED_APP_PATHS`, `ALLOWED_APP_FILES` and `node_modules/`, and any virtual module other
 * than the Node.js built-in shims. Files outside the app folder (the monorepo's workspace
 * packages and package store) are installed packages. Returns the offending paths, sorted.
 */
export function disallowedInputs(metafile, appDir = APP_DIR) {
  const offending = [];
  for (const input of Object.keys(metafile.inputs)) {
    const colon = input.indexOf(':');
    if (colon > 1) {
      if (input.slice(0, colon) !== BUILTIN_NAMESPACE) offending.push(input);
      continue;
    }
    const rel = relative(appDir, resolve(appDir, input));
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    const path = toPosix(rel);
    if (path.startsWith('node_modules/')) continue;
    if (ALLOWED_APP_FILES.includes(path)) continue;
    if (ALLOWED_APP_PATHS.some((prefix) => path.startsWith(prefix))) continue;
    offending.push(path);
  }
  return offending.sort();
}

/**
 * Bundles the FORGE site Worker. Writes `.forge-worker/worker.js` (and nothing else: the folder is
 * emptied first) unless `write` is false. Returns the bundle and its summary.
 */
export async function bundleWorker({ appDir = APP_DIR, write = true, minify = true } = {}) {
  const require = createRequire(join(appDir, 'package.json'));
  const esbuild = await import(pathToFileURL(require.resolve('esbuild')).href);
  let result;
  try {
    result = await esbuild.build(workerBuildOptions(appDir, { minify }));
  } catch (error) {
    const messages = (error?.errors ?? []).map((e) => e.text);
    throw new WorkerBuildError(
      `The Worker bundle failed: ${messages.length > 0 ? messages.join(' | ') : error?.message}`,
    );
  }
  const offending = disallowedInputs(result.metafile, appDir);
  if (offending.length > 0) {
    throw new WorkerBuildError(
      `The Worker bundle would hold files outside the locked zone: ${offending.join(', ')}.`,
    );
  }
  if (result.outputFiles.length !== 1) {
    throw new WorkerBuildError(`Expected one output file, got ${result.outputFiles.length}.`);
  }
  const contents = result.outputFiles[0].contents;
  if (contents.byteLength > MAX_WORKER_BYTES) {
    throw new WorkerBuildError(
      `The Worker bundle is ${contents.byteLength} bytes, above the ${MAX_WORKER_BYTES} cap.`,
    );
  }
  const output = Object.values(result.metafile.outputs)[0];
  const nodeImports = [...new Set((output?.imports ?? []).map((i) => i.path))].sort();
  const outFile = join(appDir, WORKER_OUT_DIR, WORKER_FILE);
  if (write) {
    rmSync(join(appDir, WORKER_OUT_DIR), { recursive: true, force: true });
    mkdirSync(join(appDir, WORKER_OUT_DIR), { recursive: true });
    writeFileSync(outFile, contents);
  }
  const summary = {
    file: toPosix(join(WORKER_OUT_DIR, WORKER_FILE)),
    bytes: contents.byteLength,
    gzipBytes: gzipSync(contents, { level: 9 }).byteLength,
    inputs: Object.keys(result.metafile.inputs).length,
    nodeImports,
    warnings: result.warnings.length,
  };
  return { contents, summary, metafile: result.metafile, outFile };
}

/** Files and bytes under `dir` (no link followed). */
export function folderStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return { files, bytes };
}

/** Environment of the static export build: the caller's, with the Cloudflare target set. */
export function pagesBuildEnv(base = process.env) {
  return { ...base, [SITE_TARGET_ENV]: 'cloudflare', NEXT_TELEMETRY_DISABLED: '1' };
}

/** Static export of the pages into `out/` (`next build`). Throws when the build fails. */
export function buildPages({ appDir = APP_DIR, env = process.env } = {}) {
  const require = createRequire(join(appDir, 'package.json'));
  const nextBin = require.resolve('next/dist/bin/next');
  const started = Date.now();
  const run = spawnSync(process.execPath, [nextBin, 'build'], {
    cwd: appDir,
    env: pagesBuildEnv(env),
    stdio: 'inherit',
  });
  if (run.error) throw new WorkerBuildError(`next build could not start: ${run.error.message}`);
  if (run.status !== 0) {
    throw new WorkerBuildError(`next build failed (exit ${run.status ?? run.signal}).`);
  }
  const outDir = join(appDir, PAGES_OUT_DIR);
  if (!existsSync(join(outDir, 'index.html'))) {
    throw new WorkerBuildError('next build produced no static export (out/index.html missing).');
  }
  if (existsSync(join(outDir, 'api'))) {
    throw new WorkerBuildError(
      'The static export holds an api/ folder: API routes must not be exported.',
    );
  }
  return {
    dir: PAGES_OUT_DIR,
    ...folderStats(outDir),
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

async function main(argv) {
  const step = argv[0] ?? 'all';
  if (!['all', 'worker', 'pages'].includes(step) || argv.length > 1) {
    throw new WorkerBuildError('Usage: node src/forge/worker/build.mjs [worker|pages]');
  }
  if (step === 'all' || step === 'worker') {
    const { summary } = await bundleWorker();
    console.log(`forge-worker ${JSON.stringify(summary)}`);
  }
  if (step === 'all' || step === 'pages') {
    console.log(`forge-pages ${JSON.stringify(buildPages())}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
