import { PipelineError } from './errors.js';

/*
 * What a launchpad repository must hold for FORGE to package its site for Cloudflare Workers
 * (design B): the locked files of the FORGE site Worker and of the build switch, the two packaging
 * scripts, an exact `esbuild`, and FORGE packages recent enough to hold what the template imports
 * (`@forgedevv/shared` 0.4.0: the site CSP and the Worker's rate limits). The same list as
 * `CLOUDFLARE_PACKAGING` of apps/launchpad-template/scripts/prepare-template-repo.mjs, which
 * refuses to prepare a template repository without it (a test keeps both equal).
 *
 * A repository created from the template before the move to Cloudflare holds none of it: its
 * packaging would fail minutes into the sandbox with an obscure error, after the agent ran. The
 * builder checks the repository first and fails with `SiteUpgradeRequiredError`, before any agent,
 * build or Cloudflare call. It never rewrites a client repository's locked zone by itself: the
 * upgrade is a manual step of the team (docs/OPERATIONS.md, "Upgrade an old launchpad repository
 * to the Cloudflare packaging").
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
  minPackageVersions: Object.freeze({
    '@forge/core': '0.4.0',
    '@forge/shared': '0.4.0',
  }),
});

/** Public npm names of the FORGE packages (decision D26). */
const NPM_NAMES: Readonly<Record<string, string>> = {
  '@forge/core': '@forgedevv/core',
  '@forge/shared': '@forgedevv/shared',
};

const EXACT_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

/** True when the exact version `a` is at least `min` (a prerelease is below its release). */
export function versionAtLeast(a: string, min: string): boolean {
  const x = EXACT_VERSION.exec(a);
  const y = EXACT_VERSION.exec(min);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d > 0;
  }
  return !a.includes('-') || min.includes('-');
}

/** The repository is from before the Cloudflare packaging: the team must upgrade it first. */
export class SiteUpgradeRequiredError extends PipelineError {
  readonly missing: readonly string[];
  constructor(missing: readonly string[]) {
    const shown = missing.slice(0, 4).join(', ');
    const more = missing.length > 4 ? ` (+${missing.length - 4} more)` : '';
    super(
      `the launchpad repository predates the Cloudflare packaging and must be upgraded from the current template first (docs/OPERATIONS.md): ${shown}${more}`,
    );
    this.name = 'SiteUpgradeRequiredError';
    this.missing = missing;
  }
}

interface PackageJson {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

/** The parsed `package.json`, or null when it is missing or not a JSON object. */
function parsePackageJson(raw: Uint8Array | string | undefined): PackageJson | null {
  if (raw === undefined) return null;
  try {
    const value: unknown = JSON.parse(
      typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'),
    );
    return value !== null && typeof value === 'object' ? (value as PackageJson) : null;
  } catch {
    return null;
  }
}

/** Why the files of a repository cannot be packaged for Cloudflare (empty when they can). */
export function cloudflarePackagingProblems(
  files: ReadonlyArray<{ path: string; content: Uint8Array | string }>,
): string[] {
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const problems = CLOUDFLARE_PACKAGING.files.filter((f) => !byPath.has(f));
  const pkg = parsePackageJson(byPath.get('package.json'));
  if (pkg === null) return [...problems, 'package.json'];
  for (const [name, command] of Object.entries(CLOUDFLARE_PACKAGING.scripts)) {
    if (pkg.scripts?.[name] !== command) problems.push(`package.json scripts.${name}`);
  }
  const esbuild = pkg.devDependencies?.[CLOUDFLARE_PACKAGING.devDependency];
  if (typeof esbuild !== 'string' || !EXACT_VERSION.test(esbuild)) {
    problems.push(`package.json devDependencies.${CLOUDFLARE_PACKAGING.devDependency}`);
  }
  for (const [name, min] of Object.entries(CLOUDFLARE_PACKAGING.minPackageVersions)) {
    const spec = pkg.dependencies?.[name];
    const prefix = `npm:${NPM_NAMES[name]}@`;
    const version =
      typeof spec === 'string' && spec.startsWith(prefix) ? spec.slice(prefix.length) : '';
    if (!versionAtLeast(version, min)) problems.push(`${name} ${min} or later`);
  }
  return problems;
}

/** Throws `SiteUpgradeRequiredError` unless the repository can be packaged for Cloudflare. */
export function assertCloudflarePackagingOf(
  files: ReadonlyArray<{ path: string; content: Uint8Array | string }>,
): void {
  const problems = cloudflarePackagingProblems(files);
  if (problems.length > 0) throw new SiteUpgradeRequiredError(problems);
}
