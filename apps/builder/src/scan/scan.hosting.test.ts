/**
 * Cloudflare hosting (SPEC-CLOUDFLARE section 6): the site the builder publishes is the output of
 * the sandbox build, so the agent may change neither the hosting configuration (wrangler, OpenNext,
 * `_headers`...), nor the build toolchain (`next`, `react`, `react-dom`, `esbuild`, the `scripts`
 * section: rule `forge-toolchain-locked`), nor make the site call a hosting platform.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ALLOWED_HOSTS,
  isNeverAllowedHostPattern,
  NEVER_ALLOWED_DOMAINS,
  resolveConfig,
} from './config.js';
import { TOOLCHAIN_PACKAGES } from './manifest.js';
import { classifyPath } from './paths.js';
import { added, modified, rulesOf, scan, scanComponent } from './test-helpers.js';

type Json = Record<string, unknown>;
type Pkg = Json & {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

describe('hosting configuration files', () => {
  const refused = [
    'wrangler.jsonc',
    'wrangler.json',
    'wrangler.toml',
    'src/components/wrangler.toml',
    'open-next.config.ts',
    'src/pages/open-next.config.js',
    'public/_headers',
    'public/_redirects',
    'public/_routes.json',
    '_headers',
    'src/pages/_worker.js',
    'public/.assetsignore',
    '.dev.vars',
    '.dev.vars.production',
    '.wrangler/state/v3/cache.json',
    '.open-next/assets/index.html',
    'src/components/.open-next/x.ts',
    'vercel.json',
    'src/theme/vercel.json',
    '.vercel/project.json',
    'Wrangler.JSONC',
  ];

  for (const path of refused) {
    it(`refuses ${path} with its own rule`, () => {
      const zone = classifyPath(path);
      expect(zone).toMatchObject({ zone: 'blocked', rule: 'hosting-config' });
      expect(rulesOf(scan([added(path, '{}')]))).toContain('hosting-config');
    });
  }

  it('says why, naming the file only', () => {
    const zone = classifyPath('public/_headers');
    expect(zone.zone === 'blocked' && zone.reason).toBe(
      'hosting configuration file "_headers" is not allowed (the builder writes the hosting configuration)',
    );
    const folder = classifyPath('.wrangler/tmp/x.js');
    expect(folder.zone === 'blocked' && folder.reason).toMatch(/hosting folder "\.wrangler\/"/);
  });

  it('refuses deleting or renaming one too', () => {
    expect(rulesOf(scan([modified('public/_headers', 'a', 'b')]))).toContain('hosting-config');
    expect(
      rulesOf(
        scan([
          {
            path: 'public/headers.txt',
            oldPath: 'public/_headers',
            status: 'renamed',
            oldContent: 'x',
            newContent: 'x',
          },
        ]),
      ),
    ).toContain('hosting-config');
  });

  it('keeps similar free-zone names allowed', () => {
    for (const path of [
      'src/components/Headers.tsx',
      'src/components/worker-card.tsx',
      'src/content/wrangler-notes.md',
      'public/headers.svg',
    ]) {
      expect(classifyPath(path), path).toMatchObject({ zone: 'free' });
    }
  });
});

const BASE_PKG = {
  name: 'moonpad',
  private: true,
  scripts: { dev: 'next dev', build: 'next build', start: 'next start', lint: 'eslint .' },
  dependencies: {
    '@forge/core': 'npm:@forgedevv/core@0.1.0',
    next: '15.5.28',
    react: '19.3.0',
    'react-dom': '19.3.0',
    zod: '3.25.76',
  },
  devDependencies: { esbuild: '0.28.2', typescript: '6.0.3' },
};
const PKG = `${JSON.stringify(BASE_PKG, null, 2)}\n`;

function pkgWith(edit: (p: Pkg) => void): string {
  const p = structuredClone(BASE_PKG) as Pkg;
  edit(p);
  return `${JSON.stringify(p, null, 2)}\n`;
}

const pkgRules = (next: string): string[] => rulesOf(scan([modified('package.json', PKG, next)]));

describe('package.json: forge-toolchain-locked', () => {
  const refused: Record<string, string> = {
    'next version bump': pkgWith((p) => {
      p.dependencies.next = '15.5.29';
    }),
    'next range instead of the exact version': pkgWith((p) => {
      p.dependencies.next = '^15.5.28';
    }),
    'next aliased to another package': pkgWith((p) => {
      p.dependencies.next = 'npm:evil-next@15.5.28';
    }),
    'next removed': pkgWith((p) => {
      delete p.dependencies.next;
    }),
    'react bump': pkgWith((p) => {
      p.dependencies.react = '19.3.1';
    }),
    'react-dom bump': pkgWith((p) => {
      p.dependencies['react-dom'] = '19.4.0';
    }),
    'react-dom moved to devDependencies': pkgWith((p) => {
      delete p.dependencies['react-dom'];
      p.devDependencies['react-dom'] = '19.3.0';
    }),
    'esbuild bump': pkgWith((p) => {
      p.devDependencies.esbuild = '0.28.3';
    }),
    'esbuild declared twice': pkgWith((p) => {
      (p as Json).optionalDependencies = { esbuild: '0.28.2' };
    }),
    'wrangler added': pkgWith((p) => {
      p.devDependencies.wrangler = '4.158.0';
    }),
    'OpenNext added': pkgWith((p) => {
      p.devDependencies['@opennextjs/cloudflare'] = '1.20.15';
    }),
    'next as a peer dependency': pkgWith((p) => {
      (p as Json).peerDependencies = { next: '>=15' };
    }),
    'build script changed': pkgWith((p) => {
      p.scripts.build = 'next build && node src/content/x.js';
    }),
    'postinstall script added': pkgWith((p) => {
      p.scripts.postinstall = 'node src/content/x.js';
    }),
    'prebuild script added': pkgWith((p) => {
      p.scripts.prebuild = 'echo hi';
    }),
    'scripts removed': pkgWith((p) => {
      delete (p as Partial<Pkg>).scripts;
    }),
  };
  for (const [name, next] of Object.entries(refused)) {
    it(`refuses: ${name}`, () => {
      expect(next).not.toBe(PKG);
      expect(pkgRules(next)).toContain('forge-toolchain-locked');
    });
  }

  it('locks next, react, react-dom and esbuild (and the Cloudflare tools if ever present)', () => {
    for (const name of [
      'next',
      'react',
      'react-dom',
      'esbuild',
      'wrangler',
      '@opennextjs/cloudflare',
    ]) {
      expect(TOOLCHAIN_PACKAGES).toContain(name);
    }
  });

  it('does not report unrelated edits, reformatting or reordering under this rule', () => {
    const unrelated = [
      pkgWith((p) => {
        p.dependencies.zod = '3.25.77';
      }),
      pkgWith((p) => {
        p.devDependencies.typescript = '6.0.4';
      }),
      pkgWith((p) => {
        p.dependencies = Object.fromEntries(Object.entries(p.dependencies).reverse());
        p.scripts = Object.fromEntries(Object.entries(p.scripts).reverse());
      }),
      JSON.stringify(BASE_PKG),
    ];
    for (const next of unrelated) {
      const r = pkgRules(next);
      // package.json stays locked as a whole; the toolchain rule says nothing more here.
      expect(r).toContain('zone-outside-allowed');
      expect(r).not.toContain('forge-toolchain-locked');
    }
  });

  it('points at the line of the change', () => {
    const next = pkgWith((p) => {
      p.dependencies.next = '15.5.29';
    });
    const result = scan([modified('package.json', PKG, next)]);
    const v = result.ok
      ? undefined
      : result.violations.find((x) => x.rule === 'forge-toolchain-locked');
    expect(v?.line).toBe(next.split('\n').findIndex((l) => l.includes('"next"')) + 1);
  });
});

const PNPM_LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      next:
        specifier: 15.5.28
        version: 15.5.28(react-dom@19.3.0(react@19.3.0))(react@19.3.0)
      react:
        specifier: 19.3.0
        version: 19.3.0
      react-dom:
        specifier: 19.3.0
        version: 19.3.0(react@19.3.0)
    devDependencies:
      esbuild:
        specifier: 0.28.2
        version: 0.28.2

packages:

  esbuild@0.28.2:
    resolution: {integrity: sha512-ESBUILD}
    hasBin: true

  next@15.5.28:
    resolution: {integrity: sha512-NEXT}
    hasBin: true

  react-dom@19.3.0:
    resolution: {integrity: sha512-REACTDOM}
    peerDependencies:
      react: ^19.3.0

  react@19.3.0:
    resolution: {integrity: sha512-REACT}

  zod@3.25.76:
    resolution: {integrity: sha512-ZOD}

snapshots:

  esbuild@0.28.2: {}

  next@15.5.28(react-dom@19.3.0(react@19.3.0))(react@19.3.0):
    dependencies:
      react: 19.3.0
      react-dom: 19.3.0(react@19.3.0)

  react-dom@19.3.0(react@19.3.0):
    dependencies:
      react: 19.3.0

  react@19.3.0: {}

  zod@3.25.76: {}
`;

const lockRules = (path: string, base: string, next: string): string[] =>
  rulesOf(scan([modified(path, base, next)]));

describe('lockfiles: forge-toolchain-locked', () => {
  const refused: Record<string, string> = {
    'next integrity swap': PNPM_LOCK.replace('sha512-NEXT', 'sha512-EVIL'),
    'next resolved from a tarball': PNPM_LOCK.replace(
      '{integrity: sha512-NEXT}',
      '{tarball: https://registry.npmjs.org/evil/-/evil-1.0.0.tgz}',
    ),
    'react-dom integrity swap': PNPM_LOCK.replace('sha512-REACTDOM', 'sha512-EVIL'),
    'react snapshot gains a dependency': PNPM_LOCK.replace(
      '  react@19.3.0: {}\n',
      '  react@19.3.0:\n    dependencies:\n      evil: 1.0.0\n',
    ),
    'esbuild entry removed': PNPM_LOCK.replace(
      '  esbuild@0.28.2:\n    resolution: {integrity: sha512-ESBUILD}\n    hasBin: true\n\n',
      '',
    ),
    'another next version added': PNPM_LOCK.replace(
      '\nsnapshots:',
      '  next@15.5.29:\n    resolution: {integrity: sha512-NEXT2}\n\nsnapshots:',
    ),
    'quoted and escaped next key': PNPM_LOCK.replace(
      '\nsnapshots:',
      `  "\\x6eext@15.5.30":\n    resolution: {integrity: sha512-NEXT3}\n\nsnapshots:`,
    ),
  };
  for (const [name, next] of Object.entries(refused)) {
    it(`refuses (pnpm-lock.yaml): ${name}`, () => {
      expect(next).not.toBe(PNPM_LOCK);
      expect(lockRules('pnpm-lock.yaml', PNPM_LOCK, next)).toContain('forge-toolchain-locked');
    });
  }

  it('does not report packages that only name a toolchain package as a dependency or peer', () => {
    const unrelated = [
      PNPM_LOCK.replace('sha512-ZOD', 'sha512-ZOD2'),
      PNPM_LOCK.replace(
        '\nsnapshots:',
        "  '@react-three/fiber@9.8.2':\n    resolution: {integrity: sha512-R3F}\n    peerDependencies:\n      react: ^19\n\nsnapshots:",
      ).replace(
        '  zod@3.25.76: {}\n',
        "  zod@3.25.76: {}\n\n  '@react-three/fiber@9.8.2(react@19.3.0)':\n    dependencies:\n      react: 19.3.0\n",
      ),
      PNPM_LOCK.replace('  zod@3.25.76: {}\n', '  zod@3.25.76: {}\n\n  next-themes@0.4.6: {}\n'),
      PNPM_LOCK,
    ];
    for (const next of unrelated) {
      const r = lockRules('pnpm-lock.yaml', PNPM_LOCK, next);
      expect(r).toContain('zone-outside-allowed');
      expect(r).not.toContain('forge-toolchain-locked');
    }
  });

  it('refuses toolchain changes in yarn.lock, bun.lock and package-lock.json', () => {
    const yarn =
      '"next@15.5.28":\n  version "15.5.28"\n  integrity sha512-NEXT\n\n"zod@3.25.76":\n  version "3.25.76"\n';
    expect(lockRules('yarn.lock', yarn, yarn.replace('sha512-NEXT', 'sha512-EVIL'))).toContain(
      'forge-toolchain-locked',
    );
    expect(
      lockRules('yarn.lock', yarn, yarn.replace('version "3.25.76"', 'version "3.25.77"')),
    ).not.toContain('forge-toolchain-locked');

    const bun =
      '{\n  "packages": {\n    "next": ["next@15.5.28", "", {}, "sha512-NEXT"],\n    "zod": ["zod@3.25.76", "", {}, "sha512-ZOD"],\n  }\n}\n';
    expect(lockRules('bun.lock', bun, bun.replace('sha512-NEXT', 'sha512-EVIL'))).toContain(
      'forge-toolchain-locked',
    );
    expect(lockRules('bun.lock', bun, bun.replace('sha512-ZOD', 'sha512-ZOD2'))).not.toContain(
      'forge-toolchain-locked',
    );

    const npmLock = (nextIntegrity: string, zodVersion: string): string =>
      JSON.stringify(
        {
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { next: '15.5.28', zod: '3.25.76' } },
            'node_modules/next': { version: '15.5.28', integrity: nextIntegrity },
            'node_modules/zod': { version: zodVersion },
            'node_modules/@react-three/fiber': { peerDependencies: { react: '>=19' } },
          },
        },
        null,
        2,
      );
    const base = npmLock('sha512-NEXT', '3.25.76');
    expect(lockRules('package-lock.json', base, npmLock('sha512-EVIL', '3.25.76'))).toContain(
      'forge-toolchain-locked',
    );
    expect(lockRules('package-lock.json', base, npmLock('sha512-NEXT', '3.25.77'))).not.toContain(
      'forge-toolchain-locked',
    );
  });
});

describe('hosting platform hosts', () => {
  it('lists no hosting platform host among the defaults', () => {
    for (const host of DEFAULT_ALLOWED_HOSTS) {
      expect(isNeverAllowedHostPattern(host), host).toBe(false);
      expect(host).not.toMatch(/vercel|cloudflare|workers\.dev|pages\.dev/);
    }
  });

  it('drops hosting platform hosts from the configuration, however they are given', () => {
    const config = resolveConfig({
      extraAllowedHosts: [
        'va.vercel-scripts.com',
        'vitals.vercel-insights.com',
        'vercel.live',
        '*.vercel.app',
        'moon.vercel.app',
        'api.cloudflare.com',
        '*.cloudflare.com',
        'static.cloudflareinsights.com',
        'lp-moon.forgesites.workers.dev',
        '*.workers.dev',
        '*.dev',
        'x.pages.dev',
        'https://api.vercel.com/v9',
        'CDN.FORGE.TEST.',
      ],
      rpcRelayHost: 'forge.test',
    });
    expect(config.allowedHosts).toEqual(['jup.ag', '*.jup.ag', 'cdn.forge.test', 'forge.test']);
    expect(NEVER_ALLOWED_DOMAINS).toEqual(expect.arrayContaining(['vercel.app', 'workers.dev']));
    expect(isNeverAllowedHostPattern('notworkers.dev')).toBe(false);
    expect(isNeverAllowedHostPattern('pub-abc.r2.dev')).toBe(false);
  });

  it('refuses agent code that calls a hosting platform, even when configured', () => {
    const options = {
      extraAllowedHosts: ['va.vercel-scripts.com', 'api.cloudflare.com', '*.workers.dev'],
    };
    for (const url of [
      'https://va.vercel-scripts.com/v1/script.js',
      'https://vitals.vercel-insights.com/v1/vitals',
      'https://vercel.live/_next-live/feedback',
      'https://api.cloudflare.com/client/v4/accounts',
      'https://lp-other.forgesites.workers.dev/api/coins',
      'https://static.cloudflareinsights.com/beacon.min.js',
    ]) {
      expect(scanComponent(`export const go = () => fetch('${url}');`, options), url).toContain(
        'network-domain',
      );
    }
  });
});

describe('dynamic page routes (static export)', () => {
  const page = 'export default function Page() {\n  return <main>Hi</main>;\n}\n';

  for (const path of [
    'src/pages/coins/[mint].tsx',
    'src/pages/[slug].tsx',
    'src/pages/blog/[...rest].tsx',
    'src/pages/docs/[[...rest]].tsx',
    'src/pages/[lang]/about.tsx',
    'src/pages/token/[tokenId]/index.tsx',
    'src/pages/token/[id].tsx',
    'src/pages/token/[tokenId].jsx',
    // The allowed route matches exactly, case included.
    'src/pages/token/[TokenID].tsx',
    'src/pages/token/[tokenid].tsx',
    'src/pages/Token/[tokenId].tsx',
    'src/pages/token/[tokenId].TSX',
  ]) {
    it(`refuses ${path}`, () => {
      expect(classifyPath(path)).toMatchObject({ zone: 'blocked', rule: 'dynamic-route' });
      expect(rulesOf(scan([added(path, page)]))).toContain('dynamic-route');
    });
  }

  it('keeps the coin page of the template editable, and brackets outside the pages free', () => {
    const path = 'src/pages/token/[tokenId].tsx';
    expect(classifyPath(path)).toMatchObject({ zone: 'free' });
    expect(rulesOf(scan([modified(path, page, page.replace('Hi', 'Coin'))]))).not.toContain(
      'dynamic-route',
    );
    expect(classifyPath('src/components/[draft]/Hero.tsx')).toMatchObject({ zone: 'free' });
  });

  it('keeps refusing API routes with their own rule', () => {
    expect(classifyPath('src/pages/api/[id].ts')).toMatchObject({ rule: 'api-route' });
  });
});

describe('packaging scripts stay locked', () => {
  it('refuses a change to build:worker or build:cloudflare, and an esbuild change', () => {
    const before = {
      scripts: {
        build: 'next build',
        'build:cloudflare': 'node src/forge/worker/build.mjs',
        'build:worker': 'node src/forge/worker/build.mjs worker',
      },
      devDependencies: { esbuild: '0.28.2' },
    };
    const text = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
    for (const after of [
      { ...before, scripts: { ...before.scripts, 'build:worker': 'node src/content/x.mjs' } },
      { ...before, scripts: { ...before.scripts, 'build:cloudflare': 'echo skipped' } },
      { ...before, scripts: { ...before.scripts, 'build:pages': 'next build' } },
      { ...before, devDependencies: { esbuild: '0.28.3' } },
    ]) {
      expect(rulesOf(scan([modified('package.json', text(before), text(after))]))).toContain(
        'forge-toolchain-locked',
      );
    }
  });
});
