#!/usr/bin/env node
/**
 * Prepares the content of the standalone template repository from `apps/launchpad-template`.
 *
 * It only reads this folder and writes into an output folder. It runs read-only git commands only
 * (`ls-files`, `cat-file`), never pushes, never tags and never publishes: pushing the output to the
 * template repository is a separate, manual step.
 *
 * What it copies: only the files tracked by git in this folder (`git ls-files`), never untracked or
 * ignored files, minus a denylist that always applies (even to a file tracked by mistake): local
 * `.npmrc`, assistant notes, `.env*` other than `.env.example`, keys, keypairs and `.state/`. File
 * contents are read from the git index (`git cat-file`), never from the working tree, so the bytes
 * that are scanned are the bytes that are written, and an unstaged local edit never leaks. The
 * whole output is then scanned for secret shapes (registry tokens, private keys, keypair arrays,
 * base58 secret keys, JWTs, provider URLs carrying a key, GitHub and API tokens, storage keys);
 * one match and nothing is written.
 *
 * What the output differs in:
 * - every `workspace:*` dependency becomes an npm alias of its public package, pinned to the exact
 *   version given with `--pin name=x.y.z`: `"@forge/core": "npm:@forgedevv/core@x.y.z"` (decision
 *   D26), so the site keeps importing `@forge/core` and installs from the public npm registry. The
 *   pin of `@forge/core` and `@forge/shared` must be the version of `packages/core/package.json` /
 *   `packages/shared/package.json`: the template builds against the core it was tested with;
 * - `tsconfig.json` no longer extends the monorepo base (its options are inlined);
 * - tests, test tooling, the monorepo lint config, mocks, caches and this `scripts/` folder are left out;
 * - `typescript` is added (the monorepo root provides it, a standalone repository does not);
 * - the monorepo root's `pnpm.overrides` are copied (a standalone repository is its own root, so the
 *   site installs the same patched transitive versions the template was tested with);
 * - `vercel.json` disables Git deployments, so a push to the template repository never deploys it
 *   (kept while sites are still built on Vercel, removed with the Vercel host in CF-15);
 * - no `.npmrc` at all: no registry setting, no scope line and no token reach the template
 *   repository (a tracked `.npmrc` is always left out).
 *
 * What the output must hold for FORGE to package a site for Cloudflare Workers (design B): the
 * FORGE site Worker and its build script (`src/forge/worker/`), the build target switch
 * (`src/forge/next-config.ts`), the `build:worker` / `build:cloudflare` scripts and the exact
 * `esbuild` dev dependency (`CLOUDFLARE_PACKAGING`); the run fails without them. It never holds
 * Cloudflare tooling state or local secrets (`.wrangler/`, `.dev.vars*`, a wrangler config): the
 * Worker's metadata and bindings are always built by the FORGE builder, never read from the
 * repository.
 *
 * Usage:
 *   node scripts/prepare-template-repo.mjs --out <dir> --pin @forge/core=0.4.0 --pin @forge/shared=0.4.0
 *     [--typescript 6.0.3] [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Content of `vercel.json`: no deployment is triggered by Git pushes to the template repository. */
export const VERCEL_JSON = { git: { deploymentEnabled: false } };

/** Folder and file names that never reach the template repository, at any depth. */
const EXCLUDED_NAMES = new Set([
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'coverage',
  '.vercel',
  '.state',
  '.DS_Store',
]);
/** Paths (relative to the app, `/` separated) that never reach the template repository. */
const EXCLUDED_PATHS = new Set([
  'tests',
  'scripts',
  'vitest.config.mjs',
  'eslint.config.mjs',
  '.prettierignore',
  // Mocks and fixtures used by the tests only (nothing in the site imports them).
  'src/forge/trade/core-adapter.mock.ts',
  'src/forge/claims/mock-core.ts',
  'src/forge/create/test-fixtures.ts',
  // Showcases of the visual library and its sections, and the example sites, for FORGE only:
  // client sites have no /library, /sections or /examples page.
  'src/pages/library.tsx',
  'src/pages/sections.tsx',
  'src/pages/examples.tsx',
  // Build output of the Cloudflare packaging (static export, Worker bundle).
  'out',
  '.forge-worker',
]);
const EXCLUDED_PATTERNS = [/\.tsbuildinfo$/, /\.(test|spec)\.[cm]?[jt]sx?$/];
const KEPT_ENV_FILE = '.env.example';

/**
 * Denylist that always applies, at any depth, even to a file tracked by git by mistake. The output
 * never holds an `.npmrc`.
 */
const DENIED_DIRECTORIES = new Set(['.claude', '.state', '.wrangler']);
const DENIED_FILE_PATTERNS = [
  /^\.npmrc$/i,
  /^CLAUDE.*\.md$/i,
  /^AGENTS\.md$/i,
  /^\.env(\..*)?$/i,
  // Cloudflare: wrangler's local secrets and config (the builder builds the Worker metadata).
  /^\.dev\.vars(\..*)?$/i,
  /^wrangler\.(toml|json|jsonc)$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_/i,
  /keypair.*\.json$/i,
];

/**
 * Secret shapes searched in every output file. A match fails the run; the message names the file
 * and the kind of secret, never the value.
 */
export const SECRET_PATTERNS = [
  { name: 'npm auth token', pattern: /_auth(Token)?\s*=|\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'PEM block', pattern: /-----BEGIN/ },
  { name: 'secret key byte array', pattern: /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*,?\s*\]/ },
  {
    name: 'GitHub token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/,
  },
  { name: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{10,}/ },
  { name: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    // R2 access key ids are 32 lowercase hex characters and secrets 64: both mix letters and digits.
    name: 'R2 key',
    pattern:
      /(?<![A-Za-z0-9])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])(?:[0-9a-f]{64}|[0-9a-f]{32})(?![A-Za-z0-9])/,
  },
  {
    // A 64-byte ed25519 secret key in base58 is 87 or 88 characters (addresses are 32 to 44).
    name: 'base58 secret key',
    pattern: /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{87,88}(?![1-9A-HJ-NP-Za-km-z])/,
  },
  {
    name: 'JWT',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
  {
    name: 'provider URL with a key',
    pattern:
      /[?&](?:api[-_]?key|access[-_]?token|token|key)=[A-Za-z0-9_-]{8,}|[?&][\w-]+=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  },
  {
    name: 'storage secret assignment',
    pattern:
      /(?:aws|r2|s3)[\w-]*(?:secret|access[_-]?key)[\w-]*["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{20,}/i,
  },
];

/**
 * What FORGE needs in a client repository to package the site for Cloudflare Workers (design B):
 * these files, these `package.json` scripts and an exact `esbuild` dev dependency.
 */
export const CLOUDFLARE_PACKAGING = Object.freeze({
  files: Object.freeze([
    'next.config.ts',
    'src/forge/ip-bucket.ts',
    'src/forge/next-config.ts',
    'src/forge/site-runtime.ts',
    'src/forge/worker/adapter.ts',
    'src/forge/worker/build.mjs',
    'src/forge/worker/index.ts',
    'src/forge/worker/site-worker.ts',
    'src/pages/api/coins.ts',
    'src/pages/api/upload.ts',
  ]),
  scripts: Object.freeze({
    'build:cloudflare': 'node src/forge/worker/build.mjs',
    'build:worker': 'node src/forge/worker/build.mjs worker',
  }),
  devDependency: 'esbuild',
  /**
   * Lowest published version of each FORGE package the site Worker and the build switch work
   * with: `@forgedevv/shared` 0.4.0 is the first release holding `site-csp.ts`
   * (`buildSiteCsp`, `siteSecurityHeaders`, `PREVIEW_ROBOTS_HEADER`) and `site-limits.ts` (the
   * site Worker's `SITE_RATE_LIMITS`), which the template imports; `@forgedevv/core` is released
   * with it (same version, and it depends on that exact shared release).
   */
  minPackageVersions: Object.freeze({
    '@forge/core': '0.4.0',
    '@forge/shared': '0.4.0',
  }),
});

/**
 * Compares two exact versions (`x.y.z`, optionally `-prerelease`): negative when `a` is lower. A
 * prerelease is lower than its release (`0.4.0-rc.1` < `0.4.0`); two prereleases of the same
 * release compare as text.
 */
export function compareExactVersions(a, b) {
  const parse = (v) => {
    const match = String(v).match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
    if (!match) throw new PrepareError(`Not an exact version: ${v}.`);
    return { parts: match.slice(1, 4).map(Number), pre: match[4] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (x.parts[i] !== y.parts[i]) return x.parts[i] - y.parts[i];
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/**
 * The version a dependency spec of a FORGE package pins (`npm:<public name>@<exact>`), or null
 * when the spec is anything else.
 */
function pinnedVersionOf(name, spec) {
  const prefix = `npm:${NPM_PACKAGES[name]}@`;
  if (typeof spec !== 'string' || !spec.startsWith(prefix)) return null;
  const version = spec.slice(prefix.length);
  return EXACT_VERSION.test(version) ? version : null;
}

/** Throws unless the output can be packaged for Cloudflare (`CLOUDFLARE_PACKAGING`). */
export function assertCloudflarePackaging(files, pkg) {
  const present = new Set(files);
  const missing = CLOUDFLARE_PACKAGING.files.filter((file) => !present.has(file));
  if (missing.length > 0) {
    throw new PrepareError(
      `The Cloudflare packaging files are missing: ${missing.join(', ')}. Nothing was written.`,
    );
  }
  for (const [name, command] of Object.entries(CLOUDFLARE_PACKAGING.scripts)) {
    if (pkg.scripts?.[name] !== command) {
      throw new PrepareError(`package.json must have the script ${name}: "${command}".`);
    }
  }
  const esbuild = pkg.devDependencies?.[CLOUDFLARE_PACKAGING.devDependency];
  if (typeof esbuild !== 'string' || !EXACT_VERSION.test(esbuild)) {
    throw new PrepareError(
      `package.json must pin ${CLOUDFLARE_PACKAGING.devDependency} to an exact version in devDependencies.`,
    );
  }
  // The published package must hold what the site imports: a pin of an older release would
  // install a @forgedevv/shared without site-csp.ts, and every client build would fail.
  for (const [name, minimum] of Object.entries(CLOUDFLARE_PACKAGING.minPackageVersions)) {
    const version = pinnedVersionOf(name, pkg.dependencies?.[name]);
    if (version === null) {
      throw new PrepareError(
        `package.json must depend on ${name} as npm:${NPM_PACKAGES[name]}@<exact version>.`,
      );
    }
    if (compareExactVersions(version, minimum) < 0) {
      throw new PrepareError(
        `${name} is pinned to ${version}: the Cloudflare packaging needs ${NPM_PACKAGES[name]} ${minimum} or later (publish it first, then pin it).`,
      );
    }
  }
}

/** Dev dependencies that only the monorepo tests use. */
const TEST_DEV_DEPENDENCIES = [
  '@testing-library/dom',
  '@testing-library/jest-dom',
  '@testing-library/react',
  'jsdom',
];
/** Scripts that need the monorepo tooling (vitest, root lint config). */
const REMOVED_SCRIPTS = ['test', 'lint'];

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export class PrepareError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrepareError';
  }
}

/**
 * Workspace packages and their public npm names (decision D26): the template repository installs
 * them from registry.npmjs.org through an exact npm alias, never from a private registry.
 */
export const NPM_PACKAGES = Object.freeze({
  '@forge/core': '@forgedevv/core',
  '@forge/shared': '@forgedevv/shared',
});

/** Folders of the FORGE packages in the monorepo (`packages/<folder>/package.json`). */
const WORKSPACE_PACKAGE_DIRS = Object.freeze({
  '@forge/core': 'core',
  '@forge/shared': 'shared',
});

/**
 * Versions of the FORGE packages in the monorepo `sourceDir` belongs to (`packages/core` and
 * `packages/shared`), the ones the template is built and tested against. A package whose
 * `package.json` is missing or names another package is left out.
 */
export function readWorkspaceVersions(sourceDir) {
  const versions = {};
  for (const [name, folder] of Object.entries(WORKSPACE_PACKAGE_DIRS)) {
    const path = resolve(sourceDir, '..', '..', 'packages', folder, 'package.json');
    if (!existsSync(path)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new PrepareError(`packages/${folder}/package.json is not valid JSON.`);
    }
    if (pkg?.name === name && typeof pkg.version === 'string') versions[name] = pkg.version;
  }
  return versions;
}

/**
 * Throws unless the pin of each FORGE package is its workspace version: the template must build
 * against the core it was tested with, never an older or newer one.
 */
export function assertPinsMatchWorkspace(pins, workspaceVersions) {
  for (const name of Object.keys(NPM_PACKAGES)) {
    if (!Object.hasOwn(pins, name)) continue;
    const expected = workspaceVersions[name];
    if (expected === undefined) {
      throw new PrepareError(
        `The workspace version of ${name} could not be read (packages/${WORKSPACE_PACKAGE_DIRS[name]}/package.json): --pin ${name} cannot be checked.`,
      );
    }
    if (pins[name] !== expected) {
      throw new PrepareError(
        `--pin ${name}=${pins[name]} differs from the workspace version ${expected}: the template must build against the ${name} it was tested with.`,
      );
    }
  }
}

/** Dependency spec of a workspace package in the template repository: `npm:<name>@<exact>`. */
export function npmAlias(name, version) {
  const target = NPM_PACKAGES[name];
  if (!target) throw new PrepareError(`${name} is not published on npm: it cannot be pinned.`);
  if (typeof version !== 'string' || !EXACT_VERSION.test(version)) {
    throw new PrepareError(`The version of ${name} must be exact (x.y.z), got ${version}.`);
  }
  return `npm:${target}@${version}`;
}

/** True when a path (relative to the app, `/` separated) is part of the template repository. */
export function isIncluded(relPath) {
  const parts = relPath.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    if (EXCLUDED_PATHS.has(parts.slice(0, i).join('/'))) return false;
  }
  if (parts.some((part) => EXCLUDED_NAMES.has(part))) return false;
  if (isDenied(relPath)) return false;
  const name = parts[parts.length - 1];
  return !EXCLUDED_PATTERNS.some((pattern) => pattern.test(name));
}

/** True when a path hits the denylist (secrets, local config, assistant notes, state). */
export function isDenied(relPath) {
  const parts = relPath.split('/');
  if (parts.some((part) => DENIED_DIRECTORIES.has(part))) return true;
  const name = parts[parts.length - 1];
  if (name === KEPT_ENV_FILE) return false;
  return DENIED_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

/** Names of the secret shapes found in a file content (empty when clean). */
export function findSecrets(content) {
  return SECRET_PATTERNS.filter(({ pattern }) => pattern.test(content)).map(({ name }) => name);
}

/** The only git commands this script runs: read-only ones. */
export const GIT_READ_COMMANDS = ['ls-files', 'cat-file'];

/** Runs one read-only git command in `sourceDir` (no shell) and returns its stdout as a Buffer. */
function git(sourceDir, args, input) {
  if (!GIT_READ_COMMANDS.includes(args[0])) {
    throw new PrepareError(`Refusing to run git ${args[0]}: only read-only commands are allowed.`);
  }
  try {
    return execFileSync('git', ['-C', sourceDir, ...args], {
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PrepareError(`Could not read the git index (git ${args[0]}): ${reason}`);
  }
}

/**
 * Files tracked by git in `sourceDir`, relative to it and `/` separated. Runs `git ls-files` only
 * (read-only, no shell). Fails when the folder is not inside a git work tree.
 */
export function listTrackedFiles(sourceDir) {
  return git(sourceDir, ['ls-files', '-z', '--cached', '--', '.'])
    .toString('utf8')
    .split('\0')
    .filter((rel) => rel.length > 0);
}

/** Regular-file modes of the git index (symlinks 120000 and submodules 160000 are never read). */
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/**
 * Contents of `rels` as staged in the git index of `sourceDir` (never the working tree). Paths that
 * are not in the index, or are not regular files, are left out. Fails on unmerged entries.
 */
export function readIndexFiles(sourceDir, rels) {
  const wanted = new Set(rels);
  const entries = new Map();
  const records = git(sourceDir, ['ls-files', '-z', '--stage', '--', '.'])
    .toString('utf8')
    .split('\0');
  for (const record of records) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, oid, stage] = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    if (!wanted.has(rel)) continue;
    if (stage !== '0') throw new PrepareError(`Unmerged file in the git index: ${rel}.`);
    if (REGULAR_FILE_MODES.has(mode) && /^[0-9a-f]{40,64}$/.test(oid)) entries.set(rel, oid);
  }
  const contents = new Map();
  if (entries.size === 0) return contents;
  const oids = [...new Set(entries.values())];
  const output = git(sourceDir, ['cat-file', '--batch'], `${oids.join('\n')}\n`);
  const blobs = new Map();
  let pos = 0;
  while (pos < output.length) {
    const eol = output.indexOf(0x0a, pos);
    if (eol < 0) throw new PrepareError('Unexpected git cat-file output.');
    const [oid, type, size] = output.subarray(pos, eol).toString('utf8').split(' ');
    if (type !== 'blob' || !/^\d+$/.test(size ?? '')) {
      throw new PrepareError(`Could not read ${oid} from the git index.`);
    }
    const start = eol + 1;
    const end = start + Number(size);
    blobs.set(oid, Buffer.from(output.subarray(start, end)));
    pos = end + 1;
  }
  for (const [rel, oid] of entries) {
    const blob = blobs.get(oid);
    if (!blob) throw new PrepareError(`Could not read ${rel} from the git index.`);
    contents.set(rel, blob);
  }
  return contents;
}

/** Parses repeated `--pin name=version` values. Versions must be exact. */
export function parsePins(values) {
  const pins = {};
  for (const value of values) {
    const at = value.lastIndexOf('=');
    const name = at > 0 ? value.slice(0, at) : '';
    const version = at > 0 ? value.slice(at + 1) : '';
    if (!name || !EXACT_VERSION.test(version)) {
      throw new PrepareError(`Invalid --pin "${value}": expected name=x.y.z (an exact version).`);
    }
    pins[name] = version;
  }
  return pins;
}

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/**
 * Throws unless every dependency installs from the public registry: no `workspace:`, `file:`,
 * `link:` or `portal:` spec, and each FORGE package is exactly `npm:<public name>@<exact version>`.
 */
export function assertPublicDependencies(pkg) {
  for (const section of DEPENDENCY_SECTIONS) {
    for (const [name, range] of Object.entries(pkg[section] ?? {})) {
      if (typeof range !== 'string' || /^(?:workspace|file|link|portal):/.test(range)) {
        throw new PrepareError(`${section}.${name} does not install from npm: ${range}.`);
      }
      if (Object.hasOwn(NPM_PACKAGES, name)) {
        const version = range.slice(`npm:${NPM_PACKAGES[name]}@`.length);
        if (range !== npmAlias(name, version)) {
          throw new PrepareError(
            `${section}.${name} must be npm:${NPM_PACKAGES[name]}@<exact version>, got ${range}.`,
          );
        }
      }
    }
  }
  return pkg;
}

/** Replaces `workspace:*` dependencies by exact npm aliases of their public packages. */
export function pinWorkspaceDependencies(pkg, pins) {
  const next = structuredClone(pkg);
  const used = new Set();
  const missing = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = next[section];
    if (!deps) continue;
    for (const [name, range] of Object.entries(deps)) {
      if (typeof range !== 'string' || !range.startsWith('workspace:')) continue;
      const version = pins[name];
      if (!version) {
        missing.push(name);
      } else {
        deps[name] = npmAlias(name, version);
        used.add(name);
      }
    }
  }
  if (missing.length > 0) {
    throw new PrepareError(
      `Missing --pin for workspace dependencies: ${[...new Set(missing)].join(', ')}.`,
    );
  }
  const unused = Object.keys(pins).filter((name) => !used.has(name));
  return { pkg: next, unused };
}

/** Standalone `package.json`: pinned deps, no test tooling, TypeScript and root overrides added. */
export function buildPackageJson(pkg, { pins, typescriptVersion, overrides }) {
  if (!typescriptVersion || !EXACT_VERSION.test(typescriptVersion)) {
    throw new PrepareError('The TypeScript version must be exact (--typescript x.y.z).');
  }
  const { pkg: pinned, unused } = pinWorkspaceDependencies(pkg, pins);
  const devDependencies = { ...(pinned.devDependencies ?? {}) };
  for (const name of TEST_DEV_DEPENDENCIES) delete devDependencies[name];
  devDependencies.typescript = typescriptVersion;
  const scripts = { ...(pinned.scripts ?? {}) };
  for (const name of REMOVED_SCRIPTS) delete scripts[name];
  const sorted = Object.fromEntries(
    Object.entries(devDependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const out = { ...pinned, scripts, devDependencies: sorted };
  if (overrides && Object.keys(overrides).length > 0) {
    for (const [name, version] of Object.entries(overrides)) {
      if (typeof version !== 'string' || !EXACT_VERSION.test(version)) {
        throw new PrepareError(`The root override of ${name} must be an exact version.`);
      }
    }
    out.pnpm = { ...(out.pnpm ?? {}), overrides: { ...overrides } };
  }
  return { pkg: assertPublicDependencies(out), unused };
}

/** `tsconfig.json` without `extends`: the base options are merged under the app options. */
export function inlineTsconfig(appTsconfig, readBase) {
  const { extends: base, ...rest } = appTsconfig;
  if (!base) return appTsconfig;
  const baseConfig = readBase(base);
  return {
    ...(baseConfig.$schema ? { $schema: baseConfig.$schema } : {}),
    ...rest,
    compilerOptions: { ...(baseConfig.compilerOptions ?? {}), ...(rest.compilerOptions ?? {}) },
  };
}

/** `--registry` / `--scope` (GitHub Packages) were removed with decision D26. */
const REGISTRY_REMOVED =
  '--registry and --scope are no longer supported: @forge/core and @forge/shared install from the public npm registry through npm aliases (no .npmrc, no token).';

/** Tracked paths that pass the filters, sorted. Contents are read separately (git index). */
function selectFiles(tracked) {
  const files = new Set();
  for (const raw of tracked) {
    const rel = raw.split(sep).join('/').replace(/^\.\//, '');
    if (rel.split('/').some((part) => part === '..' || part === '' || part === '.')) continue;
    if (!isIncluded(rel)) continue;
    files.add(rel);
  }
  return [...files].sort();
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

const stringify = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Builds the template repository content. With `dryRun` nothing is written. Returns the list of
 * output files (relative paths) and the generated files.
 */
export function prepareTemplateRepo(options) {
  const {
    out,
    pins = {},
    typescriptVersion,
    dryRun = false,
    sourceDir = SOURCE_DIR,
    listFiles = listTrackedFiles,
    // Returns a Map rel -> Buffer for the regular files among `rels`. Symlinks are never followed:
    // a tracked link could point at a secret outside the folder.
    readFiles = readIndexFiles,
    // Versions of packages/core and packages/shared (tests give them for fixture folders).
    workspaceVersions = readWorkspaceVersions(sourceDir),
    // Fixture folders of the tests are not complete sites.
    requireCloudflarePackaging = sourceDir === SOURCE_DIR,
  } = options;
  if (options.registry !== undefined || options.scope !== undefined) {
    throw new PrepareError(REGISTRY_REMOVED);
  }
  if (!out) throw new PrepareError('--out <dir> is required.');
  assertPinsMatchWorkspace(pins, workspaceVersions);
  const outDir = resolve(out);
  if (isInside(sourceDir, outDir) || isInside(outDir, sourceDir)) {
    throw new PrepareError('The output folder must be outside the template folder.');
  }
  if (existsSync(outDir) && (!statSync(outDir).isDirectory() || readdirSync(outDir).length > 0)) {
    throw new PrepareError('The output folder exists and is not empty: nothing was written.');
  }

  const own = readFiles(sourceDir, ['package.json', 'tsconfig.json']);
  if (!own.has('package.json')) throw new PrepareError('package.json is not tracked by git.');
  const sourcePackage = JSON.parse(own.get('package.json').toString('utf8'));
  const rootPackagePath = resolve(sourceDir, '../../package.json');
  const rootPackage = existsSync(rootPackagePath)
    ? JSON.parse(readFileSync(rootPackagePath, 'utf8'))
    : undefined;
  const version = typescriptVersion ?? rootPackage?.devDependencies?.typescript;
  const { pkg, unused } = buildPackageJson(sourcePackage, {
    pins,
    typescriptVersion: version,
    overrides: rootPackage?.pnpm?.overrides,
  });

  const generated = new Map();
  generated.set('package.json', stringify(pkg));
  generated.set('vercel.json', stringify(VERCEL_JSON));
  if (own.has('tsconfig.json')) {
    const tsconfig = inlineTsconfig(JSON.parse(own.get('tsconfig.json').toString('utf8')), (base) =>
      JSON.parse(readFileSync(resolve(sourceDir, base), 'utf8')),
    );
    generated.set('tsconfig.json', stringify(tsconfig));
  }

  const selected = selectFiles(listFiles(sourceDir)).filter((rel) => !generated.has(rel));
  const read = readFiles(sourceDir, selected);
  const contents = new Map(
    selected.filter((rel) => read.has(rel)).map((rel) => [rel, read.get(rel)]),
  );
  const files = [...new Set([...contents.keys(), ...generated.keys()])].sort();
  if (files.some((rel) => rel.split('/').pop().toLowerCase() === '.npmrc')) {
    throw new PrepareError('An .npmrc would reach the template repository: nothing was written.');
  }
  if (requireCloudflarePackaging) assertCloudflarePackaging(files, pkg);

  // Every output file is checked before anything is written.
  const findings = [];
  for (const [rel, content] of [...contents, ...generated]) {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    for (const name of findSecrets(text)) findings.push(`${rel} (${name})`);
  }
  if (findings.length > 0) {
    throw new PrepareError(
      `Possible secrets found, nothing was written: ${findings.join(', ')}. Remove them first.`,
    );
  }

  if (!dryRun) {
    for (const [rel, content] of contents) {
      const target = join(outDir, ...rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    for (const [rel, content] of generated) {
      const target = join(outDir, ...rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  return { outDir, dryRun, files, generated: Object.fromEntries(generated), unusedPins: unused };
}

export function parseArgs(argv) {
  const options = { pins: [], dryRun: false };
  const valueOf = (i, flag) => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new PrepareError(`${flag} needs a value.`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--out') {
      options.out = valueOf(i, arg);
      i += 1;
    } else if (arg === '--pin') {
      options.pins.push(valueOf(i, arg));
      i += 1;
    } else if (arg === '--registry' || arg === '--scope') {
      throw new PrepareError(REGISTRY_REMOVED);
    } else if (arg === '--typescript') {
      options.typescriptVersion = valueOf(i, arg);
      i += 1;
    } else {
      throw new PrepareError(`Unknown argument: ${arg}`);
    }
  }
  return { ...options, pins: parsePins(options.pins) };
}

function main() {
  try {
    const result = prepareTemplateRepo(parseArgs(process.argv.slice(2)));
    const verb = result.dryRun ? 'Dry run, nothing written. Would write' : 'Wrote';
    console.log(`${verb} ${result.files.length} files to ${result.outDir}`);
    if (result.dryRun) for (const file of result.files) console.log(`  ${file}`);
    for (const name of result.unusedPins) {
      console.warn(`Warning: --pin ${name} matches no dependency.`);
    }
    console.log('File contents were read from the git index (staged state), not the working tree.');
    console.log('Nothing was pushed or published. Review the folder, then push it by hand.');
  } catch (error) {
    if (error instanceof PrepareError) {
      console.error(`Error: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
