import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  browserArgs,
  datapiFixture,
  findBrowser,
  MAX_CONSOLE_MESSAGES,
  MAX_OVERFLOWING,
  PAGES,
  parseArgs,
  REPORT_FILE,
  routeRequest,
  SHOT_MAX_HEIGHT,
  SHOT_PART_HEIGHT,
  shotFile,
  startStaticSite,
  staticContentType,
  staticFileFor,
  VIEWPORTS,
} from './capture.mjs';
import * as contract from './contract.js';
import { captureCommand } from './run-review.js';

describe('capture.mjs mirrors the contract', () => {
  it('has the same pages, viewports, names and limits', () => {
    expect(PAGES).toEqual(contract.REVIEW_PAGES);
    expect(VIEWPORTS).toEqual(contract.REVIEW_VIEWPORTS);
    expect(SHOT_MAX_HEIGHT).toBe(contract.SHOT_MAX_HEIGHT);
    expect(SHOT_PART_HEIGHT).toBe(contract.SHOT_PART_HEIGHT);
    expect(MAX_OVERFLOWING).toBe(contract.MAX_OVERFLOWING);
    expect(MAX_CONSOLE_MESSAGES).toBe(contract.MAX_CONSOLE_MESSAGES);
    expect(REPORT_FILE).toBe(contract.REPORT_FILE);
    for (const part of [1, 2]) {
      expect(shotFile('home', 'mobile', part)).toBe(contract.shotFile('home', 'mobile', part));
    }
  });

  it('is plain Node ESM with no dependency', async () => {
    const source = await readFile(new URL('./capture.mjs', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) expect(spec).toMatch(/^node:/);
    expect(source).not.toMatch(/\brequire\(|import\(/);
  });

  it('uses real device emulation, never a window size', async () => {
    const source = await readFile(new URL('./capture.mjs', import.meta.url), 'utf8');
    expect(source).toContain('Emulation.setDeviceMetricsOverride');
    expect(source).toMatch(/deviceScaleFactor: 1/);
    expect(source).not.toMatch(/--window-size/);
    expect(browserArgs({ userDataDir: '/tmp/x', noSandbox: true }).join(' ')).not.toMatch(
      /window-size/,
    );
  });
});

describe('request routing', () => {
  const site = 'http://127.0.0.1:3000';

  it('lets the site through, answers the data API, blocks everything else', () => {
    expect(routeRequest('http://127.0.0.1:3000/_next/static/x.js', site)).toBe('continue');
    expect(routeRequest('data:image/png;base64,AAAA', site)).toBe('continue');
    expect(routeRequest('https://datapi.jup.ag/v1/pools/gems', site)).toBe('fixture');
    for (const url of [
      'https://api.jup.ag/price',
      'https://datapi.jup.ag.evil.example/v1/pools',
      'http://datapi.jup.ag/v1/pools',
      'http://127.0.0.1:3001/',
      'http://localhost:3000/',
      'https://wsrv.nl/?url=x',
      'not a url',
    ]) {
      expect(routeRequest(url, site), url).toBe('block');
    }
  });

  it('serves the day-one empty lists, with CORS', () => {
    const gems = datapiFixture('https://datapi.jup.ag/v1/pools/gems', 'POST', {
      Origin: 'http://127.0.0.1:3000',
    });
    expect(gems.status).toBe(200);
    expect(JSON.parse(gems.body)).toEqual({
      recent: { pools: [] },
      aboutToGraduate: { pools: [] },
      graduated: { pools: [] },
    });
    expect(gems.headers).toContainEqual({
      name: 'access-control-allow-origin',
      value: 'http://127.0.0.1:3000',
    });
    expect(JSON.parse(datapiFixture('https://datapi.jup.ag/v1/pools?x=1', 'GET').body)).toEqual({
      pools: [],
    });
    const preflight = datapiFixture('https://datapi.jup.ag/v1/pools/gems', 'OPTIONS', {
      'Access-Control-Request-Headers': 'content-type',
    });
    expect(preflight).toMatchObject({ status: 204, body: '' });
  });
});

describe('arguments and browser', () => {
  it('parses the container and the local forms', () => {
    expect(
      parseArgs(['--out', '/output', '--site', '/workspace', '--no-browser-sandbox']),
    ).toMatchObject({
      out: '/output',
      site: '/workspace',
      port: 3000,
      noSandbox: true,
      pages: ['home', 'create-pool', 'about', 'creator-fees'],
      viewports: ['desktop', 'mobile'],
    });
    expect(
      parseArgs(['--out', 'x', '--url', 'http://127.0.0.1:3100/about', '--pages', 'home']),
    ).toMatchObject({ url: 'http://127.0.0.1:3100', pages: ['home'] });
    expect(parseArgs(['--out', '/output', '--static', '/workspace/out'])).toMatchObject({
      static: '/workspace/out',
    });
  });

  it('runs the static server over the export for a Cloudflare site', () => {
    expect(captureCommand(60_000)).toEqual(expect.arrayContaining(['--site', '/workspace']));
    const cf = captureCommand(60_000, 'cloudflare');
    expect(cf.slice(0, 4)).toEqual([
      'node',
      contract.CAPTURE_IN_CONTAINER.script,
      '--static',
      '/workspace/out',
    ]);
    expect(cf).not.toContain('--site');
    expect(parseArgs(cf.slice(2))).toMatchObject({ static: '/workspace/out', noSandbox: true });
  });

  it('refuses bad arguments', () => {
    for (const argv of [
      ['--site', '/workspace'],
      ['--out', 'x'],
      ['--out', 'x', '--site', 'a', '--url', 'http://127.0.0.1:1'],
      ['--out', 'x', '--site', 'a', '--static', 'b'],
      ['--out', 'x', '--static', 'b', '--url', 'http://127.0.0.1:3100'],
      ['--out', 'x', '--url', 'https://example.com'],
      ['--out', 'x', '--url', 'http://10.0.0.1:3000'],
      ['--out', 'x', '--site', 'a', '--port', '80'],
      ['--out', 'x', '--site', 'a', '--pages', 'admin'],
      ['--out', 'x', '--site', 'a', '--deadline-ms', '5'],
      ['--out', 'x', '--site', 'a', '--eval', '1'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow();
    }
  });

  it('isolates the browser: loopback only, throwaway profile', () => {
    const args = browserArgs({ userDataDir: '/tmp/p', noSandbox: false });
    expect(args).toContain('--headless=new');
    expect(args).toContain('--user-data-dir=/tmp/p');
    expect(args).toContain(
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    );
    expect(args).toContain('--remote-debugging-port=0');
    expect(args).not.toContain('--no-sandbox');
    expect(browserArgs({ userDataDir: '/tmp/p', noSandbox: true })).toContain('--no-sandbox');
  });

  it('finds a local Chrome or Edge', () => {
    const has = (files: string[]) => (f: string) => files.includes(f);
    expect(findBrowser('linux', {}, has(['/usr/bin/chromium']))).toBe('/usr/bin/chromium');
    expect(findBrowser('linux', { FORGE_REVIEW_BROWSER: '/opt/c' }, has([]))).toBe('/opt/c');
    expect(
      findBrowser(
        'win32',
        { 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' },
        has(['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']),
      ),
    ).toBe('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
    expect(findBrowser('darwin', {}, has([]))).toBeNull();
  });
});

describe('static export server (Cloudflare sites)', () => {
  const files = new Set([
    'index.html',
    '404.html',
    'about.html',
    'create-pool.html',
    'docs/index.html',
    'token/[tokenId].html',
    '_next/static/chunks/main-1a.js',
  ]);
  const isFile = (rel: string) => files.has(rel);

  it('routes like Workers static assets and the FORGE site Worker', () => {
    const cases: Array<[string, { file: string; status: number } | null]> = [
      ['/', { file: 'index.html', status: 200 }],
      ['/about', { file: 'about.html', status: 200 }],
      ['/about/', { file: 'about.html', status: 200 }],
      ['/about.html', { file: 'about.html', status: 200 }],
      ['/docs', { file: 'docs/index.html', status: 200 }],
      ['/_next/static/chunks/main-1a.js', { file: '_next/static/chunks/main-1a.js', status: 200 }],
      [
        '/token/So11111111111111111111111111111111111111112',
        { file: 'token/[tokenId].html', status: 200 },
      ],
      ['/token/%5BtokenId%5D', { file: 'token/[tokenId].html', status: 200 }],
      ['/token/a/b', { file: '404.html', status: 404 }],
      ['/missing', { file: '404.html', status: 404 }],
      ['/../secret', { file: '404.html', status: 404 }],
      ['/%2e%2e/secret', { file: '404.html', status: 404 }],
      ['/.env', { file: '404.html', status: 404 }],
      ['/docs//index.html', { file: '404.html', status: 404 }],
      ['/%E0%A4%A', { file: '404.html', status: 404 }],
    ];
    for (const [pathname, expected] of cases) {
      expect(staticFileFor(pathname, isFile), pathname).toEqual(expected);
    }
    expect(staticFileFor('/missing', () => false)).toBeNull();
    expect(staticContentType('about.html')).toBe('text/html; charset=utf-8');
    expect(staticContentType('_next/static/x.js')).toBe('text/javascript; charset=utf-8');
    expect(staticContentType('blob')).toBe('application/octet-stream');
  });

  it('serves the export on loopback, GET and HEAD only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'forge-static-'));
    try {
      await mkdir(path.join(dir, 'token'), { recursive: true });
      await writeFile(path.join(dir, 'index.html'), '<p>home</p>');
      await writeFile(path.join(dir, '404.html'), '<p>missing</p>');
      await writeFile(path.join(dir, 'token', '[tokenId].html'), '<p>coin</p>');
      const site = await startStaticSite(dir, 0);
      try {
        expect(site.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        const home = await fetch(`${site.origin}/`);
        expect(home.status).toBe(200);
        expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(await home.text()).toBe('<p>home</p>');
        const coin = await fetch(`${site.origin}/token/abc`);
        expect([coin.status, await coin.text()]).toEqual([200, '<p>coin</p>']);
        const missing = await fetch(`${site.origin}/nope`);
        expect([missing.status, await missing.text()]).toEqual([404, '<p>missing</p>']);
        const post = await fetch(`${site.origin}/`, { method: 'POST' });
        expect(post.status).toBe(405);
        await post.arrayBuffer();
      } finally {
        await site.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an export without index.html', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'forge-static-'));
    try {
      await expect(startStaticSite(dir, 0)).rejects.toThrow(/no index\.html/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
