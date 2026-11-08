/// <reference types="node" />
import { FORGE_USER_AGENT } from './client.js';

/*
 * HTTPS probe of a deployed client site (SPEC-CLOUDFLARE section 2.8): the proof, on every
 * publication, that the security headers FORGE built reach the browser.
 *
 * - `/` (a static asset: the exported `index.html`) must answer 200 with a
 *   `content-security-policy` exactly equal to the expected one and `x-content-type-options:
 *   nosniff` (the `_headers` rules of the version metadata), plus `x-robots-tag: noindex` on a
 *   preview;
 * - one more asset (a build file under `/_next/static/`), when known: 200 and the same headers;
 * - a path only the FORGE site Worker answers (`/api/` + an unknown route, run before the
 *   assets): 404 with the same headers, set by the Worker on its own responses. This also proves
 *   the Worker runs.
 *
 * Requests carry the descriptive FORGE User-Agent (the Browser Integrity Check of `workers.dev`
 * refuses some default agents, spike section 6.8), follow no redirect and never read a body.
 * A new route or deployment takes a few seconds to be served everywhere (spike V2, V4): the
 * checks are retried for a while, and the last problem is reported.
 */

/** A path no site route answers: the FORGE site Worker answers 404 for an unknown `/api/` path. */
export const PROBE_WORKER_PATH = '/api/forge-probe';

export interface SiteProbeExpectation {
  /** `https://<host>`, no path. */
  origin: string;
  /** The exact `content-security-policy` value (`buildSiteCsp(false, env)` of packages/shared). */
  csp: string;
  /** A preview: every response must also say `x-robots-tag: noindex`. */
  preview: boolean;
  /** An asset path of the version (`/_next/static/...`), or null. */
  assetPath: string | null;
}

export interface SiteProbeResult {
  ok: boolean;
  /** What failed on the last attempt (no header value beyond its name). */
  problem: string | null;
  attempts: number;
}

export interface SiteProbeOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Default 8. */
  attempts?: number;
  /** Wait between attempts. Default 2 s. */
  intervalMs?: number;
  /** Per request. Default 10 s. */
  timeoutMs?: number;
}

export type SiteProbe = (expectation: SiteProbeExpectation) => Promise<SiteProbeResult>;

const ORIGIN_RE = /^https:\/\/[a-z0-9.-]{4,253}$/;
const ASSET_PATH_RE = /^\/[A-Za-z0-9._~@()[\]+,=/-]{1,500}$/;

interface Check {
  path: string;
  status: number;
}

function headerProblem(res: Response, exp: SiteProbeExpectation, what: string): string | null {
  if (res.headers.get('content-security-policy') !== exp.csp) {
    return `${what}: content-security-policy differs from the expected policy`;
  }
  if (res.headers.get('x-content-type-options')?.toLowerCase() !== 'nosniff') {
    return `${what}: x-content-type-options is not nosniff`;
  }
  if (exp.preview && !/\bnoindex\b/i.test(res.headers.get('x-robots-tag') ?? '')) {
    return `${what}: x-robots-tag noindex is missing on a preview`;
  }
  return null;
}

/** A probe bound to its transport (the pipeline gets one from the builder's wiring). */
export function createSiteProbe(options: SiteProbeOptions = {}): SiteProbe {
  return (expectation) => probeSite(expectation, options);
}

export async function probeSite(
  exp: SiteProbeExpectation,
  options: SiteProbeOptions = {},
): Promise<SiteProbeResult> {
  if (!ORIGIN_RE.test(exp.origin)) {
    return { ok: false, problem: 'invalid site origin', attempts: 0 };
  }
  if (exp.assetPath !== null && !ASSET_PATH_RE.test(exp.assetPath)) {
    return { ok: false, problem: 'invalid asset path', attempts: 0 };
  }
  const doFetch = options.fetch ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = Math.max(1, options.attempts ?? 8);
  const intervalMs = options.intervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const checks: Check[] = [
    { path: '/', status: 200 },
    ...(exp.assetPath !== null ? [{ path: exp.assetPath, status: 200 }] : []),
    { path: PROBE_WORKER_PATH, status: 404 },
  ];

  async function one(check: Check): Promise<string | null> {
    let res: Response;
    try {
      res = await doFetch(`${exp.origin}${check.path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': FORGE_USER_AGENT, accept: '*/*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return `${check.path}: ${err instanceof Error ? err.name : 'request failed'}`;
    }
    // Nothing is read from a body.
    try {
      if (res.status !== check.status) {
        return `${check.path}: status ${res.status}, expected ${check.status}`;
      }
      return headerProblem(res, exp, check.path);
    } finally {
      await res.body?.cancel().catch(() => undefined);
    }
  }

  let problem: string | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    problem = null;
    for (const check of checks) {
      problem = await one(check);
      if (problem !== null) break;
    }
    if (problem === null) return { ok: true, problem: null, attempts: attempt };
    if (attempt < attempts) await sleep(intervalMs);
  }
  return { ok: false, problem, attempts };
}
