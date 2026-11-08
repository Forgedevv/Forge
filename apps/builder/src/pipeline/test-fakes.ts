/// <reference types="node" />
/**
 * Test helpers: in-memory fakes of every external dependency of the pipeline (GitHub, Vercel,
 * sandbox, gateway, signer, Supabase). No network, no docker. Each fake records its calls and can
 * fail a call before or after its effect, to simulate errors and crashes at every step.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  isSiteHost,
  LaunchpadSpec,
  type JobOwnerTxDetails,
  type JobRow,
  type LaunchpadStatus,
  type SignerLaunchPrepareResponse,
} from '@forge/shared';
import {
  assertRepoPath,
  gitBlobSha,
  repoNameForSlug,
  type CommitFilesInput,
  type CompareResult,
  type CommitFilesResult,
  type MergeResult,
  type RepoInfo,
} from '../github.js';
import { ServiceError } from '../http.js';
import { buildAssetManifest, type AssetFile, type UploadedAssets } from '../cloudflare/assets.js';
import {
  CF_SCRIPT_NOT_FOUND,
  SITE_PREVIEW_BINDING,
  type CustomDomain,
  type ScriptSubdomain,
  type ScriptSummary,
  type VersionInput,
  type WorkerDeployment,
  type WorkerVersion,
  type WorkerVersionDetail,
} from '../cloudflare/client.js';
import { MAINTENANCE_WORKER } from '../cloudflare/maintenance.js';
import {
  assertForgeScriptName,
  cutAnnotations,
  isForgeScriptName,
  isPreviewOf,
  previewSlugOf,
  siteSlugOf,
  STUB_ANNOTATIONS,
  type VersionAnnotations,
} from '../cloudflare/names.js';
import type { SiteProbeExpectation, SiteProbeResult } from '../cloudflare/probe.js';
import { CLOUDFLARE_PACKAGING } from './cloudflare-packaging.js';
import {
  PACKAGE_SCRIPT,
  SITE_ENV_FILE,
  type ResolvedSandboxConfig,
  type SandboxRunner,
  type SandboxRunOptions,
  type SandboxRunResult,
} from '../sandbox/index.js';
import { base58Encode } from '../scan/base58.js';
import {
  PROJECT_ENV_ALLOWLIST,
  projectEnvProblem,
  projectNameForSlug,
  type CreateDeploymentInput,
  type DeploymentProtection,
  type DomainResult,
  type VercelDeployment,
  type VercelProject,
  type WaitOptions,
} from '../vercel.js';
import type { JobContext, WorkerLogger } from '../worker.js';
import type { AgentGateway } from './agent.js';
import type {
  PipelineCloudflareClient,
  PipelineGithub,
  PipelineSigner,
  PipelineVercel,
} from './context.js';
import type { RepoSnapshot, RepoSource, RepoTree, RepoTreeEntry } from './repo-snapshot.js';
import { writeFakeCapture } from './review/test-helpers.js';
import {
  assertLaunchpadPatch,
  BLOCKING_FAILED_STAGES,
  launchpadStatusFilter,
  LaunchpadStatusChangedError,
  type BuilderLaunchpadStatus,
  type LaunchpadPatch,
  type LaunchpadRecord,
  type JobState,
  type LaunchpadWriteOptions,
  type SiteUpkeepStore,
} from './store.js';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** Deterministic base58 address from a seed (valid shape for the shared schemas). */
export function address(seed: number): string {
  return base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (i * 31 + seed * 17 + 1) % 256));
}

export const OWNER = address(1);
export const LAUNCHPAD_CONFIG = address(2);
export const LAUNCHPAD_COIN_CONFIG = address(3);
export const LAUNCHPAD_COIN_MINT = address(4);
export const OWNER_TX = Buffer.from('partially signed launch transaction').toString('base64');
/** Launch accounts of OWNER_TX, as stored in `jobs.owner_tx_details`. */
export const OWNER_TX_DETAILS: JobOwnerTxDetails = {
  config: LAUNCHPAD_COIN_CONFIG,
  pool: address(5),
  creator: address(6),
  nonceAccount: address(7),
  metadataUri: 'https://forge.test/api/coin-meta/moonpad',
};

export const LAUNCHPAD_ID = '11111111-2222-4333-8444-555555555555';
export const CREATE_JOB_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
export const MODIFY_JOB_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000002';

export function specFixture(): LaunchpadSpec {
  return LaunchpadSpec.parse({
    version: 1,
    ownerWallet: OWNER,
    name: 'MoonPad',
    slug: 'moonpad',
    quote: 'SOL',
    tradingFeeBps: 100,
    coinCreatorSharePct: 25,
    poolCreationFeeSol: 0.01,
    antiSniper: true,
    theme: {
      primaryColor: '#7C3AED',
      accentColor: '#F59E0B',
      darkMode: true,
      tagline: 'Launch to the moon',
      logoUrl: 'https://cdn.forge.test/logo.png',
      designNotes: 'Space theme with a big hero and stars.',
    },
    launchpadCoin: {
      name: 'Moon',
      symbol: 'MOON',
      description: 'The MoonPad coin.',
      imageUrl: 'https://elsewhere.example/moon.png',
      firstBuySol: 0.5,
    },
  });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

/** Files of the launchpad template repository. */
export function templateFiles(): Map<string, FakeFile> {
  const text = (s: string): FakeFile => ({ content: Buffer.from(s, 'utf8'), executable: false });
  return new Map<string, FakeFile>([
    [
      'package.json',
      text(
        `${JSON.stringify(
          {
            name: 'launchpad',
            private: true,
            // What the Cloudflare packaging needs (pipeline/cloudflare-packaging.ts).
            scripts: {
              build: 'next build',
              'build:cloudflare': 'node src/forge/worker/build.mjs',
              'build:worker': 'node src/forge/worker/build.mjs worker',
            },
            dependencies: {
              '@forge/core': 'npm:@forgedevv/core@0.4.0',
              '@forge/shared': 'npm:@forgedevv/shared@0.4.0',
              next: '15.5.0',
              react: '19.0.0',
            },
            devDependencies: { esbuild: '0.28.2' },
          },
          null,
          2,
        )}\n`,
      ),
    ],
    ['pnpm-lock.yaml', text("lockfileVersion: '9.0'\n")],
    [
      'forge.config.json',
      text(
        `${JSON.stringify(
          {
            version: 1,
            name: 'Example Pad',
            slug: 'example-pad',
            mode: 'live',
            theme: { primaryColor: '#7C3AED', accentColor: '#F59E0B', darkMode: true },
            content: { tagline: 'Launch your coin.', about: 'Sample launchpad.' },
          },
          null,
          2,
        )}\n`,
      ),
    ],
    ['next.config.ts', text('export default {};\n')],
    ['src/forge/BuyButton.tsx', text('export function BuyButton() {\n  return null;\n}\n')],
    // The locked files of the Cloudflare packaging (the fakes never read their contents).
    ...CLOUDFLARE_PACKAGING.files
      .filter((file) => file !== 'next.config.ts')
      .map((file): [string, FakeFile] => [file, text(`// ${file} (FORGE locked zone)\n`)]),
    ['src/theme/theme.css', text(':root {\n  --primary: #7c3aed;\n}\n')],
    ['src/content/index.ts', text("export const content = { title: 'Launchpad' };\n")],
    [
      'src/pages/index.tsx',
      text(
        "import { BuyButton } from '../forge/BuyButton';\n\nexport default function Home() {\n  return (\n    <main>\n      <BuyButton />\n    </main>\n  );\n}\n",
      ),
    ],
    ['public/logo.png', { content: PNG, executable: false }],
  ]);
}

export function launchpadFixture(over: Partial<LaunchpadRecord> = {}): LaunchpadRecord {
  return {
    id: LAUNCHPAD_ID,
    owner_wallet: OWNER,
    slug: 'moonpad',
    spec: specFixture(),
    github_repo: null,
    vercel_project_id: null,
    launchpad_config: null,
    launchpad_coin_config: null,
    launchpad_coin_mint: null,
    status: 'draft',
    last_trade_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

export function jobFixture(over: Partial<JobRow> = {}): JobRow {
  return {
    id: CREATE_JOB_ID,
    launchpad_id: LAUNCHPAD_ID,
    type: 'create_launchpad',
    status: 'building',
    attempts: 1,
    failed_stage: null,
    request: null,
    preview_url: null,
    owner_tx: null,
    owner_tx_details: null,
    error: null,
    api_cost_usd: 0,
    locked_by: 'w1',
    locked_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

export const silentLogger = (): WorkerLogger => ({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

/** A JobContext whose events are recorded. */
export function jobContext(signal: AbortSignal = new AbortController().signal) {
  const events: string[] = [];
  const ctx: JobContext = {
    workerId: 'w1',
    signal,
    logger: silentLogger(),
    event: async (message) => {
      events.push(message);
    },
  };
  return { ctx, events };
}

// ---------------------------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------------------------

type Fault = { when: 'before' | 'after'; error: Error };

/** Shared call log and faults of a fake. */
class Recorder {
  readonly calls: string[] = [];
  /** Called with the operation name before it runs (tests abort a signal here). */
  onCall: ((op: string) => void) | undefined;
  private readonly faults = new Map<string, Fault[]>();

  /** The next call of `op` fails, before its effect (default) or after it (a crash). */
  fail(op: string, when: 'before' | 'after' = 'before', error?: Error): void {
    const list = this.faults.get(op) ?? [];
    list.push({ when, error: error ?? new Error(`${op} failed (${when})`) });
    this.faults.set(op, list);
  }

  count(op: string): number {
    return this.calls.filter((c) => c === op).length;
  }

  protected async around<T>(op: string, fn: () => T | Promise<T>): Promise<T> {
    this.calls.push(op);
    this.onCall?.(op);
    await Promise.resolve();
    const list = this.faults.get(op) ?? [];
    const fault = list[0];
    if (fault?.when === 'before') {
      list.shift();
      throw fault.error;
    }
    const result = await fn();
    if (fault?.when === 'after') {
      list.shift();
      throw fault.error;
    }
    return result;
  }
}

// ---------------------------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------------------------

export interface FakeFile {
  content: Buffer;
  executable: boolean;
}

interface FakeCommit {
  sha: string;
  files: Map<string, FakeFile>;
  parents: string[];
  message: string;
}

interface FakeRepo {
  info: RepoInfo;
  branches: Map<string, string>;
}

function sameFiles(a: Map<string, FakeFile>, b: Map<string, FakeFile>): boolean {
  if (a.size !== b.size) return false;
  for (const [p, f] of a) {
    const g = b.get(p);
    if (!g || g.executable !== f.executable || !g.content.equals(f.content)) return false;
  }
  return true;
}

export class FakeGithub extends Recorder implements PipelineGithub, RepoSource {
  readonly org = 'forge-org';
  readonly repos = new Map<string, FakeRepo>();
  readonly commits = new Map<string, FakeCommit>();
  private counter = 0;

  constructor(private readonly template: Map<string, FakeFile> = templateFiles()) {
    super();
  }

  private newSha(): string {
    this.counter += 1;
    return createHash('sha1').update(`commit-${this.counter}`).digest('hex');
  }

  private repo(name: string): FakeRepo {
    const r = this.repos.get(name);
    if (!r)
      throw new ServiceError('github', 'not_found', `repository ${name} not found`, {
        status: 404,
      });
    return r;
  }

  private resolve(r: FakeRepo, ref: string): FakeCommit | null {
    const sha = /^[0-9a-f]{40}$/.test(ref) ? ref : r.branches.get(ref);
    return sha ? (this.commits.get(sha) ?? null) : null;
  }

  private addCommit(files: Map<string, FakeFile>, parents: string[], message: string): string {
    const sha = this.newSha();
    this.commits.set(sha, { sha, files, parents, message });
    return sha;
  }

  /** Creates a repo directly (modification tests start from a live launchpad). */
  seedRepo(slug: string, files: Map<string, FakeFile>): RepoInfo {
    const name = repoNameForSlug(slug);
    const info: RepoInfo = {
      id: this.repos.size + 1,
      name,
      fullName: `${this.org}/${name}`,
      private: true,
      defaultBranch: 'main',
      htmlUrl: `https://github.com/${this.org}/${name}`,
      templateFullName: `${this.org}/launchpad-template`,
      isTemplate: false,
    };
    const sha = this.addCommit(new Map(files), [], 'Initial commit');
    this.repos.set(name, { info, branches: new Map([['main', sha]]) });
    return info;
  }

  /**
   * Commits `files` on top of a branch synchronously, outside the call log (a concurrent push by
   * someone else, from inside an `onCall` hook). Returns the new head.
   */
  forceBranch(repo: string, branch: string, files: Map<string, FakeFile>, message: string): string {
    const r = this.repo(repo);
    const parent = r.branches.get(branch);
    const sha = this.addCommit(new Map(files), parent ? [parent] : [], message);
    r.branches.set(branch, sha);
    return sha;
  }

  /** Files of a ref (test assertions). */
  filesAt(repo: string, ref: string): Map<string, FakeFile> {
    const commit = this.resolve(this.repo(repo), ref);
    if (!commit) throw new Error(`no ref ${ref}`);
    return commit.files;
  }

  text(repo: string, ref: string, file: string): string | undefined {
    return this.filesAt(repo, ref).get(file)?.content.toString('utf8');
  }

  ensureRepoFromTemplate(input: { slug: string }): Promise<{ repo: RepoInfo; created: boolean }> {
    return this.around('ensureRepoFromTemplate', () => {
      const existing = this.repos.get(repoNameForSlug(input.slug));
      if (existing) return { repo: existing.info, created: false };
      return { repo: this.seedRepo(input.slug, this.template), created: true };
    });
  }

  getRepo(repo: string): Promise<RepoInfo | null> {
    return this.around('getRepo', () => this.repos.get(repo)?.info ?? null);
  }

  /** What protectDefaultBranch answers (the free plan refuses it on private repos). */
  protection: { applied: boolean; reason?: 'plan' | 'permission' } = {
    applied: false,
    reason: 'plan',
  };
  /** Repos whose default branch protection was applied. */
  readonly protectedRepos = new Set<string>();

  protectDefaultBranch(
    repo: string,
  ): Promise<{ applied: boolean; reason?: 'plan' | 'permission' }> {
    return this.around('protectDefaultBranch', () => {
      this.repo(repo);
      if (this.protection.applied) this.protectedRepos.add(repo);
      return { ...this.protection };
    });
  }

  getBranchHead(repo: string, branch: string): Promise<string | null> {
    return this.around('getBranchHead', () => this.repos.get(repo)?.branches.get(branch) ?? null);
  }

  resetJobBranch(repo: string, branch: string, baseSha: string): Promise<{ reset: boolean }> {
    return this.around('resetJobBranch', () => {
      const r = this.repo(repo);
      if (!branch.startsWith('forge/') || branch === r.info.defaultBranch) {
        throw new ServiceError('github', 'invalid_input', 'only a job branch can be reset');
      }
      const head = r.branches.get(branch);
      if (head === undefined || head === baseSha) return { reset: false };
      const parents = this.commits.get(head)?.parents ?? [];
      if (parents.length === 1 && parents[0] === baseSha) return { reset: false };
      r.branches.set(branch, baseSha);
      return { reset: true };
    });
  }

  commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    return this.around('commitFiles', () => {
      const r = this.repo(input.repo);
      const branchHead = r.branches.get(input.branch) ?? null;
      if (input.expectedHeadSha !== undefined && branchHead !== input.expectedHeadSha) {
        throw new ServiceError('github', 'conflict', `branch ${input.branch} moved`, {
          status: 409,
        });
      }
      const parentSha = branchHead ?? r.branches.get(input.baseBranch ?? r.info.defaultBranch);
      if (!parentSha) throw new ServiceError('github', 'not_found', 'base branch not found');
      const parent = this.commits.get(parentSha)!;
      const next = new Map(parent.files);
      const wanted = new Set<string>();
      for (const f of input.files) {
        assertRepoPath(f.path);
        wanted.add(f.path);
        const content =
          typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content);
        next.set(f.path, { content, executable: f.executable === true });
      }
      for (const p of input.deletePaths ?? []) next.delete(p);
      if (input.deleteMissing)
        for (const p of parent.files.keys()) if (!wanted.has(p)) next.delete(p);
      const changedPaths = [...next.keys()].filter((p) => {
        const before = parent.files.get(p);
        const after = next.get(p)!;
        return (
          !before || before.executable !== after.executable || !before.content.equals(after.content)
        );
      });
      const deletedPaths = [...parent.files.keys()].filter((p) => !next.has(p));
      if (sameFiles(next, parent.files)) {
        if (!branchHead) r.branches.set(input.branch, parentSha);
        return {
          committed: false,
          commitSha: parentSha,
          treeSha: parentSha,
          branchCreated: !branchHead,
          changedPaths: [],
          deletedPaths: [],
        };
      }
      const sha = this.addCommit(next, [parentSha], input.message);
      r.branches.set(input.branch, sha);
      return {
        committed: true,
        commitSha: sha,
        treeSha: sha,
        branchCreated: !branchHead,
        changedPaths: changedPaths.sort(),
        deletedPaths: deletedPaths.sort(),
      };
    });
  }

  readFile(repo: string, file: string, ref: string): Promise<string | null> {
    return this.around('readFile', () => {
      const commit = this.resolve(this.repo(repo), ref);
      if (!commit) throw new ServiceError('github', 'not_found', `ref ${ref} not found`);
      return commit.files.get(file)?.content.toString('utf8') ?? null;
    });
  }

  private ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const queue = [sha];
    while (queue.length > 0) {
      const s = queue.shift()!;
      if (seen.has(s)) continue;
      seen.add(s);
      queue.push(...(this.commits.get(s)?.parents ?? []));
    }
    return seen;
  }

  mergeBranch(
    repo: string,
    input: { base: string; head: string; message: string },
  ): Promise<MergeResult> {
    return this.around('mergeBranch', () => {
      const r = this.repo(repo);
      const baseSha = r.branches.get(input.base);
      // The head may be a branch or a commit sha (the release merges the scanned commit).
      const headSha = this.resolve(r, input.head)?.sha;
      if (!baseSha || !headSha) throw new ServiceError('github', 'not_found', 'branch not found');
      if (this.ancestors(baseSha).has(headSha)) return { merged: false, sha: baseSha };
      const mergeBase = this.mergeBase(baseSha, headSha);
      const ancestor = this.commits.get(mergeBase ?? '')?.files ?? new Map<string, FakeFile>();
      const base = this.commits.get(baseSha)!.files;
      const head = this.commits.get(headSha)!.files;
      const result = new Map(base);
      const same = (a?: FakeFile, b?: FakeFile) =>
        a === b || (!!a && !!b && a.executable === b.executable && a.content.equals(b.content));
      for (const p of new Set([...ancestor.keys(), ...head.keys()])) {
        if (same(ancestor.get(p), head.get(p))) continue;
        if (!same(ancestor.get(p), base.get(p)) && !same(base.get(p), head.get(p))) {
          throw new ServiceError('github', 'conflict', `merge conflict on ${p}`, { status: 409 });
        }
        const h = head.get(p);
        if (h) result.set(p, h);
        else result.delete(p);
      }
      const sha = this.addCommit(result, [baseSha, headSha], input.message);
      r.branches.set(input.base, sha);
      return { merged: true, sha };
    });
  }

  /** Best common ancestor, like git: a common ancestor that no other common ancestor descends from. */
  private mergeBase(baseSha: string, headSha: string): string | undefined {
    const baseAncestors = this.ancestors(baseSha);
    const common = [...this.ancestors(headSha)].filter((c) => baseAncestors.has(c));
    return common.find((c) => !common.some((d) => d !== c && this.ancestors(d).has(c)));
  }

  private commitOf(repo: string, ref: string): FakeCommit {
    const commit = this.resolve(this.repo(repo), ref);
    if (!commit) throw new ServiceError('github', 'not_found', `ref ${ref} not found`);
    return commit;
  }

  compareCommits(repo: string, base: string, head: string): Promise<CompareResult> {
    return this.around('compareCommits', () => {
      const baseSha = this.commitOf(repo, base).sha;
      const headSha = this.commitOf(repo, head).sha;
      const mergeBaseSha = this.mergeBase(baseSha, headSha);
      if (!mergeBaseSha) throw new ServiceError('github', 'not_found', 'no common ancestor');
      const fromBase = this.ancestors(baseSha);
      const fromHead = this.ancestors(headSha);
      const aheadBy = [...fromHead].filter((c) => !fromBase.has(c)).length;
      const behindBy = [...fromBase].filter((c) => !fromHead.has(c)).length;
      // Like GitHub: the files of the merge base -> head diff.
      const before = this.commits.get(mergeBaseSha)!.files;
      const after = this.commits.get(headSha)!.files;
      const files: CompareResult['files'] = [];
      for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
        const a = before.get(p);
        const b = after.get(p);
        if (a && b && a.executable === b.executable && a.content.equals(b.content)) continue;
        files.push({
          path: p,
          status: !a ? 'added' : !b ? 'removed' : 'modified',
          previousPath: undefined,
          additions: 0,
          deletions: 0,
          patch: undefined,
          sha: gitBlobSha((b ?? a)!.content),
        });
      }
      return {
        status:
          headSha === baseSha
            ? 'identical'
            : mergeBaseSha === headSha
              ? 'behind'
              : mergeBaseSha === baseSha
                ? 'ahead'
                : 'diverged',
        aheadBy,
        behindBy,
        totalCommits: aheadBy,
        mergeBaseSha,
        headSha,
        files,
        source: 'tree',
      } satisfies CompareResult;
    });
  }

  listTree(repo: string, ref: string): Promise<RepoTree> {
    return this.around('listTree', () => {
      const commit = this.commitOf(repo, ref);
      const entries = [...commit.files.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([p, f]) => ({ path: p, sha: gitBlobSha(f.content), executable: f.executable }));
      return { commitSha: commit.sha, entries };
    });
  }

  readBlobs(repo: string, entries: readonly RepoTreeEntry[]): Promise<Map<string, Buffer>> {
    return this.around('readBlobs', () => {
      this.repo(repo);
      const byId = new Map<string, Buffer>();
      for (const c of this.commits.values()) {
        for (const f of c.files.values()) byId.set(gitBlobSha(f.content), f.content);
      }
      const out = new Map<string, Buffer>();
      for (const e of entries) {
        const content = byId.get(e.sha);
        if (!content) throw new ServiceError('github', 'not_found', 'blob not found');
        out.set(e.path, Buffer.from(content));
      }
      return out;
    });
  }

  snapshot(repo: string, ref: string): Promise<RepoSnapshot> {
    return this.around('snapshot', () => {
      const commit = this.commitOf(repo, ref);
      const files = [...commit.files.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([p, f]) => ({ path: p, content: Buffer.from(f.content), executable: f.executable }));
      return { commitSha: commit.sha, files };
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Vercel
// ---------------------------------------------------------------------------------------------

interface FakeProject {
  id: string;
  name: string;
  /** Projects are created without a git link (vercel.ts). */
  linkedRepo: string | undefined;
  productionDeploymentId: string | undefined;
  paused: boolean;
  env: Map<string, string>;
  domains: Set<string>;
}

/** An alias record as the Vercel alias API lists it. */
export interface FakeAlias {
  alias: string;
  projectId: string;
  deploymentId: string;
}

export interface FakeDeployment extends VercelDeployment {
  projectId: string;
  ref: string;
  sha: string | undefined;
  /** Project env at creation time (what the build saw). */
  env: Record<string, string>;
}

/** Same variables and values (vercel.ts compares a fingerprint of them). */
function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] === a[k]);
}

export class FakeVercel extends Recorder implements PipelineVercel {
  /**
   * What Vercel does to the first deployment of a project that has no production deployment yet
   * (no placeholder: this fake's `ensureProject` deploys none). `false`: nothing special. `true`:
   * like the real API, whatever its target, the deployment is answered as `production` and the
   * project's production pointer and aliases move to it. `'pointer'`: the pointer and aliases
   * move but the answer still says `preview` (the target field alone cannot be trusted).
   */
  firstDeploymentIsProduction: boolean | 'pointer' = false;
  /** `restorePlaceholder` answers as usual but production does not move (a lying API). */
  placeholderIgnored = false;
  readonly projects = new Map<string, FakeProject>();
  readonly deployments = new Map<string, FakeDeployment>();
  /** State the next deployments end in. */
  nextState: 'READY' | 'ERROR' = 'READY';
  readonly clientsDomain = 'clients.test';
  /**
   * Whether `attachSubdomain` reports `<slug>.clients.test` verified. False: the devnet beta,
   * where the clients domain is a placeholder and only the `*.vercel.app` aliases serve the site.
   */
  domainVerified = true;
  /**
   * Every alias Vercel holds, of any project (globally unique names). A promotion points the
   * production aliases of the project at the promoted deployment, as Vercel does.
   */
  readonly aliases: FakeAlias[] = [];
  /** Production alias names of a project: `<name>.vercel.app` unless a test sets others. */
  productionAliasNames: (project: { id: string; name: string }) => string[] = (p) => [
    `${p.name}.vercel.app`,
  ];
  private counter = 0;

  private project(id: string): FakeProject {
    const p = this.projects.get(id);
    if (!p) throw new ServiceError('vercel', 'not_found', 'project not found', { status: 404 });
    return p;
  }

  private view(p: FakeProject): VercelProject {
    return {
      id: p.id,
      name: p.name,
      linkedRepo: p.linkedRepo,
      productionDeploymentId: p.productionDeploymentId,
      framework: 'nextjs',
      paused: p.paused,
      gitDeploymentsDisabled: true,
    };
  }

  projectBySlug(slug: string): FakeProject | undefined {
    return [...this.projects.values()].find((p) => p.name === projectNameForSlug(slug));
  }

  ensureProject(input: {
    slug: string;
    protection?: DeploymentProtection;
  }): Promise<{ project: VercelProject; created: boolean }> {
    return this.around('ensureProject', () => {
      const existing = this.projectBySlug(input.slug);
      if (existing) return { project: this.view(existing), created: false };
      this.counter += 1;
      const p: FakeProject = {
        id: `prj_${this.counter}`,
        name: projectNameForSlug(input.slug),
        linkedRepo: undefined,
        productionDeploymentId: undefined,
        paused: false,
        env: new Map(),
        domains: new Set(),
      };
      this.projects.set(p.id, p);
      return { project: this.view(p), created: true };
    });
  }

  setEnv(projectId: string, vars: Record<string, string>): Promise<{ count: number }> {
    return this.around('setEnv', () => {
      const p = this.project(projectId);
      for (const [k, v] of Object.entries(vars)) {
        const problem = projectEnvProblem(k, v);
        if (problem) throw new ServiceError('vercel', 'invalid_input', problem);
      }
      for (const [k, v] of Object.entries(vars)) p.env.set(k, v);
      return { count: Object.keys(vars).length };
    });
  }

  pruneEnv(projectId: string): Promise<{ removed: string[] }> {
    return this.around('pruneEnv', () => {
      const p = this.project(projectId);
      const removed = [...p.env.keys()].filter((k) => !PROJECT_ENV_ALLOWLIST.has(k));
      for (const k of removed) p.env.delete(k);
      return { removed };
    });
  }

  createDeployment(input: CreateDeploymentInput): Promise<VercelDeployment> {
    return this.around('createDeployment', () => {
      const p = this.project(input.project.id);
      // The pipeline always names the exact commit to deploy (vercel.ts reads its files).
      if (input.sha === undefined || !/^[0-9a-f]{40}$/.test(input.sha)) {
        throw new ServiceError('vercel', 'invalid_input', 'createDeployment needs the commit sha');
      }
      // `firstDeploymentIsProduction`: what Vercel does to the first deployment of a project
      // without git and without production (vercel.ts installPlaceholder).
      const takesProduction =
        this.firstDeploymentIsProduction !== false && p.productionDeploymentId === undefined;
      const target =
        takesProduction && this.firstDeploymentIsProduction === true
          ? 'production'
          : (input.target ?? 'preview');
      // Same idempotency rule as vercel.ts: an earlier deployment of this commit, project and
      // target, built with the variables the project holds now, is reused unless it failed.
      const env = Object.fromEntries(p.env);
      const existing = [...this.deployments.values()].find(
        (d) =>
          d.projectId === p.id &&
          d.sha === input.sha &&
          d.target === target &&
          sameEnv(d.env, env) &&
          d.readyState !== 'ERROR' &&
          d.readyState !== 'CANCELED',
      );
      if (existing) return { ...existing };
      this.counter += 1;
      const d: FakeDeployment = {
        id: `dpl_${this.counter}`,
        url: `https://${p.name}-${this.counter}.vercel.test`,
        readyState: 'BUILDING',
        target,
        errorCode: undefined,
        errorMessage: undefined,
        commitSha: input.sha,
        projectId: p.id,
        ref: input.ref,
        sha: input.sha,
        env,
      };
      this.deployments.set(d.id, d);
      if (takesProduction) this.makeProduction(p, d.id);
      return { ...d };
    });
  }

  /** Points the project's production, its production aliases and its domains at a deployment. */
  private makeProduction(p: FakeProject, deploymentId: string): void {
    p.productionDeploymentId = deploymentId;
    for (const name of [...this.productionAliasNames(p), ...p.domains]) {
      this.pointAlias(name, p.id, deploymentId);
    }
  }

  cancelDeployment(id: string): Promise<void> {
    return this.around('cancelDeployment', () => {
      const d = this.deployments.get(id);
      if (d && (d.readyState === 'BUILDING' || d.readyState === 'QUEUED')) {
        d.readyState = 'CANCELED';
      }
    });
  }

  /** Static placeholder deployments `restorePlaceholder` made, by id. */
  readonly placeholders = new Set<string>();

  /** Like vercel.ts: a new static placeholder, READY, made production (unless ignored). */
  restorePlaceholder(projectId: string): Promise<{ deploymentId: string }> {
    return this.around('restorePlaceholder', () => {
      const p = this.project(projectId);
      this.counter += 1;
      const d: FakeDeployment = {
        id: `dpl_${this.counter}`,
        url: `https://${p.name}-${this.counter}.vercel.test`,
        readyState: 'READY',
        target: 'production',
        errorCode: undefined,
        errorMessage: undefined,
        commitSha: undefined,
        projectId: p.id,
        ref: '',
        sha: undefined,
        env: {},
      };
      this.deployments.set(d.id, d);
      this.placeholders.add(d.id);
      if (!this.placeholderIgnored) this.makeProduction(p, d.id);
      return { deploymentId: d.id };
    });
  }

  /** By id or by URL (with or without the scheme), like the API. */
  getDeployment(idOrUrl: string): Promise<VercelDeployment> {
    return this.around('getDeployment', () => {
      const host = idOrUrl.replace(/^https?:\/\//, '');
      const d =
        this.deployments.get(idOrUrl) ??
        [...this.deployments.values()].find((x) => x.url.replace(/^https:\/\//, '') === host);
      if (!d)
        throw new ServiceError('vercel', 'not_found', 'deployment not found', { status: 404 });
      return { ...d };
    });
  }

  getProject(nameOrId: string): Promise<VercelProject | null> {
    return this.around('getProject', () => {
      const p =
        this.projects.get(nameOrId) ?? [...this.projects.values()].find((x) => x.name === nameOrId);
      return p ? this.view(p) : null;
    });
  }

  pauseProject(projectId: string): Promise<void> {
    return this.around('pauseProject', () => {
      this.project(projectId).paused = true;
    });
  }

  waitForDeployment(id: string): Promise<VercelDeployment> {
    return this.around('waitForDeployment', () => {
      const d = this.deployments.get(id);
      if (!d) throw new ServiceError('vercel', 'not_found', 'deployment not found');
      if (d.readyState === 'BUILDING') d.readyState = this.nextState;
      if (d.readyState !== 'READY') {
        throw new ServiceError('vercel', 'deployment_failed', `deployment ${d.id} ended in ERROR`);
      }
      return { ...d };
    });
  }

  promoteToProduction(projectId: string, deploymentId: string): Promise<{ promoted: boolean }> {
    return this.around('promoteToProduction', () => {
      const p = this.project(projectId);
      if (p.productionDeploymentId === deploymentId) return { promoted: false };
      const d = this.deployments.get(deploymentId);
      if (!d || d.readyState !== 'READY') {
        throw new ServiceError('vercel', 'invalid_input', 'only READY deployments can be promoted');
      }
      this.makeProduction(p, deploymentId);
      return { promoted: true };
    });
  }

  attachSubdomain(projectId: string, slug: string): Promise<DomainResult> {
    return this.around('attachSubdomain', () => {
      const p = this.project(projectId);
      const domain = `${slug}.${this.clientsDomain}`;
      const created = !p.domains.has(domain);
      p.domains.add(domain);
      // A project domain serves the current production deployment.
      if (p.productionDeploymentId !== undefined) {
        this.pointAlias(domain, p.id, p.productionDeploymentId);
      }
      return { domain, verified: this.domainVerified, verification: [], created };
    });
  }

  /** Wait options of every `listProductionHosts` call, in order. */
  readonly hostWaits: Array<WaitOptions | undefined> = [];

  /** Same rule as vercel.ts: aliases whose record names this project and this deployment. */
  listProductionHosts(
    projectId: string,
    deploymentId: string,
    opts?: WaitOptions,
  ): Promise<string[]> {
    return this.around('listProductionHosts', () => {
      this.hostWaits.push(opts);
      const hosts = this.aliases
        .filter((a) => a.projectId === projectId && a.deploymentId === deploymentId)
        .map((a) => a.alias.toLowerCase())
        .filter((h) => isSiteHost(h));
      return [...new Set(hosts)].sort();
    });
  }

  /** Points `name` at a deployment of `projectId`; a name held by another project stays theirs. */
  pointAlias(name: string, projectId: string, deploymentId: string): void {
    const existing = this.aliases.find((a) => a.alias === name);
    if (!existing) this.aliases.push({ alias: name, projectId, deploymentId });
    else if (existing.projectId === projectId) existing.deploymentId = deploymentId;
  }

  /** Deployments of a project, in creation order. */
  deploymentsOf(projectId: string): FakeDeployment[] {
    return [...this.deployments.values()].filter((d) => d.projectId === projectId);
  }
}

// ---------------------------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------------------------

export type SandboxStep =
  'agent' | 'install' | 'build' | 'capture' | 'package-worker' | 'package-pages';

/** The Worker bundle the fake packaging writes. */
export const FAKE_WORKER_JS = 'export default { fetch() { return new Response("site"); } };\n';

export type AgentBehaviour = (workdir: string, options: SandboxRunOptions) => void | Promise<void>;

export class FakeRunner extends Recorder implements SandboxRunner {
  readonly config: ResolvedSandboxConfig;
  readonly runs: Array<{ step: SandboxStep; options: SandboxRunOptions }> = [];
  agent: AgentBehaviour = () => undefined;
  /** CLI result printed by the agent run. */
  agentStdout: string = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Updated the theme and the hero.',
    num_turns: 7,
    total_cost_usd: 0.42,
  });
  agentExitCode = 0;
  agentTimedOut = false;
  installExitCode = 0;
  buildExitCode = 0;
  /** Runs while a step executes (tests use it to rewrite the folder during the build). */
  duringBuild: ((workdir: string) => void | Promise<void>) | undefined;
  /** Exit codes of the next install / build runs, in order (then installExitCode / buildExitCode). */
  installExitCodes: number[] = [];
  buildExitCodes: number[] = [];
  /** Visual review capture: what it writes into its output folder, and its exit code. */
  capture: (outputDir: string, options: SandboxRunOptions) => void | Promise<void> = (dir) =>
    writeFakeCapture(dir);
  captureExitCode = 0;
  /** Cloudflare packaging (sandbox/package.ts): exit codes and a hook while each step runs. */
  packageWorkerExitCode = 0;
  packagePagesExitCode = 0;
  duringPackage: ((step: 'worker' | 'pages', workdir: string) => void | Promise<void>) | undefined;
  /** `.env.production` as each packaging step saw it (null: absent). */
  readonly packageEnvFiles: Array<{ step: 'worker' | 'pages'; content: string | null }> = [];
  /** Agent runs after the first one (the visual review pass); unset fields fall back to `agent*`. */
  reviewAgent: AgentBehaviour | undefined;
  reviewAgentExitCode: number | undefined;
  reviewAgentTimedOut: boolean | undefined;
  reviewAgentStdout: string | undefined;
  private agentRuns = 0;

  constructor(jobsRoot: string) {
    super();
    this.config = {
      image: `sha256:${'a'.repeat(64)}`,
      proxyImage: `sha256:${'b'.repeat(64)}`,
      reviewImage: `sha256:${'c'.repeat(64)}`,
      jobsRoot,
      dockerBinary: 'docker',
      uid: 1000,
      gid: 1000,
      runtime: undefined,
      gateway: { host: 'host.docker.internal', port: 8787 },
      egressHosts: { npm: ['registry.npmjs.org'] },
      egressNetwork: 'forge-egress-out',
      hostEnv: {},
      extraHostSecrets: [],
    };
  }

  private stepOf(options: SandboxRunOptions): SandboxStep {
    if (options.image === 'review') return 'capture';
    const [bin, sub] = options.command;
    if (bin === 'node' && sub === PACKAGE_SCRIPT) {
      return options.command[2] === 'worker' ? 'package-worker' : 'package-pages';
    }
    if ((bin === 'pnpm' || bin === 'npm') && (sub === 'install' || sub === 'ci')) return 'install';
    if ((bin === 'pnpm' || bin === 'npm') && sub === 'run') return 'build';
    return 'agent';
  }

  run(options: SandboxRunOptions): Promise<SandboxRunResult> {
    const step = this.stepOf(options);
    return this.around(`run:${step}`, async () => {
      this.runs.push({ step, options });
      let exitCode: number;
      let stdout: string;
      let timedOut = false;
      if (step === 'agent') {
        this.agentRuns += 1;
        const review = this.agentRuns > 1;
        await ((review ? this.reviewAgent : undefined) ?? this.agent)(options.workdir, options);
        exitCode = (review ? this.reviewAgentExitCode : undefined) ?? this.agentExitCode;
        stdout = (review ? this.reviewAgentStdout : undefined) ?? this.agentStdout;
        timedOut = (review ? this.reviewAgentTimedOut : undefined) ?? this.agentTimedOut;
      } else if (step === 'capture') {
        if (options.outputDir) await this.capture(options.outputDir, options);
        exitCode = this.captureExitCode;
        stdout = 'capture: done';
      } else if (step === 'install') {
        exitCode = this.installExitCodes.shift() ?? this.installExitCode;
        if (exitCode === 0)
          await mkdir(path.join(options.workdir, 'node_modules'), { recursive: true });
        stdout = exitCode === 0 ? 'Packages: +42' : 'ERR_PNPM_FETCH_404';
      } else if (step === 'package-worker' || step === 'package-pages') {
        const which = step === 'package-worker' ? 'worker' : 'pages';
        this.packageEnvFiles.push({
          step: which,
          content: await readFile(path.join(options.workdir, SITE_ENV_FILE), 'utf8').catch(
            () => null,
          ),
        });
        await this.duringPackage?.(which, options.workdir);
        exitCode = which === 'worker' ? this.packageWorkerExitCode : this.packagePagesExitCode;
        if (exitCode === 0) await writeFakePackage(which, options.workdir);
        stdout = exitCode === 0 ? `forge-${which} {}` : `forge-${which} failed`;
      } else {
        await this.duringBuild?.(options.workdir);
        exitCode = this.buildExitCodes.shift() ?? this.buildExitCode;
        // The Cloudflare check build is the static export (`out/`).
        const output = options.env?.FORGE_SITE_TARGET === 'cloudflare' ? 'out' : '.next';
        if (exitCode === 0) await mkdir(path.join(options.workdir, output), { recursive: true });
        stdout =
          exitCode === 0 ? 'Compiled successfully' : "Type error: Cannot find module './Hero'";
      }
      return {
        runId: `run-${this.runs.length}`,
        ok: exitCode === 0 && !timedOut,
        exitCode: timedOut ? 124 : exitCode,
        timedOut,
        oomKilled: false,
        killedReason: timedOut ? 'timeout' : null,
        durationMs: 10,
        stdout,
        stderr: '',
        truncated: { stdout: false, stderr: false },
        outputBytes: { stdout: stdout.length, stderr: 0 },
        egress: null,
      } satisfies SandboxRunResult;
    });
  }

  cleanupStale(): Promise<{ containers: number; networks: number }> {
    return this.around('cleanupStale', () => ({ containers: 0, networks: 0 }));
  }

  stepsRun(): SandboxStep[] {
    return this.runs.map((r) => r.step);
  }
}

/** What the template's packaging script writes (`.forge-worker/worker.js`, or the export `out/`). */
async function writeFakePackage(step: 'worker' | 'pages', workdir: string): Promise<void> {
  const put = async (rel: string, content: string) => {
    const target = path.join(workdir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  if (step === 'worker') {
    await rm(path.join(workdir, '.forge-worker'), { recursive: true, force: true });
    await put('.forge-worker/worker.js', FAKE_WORKER_JS);
    return;
  }
  await put('out/index.html', '<!doctype html><title>home</title>');
  await put('out/404.html', '<!doctype html><title>404</title>');
  await put('out/about.html', '<!doctype html><title>about</title>');
  await put('out/token/[tokenId].html', '<!doctype html><title>coin</title>');
  await put('out/_next/static/chunks/main-0a1b2c.js', 'console.log("site")');
}

// ---------------------------------------------------------------------------------------------
// Cloudflare
// ---------------------------------------------------------------------------------------------

export interface FakeVersion {
  id: string;
  annotations: VersionAnnotations;
  /** Bindings as sent (values included: tests check them). */
  bindings: Array<{ type: string; name: string; text?: string }>;
  modules: Array<{ name: string; content: string }>;
  assets: { paths: string[]; headers: string; runWorkerFirst: string[] } | null;
}

interface FakeScript {
  name: string;
  /** Creation time Cloudflare lists (`created_on`); undefined: not given. */
  createdOn?: string;
  versions: Map<string, FakeVersion>;
  /** Newest first. */
  deployments: WorkerDeployment[];
  subdomain: ScriptSubdomain;
}

/**
 * In-memory Cloudflare account: FORGE Workers, their versions and deployments, the workers.dev
 * route of each, custom domains. It never "lists" anything a site host could be read from: the
 * pipeline must derive it. `probe` answers like the real site would, from that state.
 */
export class FakeCloudflare extends Recorder implements PipelineCloudflareClient {
  readonly workersSubdomain = 'forgesites';
  readonly clientsDomain = 'clients.test';
  readonly zoneId = 'f'.repeat(32);
  /** Custom domains configured (`CF_CLIENTS_ZONE_ID`). */
  customDomains = false;
  readonly scripts = new Map<string, FakeScript>();
  readonly deleted: string[] = [];
  readonly domains: CustomDomain[] = [];
  /** Service a re-read of a custom domain reports instead of the real one (a moved record). */
  domainServiceOnRead: string | undefined;
  readonly probes: SiteProbeExpectation[] = [];
  /** Problems the next probes report, in order (then: computed from the state). */
  probeProblems: Array<string | null> = [];
  private seed = 0;
  private counter = 0;
  private readonly uploads = new Map<string, string[]>();

  /** Random bytes of the preview names (deterministic in tests). */
  randomBytes = (n: number): Uint8Array => {
    this.seed += 1;
    return Uint8Array.from({ length: n }, (_, i) => (i * 7 + this.seed * 13) % 256);
  };

  private script(name: string): FakeScript {
    const s = this.scripts.get(name);
    if (!s) {
      throw new ServiceError('cloudflare', 'not_found', 'This Worker does not exist', {
        status: 404,
        apiCode: CF_SCRIPT_NOT_FOUND,
      });
    }
    return s;
  }

  private newId(): string {
    this.counter += 1;
    return `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`;
  }

  private addDeployment(s: FakeScript, versionId: string, message?: string): WorkerDeployment {
    this.counter += 1;
    const deployment: WorkerDeployment = {
      id: `dep-${this.counter}`,
      createdOn: new Date(Date.UTC(2026, 10, 1, 0, 0, this.counter)).toISOString(),
      strategy: 'percentage',
      versions: [{ versionId, percentage: 100 }],
      message,
    };
    s.deployments.unshift(deployment);
    return deployment;
  }

  /** The version a script serves (test assertions). */
  served(name: string): FakeVersion | undefined {
    const s = this.scripts.get(name);
    const id = s?.deployments[0]?.versions[0]?.versionId;
    return id === undefined ? undefined : s!.versions.get(id);
  }

  /** Preview Workers of a launchpad (test assertions). */
  previewsOf(slug: string): string[] {
    return [...this.scripts.keys()].filter((n) => isPreviewOf(n, slug)).sort();
  }

  /** Every version uploaded to a script, oldest first (test assertions). */
  versionsOf(name: string): FakeVersion[] {
    return [...(this.scripts.get(name)?.versions.values() ?? [])];
  }

  /** A version of a FORGE job, uploaded and deployed directly (tests set up an account state). */
  seedVersion(
    name: string,
    annotations: VersionAnnotations,
    deploy = true,
    createdOn?: string,
  ): string {
    if (!this.scripts.has(name)) {
      this.scripts.set(name, {
        name,
        ...(createdOn !== undefined ? { createdOn } : {}),
        versions: new Map(),
        deployments: [],
        subdomain: { enabled: true, previewsEnabled: false },
      });
    }
    const s = this.scripts.get(name)!;
    const id = this.newId();
    s.versions.set(id, {
      id,
      annotations: { ...annotations },
      bindings: [],
      modules: [{ name: 'worker.js', content: FAKE_WORKER_JS }],
      assets: null,
    });
    if (deploy) this.addDeployment(s, id, annotations['workers/message']);
    return id;
  }

  listPreviewScripts(slug: string): Promise<ScriptSummary[]> {
    return this.around('listPreviewScripts', () =>
      this.previewsOf(slug).map((name) => ({
        name,
        createdOn: this.scripts.get(name)?.createdOn,
        modifiedOn: undefined,
      })),
    );
  }

  /** FORGE Workers of the account (the client never returns another script). */
  listScripts(opts: { prefix?: string } = {}): Promise<ScriptSummary[]> {
    return this.around('listScripts', () =>
      [...this.scripts.values()]
        .filter(
          (s) =>
            isForgeScriptName(s.name) &&
            (opts.prefix === undefined || s.name.startsWith(opts.prefix)),
        )
        .map((s) => ({ name: s.name, createdOn: s.createdOn, modifiedOn: undefined }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    );
  }

  getSubdomain(name: string): Promise<ScriptSubdomain> {
    return this.around('getSubdomain', () => ({ ...this.script(name).subdomain }));
  }

  /** Like the real client: the FORGE maintenance module, no binding, no asset, cut annotations. */
  uploadMaintenanceVersion(name: string, launchpadId: string): Promise<WorkerVersion> {
    return this.around('uploadMaintenanceVersion', () => {
      if (siteSlugOf(name) === null) {
        throw new ServiceError('cloudflare', 'invalid_input', 'production Worker only');
      }
      const s = this.script(name);
      const id = this.newId();
      s.versions.set(id, {
        id,
        annotations: cutAnnotations(launchpadId),
        bindings: [],
        modules: [{ name: MAINTENANCE_WORKER.name, content: String(MAINTENANCE_WORKER.content) }],
        assets: null,
      });
      return { id, number: s.versions.size, startupTimeMs: 1 };
    });
  }

  ensureScript(name: string): Promise<{ created: boolean }> {
    return this.around('ensureScript', () => {
      assertForgeScriptName(name);
      if (this.scripts.has(name)) return { created: false };
      const s: FakeScript = {
        name,
        versions: new Map(),
        deployments: [],
        subdomain: { enabled: false, previewsEnabled: false },
      };
      const id = this.newId();
      s.versions.set(id, {
        id,
        annotations: { ...STUB_ANNOTATIONS },
        bindings: [],
        modules: [{ name: 'stub.js', content: 'stub' }],
        assets: null,
      });
      this.scripts.set(name, s);
      this.addDeployment(s, id);
      return { created: true };
    });
  }

  deleteScript(name: string): Promise<boolean> {
    return this.around('deleteScript', () => {
      assertForgeScriptName(name);
      const existed = this.scripts.delete(name);
      if (existed) this.deleted.push(name);
      return existed;
    });
  }

  setSubdomain(name: string, setting: { enabled: boolean }): Promise<ScriptSubdomain> {
    return this.around('setSubdomain', () => {
      const s = this.script(name);
      s.subdomain = { enabled: setting.enabled, previewsEnabled: false };
      return { ...s.subdomain };
    });
  }

  uploadAssets(name: string, files: readonly AssetFile[]): Promise<UploadedAssets> {
    return this.around('uploadAssets', () => {
      this.script(name);
      const manifest = buildAssetManifest(files);
      this.counter += 1;
      const jwt = `completion-jwt-${this.counter}`;
      this.uploads.set(jwt, Object.keys(manifest.manifest).sort());
      return { jwt, files: manifest.count, uploaded: manifest.files.size };
    });
  }

  uploadVersion(name: string, input: VersionInput): Promise<WorkerVersion> {
    return this.around('uploadVersion', () => {
      const s = this.script(name);
      const bindings: FakeVersion['bindings'] = (input.bindings ?? []).map((b) => {
        const problem = projectEnvProblem(b.name, b.text);
        if (problem) throw new ServiceError('cloudflare', 'invalid_input', problem);
        return { type: b.type, name: b.name, text: b.text };
      });
      // Like the real client: decided by the Worker name.
      if (previewSlugOf(name) !== null) {
        bindings.push({ type: 'plain_text', name: SITE_PREVIEW_BINDING, text: '1' });
      }
      for (const rule of input.rateLimits ?? [])
        bindings.push({ type: 'ratelimit', name: rule.binding });
      let assets: FakeVersion['assets'] = null;
      if (input.assets) {
        const paths = this.uploads.get(input.assets.jwt);
        if (!paths) throw new ServiceError('cloudflare', 'invalid_input', 'unknown assets token');
        bindings.push({ type: 'assets', name: 'ASSETS' });
        assets = {
          paths,
          headers: input.assets.config.headers,
          runWorkerFirst: [...input.assets.config.runWorkerFirst],
        };
      }
      const id = this.newId();
      s.versions.set(id, {
        id,
        annotations: { ...input.annotations },
        bindings,
        modules: input.modules.map((m) => ({
          name: m.name,
          content: typeof m.content === 'string' ? m.content : Buffer.from(m.content).toString(),
        })),
        assets,
      });
      return { id, number: s.versions.size, startupTimeMs: 5 };
    });
  }

  getVersion(name: string, versionId: string): Promise<WorkerVersionDetail> {
    return this.around('getVersion', () => {
      const v = this.script(name).versions.get(versionId);
      if (!v) throw new ServiceError('cloudflare', 'not_found', 'version not found');
      return {
        id: v.id,
        number: undefined,
        annotations: {
          message: v.annotations['workers/message'],
          tag: v.annotations['workers/tag'],
        },
        bindings: v.bindings.map((b) => ({ type: b.type, name: b.name })),
      };
    });
  }

  getActiveDeployment(name: string): Promise<WorkerDeployment | null> {
    return this.around('getActiveDeployment', () => {
      const d = this.script(name).deployments[0];
      return d ? structuredClone(d) : null;
    });
  }

  deployVersion(
    name: string,
    versionId: string,
    opts: { message?: string } = {},
  ): Promise<WorkerDeployment> {
    return this.around('deployVersion', () => {
      const s = this.script(name);
      if (!s.versions.has(versionId)) {
        throw new ServiceError('cloudflare', 'invalid_input', 'version not found');
      }
      return structuredClone(this.addDeployment(s, versionId, opts.message));
    });
  }

  attachCustomDomain(slug: string): Promise<CustomDomain> {
    return this.around('attachCustomDomain', () => {
      if (!this.customDomains) throw new ServiceError('cloudflare', 'invalid_input', 'no zone');
      const hostname = `${slug}.${this.clientsDomain}`;
      const service = `lp-${slug}`;
      const existing = this.domains.find((d) => d.hostname === hostname);
      if (existing) {
        existing.service = service;
        return { ...existing };
      }
      this.counter += 1;
      const domain: CustomDomain = {
        id: `dom-${this.counter}`,
        hostname,
        service,
        zoneId: this.zoneId,
        zoneName: this.clientsDomain,
        environment: 'production',
        certId: undefined,
      };
      this.domains.push(domain);
      return { ...domain };
    });
  }

  listCustomDomains(filter: { hostname?: string; service?: string } = {}): Promise<CustomDomain[]> {
    return this.around('listCustomDomains', () =>
      this.domains
        .map((d) => ({ ...d, service: this.domainServiceOnRead ?? d.service }))
        .filter(
          (d) =>
            (filter.hostname === undefined || d.hostname === filter.hostname) &&
            (filter.service === undefined || d.service === filter.service),
        ),
    );
  }

  /** What an HTTPS probe of `exp.origin` would find, from the state of the account. */
  private servedProblem(exp: SiteProbeExpectation): string | null {
    const host = new URL(exp.origin).hostname;
    const tail = `.${this.workersSubdomain}.workers.dev`;
    let script: string | undefined;
    if (host.endsWith(tail)) {
      script = host.slice(0, -tail.length);
      if (!this.scripts.get(script)?.subdomain.enabled) return '/: status 404, expected 200';
    } else {
      script = this.domains.find((d) => d.hostname === host)?.service;
      if (script === undefined) return '/: fetch failed';
    }
    const version = this.served(script);
    if (!version?.assets) return '/: status 503, expected 200';
    const lines = version.assets.headers.split('\n');
    if (!lines.includes(`  Content-Security-Policy: ${exp.csp}`)) {
      return '/: content-security-policy differs from the expected policy';
    }
    if (exp.preview !== lines.includes('  X-Robots-Tag: noindex')) {
      return '/: x-robots-tag differs';
    }
    const previewBinding = version.bindings.some((b) => b.name === SITE_PREVIEW_BINDING);
    if (exp.preview !== previewBinding) return '/api/forge-probe: x-robots-tag differs';
    if (exp.assetPath !== null && !version.assets.paths.includes(exp.assetPath)) {
      return `${exp.assetPath}: status 404, expected 200`;
    }
    return null;
  }

  /** The site probe of the pipeline (`PipelineCloudflare.probe`). */
  probe = (exp: SiteProbeExpectation): Promise<SiteProbeResult> =>
    this.around('probe', () => {
      this.probes.push(exp);
      const scripted = this.probeProblems.length > 0 ? this.probeProblems.shift() : undefined;
      const problem = scripted !== undefined ? scripted : this.servedProblem(exp);
      return { ok: problem === null, problem, attempts: 1 };
    });
}

// ---------------------------------------------------------------------------------------------
// Gateway, signer, store
// ---------------------------------------------------------------------------------------------

export class FakeGateway extends Recorder implements AgentGateway {
  readonly issued: Array<{
    jobId: string;
    token: string;
    budgetUsd?: number;
    ttlMinutes?: number;
  }> = [];
  readonly revoked: string[] = [];
  /** What the gateway recorded for the job so far (`jobCostUsd`). */
  spentUsd = 0.42;

  issueToken(
    jobId: string,
    options: { budgetUsd?: number; ttlMinutes?: number } = {},
  ): Promise<string> {
    return this.around('issueToken', () => {
      const token = `forge_gw_${'t'.repeat(24)}${this.issued.length + 1}`;
      this.issued.push({ jobId, token, ...options });
      return token;
    });
  }

  revokeToken(token: string): Promise<void> {
    return this.around('revokeToken', () => {
      this.revoked.push(token);
    });
  }

  jobCostUsd(): Promise<number> {
    return this.around('jobCostUsd', () => this.spentUsd);
  }
}

export class FakeSigner extends Recorder implements PipelineSigner {
  configs = { launchpadConfig: LAUNCHPAD_CONFIG, launchpadCoinConfig: LAUNCHPAD_COIN_CONFIG };
  /** The prepare answer, `details` as the signer sends them (with the fields the builder drops). */
  prepared: SignerLaunchPrepareResponse = {
    partiallySignedTx: OWNER_TX,
    mint: LAUNCHPAD_COIN_MINT,
    details: {
      ...OWNER_TX_DETAILS,
      expectedTokensOut: '1000000',
      minimumTokensOut: '990000',
      referral: 'none',
    },
  };

  createConfigs(): Promise<{ launchpadConfig: string; launchpadCoinConfig: string }> {
    return this.around('createConfigs', () => ({ ...this.configs }));
  }

  prepareLaunchCoin(): Promise<SignerLaunchPrepareResponse> {
    return this.around('prepareLaunchCoin', () => structuredClone(this.prepared));
  }
}

export interface FakeJobActivity {
  /** Job id (the preview sweep reads jobs by id). */
  id?: string;
  launchpadId: string;
  status: string;
  updatedAt: string;
  failedStage?: string | null;
}

export class FakeStore extends Recorder implements SiteUpkeepStore {
  readonly launchpads = new Map<string, LaunchpadRecord>();
  readonly jobs: FakeJobActivity[] = [];

  add(lp: LaunchpadRecord): void {
    this.launchpads.set(lp.id, structuredClone(lp));
  }

  get(id: string): LaunchpadRecord {
    const lp = this.launchpads.get(id);
    if (!lp) throw new Error(`no launchpad ${id}`);
    return lp;
  }

  getLaunchpad(id: string): Promise<LaunchpadRecord | null> {
    return this.around('getLaunchpad', () => {
      const lp = this.launchpads.get(id);
      return lp ? structuredClone(lp) : null;
    });
  }

  /** Called right before a write applies (tests change the row concurrently here). */
  beforeWrite: ((id: string, patch: LaunchpadPatch) => void) | undefined;

  updateLaunchpad(id: string, patch: LaunchpadPatch, opts?: LaunchpadWriteOptions): Promise<void> {
    return this.around('updateLaunchpad', () => {
      // Same conditions as the PostgREST store.
      assertLaunchpadPatch(patch);
      const filter = launchpadStatusFilter(patch, opts);
      this.beforeWrite?.(id, patch);
      const lp = this.launchpads.get(id);
      if (!lp) throw new Error('launchpad not found');
      if (filter !== null) {
        const ok =
          filter === 'neq.disabled'
            ? lp.status !== 'disabled'
            : (opts?.expectStatus ?? []).includes(lp.status as BuilderLaunchpadStatus);
        if (!ok) throw new LaunchpadStatusChangedError();
      }
      Object.assign(lp, patch);
    });
  }

  /** One page of `rows` ordered by id, after the cursor (same contract as the store). */
  private page(rows: LaunchpadRecord[], limit: number, afterId?: string): LaunchpadRecord[] {
    return rows
      .filter((lp) => afterId === undefined || lp.id > afterId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(1, Math.trunc(limit)))
      .map((lp) => structuredClone(lp));
  }

  listDormant(cutoffIso: string, limit = 500, afterId?: string): Promise<LaunchpadRecord[]> {
    return this.around('listDormant', () =>
      this.page(
        [...this.launchpads.values()].filter(
          (lp) =>
            lp.status === 'live' &&
            ((lp.last_trade_at !== null && lp.last_trade_at < cutoffIso) ||
              (lp.last_trade_at === null && (lp.created_at ?? '') < cutoffIso)),
        ),
        limit,
        afterId,
      ),
    );
  }

  listWoken(cutoffIso: string, limit = 500, afterId?: string): Promise<LaunchpadRecord[]> {
    return this.around('listWoken', () =>
      this.page(
        [...this.launchpads.values()].filter(
          (lp) =>
            lp.status === 'sleeping' && lp.last_trade_at !== null && lp.last_trade_at >= cutoffIso,
        ),
        limit,
        afterId,
      ),
    );
  }

  listDisabled(limit = 500, afterId?: string): Promise<LaunchpadRecord[]> {
    return this.around('listDisabled', () =>
      this.page(
        [...this.launchpads.values()].filter((lp) => lp.status === 'disabled'),
        limit,
        afterId,
      ),
    );
  }

  hasJobActivity(launchpadId: string, sinceIso: string): Promise<boolean> {
    return this.around('hasJobActivity', () =>
      this.jobs.some(
        (j) =>
          j.launchpadId === launchpadId &&
          (j.updatedAt >= sinceIso ||
            !['live', 'failed', 'refunded', 'spec_ready'].includes(j.status) ||
            (j.status === 'failed' &&
              (BLOCKING_FAILED_STAGES as readonly string[]).includes(j.failedStage ?? ''))),
      ),
    );
  }

  findLaunchpadBySlug(slug: string): Promise<LaunchpadRecord | null> {
    return this.around('findLaunchpadBySlug', () => {
      const lp = [...this.launchpads.values()].find((l) => l.slug === slug);
      return lp ? structuredClone(lp) : null;
    });
  }

  getJobStates(ids: readonly string[]): Promise<JobState[]> {
    return this.around('getJobStates', () =>
      this.jobs
        .filter((j) => j.id !== undefined && ids.includes(j.id))
        .map((j) => ({
          id: j.id!,
          status: j.status,
          failedStage: j.failedStage ?? null,
          updatedAt: j.updatedAt,
        })),
    );
  }

  setStatus(id: string, status: LaunchpadStatus): void {
    this.get(id).status = status;
  }

  /** `site_host` as written (the builder never reads it back): undefined when never written. */
  siteHost(id: string): string | null | undefined {
    return (this.get(id) as LaunchpadRecord & { site_host?: string | null }).site_host;
  }
}

// ---------------------------------------------------------------------------------------------
// Temporary jobs root
// ---------------------------------------------------------------------------------------------

export async function makeJobsRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'forge-pipeline-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
