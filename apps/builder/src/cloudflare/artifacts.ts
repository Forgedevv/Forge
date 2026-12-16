/// <reference types="node" />
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ASSET_LIMITS, assetPathProblem, type AssetFile } from './assets.js';
import { WORKER_LIMITS } from './client.js';
import type { WorkerModule } from './maintenance.js';

/*
 * Host-side reader of what the packaging of a site left in its folder (SPEC-CLOUDFLARE section 6,
 * design B): the FORGE site Worker bundle `.forge-worker/worker.js` and the static export `out/`
 * (apps/launchpad-template/src/forge/worker/build.mjs writes both, in the sandbox).
 *
 * Everything here was written in a sandbox where code generated from user input ran (the static
 * export runs the site's code): it is untrusted input. Only these two folders are read, entry by
 * entry with `lstat` and `O_NOFOLLOW` (a symlink is refused, never followed), each folder must be
 * a real directory strictly inside the packaging folder, names must be safe asset paths, and
 * counts and sizes are capped before anything is read. Directories are read as a stream
 * (`opendir`, one entry at a time, never a whole listing in memory) and the walk stops at the
 * first limit: every entry counts (folders included, `maxEntries`), and the bytes kept in memory
 * never pass `maxTotalBytes` (32 MiB: the real export is about 2.5 MB). Refused, whatever their place in `out/`: a
 * symlink, a special file, a hidden file or folder, a name Cloudflare or Pages reads as
 * configuration (`_headers`, `_redirects`, `_routes.json`, `_worker.js`, `.assetsignore`), and an
 * `api` entry at the top (the `/api/*` routes belong to the FORGE Worker). The Worker folder must
 * hold `worker.js` and nothing else.
 *
 * What comes out is bytes only: the version metadata (main module, bindings, `_headers`,
 * compatibility) is always built by the host, never read from a file of the build.
 */

export const WORKER_OUT_DIR = '.forge-worker';
export const WORKER_FILE = 'worker.js';
export const PAGES_OUT_DIR = 'out';

export interface ArtifactLimits {
  /** Bytes of the Worker module (FORGE hygiene cap, below Cloudflare's 64 MiB). */
  maxWorkerBytes: number;
  maxFiles: number;
  /** Entries of the static export read at most, folders included (a flood of empty folders). */
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
}

const MIB = 1024 * 1024;

export const ARTIFACT_LIMITS: Readonly<ArtifactLimits> = {
  maxWorkerBytes: WORKER_LIMITS.maxBytes,
  maxFiles: ASSET_LIMITS.free.maxFiles,
  maxEntries: 2 * ASSET_LIMITS.free.maxFiles,
  maxFileBytes: ASSET_LIMITS.free.maxFileBytes,
  // The real export is about 2.5 MB: the whole export is held in memory until it is uploaded, so
  // the cap keeps the host safe (and several packagings at once) while leaving ten times room.
  maxTotalBytes: 32 * MIB,
  maxDepth: 24,
};

/** The packaging output is not acceptable. The message names the problem, never file content. */
export class SiteArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SiteArtifactError';
  }
}

/** Names Cloudflare (or Pages) reads as configuration, refused as any path segment. */
const RESERVED_NAMES = new Set(['_headers', '_redirects', '_routes.json', '_worker.js']);

function strictlyInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** `root/<name>` when it is a real directory strictly inside `root` (no link anywhere). */
async function realDirInside(root: string, name: string): Promise<string> {
  const dir = path.join(root, name);
  let st;
  try {
    st = await lstat(dir);
  } catch {
    throw new SiteArtifactError(`${name}/ is missing from the packaging output`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SiteArtifactError(`${name}/ is not a real directory`);
  }
  const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)]);
  if (!strictlyInside(realRoot, realDir)) {
    throw new SiteArtifactError(`${name}/ is outside the packaging folder`);
  }
  return realDir;
}

/** Reads a regular file of known size, never through a link at its last component. */
async function readRegular(file: string, size: number): Promise<Uint8Array> {
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== size) {
      throw new SiteArtifactError('a file of the packaging output changed while it was read');
    }
    return new Uint8Array(await handle.readFile());
  } finally {
    await handle.close();
  }
}

export interface WorkerArtifact {
  /** The Worker's only module: `worker.js`, an ES module (the main module of every version). */
  module: WorkerModule & { content: Uint8Array };
  /** sha256 (hex) of the module, logged with the version. */
  sha256: string;
  bytes: number;
}

/**
 * Reads `.forge-worker/worker.js` of the packaging folder `projectDir`. Must be called right after
 * the Worker step, before the pages step runs any code of the site: the bundle is kept in memory
 * from then on, and the file is never read again.
 */
export async function readWorkerArtifact(
  projectDir: string,
  limits: Partial<ArtifactLimits> = {},
): Promise<WorkerArtifact> {
  const max = { ...ARTIFACT_LIMITS, ...limits };
  const dir = await realDirInside(projectDir, WORKER_OUT_DIR);
  // Streamed: a folder flooded with entries is refused at the second one.
  const entries: string[] = [];
  for await (const entry of await opendir(dir)) {
    entries.push(entry.name);
    if (entries.length > 1) break;
  }
  if (entries.length !== 1 || entries[0] !== WORKER_FILE) {
    throw new SiteArtifactError(`${WORKER_OUT_DIR}/ must hold ${WORKER_FILE} and nothing else`);
  }
  const file = path.join(dir, WORKER_FILE);
  const st = await lstat(file);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SiteArtifactError(`${WORKER_OUT_DIR}/${WORKER_FILE} is not a regular file`);
  }
  if (st.size === 0) throw new SiteArtifactError('the Worker bundle is empty');
  if (st.size > max.maxWorkerBytes) {
    throw new SiteArtifactError(
      `the Worker bundle is ${st.size} bytes, above the ${max.maxWorkerBytes}-byte cap`,
    );
  }
  const content = await readRegular(file, st.size);
  return {
    module: { name: WORKER_FILE, content },
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: content.byteLength,
  };
}

export interface PagesArtifact {
  /** Files of the static export, as asset paths (`/index.html`), sorted. */
  assets: AssetFile[];
  bytes: number;
}

/** Why a top-level entry of `out/` is refused, or undefined. */
function topLevelProblem(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === 'api' || lower.startsWith('api.')) {
    return 'the static export holds an api entry (the /api routes belong to the FORGE Worker)';
  }
  return undefined;
}

/**
 * Reads the static export `out/` of the packaging folder `projectDir` into asset files. Refuses
 * the whole export on the first problem (module comment): nothing is skipped silently.
 */
export async function readPagesArtifact(
  projectDir: string,
  limits: Partial<ArtifactLimits> = {},
): Promise<PagesArtifact> {
  const max = { ...ARTIFACT_LIMITS, ...limits };
  const root = await realDirInside(projectDir, PAGES_OUT_DIR);
  const assets: AssetFile[] = [];
  let bytes = 0;
  let entries = 0;

  async function walk(abs: string, rel: string, depth: number): Promise<void> {
    if (depth > max.maxDepth) throw new SiteArtifactError('the static export is nested too deeply');
    // One entry at a time (closed on a throw): no listing is ever held whole.
    for await (const entry of await opendir(abs)) {
      const name = entry.name;
      entries += 1;
      if (entries > max.maxEntries) {
        throw new SiteArtifactError(
          `the static export holds more than ${max.maxEntries} entries (files and folders)`,
        );
      }
      if (depth === 0) {
        const problem = topLevelProblem(name);
        if (problem !== undefined) throw new SiteArtifactError(problem);
      }
      if (name.startsWith('.')) {
        throw new SiteArtifactError('the static export holds a hidden file or folder');
      }
      if (RESERVED_NAMES.has(name.toLowerCase())) {
        throw new SiteArtifactError(
          `the static export holds a hosting configuration entry (${name})`,
        );
      }
      const childRel = `${rel}/${name}`;
      const childAbs = path.join(abs, name);
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) {
        throw new SiteArtifactError('the static export holds a symbolic link');
      }
      if (st.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!st.isFile()) throw new SiteArtifactError('the static export holds a special file');
      const problem = assetPathProblem(childRel);
      if (problem !== undefined) throw new SiteArtifactError(`unsafe asset path: ${problem}`);
      if (assets.length + 1 > max.maxFiles) {
        throw new SiteArtifactError(`the static export holds more than ${max.maxFiles} files`);
      }
      if (st.size > max.maxFileBytes) {
        throw new SiteArtifactError('a file of the static export is too large');
      }
      bytes += st.size;
      if (bytes > max.maxTotalBytes) throw new SiteArtifactError('the static export is too large');
      assets.push({ path: childRel, content: await readRegular(childAbs, st.size) });
    }
  }

  await walk(root, '', 0);
  if (!assets.some((a) => a.path === '/index.html')) {
    throw new SiteArtifactError('the static export has no index.html');
  }
  assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { assets, bytes };
}
