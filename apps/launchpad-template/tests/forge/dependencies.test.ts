import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};

describe('template dependencies', () => {
  it('takes the money logic from @forge/core', () => {
    expect(pkg.dependencies['@forge/core']).toBe('workspace:*');
  });

  it('bundles the FORGE site Worker with an exact esbuild, and holds no Cloudflare tooling', () => {
    expect(pkg.devDependencies.esbuild).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.dependencies.esbuild).toBeUndefined();
    expect(pkg.scripts['build:worker']).toBe('node src/forge/worker/build.mjs worker');
    expect(pkg.scripts['build:cloudflare']).toBe('node src/forge/worker/build.mjs');
    expect(pkg.scripts.build).toBe('next build');
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of ['wrangler', '@opennextjs/cloudflare', 'miniflare']) {
      expect(all[name], name).toBeUndefined();
    }
  });

  it('holds no storage SDK (uploads go through the FORGE upload endpoint)', () => {
    expect(Object.keys(pkg.dependencies).filter((name) => name.startsWith('@aws-sdk/'))).toEqual(
      [],
    );
  });
});
