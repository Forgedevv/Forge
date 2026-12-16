/*
 * Static Workers written by FORGE (SPEC-CLOUDFLARE sections 2.5 and 3.2). Each is one small ES
 * module that answers every request itself with a fixed page: no client code, no binding, no
 * asset, no secret, no outgoing request. Their source is built here from constants (every value
 * goes through JSON.stringify), never from the output of a sandbox.
 *
 * - The maintenance page: the version a cut site serves (`disable.ts`, decision D24). Status 503,
 *   `cache-control: no-store`, `x-robots-tag: noindex`, CSP `default-src 'none'; style-src
 *   'unsafe-inline'; frame-ancestors 'none'`. With no binding the relay token is gone from the
 *   site at once.
 * - The stub: the module a script is created with (`PUT` of a script deploys at once, spike V2),
 *   a 503 "coming soon" page, until the first real version is deployed.
 */

/** One module of a Worker version, uploaded as a multipart part. */
export interface WorkerModule {
  /** File name, also the `main_module` of the version when it is the entry point. */
  name: string;
  content: string | Uint8Array;
}

/** Policy of the FORGE static pages: nothing loads, inline styles only, never framed. */
export const STATIC_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

/** Headers of every response of a FORGE static Worker. */
export const STATIC_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex',
  'content-security-policy': STATIC_PAGE_CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
};

/** Status of every response of a FORGE static Worker. */
export const STATIC_PAGE_STATUS = 503;

function page(title: string, text: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<meta name="robots" content="noindex"><title>${title}</title>` +
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;' +
    'font-family:system-ui,sans-serif;background:#0b0b10;color:#e9e7f5;text-align:center}' +
    'p{max-width:32rem;padding:0 1.5rem;line-height:1.5}</style></head>' +
    `<body><main><h1>${title}</h1><p>${text}</p></main></body></html>\n`
  );
}

export const MAINTENANCE_HTML = page(
  'Site unavailable',
  'This launchpad site is not available at the moment.',
);

export const STUB_HTML = page('Coming soon', 'This launchpad is being built. Come back soon.');

/**
 * Source of a module that answers every request with `html`, status 503 and the static headers.
 * A HEAD request gets the headers only.
 */
function staticModuleSource(html: string): string {
  return [
    '// Written by the FORGE builder. Static page: no client code, no binding, no secret.',
    `const HTML = ${JSON.stringify(html)};`,
    `const HEADERS = ${JSON.stringify(STATIC_PAGE_HEADERS)};`,
    'export default {',
    '  fetch(request) {',
    "    const body = request.method === 'HEAD' ? null : HTML;",
    `    return new Response(body, { status: ${STATIC_PAGE_STATUS}, headers: HEADERS });`,
    '  },',
    '};',
    '',
  ].join('\n');
}

/** The maintenance Worker of a cut site (one module, the entry point). */
export const MAINTENANCE_WORKER: Readonly<WorkerModule> = Object.freeze({
  name: 'maintenance.js',
  content: staticModuleSource(MAINTENANCE_HTML),
});

/** The stub a script is created with (one module, the entry point). */
export const STUB_WORKER: Readonly<WorkerModule> = Object.freeze({
  name: 'stub.js',
  content: staticModuleSource(STUB_HTML),
});
