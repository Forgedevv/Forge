import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The whole Cloudflare packaging of the template, offline: the FORGE site Worker bundle, then the
 * static export of the pages (`next build`), as the builder runs it. Heavy (a full Next build,
 * about 1.5 GB of memory), so skipped unless FORGE_CLOUDFLARE_BUILD_TEST=1:
 *
 *   FORGE_CLOUDFLARE_BUILD_TEST=1 pnpm exec vitest run tests/worker/cloudflare-build.test.ts
 *
 * Writes `.forge-worker/` and `out/` in the template folder (both git-ignored) and prints the
 * summary lines of the build script.
 */

const appDir = fileURLToPath(new URL('../../', import.meta.url));
const enabled = process.env.FORGE_CLOUDFLARE_BUILD_TEST === '1';

function files(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? files(path, base)
      : [
          path
            .slice(base.length + 1)
            .split('\\')
            .join('/'),
        ];
  });
}

describe.skipIf(!enabled)('Cloudflare packaging, offline (FORGE_CLOUDFLARE_BUILD_TEST=1)', () => {
  it(
    'bundles the Worker and exports the pages statically, without API routes',
    () => {
      const started = Date.now();
      const output = execFileSync(process.execPath, ['src/forge/worker/build.mjs'], {
        cwd: appDir,
        env: {
          ...process.env,
          // Offline and quiet: nothing in the build may need the network.
          NEXT_TELEMETRY_DISABLED: '1',
          npm_config_offline: 'true',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
        maxBuffer: 64 * 1024 * 1024,
      });
      const summaries = output.split('\n').filter((line) => /^forge-(worker|pages) /.test(line));
      console.log(
        [...summaries, `total ${Math.round((Date.now() - started) / 1000)} s`].join('\n'),
      );
      expect(summaries).toHaveLength(2);
      const worker = JSON.parse((summaries[0] as string).slice('forge-worker '.length));
      const pages = JSON.parse((summaries[1] as string).slice('forge-pages '.length));
      expect(worker.bytes).toBe(statSync(join(appDir, '.forge-worker', 'worker.js')).size);
      expect(readdirSync(join(appDir, '.forge-worker'))).toEqual(['worker.js']);

      const out = join(appDir, 'out');
      const exported = files(out);
      expect(pages.files).toBe(exported.length);
      for (const page of [
        'index.html',
        'about.html',
        'create-pool.html',
        'creator-fees.html',
        '404.html',
        'token/[tokenId].html',
      ]) {
        expect(exported, page).toContain(page);
      }
      expect(exported.filter((f) => f.startsWith('api/') || f.startsWith('api.'))).toEqual([]);
      expect(exported.some((f) => f.startsWith('_next/static/'))).toBe(true);
      // Never a host config file from the build: the builder sends the headers itself.
      for (const name of ['_headers', '_redirects', '_routes.json', '_worker.js']) {
        expect(existsSync(join(out, name)), name).toBe(false);
      }
      // The coin page shell reads the mint in the browser.
      expect(readFileSync(join(out, 'token', '[tokenId].html'), 'utf8')).toContain(
        '/token/[tokenId]',
      );
    },
    15 * 60 * 1000,
  );
});
