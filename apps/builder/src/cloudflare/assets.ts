/// <reference types="node" />
import { createHash } from 'node:crypto';
import { SITE_HEADERS_MAX_LINE, siteHeadersFile, type SiteCspEnv } from '@forge/shared';
import { ServiceError } from '../http.js';
import { inPool } from '../pool.js';

/*
 * Static assets of a site Worker version (SPEC-CLOUDFLARE section 2.12, spike V7 and V8).
 *
 * Upload, as wrangler does it:
 * 1. manifest `{ "/<path>": { hash, size } }` of every file, sent to
 *    `POST /accounts/{a}/workers/scripts/{name}/assets-upload-session`, which answers a session JWT
 *    and the buckets of hashes Cloudflare does not hold yet;
 * 2. each bucket: `POST /accounts/{a}/workers/assets/upload?base64=true`, Bearer = the session JWT
 *    (never the API token), multipart with one part per hash (base64 content, content type);
 *    202 until the last bucket, which answers 201 with the completion JWT;
 * 3. the completion JWT goes in the version metadata (`assets.jwt`). With nothing to upload, the
 *    session JWT is the completion JWT.
 *
 * Hash: the first 32 hex characters of sha256(content, 0x00, lowercase extension). Cloudflare
 * accepts any 32-hex hash (spike V7) and stores the content type with it: the extension is part of
 * the hash so the same bytes under two extensions never share a content type.
 *
 * Files are treated as untrusted (they come out of a sandbox build): safe paths only, no dotfile,
 * no file Cloudflare or Pages would read as configuration (`_headers`, `_redirects`,
 * `_routes.json`, `_worker.js`, `.assetsignore`), count and size limits. The `_headers` rules are
 * never a file: the builder builds them (`siteAssetsConfig`, from `siteHeadersFile` of
 * packages/shared) and sends them in the version metadata (`assets.config._headers`), where
 * Cloudflare applies them to every asset response and never to the Worker's own responses.
 */

/** Limits of the assets of one version (Workers Free: 20 000 files, Paid: 100 000; 25 MiB each). */
export interface AssetLimits {
  maxFiles: number;
  maxFileBytes: number;
  /** Total bytes of one version's assets (FORGE hygiene cap, not a Cloudflare limit). */
  maxTotalBytes: number;
}

export type WorkersPlan = 'free' | 'paid';

const MIB = 1024 * 1024;

/**
 * `maxTotalBytes` is the same 32 MiB as the artifact reader (artifacts.ts): every byte of a version
 * is held in memory by the builder until it is uploaded.
 */
export const ASSET_LIMITS: Readonly<Record<WorkersPlan, Readonly<AssetLimits>>> = {
  free: { maxFiles: 20_000, maxFileBytes: 25 * MIB, maxTotalBytes: 32 * MIB },
  paid: { maxFiles: 100_000, maxFileBytes: 25 * MIB, maxTotalBytes: 32 * MIB },
};

/** One file of the assets: its URL path (`/about.html`) and its bytes. */
export interface AssetFile {
  path: string;
  content: Uint8Array;
}

export interface AssetManifestEntry {
  hash: string;
  size: number;
}

/** What the upload session is asked for, and the bytes behind each hash. */
export interface AssetManifest {
  manifest: Record<string, AssetManifestEntry>;
  /** Hash -> content and content type (one entry per distinct content). */
  files: ReadonlyMap<string, { content: Uint8Array; contentType: string }>;
  count: number;
  totalBytes: number;
}

/** File names Cloudflare (or Pages) reads as configuration: never an asset. */
const RESERVED_ASSET_NAMES = new Set([
  '_headers',
  '_redirects',
  '_routes.json',
  '_worker.js',
  '.assetsignore',
]);

const MAX_ASSET_PATH = 512;
/** One path segment: the characters a Next static export uses (`[tokenId].html` included). */
const SEGMENT_RE = /^[A-Za-z0-9._~@()[\]+,=-]+$/;
export const ASSET_HASH_RE = /^[0-9a-f]{32}$/;

/** Content types by extension (lowercase). Anything else is `application/octet-stream`. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
};

function invalid(message: string): ServiceError {
  return new ServiceError('cloudflare', 'invalid_input', message);
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/** Content type an asset is uploaded (and served) with. */
export function assetContentType(path: string): string {
  return CONTENT_TYPES[extensionOf(path)] ?? 'application/octet-stream';
}

/** The 32-hex hash of an asset (module comment). */
export function assetHash(path: string, content: Uint8Array): string {
  return createHash('sha256')
    .update(content)
    .update(Buffer.from([0]))
    .update(extensionOf(path), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/**
 * Why `path` cannot be an asset path, or undefined: `/` then safe segments, no `.` or `..`, no
 * dotfile or hidden folder, no reserved configuration name, at most 512 characters.
 */
export function assetPathProblem(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.startsWith('/')) return 'asset path must start with "/"';
  if (path.length > MAX_ASSET_PATH) return 'asset path too long';
  const segments = path.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return 'invalid asset path segment';
    if (!SEGMENT_RE.test(segment)) return 'unsupported characters in asset path';
    if (segment.startsWith('.')) return 'hidden file in assets';
  }
  const base = segments[segments.length - 1] ?? '';
  if (RESERVED_ASSET_NAMES.has(base.toLowerCase())) {
    return `reserved file ${base} in assets (the builder writes the hosting configuration)`;
  }
  return undefined;
}

/** Builds and checks the manifest of a version's assets. Throws `invalid_input`, naming no content. */
export function buildAssetManifest(
  files: readonly AssetFile[],
  limits: AssetLimits = ASSET_LIMITS.free,
): AssetManifest {
  if (files.length === 0) throw invalid('a site version needs at least one asset');
  if (files.length > limits.maxFiles) throw invalid(`too many assets (${files.length})`);
  const manifest: Record<string, AssetManifestEntry> = Object.create(null) as Record<
    string,
    AssetManifestEntry
  >;
  const byHash = new Map<string, { content: Uint8Array; contentType: string }>();
  let totalBytes = 0;
  for (const file of files) {
    const problem = assetPathProblem(file.path);
    if (problem !== undefined) throw invalid(problem);
    if (!(file.content instanceof Uint8Array)) throw invalid('asset content must be bytes');
    if (Object.hasOwn(manifest, file.path)) throw invalid('duplicate asset path');
    const size = file.content.byteLength;
    if (size > limits.maxFileBytes) throw invalid('asset file too large');
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) throw invalid('assets too large in total');
    const hash = assetHash(file.path, file.content);
    manifest[file.path] = { hash, size };
    if (!byHash.has(hash)) {
      byHash.set(hash, { content: file.content, contentType: assetContentType(file.path) });
    }
  }
  return { manifest, files: byHash, count: files.length, totalBytes };
}

// ---------------------------------------------------------------------------------------------
// Assets configuration of a version (`metadata.assets.config`)
// ---------------------------------------------------------------------------------------------

/** What the version metadata says about its assets, besides the completion JWT. */
export interface SiteAssetsConfig {
  /** Text of the `_headers` rules (`siteHeadersFile`). */
  headers: string;
  /** Routes the Worker answers before the assets (`run_worker_first`). */
  runWorkerFirst: readonly string[];
}

/** Routes of the FORGE site Worker that run before the assets (design B: the API routes). */
export const SITE_WORKER_FIRST: readonly string[] = ['/api/*'];

/** Cloudflare's limit on `_headers` rules. */
export const MAX_HEADER_RULES = 100;

const ROUTE_PATTERN_RE = /^\/[A-Za-z0-9/_*.-]{0,200}$/;

/**
 * The assets configuration of a site version: the security headers of packages/shared (exactly
 * `siteSecurityHeaders(false, env)`, plus `X-Robots-Tag: noindex` on a preview) and the API routes
 * first. Built by the host, never read from the sandbox output.
 */
export function siteAssetsConfig(env: SiteCspEnv, opts: { preview: boolean }): SiteAssetsConfig {
  return { headers: siteHeadersFile(env, opts), runWorkerFirst: [...SITE_WORKER_FIRST] };
}

/** Checks an assets configuration before it is sent (line length, rule count, route patterns). */
export function assertAssetsConfig(config: SiteAssetsConfig): void {
  if (typeof config.headers !== 'string' || config.headers.length === 0) {
    throw invalid('the assets configuration needs its _headers rules');
  }
  if (config.headers.includes('\r') || config.headers.includes('\u0000')) {
    throw invalid('invalid _headers rules');
  }
  let rules = 0;
  for (const line of config.headers.split('\n')) {
    if (line.length > SITE_HEADERS_MAX_LINE) {
      throw invalid(`a _headers line is longer than ${SITE_HEADERS_MAX_LINE} characters`);
    }
    if (line !== '' && !/^\s/.test(line) && !line.startsWith('#')) rules += 1;
  }
  if (rules > MAX_HEADER_RULES) throw invalid(`more than ${MAX_HEADER_RULES} _headers rules`);
  if (!Array.isArray(config.runWorkerFirst) || config.runWorkerFirst.length > 20) {
    throw invalid('invalid run_worker_first routes');
  }
  for (const route of config.runWorkerFirst) {
    if (typeof route !== 'string' || !ROUTE_PATTERN_RE.test(route) || route.includes('..')) {
      throw invalid('invalid run_worker_first route');
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------------------------

/** Answer of the upload session. */
export interface AssetsSession {
  jwt: string;
  buckets: string[][];
}

/** One uploaded bucket: the completion JWT once the last bucket is in, else null. */
export interface BucketResult {
  completionJwt: string | null;
}

/** The two calls of an upload (implemented by the Cloudflare client). */
export interface AssetsApi {
  startAssetsSession(
    script: string,
    manifest: Readonly<Record<string, AssetManifestEntry>>,
  ): Promise<AssetsSession>;
  uploadAssetBucket(
    sessionJwt: string,
    parts: ReadonlyArray<{ hash: string; content: Uint8Array; contentType: string }>,
  ): Promise<BucketResult>;
}

export interface UploadedAssets {
  /** Completion JWT for `metadata.assets.jwt`. */
  jwt: string;
  /** Files of the manifest, distinct contents uploaded (already held by Cloudflare: skipped). */
  files: number;
  uploaded: number;
}

/**
 * Bucket uploads in flight at once. One: each bucket is encoded into one buffer just before it is
 * sent, so the host holds the export plus a single encoded bucket, never several (wrangler sends
 * 3 at once; a site has one or two buckets).
 */
export const BUCKET_CONCURRENCY = 1;

/**
 * Uploads the assets of a version (module comment) and returns the completion JWT. Every hash a
 * bucket asks for must be one of the manifest; the upload ends with a completion JWT or fails.
 */
export async function uploadAssets(
  api: AssetsApi,
  script: string,
  files: readonly AssetFile[],
  opts: { limits?: AssetLimits; concurrency?: number } = {},
): Promise<UploadedAssets> {
  const built = buildAssetManifest(files, opts.limits);
  const session = await api.startAssetsSession(script, built.manifest);
  const buckets = session.buckets.filter((b) => b.length > 0);
  if (buckets.length === 0) {
    return { jwt: session.jwt, files: built.count, uploaded: 0 };
  }
  const asked = new Set<string>();
  const parts = buckets.map((bucket) =>
    bucket.map((hash) => {
      const file = built.files.get(hash);
      if (!ASSET_HASH_RE.test(hash) || file === undefined) {
        throw new ServiceError(
          'cloudflare',
          'invalid_response',
          'the assets upload session asked for a file outside the manifest',
        );
      }
      asked.add(hash);
      return { hash, ...file };
    }),
  );
  // Cloudflare answers the completion token on whichever bucket completes the upload.
  const state: { completionJwt: string | null } = { completionJwt: null };
  await inPool(parts, opts.concurrency ?? BUCKET_CONCURRENCY, async (bucket) => {
    const result = await api.uploadAssetBucket(session.jwt, bucket);
    if (result.completionJwt !== null) state.completionJwt = result.completionJwt;
  });
  if (state.completionJwt === null) {
    throw new ServiceError(
      'cloudflare',
      'invalid_response',
      'the assets upload ended without a completion token',
    );
  }
  return { jwt: state.completionJwt, files: built.count, uploaded: asked.size };
}
