/**
 * HTTP security headers of the client sites (moved from the template's locked zone,
 * apps/launchpad-template/src/forge/security-headers.ts, which re-exports them). One function for
 * every place that needs them: the template, the builder (the `_headers` rules of the static
 * assets and the probe of a deployed site, which must see exactly `buildSiteCsp(false, env)`) and
 * the FORGE site Worker (its own responses).
 *
 * The Content-Security-Policy is an allowlist. Every origin below is a deliberate decision:
 * adding one is a security change and must go through FORGE, never through the site builder.
 *
 * Production policy: no `unsafe-eval`, framing forbidden (`frame-ancestors 'none'`), `connect-src`
 * limited to the FORGE RPC relay and the Jupiter hosts the site actually calls, `img-src` limited
 * to the storage domain (R2), the image proxy and the Jupiter assets.
 *
 * Jupiter hosts, checked against the live Jupiter Plugin bundle (plugin-v1.js) and the template's
 * sources on 2026-10-17: the plugin loads its script and stylesheets from plugin.jup.ag, calls
 * ultra-api.jup.ag, datapi.jup.ag and worker.jup.ag, loads the Inter font from Google Fonts, the
 * Jupiter logo from jup.ag and token icons through wsrv.nl; it uses no iframe. The legacy hosts
 * (quote-api, price, tokens.jup.ag, retired in 2025) and the hosts nothing calls (api, lite-api,
 * img-cdn.jup.ag) are not listed.
 *
 * No Cloudflare entry: the site is `'self'`, FORGE injects no beacon and no `/cdn-cgi/` script.
 *
 * Known limit: Next.js (Pages Router) emits inline bootstrap scripts, so `script-src` keeps
 * `'unsafe-inline'`. Moving to nonces needs a middleware and dynamic rendering of every page.
 */

/** Environment the policy reads: `R2_PUBLIC_URL` and `NEXT_PUBLIC_FORGE_RPC_RELAY_URL`. */
export type SiteCspEnv = Readonly<Record<string, string | undefined>>;

export type SiteCspDirectives = Record<string, string[]>;

export interface SiteHeader {
  key: string;
  value: string;
}

/**
 * Jupiter scripts and their assets (script-src, style-src, font-src, img-src):
 * - plugin.jup.ag: the Jupiter Plugin script and its stylesheets (JupiterTrade);
 * - static.jup.ag: the TradingView charting library, its bundles and its stylesheet (chart/).
 */
const JUPITER_ASSETS = ['https://plugin.jup.ag', 'https://static.jup.ag'];

/** Jupiter hosts the browser calls with fetch/XHR. */
const JUPITER_API = [
  'https://datapi.jup.ag', // coin list, chart and holders data (src/forge/data); plugin: tokens
  'https://ultra-api.jup.ag', // plugin: Ultra swap flow (order, execute, balances)
  'https://worker.jup.ag', // plugin: helper endpoints
];

/** Jupiter websocket stream of live coin data. */
const JUPITER_STREAM = ['wss://trench-stream.jup.ag'];

/** Jupiter logo shown by the plugin. */
const JUPITER_IMAGES = ['https://jup.ag'];

/** Google Fonts, used by the plugin only: its stylesheet (style-src) and font files (font-src). */
const PLUGIN_FONT_STYLESHEETS = ['https://fonts.googleapis.com'];
const PLUGIN_FONT_FILES = ['https://fonts.gstatic.com'];

/** Image proxy used for token icons. */
const IMAGE_PROXY = 'https://wsrv.nl';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** The WHATWG URL parser of the runtime (Node, browsers and workerd all have it). */
type UrlParser = new (input: string) => { protocol: string; origin: string; hostname: string };

/**
 * Origin of a configured URL env variable, or nothing when unset/invalid. Only https is accepted
 * (plus http on localhost in development), so a malformed or hostile value cannot widen the CSP.
 */
export function siteCspOriginOf(value: string | undefined, isDev = false): string[] {
  if (!value) return [];
  const Url = (globalThis as unknown as { URL: UrlParser }).URL;
  try {
    const url = new Url(value);
    if (url.protocol === 'https:') return [url.origin];
    if (isDev && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return [url.origin];
    return [];
  } catch {
    return [];
  }
}

export function buildSiteCspDirectives(isDev: boolean, env: SiteCspEnv): SiteCspDirectives {
  // Public R2 bucket serving coin images and metadata (the storage domain).
  const storage = siteCspOriginOf(env.R2_PUBLIC_URL, isDev);
  // FORGE RPC relay: the browser never talks to the RPC provider directly.
  const rpcRelay = siteCspOriginOf(env.NEXT_PUBLIC_FORGE_RPC_RELAY_URL, isDev);

  const directives: SiteCspDirectives = {
    'default-src': ["'self'"],
    // Pages Router emits inline bootstrap scripts; only development needs eval (fast refresh).
    'script-src': [
      "'self'",
      "'unsafe-inline'",
      ...(isDev ? ["'unsafe-eval'"] : []),
      ...JUPITER_ASSETS,
    ],
    'style-src': ["'self'", "'unsafe-inline'", ...JUPITER_ASSETS, ...PLUGIN_FONT_STYLESHEETS],
    'img-src': [
      "'self'",
      'data:',
      'blob:',
      IMAGE_PROXY,
      ...storage,
      ...JUPITER_ASSETS,
      ...JUPITER_IMAGES,
    ],
    'font-src': ["'self'", 'data:', ...JUPITER_ASSETS, ...PLUGIN_FONT_FILES],
    'connect-src': [
      "'self'",
      ...rpcRelay,
      ...JUPITER_API,
      ...JUPITER_STREAM,
      ...(isDev ? ['ws://localhost:*', 'http://localhost:*'] : []),
    ],
    // The Jupiter Plugin renders in the page (no iframe). The TradingView chart library (chart/)
    // renders its widget in an iframe loaded from a blob: URL it creates (its default loading
    // mode); a blob: document inherits this policy. No other origin can be framed.
    'frame-src': ['blob:'],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
    'media-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  return directives;
}

export function buildSiteCsp(isDev: boolean, env: SiteCspEnv): string {
  return Object.entries(buildSiteCspDirectives(isDev, env))
    .map(([name, sources]) => (sources.length ? `${name} ${sources.join(' ')}` : name))
    .join('; ');
}

export function siteSecurityHeaders(isDev: boolean, env: SiteCspEnv): SiteHeader[] {
  return [
    { key: 'Content-Security-Policy', value: buildSiteCsp(isDev, env) },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
    ...(isDev
      ? []
      : [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
        ]),
  ];
}

/** Longest line Cloudflare accepts in `_headers` (Workers static assets). */
export const SITE_HEADERS_MAX_LINE = 2000;

/** Header added to every response of a preview site: previews are never indexed. */
export const PREVIEW_ROBOTS_HEADER: Readonly<SiteHeader> = {
  key: 'X-Robots-Tag',
  value: 'noindex',
};

/** Build output of Next: content-hashed file names, safe to cache for a year. */
const IMMUTABLE_ASSETS_PATH = '/_next/static/*';
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * Text of the `_headers` rules of a site's static assets (sent by the builder in the version
 * metadata, `assets.config._headers`; never a file taken from the build output). Every path gets
 * the production headers of `siteSecurityHeaders(false, env)`, previews also get
 * `X-Robots-Tag: noindex`, and the content-hashed Next build files get a long-lived
 * `Cache-Control`. Cloudflare applies these rules to asset responses only, never to the responses
 * of the Worker, which sets the same headers itself. Throws when a line would be longer than
 * `SITE_HEADERS_MAX_LINE` (Cloudflare would refuse the rules) or a value holds a line break.
 */
export function siteHeadersFile(env: SiteCspEnv, opts: { preview: boolean }): string {
  const headers = siteSecurityHeaders(false, env);
  if (opts.preview) headers.push({ ...PREVIEW_ROBOTS_HEADER });
  const lines = [
    '/*',
    ...headers.map((h) => `  ${h.key}: ${h.value}`),
    IMMUTABLE_ASSETS_PATH,
    `  Cache-Control: ${IMMUTABLE_CACHE_CONTROL}`,
  ];
  for (const line of lines) {
    if (/[\r\n]/.test(line)) throw new Error('a site header holds a line break');
    if (line.length > SITE_HEADERS_MAX_LINE) {
      throw new Error(`a site header line is longer than ${SITE_HEADERS_MAX_LINE} characters`);
    }
  }
  return `${lines.join('\n')}\n`;
}
