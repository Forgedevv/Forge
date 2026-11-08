/// <reference types="node" />
import { randomBytes } from 'node:crypto';
import {
  isPreviewHostOf,
  isPreviewScriptOf,
  isPreviewSuffix,
  isWorkersSubdomain,
  PREVIEW_SCRIPT_PREFIX,
  PREVIEW_SUFFIX_ALPHABET,
  PREVIEW_SUFFIX_LENGTH,
  previewScriptName,
  previewScriptSlug,
  previewWorkersDevHost,
  SITE_SCRIPT_PREFIX,
  siteCustomHost,
  siteScriptName,
  siteWorkersDevHost,
} from '@forge/shared';
import { ServiceError } from '../http.js';

/*
 * Names of the Cloudflare objects of a client site (SPEC-CLOUDFLARE section 2.4) and the version
 * annotations the builder writes (section 2.5). Thin wrappers over packages/shared/src/site-host.ts
 * (the same rules the web and the database apply): an invalid input throws a `cloudflare`
 * `invalid_input` ServiceError instead of a plain Error, so the pipeline handles it like any other
 * refusal of the Cloudflare client.
 *
 * - production Worker: `lp-<slug>` (also the GitHub repository name);
 * - preview Worker: `pv-<slug>-<12 x [a-z2-7]>` (60 random bits, `crypto.randomBytes`);
 * - hosts: `<script>.<CF_WORKERS_SUBDOMAIN>.workers.dev`, or `<slug>.<CLIENTS_DOMAIN>`.
 *
 * Annotations (only `workers/message` and `workers/tag` exist: Cloudflare refuses custom keys, a
 * tag is at most 100 characters; spike V3). Only the builder's token can write them, so a client
 * site cannot forge one:
 *
 * - a build of a job: message `forge1:<jobId>:<sha40>`, tag `<sha12>`;
 * - a sleep or wake build: message `forge1:mode-<mode>:<sha40>`, tag `<sha12>`;
 * - the FORGE maintenance version of a cut site: message `forge1:cut:<launchpadId>`, tag
 *   `forge-cut`;
 * - the FORGE stub that creates a script: message `forge1:stub`, tag `forge-stub`.
 */

function invalid(message: string): ServiceError {
  return new ServiceError('cloudflare', 'invalid_input', message);
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw invalid(err instanceof Error ? err.message : 'invalid name');
  }
}

export { PREVIEW_SCRIPT_PREFIX, SITE_SCRIPT_PREFIX };

/** `lp-<slug>`, the production Worker of a launchpad. */
export function siteScript(slug: string): string {
  return wrap(() => siteScriptName(slug));
}

/** `pv-<slug>-<suffix>`, a preview Worker of a launchpad. */
export function previewScript(slug: string, suffix: string): string {
  return wrap(() => previewScriptName(slug, suffix));
}

/**
 * A fresh preview suffix: 12 characters of `[a-z2-7]`, 5 random bits each (60 bits). `random` is a
 * test seam returning `n` random bytes.
 */
export function newPreviewSuffix(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(PREVIEW_SUFFIX_LENGTH);
  if (bytes.length < PREVIEW_SUFFIX_LENGTH) throw invalid('not enough random bytes');
  let out = '';
  // 256 is a multiple of 32: the low 5 bits of a uniform byte are uniform.
  for (let i = 0; i < PREVIEW_SUFFIX_LENGTH; i++) {
    out += PREVIEW_SUFFIX_ALPHABET[(bytes[i] ?? 0) & 31];
  }
  if (!isPreviewSuffix(out)) throw invalid('invalid preview suffix');
  return out;
}

/** A new preview Worker name for a launchpad (`pv-<slug>-<fresh suffix>`). */
export function newPreviewScript(slug: string, random?: (n: number) => Uint8Array): string {
  return previewScript(slug, newPreviewSuffix(random));
}

/** The slug of `pv-<slug>-<suffix>`, or null (exact form only, never a name prefix). */
export function previewSlugOf(name: unknown): string | null {
  return previewScriptSlug(name);
}

/** True when `name` is a preview Worker of the launchpad `slug`. */
export function isPreviewOf(name: unknown, slug: string): boolean {
  return isPreviewScriptOf(name, slug);
}

/** The slug of `lp-<slug>`, or null. */
export function siteSlugOf(name: unknown): string | null {
  if (typeof name !== 'string' || !name.startsWith(SITE_SCRIPT_PREFIX)) return null;
  const slug = name.slice(SITE_SCRIPT_PREFIX.length);
  try {
    return siteScriptName(slug) === name ? slug : null;
  } catch {
    return null;
  }
}

/** True for the name of a Worker the builder manages: `lp-<slug>` or `pv-<slug>-<suffix>`. */
export function isForgeScriptName(name: unknown): name is string {
  return siteSlugOf(name) !== null || previewSlugOf(name) !== null;
}

/**
 * A Worker name the client accepts in a path: a FORGE site or preview name. Anything else is
 * refused before a request is sent, so the client can never touch another script of the account.
 */
export function assertForgeScriptName(name: unknown): asserts name is string {
  if (!isForgeScriptName(name)) throw invalid('not a FORGE site or preview Worker name');
}

/** `lp-<slug>.<subdomain>.workers.dev`. */
export function siteHost(slug: string, workersSubdomain: string): string {
  return wrap(() => siteWorkersDevHost(slug, workersSubdomain));
}

/** `pv-<slug>-<suffix>.<subdomain>.workers.dev`. */
export function previewHost(slug: string, suffix: string, workersSubdomain: string): string {
  return wrap(() => previewWorkersDevHost(slug, suffix, workersSubdomain));
}

/** `<slug>.<clientsDomain>`. */
export function customHost(slug: string, clientsDomain: string): string {
  return wrap(() => siteCustomHost(slug, clientsDomain));
}

/**
 * The host of a Worker on `workers.dev`: `<script>.<subdomain>.workers.dev`, for a FORGE name
 * only. The API never returns it; it is composed like wrangler does (spike V2).
 */
export function workersDevHostOf(script: string, workersSubdomain: string): string {
  assertForgeScriptName(script);
  if (!isWorkersSubdomain(workersSubdomain)) throw invalid('invalid workers.dev subdomain');
  return `${script}.${workersSubdomain}.workers.dev`;
}

/** True when `host` is exactly a preview host of the launchpad `slug` on that subdomain. */
export function isPreviewHostFor(host: unknown, slug: string, workersSubdomain: string): boolean {
  return isPreviewHostOf(host, slug, workersSubdomain);
}

// ---------------------------------------------------------------------------------------------
// Version annotations
// ---------------------------------------------------------------------------------------------

/** Version of the annotation format (`forge1:`). A later format never matches this one. */
export const ANNOTATION_PREFIX = 'forge1';
/** Tag of the FORGE maintenance version of a cut site. */
export const CUT_TAG = 'forge-cut';
/** Tag of the FORGE stub that creates a script. */
export const STUB_TAG = 'forge-stub';
export const STUB_MESSAGE = `${ANNOTATION_PREFIX}:stub`;
/** Cloudflare refuses a longer `workers/tag` (spike V3). */
export const MAX_TAG_LENGTH = 100;
/** Longest `workers/message` the client sends (1 000 characters were accepted in spike V3). */
export const MAX_MESSAGE_LENGTH = 1_000;

/** Site modes a sleep or wake build records. */
export type SiteBuildMode = 'live' | 'sleeping';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

function assertUuid(value: string, what: string): void {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw invalid(`invalid ${what}`);
}

function assertSha(sha: string): void {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw invalid('invalid commit sha');
}

/** Annotations of one Worker version (the only keys Cloudflare accepts). */
export interface VersionAnnotations {
  'workers/message': string;
  'workers/tag': string;
}

/** A build of a job: `forge1:<jobId>:<sha40>`, tag `<sha12>`. */
export function jobAnnotations(jobId: string, sha: string): VersionAnnotations {
  assertUuid(jobId, 'job id');
  assertSha(sha);
  return {
    'workers/message': `${ANNOTATION_PREFIX}:${jobId}:${sha}`,
    'workers/tag': sha.slice(0, 12),
  };
}

/** A sleep or wake build: `forge1:mode-<mode>:<sha40>`, tag `<sha12>`. */
export function modeAnnotations(mode: SiteBuildMode, sha: string): VersionAnnotations {
  if (mode !== 'live' && mode !== 'sleeping') throw invalid('invalid site mode');
  assertSha(sha);
  return {
    'workers/message': `${ANNOTATION_PREFIX}:mode-${mode}:${sha}`,
    'workers/tag': sha.slice(0, 12),
  };
}

/** The FORGE maintenance version of a cut launchpad: `forge1:cut:<launchpadId>`, `forge-cut`. */
export function cutAnnotations(launchpadId: string): VersionAnnotations {
  assertUuid(launchpadId, 'launchpad id');
  return { 'workers/message': `${ANNOTATION_PREFIX}:cut:${launchpadId}`, 'workers/tag': CUT_TAG };
}

/** The FORGE stub that creates a script. */
export const STUB_ANNOTATIONS: Readonly<VersionAnnotations> = {
  'workers/message': STUB_MESSAGE,
  'workers/tag': STUB_TAG,
};

/** What a version message says, or null for anything the builder did not write. */
export type ParsedVersionMessage =
  | { kind: 'job'; jobId: string; sha: string }
  | { kind: 'mode'; mode: SiteBuildMode; sha: string }
  | { kind: 'cut'; launchpadId: string }
  | { kind: 'stub' };

const JOB_MESSAGE_RE = /^forge1:([0-9a-f-]{36}):([0-9a-f]{40})$/;
const MODE_MESSAGE_RE = /^forge1:mode-(live|sleeping):([0-9a-f]{40})$/;
const CUT_MESSAGE_RE = /^forge1:cut:([0-9a-f-]{36})$/;

/** Reads a `workers/message` written by the builder (exact forms only). */
export function parseVersionMessage(message: unknown): ParsedVersionMessage | null {
  if (typeof message !== 'string') return null;
  if (message === STUB_MESSAGE) return { kind: 'stub' };
  const job = JOB_MESSAGE_RE.exec(message);
  if (job && UUID_RE.test(job[1] ?? '')) return { kind: 'job', jobId: job[1]!, sha: job[2]! };
  const mode = MODE_MESSAGE_RE.exec(message);
  if (mode) return { kind: 'mode', mode: mode[1] as SiteBuildMode, sha: mode[2]! };
  const cut = CUT_MESSAGE_RE.exec(message);
  if (cut && UUID_RE.test(cut[1] ?? '')) return { kind: 'cut', launchpadId: cut[1]! };
  return null;
}

/** Printable ASCII only: annotations end up in dashboards and logs. */
const ANNOTATION_TEXT_RE = /^[\x20-\x7e]+$/;

/** Checks annotations before they are sent (keys, length, characters). */
export function assertAnnotations(annotations: Readonly<Record<string, unknown>>): void {
  for (const [key, value] of Object.entries(annotations)) {
    if (key !== 'workers/message' && key !== 'workers/tag') {
      throw invalid(`annotation not allowed: ${key.slice(0, 40)}`);
    }
    if (typeof value !== 'string' || !ANNOTATION_TEXT_RE.test(value)) {
      throw invalid(`invalid ${key} annotation`);
    }
    const max = key === 'workers/tag' ? MAX_TAG_LENGTH : MAX_MESSAGE_LENGTH;
    if (value.length > max) throw invalid(`${key} annotation longer than ${max} characters`);
  }
}
