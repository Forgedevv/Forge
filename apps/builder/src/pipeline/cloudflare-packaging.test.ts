/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import {
  assertCloudflarePackagingOf,
  CLOUDFLARE_PACKAGING,
  cloudflarePackagingProblems,
  SiteUpgradeRequiredError,
  versionAtLeast,
} from './cloudflare-packaging.js';
import { PipelineError } from './errors.js';
import { templateFiles } from './test-fakes.js';

/*
 * A launchpad repository from before the move to Cloudflare (no site Worker, no build switch, no
 * packaging scripts, FORGE packages without the site CSP) is refused with a typed error before
 * anything runs, never packaged into an obscure failure (review of CF-14).
 */

const filesOf = (map = templateFiles()) =>
  [...map].map(([path, file]) => ({ path, content: file.content }));

function withPackageJson(edit: (pkg: Record<string, Record<string, string>>) => void) {
  const map = templateFiles();
  const pkg = JSON.parse(map.get('package.json')!.content.toString('utf8'));
  edit(pkg);
  map.set('package.json', { content: Buffer.from(JSON.stringify(pkg)), executable: false });
  return filesOf(map);
}

describe('Cloudflare packaging of a launchpad repository', () => {
  it('accepts a repository made from the current template', () => {
    expect(cloudflarePackagingProblems(filesOf())).toEqual([]);
    expect(() => assertCloudflarePackagingOf(filesOf())).not.toThrow();
  });

  it('refuses a repository from before the Cloudflare packaging, naming what is missing', () => {
    const map = templateFiles();
    for (const file of CLOUDFLARE_PACKAGING.files) {
      if (file.startsWith('src/forge/worker/') || file === 'src/forge/next-config.ts') {
        map.delete(file);
      }
    }
    const old = withPackageJsonOf(map, (pkg) => {
      pkg.scripts = { build: 'next build' };
      delete pkg.devDependencies;
      pkg.dependencies!['@forge/core'] = 'npm:@forgedevv/core@0.3.1';
      pkg.dependencies!['@forge/shared'] = 'npm:@forgedevv/shared@0.3.1';
    });
    let caught: unknown;
    try {
      assertCloudflarePackagingOf(old);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SiteUpgradeRequiredError);
    expect(caught).toBeInstanceOf(PipelineError);
    const err = caught as SiteUpgradeRequiredError;
    expect(err.missing).toEqual([
      'src/forge/next-config.ts',
      'src/forge/worker/adapter.ts',
      'src/forge/worker/build.mjs',
      'src/forge/worker/index.ts',
      'src/forge/worker/site-worker.ts',
      'package.json scripts.build:cloudflare',
      'package.json scripts.build:worker',
      'package.json devDependencies.esbuild',
      '@forge/core 0.4.0 or later',
      '@forge/shared 0.4.0 or later',
    ]);
    expect(err.message).toMatch(/predates the Cloudflare packaging/);
    expect(err.message).toMatch(/docs\/OPERATIONS\.md/);
    expect(err.message).toMatch(/\(\+6 more\)$/);
  });

  it('refuses each missing piece on its own', () => {
    expect(
      cloudflarePackagingProblems(
        withPackageJson((p) => (p.scripts!['build:worker'] = 'node evil.mjs')),
      ),
    ).toEqual(['package.json scripts.build:worker']);
    expect(
      cloudflarePackagingProblems(withPackageJson((p) => (p.devDependencies!.esbuild = '^0.28.2'))),
    ).toEqual(['package.json devDependencies.esbuild']);
    for (const spec of [
      'npm:@forgedevv/shared@0.3.1',
      '0.4.0',
      'npm:@forgedevv/shared@0.4.0-rc.1',
      'workspace:*',
    ]) {
      expect(
        cloudflarePackagingProblems(
          withPackageJson((p) => (p.dependencies!['@forge/shared'] = spec)),
        ),
        spec,
      ).toEqual(['@forge/shared 0.4.0 or later']);
    }
    expect(
      cloudflarePackagingProblems(
        withPackageJson((p) => (p.dependencies!['@forge/shared'] = 'npm:@forgedevv/shared@0.10.1')),
      ),
    ).toEqual([]);
    const noPackage = filesOf().filter((f) => f.path !== 'package.json');
    expect(cloudflarePackagingProblems(noPackage)).toEqual(['package.json']);
    const broken = filesOf().map((f) =>
      f.path === 'package.json' ? { ...f, content: Buffer.from('{ not json') } : f,
    );
    expect(cloudflarePackagingProblems(broken)).toEqual(['package.json']);
  });

  it('orders versions like semver', () => {
    expect(versionAtLeast('0.4.0', '0.4.0')).toBe(true);
    expect(versionAtLeast('0.4.1', '0.4.0')).toBe(true);
    expect(versionAtLeast('0.10.0', '0.4.0')).toBe(true);
    expect(versionAtLeast('1.0.0', '0.4.0')).toBe(true);
    expect(versionAtLeast('0.3.9', '0.4.0')).toBe(false);
    expect(versionAtLeast('0.4.0-rc.1', '0.4.0')).toBe(false);
    expect(versionAtLeast('', '0.4.0')).toBe(false);
    expect(versionAtLeast('^0.4.0', '0.4.0')).toBe(false);
  });

  it('is the list prepare-template-repo checks the template against', async () => {
    const script = new URL(
      '../../../launchpad-template/scripts/prepare-template-repo.mjs',
      import.meta.url,
    );
    const template = (await import(script.href)) as {
      CLOUDFLARE_PACKAGING: {
        files: readonly string[];
        scripts: Record<string, string>;
        devDependency: string;
        minPackageVersions: Record<string, string>;
      };
    };
    expect([...template.CLOUDFLARE_PACKAGING.files].sort()).toEqual(
      [...CLOUDFLARE_PACKAGING.files].sort(),
    );
    expect(template.CLOUDFLARE_PACKAGING.scripts).toEqual(CLOUDFLARE_PACKAGING.scripts);
    expect(template.CLOUDFLARE_PACKAGING.devDependency).toBe(CLOUDFLARE_PACKAGING.devDependency);
    expect(template.CLOUDFLARE_PACKAGING.minPackageVersions).toEqual(
      CLOUDFLARE_PACKAGING.minPackageVersions,
    );
  });
});

function withPackageJsonOf(
  map: ReturnType<typeof templateFiles>,
  edit: (pkg: Record<string, Record<string, string>>) => void,
) {
  const pkg = JSON.parse(map.get('package.json')!.content.toString('utf8'));
  edit(pkg);
  map.set('package.json', { content: Buffer.from(JSON.stringify(pkg)), executable: false });
  return filesOf(map);
}
