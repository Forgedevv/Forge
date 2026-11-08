import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/image', () => ({ default: () => null }));

import { getBaseUrl } from '@/forge/token-icon';

/**
 * The site reads nothing that only one host provides: no Vercel system variable (the former
 * `NEXT_PUBLIC_VERCEL_BRANCH_URL` of the token icons), no `*.vercel.app` URL. The host is only
 * told apart where it must be, from the runtime itself (`src/forge/site-runtime.ts`).
 */

const root = fileURLToPath(new URL('../../', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs)$/.test(name) ? [path] : [];
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('token icon base URL', () => {
  it('is jup.ag on the server, the page origin in the browser, localhost in development', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_VERCEL_BRANCH_URL', 'branch-moon.vercel.app');
    expect(getBaseUrl()).toBe('https://jup.ag');
    vi.stubGlobal('window', { location: { origin: 'https://lp-moon.forgesites.workers.dev' } });
    expect(getBaseUrl()).toBe('https://lp-moon.forgesites.workers.dev');
    vi.stubEnv('NODE_ENV', 'development');
    expect(getBaseUrl()).toBe('http://localhost:3000');
  });
});

describe('no host-specific variable', () => {
  it('reads no Vercel system variable and names no vercel.app host', () => {
    const files = [...sourceFiles(join(root, 'src')), join(root, 'next.config.ts')];
    const offenders = files
      .filter((file) => /\bVERCEL_[A-Z_]+|vercel\.app/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file).split('\\').join('/'));
    expect(offenders).toEqual([]);
  });
});
