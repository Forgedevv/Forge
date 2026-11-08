# @forge/launchpad-template

The client launchpad site that FORGE generates for each customer. Next.js (Pages Router), wired to
Meteora's Dynamic Bonding Curve and Jupiter.

## Attribution

Forked from the `fun-launch` scaffold of [MeteoraAg/meteora-invent](https://github.com/MeteoraAg/meteora-invent)
(MIT License, Copyright (c) 2025 Meteora, see `LICENSE.md`).

- Upstream commit: `dd77ef3d5aede3f0ff21d566d052097200417f5e`
- Upstream path: `scaffolds/fun-launch`

## Structure

| Path | Zone | Content |
|---|---|---|
| `forge.config.json` | config | Site config (`docs/INTERFACES.md` section 3). The builder edits `theme` and `content` only. |
| `src/forge/` | LOCKED | Config loader, security headers, and everything that touches the network, the chain or money. See `src/forge/README.md`. |
| `src/theme/` | free | CSS variables driven by `forge.config.json#theme`. |
| `src/content/` | free | Texts driven by `forge.config.json#content`. |
| `src/components/`, `src/pages/` | free | UI. They import from `src/forge` for anything dynamic. `src/components/AppShell.tsx` holds the global layout and design. |
| `src/pages/creator-fees.tsx`, `src/forge/pages/` | LOCKED | Creator fee claim page (`/creator-fees`), a one-line re-export of the locked page. |
| `src/pages/_app.tsx`, `src/pages/_document.tsx` | LOCKED | App entry: FORGE providers, the mode gate (`src/forge/ModeGate.tsx`) and the free-zone `AppShell`. |
| `src/pages/api/` | server, LOCKED | `coins` (on-chain coin data) and `upload` (coin preparation). They answer 503 unless the site is `live`. On Cloudflare they run in the FORGE site Worker (`src/forge/worker/`). |
| `scripts/` | monorepo only | `prepare-template-repo.mjs` (not part of the template repository). |

## Modes

`forge.config.json#mode`: `live`, `sleeping` or `disabled`. The mode is read only from
`forge.config.json` by the locked `src/forge/ModeGate.tsx` (never from `src/content`). In the last two
modes it renders a static page from `src/forge/modes/` only (no app shell, no wallet provider, no data
provider, no RPC, no Jupiter script) and the API route answers 503.

## Scripts

`pnpm dev`, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm lint`, and for Cloudflare:
`pnpm build:worker` (the FORGE site Worker bundle) and `pnpm build:cloudflare` (the Worker bundle,
then the static export of the pages). See "Hosting".

## Hosting

Sites move from Vercel to Cloudflare Workers (design B: a static export of the pages and a small
Worker written by FORGE). Until the Vercel host is removed (CF-15), both builds work:

- **Vercel** (`pnpm build`, unchanged): `next build` with server output; Next serves the pages and
  the two API routes and applies the security headers (`src/forge/next-config.ts`, `headers()`).
- **Cloudflare** (`FORGE_SITE_TARGET=cloudflare`): the packaging runs offline, without wrangler:
  1. `node src/forge/worker/build.mjs worker`: esbuild bundles `src/forge/worker/index.ts` into
     `.forge-worker/worker.js`, one ES module. The bundle may only hold `src/forge/`,
     `src/pages/api/`, `forge.config.json` and installed packages (checked on every build), imports
     only Node.js modules Workers provides, and inlines nothing from the environment or a `.env`
     file. No site code runs during this step.
  2. `node src/forge/worker/build.mjs pages`: `next build` with `output: 'export'` into `out/`
     (images not optimised, no `headers()`, API routes not exported). `/token/[tokenId]` is exported
     as one shell page that reads the mint in the browser. A page that needs a server
     (`getServerSideProps`) fails this build. This step runs the site's code (prerendering): the
     Worker bundle must come from step 1 run where step 2 could not touch it.

  Each step prints one summary line (`forge-worker {...}`, `forge-pages {...}`: files, bytes).
  FORGE uploads `out/` as the Worker's static assets and `worker.js` as its module. The version
  metadata is built by the FORGE builder, never read from the repository: compatibility flags
  `nodejs_compat` (required) and `global_fetch_strictly_public`, the `ASSETS` assets binding with
  `run_worker_first: ["/api/*"]`, the security headers of the assets (`_headers` rules from
  `siteHeadersFile` of `@forge/shared`), and the site variables as `plain_text` bindings (the
  relay token as `secret_text`). `FORGE_SITE_PREVIEW=1` on a preview Worker adds `noindex`.

The FORGE site Worker (`src/forge/worker/site-worker.ts`) only sees what is not an asset:
`/api/coins` and `/api/upload` (the handlers of `src/pages/api/`, unchanged, behind a small
`Request`/`Response` adapter), `/token/<mint>` (the coin page shell), other `/api` paths (404) and
missing pages (the exported 404 page). Every response carries the same security headers as the
assets. `GET /api/coins` answers are kept in the Cloudflare cache for their `s-maxage`.

Client IP behind Workers: `cf-connecting-ip` only (IPv6 by /64). Cloudflare passes
`x-forwarded-for`, `true-client-ip` and the like through as the client wrote them; the Worker drops
them before the handlers run. The per-IP limits of `/api/upload` live in memory and are best
effort (each Workers isolate counts on its own); FORGE enforces the real limits behind the route,
keyed by the site's server token. All Workers reach FORGE from one shared Cloudflare address, so
the token, not the IP, identifies a site's server.

## Money logic

Swaps, fee claims and pool reads come from `@forge/core` (`workspace:*` in the monorepo, an exact
version in the template repository):

- `src/forge/trade/core-adapter.ts`: wrappers over `quoteSwap` / `buildBuyTx` / `buildSellTx` and
  the graduation read. The Meteora referral and the 0.3% platform fee are added by the core.
- `src/forge/claims/core-adapter.ts`: wrappers over `listCoinsOfCreator` and `buildCreatorClaimTx`
  (the receiver is the connected wallet).
- `src/forge/create/launch-builder.ts`: coin launch on the launchpad config (creator = payer =
  buyer). It reuses the core constants and quote inputs but keeps its own SDK call, because the core
  has no builder for this case yet.

Every transaction is verified again in the browser (`src/forge/*/verify.ts`) before the wallet is
asked to sign. The browser has no `process.env`, so the FORGE fee accounts are handed to the core
explicitly, from the public `NEXT_PUBLIC_*` variables below.

## Environment

See `.env.example`. The site holds no secret: every variable is injected by FORGE and public, except
the optional server-only `FORGE_RPC_RELAY_TOKEN` (a rate limit tier, nothing more).
`NEXT_PUBLIC_*` values are inlined in the browser bundle at build time.

| Variable | Use |
|---|---|
| `SOLANA_CLUSTER`, `NEXT_PUBLIC_SOLANA_CLUSTER` | `devnet` (default) or `mainnet-beta`; anything but an explicit `mainnet-beta` is devnet |
| `NEXT_PUBLIC_FORGE_RPC_RELAY_URL` | FORGE RPC relay, the only RPC endpoint (browser and server) |
| `NEXT_PUBLIC_FORGE_API_URL` | FORGE API base URL for coin uploads (defaults to the relay origin) |
| `FORGE_RPC_RELAY_TOKEN` | optional, server only (never `NEXT_PUBLIC_`): per-launchpad token sent by `/api/upload` and `/api/coins` as `X-Forge-Relay-Token` to the relay and the upload endpoint (rate limit tier; the relay serves the config pool scan of `/api/coins` to this tier only) |
| `NEXT_PUBLIC_POOL_CONFIG_KEY` | launchpad pool config(s), filters the coin lists |
| `R2_PUBLIC_URL`, `NEXT_PUBLIC_R2_PUBLIC_URL` | public base URL of coin images and metadata (read only) |
| `NEXT_PUBLIC_FORGE_JUPITER_REFERRAL_ACCOUNT` | Jupiter integrator fee account (50 bps after graduation; a named referral account of Jupiter's Ultra project) |
| `NEXT_PUBLIC_FORGE_PLATFORM_FEE_WALLET` | recipient of the 0.3% platform fee on curve swaps and on the first buy of a coin created on the site |
| `NEXT_PUBLIC_FORGE_METEORA_REFERRAL_ACCOUNT` | Meteora referral token account used by curve swaps |
| `NEXT_PUBLIC_FORGE_REVENUE_WALLET` | optional: FORGE revenue wallet; when set, a curve swap is refused unless the Meteora referral account is held by it and the platform fee wallet is that wallet |

`FORGE_JUPITER_REFERRAL_ACCOUNT`, `FORGE_PLATFORM_FEE_WALLET` and `FORGE_METEORA_REFERRAL_ACCOUNT`
are the server-side names of the same addresses. The FORGE fee accounts are read from the build-time
`NEXT_PUBLIC_*` values only (`src/forge/trade/core-adapter.ts`, `src/forge/create/platform-fee.ts`):
no code of the site can pass other ones. The site only trades the coins of its own two configs
(`forge.config.json#onchain`), checked on-chain before every quote.

## API

Two server routes. `GET /api/coins` serves this launchpad's coins read on-chain (lists, or one
coin with `?mint=`) in the Jupiter data API shape: the fallback when the data API is down, and the
only coin data source on devnet (contract in `src/forge/data/onchain/handler.ts`). It reads the
chain through the FORGE RPC relay with the server token, caches its answers (`s-maxage`: the CDN
on Vercel, the Cloudflare cache through the site Worker on Workers) and answers empty data when no
relay is set.

`POST /api/upload` (coin preparation) holds no storage key and sends nothing to the chain:

1. the browser sends the image, the metadata and a signed wallet proof;
2. the route validates them, uploads the files through the FORGE upload endpoint
   (`POST <FORGE API>/api/launchpads/<slug>/uploads`, presigned URLs), and builds the pool
   transaction with `@forge/core` (`buildUserCoinLaunchTx`; a first buy pays the 0.3% FORGE
   platform fee), reading the chain through the FORGE RPC relay;
3. the browser verifies the transaction, the wallet signs it, and the browser sends it through the
   RPC relay and confirms it by polling `getSignatureStatuses`.

There is no send-transaction route.

## Publishing the template

The template is published as a standalone repository, built from this folder by
`scripts/prepare-template-repo.mjs`. The script only writes files into an output folder: it never
runs git, never pushes, never tags and never publishes. Pushing the output is a manual step.

```
node scripts/prepare-template-repo.mjs --out ../template-out \
  --pin @forge/core=0.2.0 --pin @forge/shared=0.2.0

# preview without writing anything:
#   --dry-run
```

The output differs from this folder as follows:

- every `workspace:*` dependency is replaced by an npm alias of its public package
  (`npm:@forgedevv/core@x.y.z`) at the exact version given with `--pin` (the script fails if one is
  missing or not an exact `x.y.z`). The pins of `@forge/core` and `@forge/shared` must be the
  versions of `packages/core/package.json` and `packages/shared/package.json`: the template builds
  against the core it was tested with;
- there is no `.npmrc` (`--registry` and `--scope` are refused): no registry setting and no token;
- `vercel.json` contains `{ "git": { "deploymentEnabled": false } }`, so a push to the template
  repository never deploys it (kept until the Vercel host is removed, CF-15);
- what FORGE needs to package the site for Cloudflare is always there (`src/forge/worker/`,
  `src/forge/next-config.ts`, the `build:worker` and `build:cloudflare` scripts, an exact `esbuild`
  dev dependency): the script fails otherwise. Build output (`out/`, `.forge-worker/`), wrangler
  state and config (`.wrangler/`, `wrangler.toml|json|jsonc`) and local Worker secrets
  (`.dev.vars*`) never reach it, like every `.env*` file but `.env.example`. `.gitignore` keeps
  them out of the repository too;
- `tsconfig.json` no longer extends the monorepo base, and `typescript` is added to the dev
  dependencies;
- tests, test tooling (`vitest`, Testing Library, `jsdom`), the monorepo lint config, test mocks and
  fixtures, caches and local env files are left out, together with the `test` and `lint` scripts.

## Changes from upstream

- Workspace package, exact-pinned dependencies, strict TypeScript (only `noUncheckedIndexedAccess` relaxed).
- `@solana/wallet-adapter-wallets` replaced by the Phantom and Solflare adapters (the bundle breaks
  server-side rendering because of a Ledger ESM import).
- The S3 client is removed: uploads go through the FORGE upload endpoint, the site holds no storage key.
- API routes read their environment lazily so `next build` works without secrets.
- Lint: root flat config with the upstream relaxed rules (`no-explicit-any`, `no-unused-vars`, ...).
