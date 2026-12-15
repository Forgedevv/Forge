# FORGE

FORGE builds a complete Meteora launchpad on Solana from a conversation.

A client describes the launchpad they want in a chat and pays about $33 in SOL. An AI agent codes their site, FORGE
creates their Meteora Dynamic Bonding Curve config, the client signs the launch of their coin, and the site goes
live. Every trade on the launchpad pays a share of fees to FORGE; that revenue buys back $FORGE.

## Status

- **Devnet**: the whole flow runs end to end (chat, payment, build, preview, approval, on-chain launch, live site,
  trading, fee claims, modifications, sleep and wake-up, cut of a disabled site).
- **Client sites** are hosted on Cloudflare Workers. The Vercel path is still selectable until it is removed
  (ticket CF-15), so some docs still describe both.
- **Mainnet**: not launched. Everything it needs is in [docs/MAINNET.md](./docs/MAINNET.md).

## How it works

```
client ──► apps/web (chat, payment, dashboard) ──► Supabase job queue
                                                     │
                                                     ▼
                                    apps/builder: AI agent in a sandbox, code scan,
                                    packaging, preview and live site on Cloudflare Workers
                                                     │ signed requests (HMAC)
                                                     ▼
                                    apps/signer: the only holder of FORGE keys
                                    (Meteora configs, launches, claims, refunds, buyback)
                                                     │
                                                     ▼
                                    Squads multisig (revenue, $FORGE)
```

Two rules shape the whole design:

1. **Money code is frozen or isolated.** Every transaction is built by `packages/core` (published with a pinned
   version); only `apps/signer`, on its own machine, signs with FORGE keys.
2. **The AI agent only touches visuals.** It runs in a container without secrets, and a scan refuses any change to
   the locked files, any new Solana address, any external script and any token approval.

Details: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) and [docs/SECURITY.md](./docs/SECURITY.md).

## Repository

```
apps/
  web/                 FORGE site: chat, quotes and payments, dashboard, RPC relay, API (Next.js)
  launchpad-template/  client site template (fork of Meteora's fun-launch), built for Cloudflare Workers
  builder/             job worker: AI gateway, sandbox, scan, visual review, Cloudflare publishing, site upkeep
  signer/              signer and treasury: configs, launches, claims, refunds, revenue, buyback, alerts
packages/
  shared/              shared types and zod schemas (the contracts between the apps)
  core/                transaction core: Meteora and Jupiter transactions and their validation
supabase/              database migrations and their tests
scripts/devnet-tests/  on-chain tests on devnet
docs/                  specifications and runbooks
tasks/                 the original brief of each component (history; the docs are the reference)
```

## Getting started

Requirements: Node.js 22 (`.nvmrc`) and pnpm 10 (`packageManager` in `package.json`).

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

These are the steps the CI runs on every pull request ([docs/CI.md](./docs/CI.md)); none of them needs a secret.
Each app has a `.env.example` listing its variables. Everything defaults to devnet: mainnet needs
`SOLANA_CLUSTER=mainnet-beta` set explicitly.

## Documentation

| File | Contents |
|---|---|
| [docs/PRODUCT.md](./docs/PRODUCT.md) | The product, the full flow with an example, prices, who receives what |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | Components, hosting, job flow, costs |
| [docs/INTERFACES.md](./docs/INTERFACES.md) | Contracts between the apps: schemas, API, database, jobs, environment variables |
| [docs/METEORA.md](./docs/METEORA.md) | What is verified about the Meteora SDK and Jupiter, with the limits |
| [docs/SECURITY.md](./docs/SECURITY.md) | Threats and their protections |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | Decisions made and questions still open |
| [docs/OPERATIONS.md](./docs/OPERATIONS.md) | Alerts, kill switches, sleep mode, manual handling |
| [docs/MAINNET.md](./docs/MAINNET.md) | Mainnet configuration: every variable per service, consistency rules, first boot, checklist |
| [docs/MONITORING.md](./docs/MONITORING.md) | External monitoring, dependencies to watch, model cost of a site |
| [docs/DEVNET_TESTS.md](./docs/DEVNET_TESTS.md) | The on-chain tests run on devnet |
| [docs/CI.md](./docs/CI.md) | What the CI runs and how to reproduce it locally |
| [docs/frontend/](./docs/frontend/README.md) | Design system of the FORGE site and of the client sites |

## Contributing

- Read [PLANEXECUTE.md](./PLANEXECUTE.md) first: it lists the rules every change must respect (who may sign, where
  addresses live, devnet by default, tests required).
- One branch per change, merged through a pull request with a green CI.
- Never commit a secret: they come from environment variables only, and `.env*` files are ignored.
- Code, comments, docs and commit messages are in English.

## Stack

TypeScript, pnpm and Turborepo, Next.js, Supabase (Postgres and Realtime), Solana with the Meteora Dynamic Bonding
Curve and Jupiter, Squads multisig, Cloudflare Workers and R2, Claude API for the design chat and the build agent.
