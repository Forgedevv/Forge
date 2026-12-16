# DECISIONS

Kept up to date by the lead session. Agents read it, do not modify it.

## Made

| # | Decision | Detail |
|---|---|---|
| D1 | Chain and engine | Solana + Meteora Dynamic Bonding Curve, no smart contract of our own |
| D2 | Creation price | $33 in SOL (~0.3 SOL), price fixed in dollars |
| D3 | Modifications | 2 included, then $5.50 each |
| D4 | Agent failure | 2 attempts, then automatic refund |
| D5 | Agent access | hold a fixed amount of $FORGE (~$100), reviewed weekly, rechecked on each use |
| D6 | FORGE creator share | 25% on each launchpad's coin, FORGE is its creator |
| D7 | Platform fee | 30 bps on our buy button before graduation; 50 bps Jupiter integrator fee after (Jupiter keeps 20%, FORGE keeps 0.4%). Amended 2026-10-17: was 30 bps, but Jupiter Ultra, which the plugin calls, only accepts a referral fee of 50 to 255 bps (verified 2026-10-17) |
| D8 | Trading revenue | 100% $FORGE buyback, no burn, tokens held in the treasury |
| D9 | Fallback rule | if creations no longer cover fixed costs, 10 to 20% of trading revenue goes to the cashbox (manual decision) |
| D10 | Builder agent | codes the design of each launchpad, one repo + one Cloudflare Worker per client (was one Vercel deployment, amended by D37) |
| D11 | Client interface | chat on the FORGE site |
| D12 | Infra | client sites on Cloudflare Workers (D37; Vercel until CF-15) + `apps/web` on its own VPS behind a Cloudflare tunnel + 2 Hetzner VPS (builder / signer separate) + Supabase + Helius + Squads. Amended 2026-11-08 by D37: this was Vercel for the web and the client sites |
| D13 | $FORGE launch | on the FORGE launchpad built by our agent, after the MVP is validated on mainnet |
| D14 | $FORGE team share | first buy of 3 to 5% of the supply, announced, locked for a period |
| D15 | Currency | SOL only in the MVP |
| D16 | Migration threshold | 10 SOL |
| D17 | Deferred | the agent's X account, custom domains, legal advice, written team agreement |
| D19 | Partner fees | `feeClaimer` = `leftoverReceiver` = the client wallet on both configs; the client claims partner fees from the dashboard. The signer only claims FORGE's creator share (launchpad coin) to the multisig |
| D20 | Payments | the client pays the exact quoted amount with the memo `forge:job:<jobId>`; overpayments and late payments are recorded for manual refund |
| D21 | Client sites | client sites receive only public values (RPC through the FORGE relay, uploads through FORGE presigned URLs) plus their own relay token: as variables of the client's Vercel project until CF-15, as Worker bindings on Cloudflare (D37). Git-triggered deployments do not exist, only the builder deploys: Vercel projects are not linked to Git, a Worker created through the API has no Git integration, and Workers Builds is never connected |
| D22 | First buy | at most 10 SOL (the 10 SOL migration threshold) |
| D18 | Failure after approval | a failure at the on-chain or deployment step is neither retried nor refunded automatically: alert + manual handling (configs may have been created) |
| D23 | Launchpad coin creation fee | the launchpad coin config has `poolCreationFee` = 0; the launchpad config keeps the client's `poolCreationFeeSol` |
| D24 | Disabled launchpads | the site and its old previews must stop serving, whatever the client's code does. On Cloudflare (D37) the builder deploys a maintenance version written by FORGE (static 503 page, no client code, no binding, no asset) at 100 % on `lp-<slug>`, turns the native preview URLs off and deletes every `pv-<slug>-*` Worker; it needs no build, so it works with a broken site and while `deploys_paused` is set. Until CF-15 on Vercel, it deploys the maintenance page and also pauses the Vercel project |
| D25 | Payment anomalies | late, mismatched, duplicate and released-launchpad payments are stored in `payment_anomalies` and refunded by hand (completes D20) |
| D26 | `@forge/core` distribution | published publicly on npm under the `@forgedevv` scope (`@forgedevv/core`), pinned to an exact version in each client repo; no registry token reaches client projects |
| D27 | Migrated pool fee | fixed 0.25% after graduation (`FixedBps25`) |
| D28 | Client previews | public behind an unguessable URL: on Cloudflare (D37) a Worker of their own, `pv-<slug>-<12 random base32 characters>` (60 bits) on `workers.dev`, never a version of the production Worker; an unguessable Vercel URL until CF-15 |
| D29 | Claims while sleeping | coin creators can still claim their creator fees while a launchpad is sleeping: the sleeping page keeps the claim widget |
| D30 | Client site host | the builder records the exact host of a released site in `launchpads.site_host`; the relay, the upload route, the dashboard and the coin metadata trust that exact host only, with the launchpad's status rules, and never by pattern. Amended 2026-11-08 by D37: on Cloudflare the host is **decided in advance from the slug and written right after the deployment**, with no list to read and no wait (`pipeline/site-host.ts`): `<slug>.<CLIENTS_DOMAIN>` when custom domains are configured (`CF_CLIENTS_ZONE_ID`), else `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev`. Readers trust exactly those two forms for the row's own slug (`trustedSiteHost` of `@forge/shared`); a `*.<our subdomain>.workers.dev` name can only be created by the FORGE account, so a wrong row cannot point at another site. Until CF-15, `<one label>.vercel.app` (the alias the builder read from the Vercel API) is also trusted while `FORGE_TRUST_VERCEL_HOSTS` is on (devnet only, refused on mainnet-beta); look-alike Vercel project names are the reason it is never trusted by pattern |

| D31 | Referral accounts | superseded by D34: the Meteora referral WSOL account and the Jupiter referral account belong to the revenue wallet, and client sites receive `NEXT_PUBLIC_FORGE_REVENUE_WALLET` instead of the vault |
| D32 | Fees after graduation | the signer claims the fees of the FORGE creator's permanently locked DAMM v2 position to the multisig, like the DBC creator share before graduation; the position itself is never moved or unlocked |
| D33 | Buyback funding | the buyback bot is a multisig member with no permission and a daily SOL spending limit whose only destination is itself; the team sets the amount (D8) |
| D34 | Revenue wallet | the vault can only move native SOL without a multisig signature (D33's spending limit), so the non-native trading revenue goes to a signer-held **revenue wallet** (keystore role `revenue`, `FORGE_REVENUE_WALLET`): it is the platform fee wallet (`FORGE_PLATFORM_FEE_WALLET` must be it), holds the Meteora referral WSOL account and is the partner of the Jupiter referral account. A signer job (`revenue`) unwraps the WSOL, converts the other balances to SOL through Jupiter (mainnet) and forwards the native SOL above a small reserve to the vault every day, journaled per forward with a breakdown by source (`meteora_referral`, `jupiter_referral`, `platform_fee`, `other`); the buyback budget (D8) reads that journal. The hot key holds about one day of revenue; the forward destination is pinned to the vault by the signing policy; `revenue_paused` stops it. Client sites receive `NEXT_PUBLIC_FORGE_REVENUE_WALLET` and refuse a swap whose referral account is held by anyone else or whose platform fee wallet is not it. Client payments (cashbox sweeps) are not trading revenue and never go through it. Supersedes D31 |
| D35 | Buyback budget | all of the trading revenue is bought back as $FORGE (D8), at most **5 SOL per UTC day** (`BUYBACK_DAILY_CAP_LAMPORTS` = 5 000 000 000 on mainnet; the code default stays 0); what a day leaves out is bought on the following days. The budget is the **revenue backlog**, read from the signer's own journals and never from a balance: the revenue forwards (D34) plus the creator claims the vault received (DBC creator share before graduation, DAMM v2 position fees after, D32), finalized only and from the go-live instant `BUYBACK_REVENUE_SINCE` on, minus the buyback's own spending-limit withdrawals (D33) since that instant. Client payments (cashbox sweeps) are never bought back. A budget the signer cannot establish (instant unset, journal unreadable, corrupt entry) is 0 for the run with a high alert, never a guess; a cap the day's orders could not place is refused at startup. Completes D8 and D34 |
| D36 | Squads members and threshold | decided by the owner on 2026-10-17 (answers Q1): at launch the vault has two keys of the owner (the main wallet and a backup wallet) with a **threshold of 1**, plus the buyback bot as a member with no permission (D33); more members will be added later. Known risk: the owner is the only human, so one compromised owner key can move everything the vault holds (the backup key is a second copy to protect, not a second signature). Rule: raise the threshold as soon as members are added (2 as soon as a second person or an independent key joins) and keep the two owner keys on separate devices. Supersedes the 2-of-3 proposal of Q1 |
| D37 | Client sites on Cloudflare Workers, design B | decided 2026-11-08 (spec `SPEC-CLOUDFLARE.md` and spike CF-00): client sites and previews move from Vercel to Cloudflare Workers, a Cloudflare account dedicated to them; Vercel Pro (20 $/month) is never taken, Workers Paid (5 $/month) replaces it. **Design B**: the template is exported statically (`next build`, `output: 'export'`) and served as Worker static assets, next to one small Worker written by FORGE that only answers `/api/coins`, `/api/upload`, the coin page shell and the 404; no code of the AI agent runs server side, and the security headers come from FORGE (the `_headers` rules of the version metadata, built by the builder from the shared CSP), never from an adapter. Not OpenNext (design A), although it passed the spike: it couples the build to each Next patch, builds correctly on Linux only, drags a beta toolchain (a `sharp` bundling bug), runs the agent's UI code in the Worker that holds the relay token, runs the Worker on every page view (a cold isolate cost 179 to 281 ms of CPU; `/api/coins` p90 405 ms against 37 ms in B) and counts every view as a billable request, where B serves pages and assets for free and without a Worker. **Where it is built**: in the builder sandbox (no network, no secret), from a fresh folder written from the scanned bytes; it is **published from the host** by a Cloudflare API client, and the API token never enters a container and never reaches `api.cloudflare.com` from a sandbox (egress unchanged). Workers Builds is rejected: its build container would hold an account-wide token within reach of the agent's code, and a push would deploy (against D21). **Names and hosts**: `lp-<slug>` per launchpad, `pv-<slug>-<12 random base32>` per job, deleted when the site goes live, the job ends or the site is cut; native version-preview URLs stay off (a version cannot be deleted, so enabling them would expose every old design); host rules in D30. **Cut, sleep**: D24 and D29 keep their meaning; a cut is a FORGE maintenance version, sleep and wake-up are a new version of the same Worker. **Web**: `apps/web` stays on its VPS behind a named Cloudflare tunnel (in-memory rate limits stay exact with one process; its secrets stay out of the account hosting client code); the client address is `cf-connecting-ip` only (`FORGE_TRUSTED_PROXY=cloudflare`). **Plan**: size is not a constraint (Cloudflare accepts 64 MiB uncompressed on both plans, the real API Worker is about 1.5 MiB), but the CPU limit of the free plan (10 ms per request) does not fit the two API routes: Workers Paid is taken from the devnet acceptance run (CF-14) and is required before mainnet. **Transition**: no double hosting at run time; `BUILDER_SITE_HOSTING` (`vercel` default, `cloudflare`) and `FORGE_TRUST_VERCEL_HOSTS` exist only until CF-15, which removes all Vercel code and applies migration 0019 before mainnet. Supersedes the Vercel parts of D10, D12, D21, D24, D28 and D30 |

## Open (to be decided by the team)

| # | Question | Blocks |
|---|---|---|
| Q1 | Multisig members and number of signatures. Decided 2026-10-17, see D36 (the original proposal was 2 of 3) | closed |
| Q2 | Who advances the startup costs (~$150 then ~$110/month) | account opening |
| Q3 | Final FORGE name and domains (FORGE + a domain separate from client sites) | domain setup (the `CLIENTS_DOMAIN` zone on the Cloudflare account of the sites, D37) |
| Q4 | Tool to lock the client's first buy (Streamflow, Jupiter Lock...) and duration | end of the MVP (not blocking to start) |
| Q5 | First test clients | mainnet tests |
| Q6 | Who handles support | public launch |
| Q7 | Public launch date | planning |

## Devnet test results

| Test | Result | Plan B applied |
|---|---|---|
| 1. Meteora referral | PASS — the referral gets exactly 20% of the protocol share (40,000 / 160,000 lamports on a 1,000,000 fee); partner share unchanged. `poolCreationFee = 0` accepted on-chain | none |
| 2. Creator share | PASS — the creator gets 25.00% of the non-protocol fees and can claim them to another address; after migration to DAMM v2 the creator's permanently locked position keeps earning fees (claimed to the multisig stand-in) | none |
| 3. Client first buy | PASS — one transaction: FORGE creator + mint partially sign, the client signs last and pays; the first buy pays the minimum fee under a 99% anti-sniper schedule | none |
| 4. Platform fee | PASS — 30 bps SOL transfer + referral swap in one transaction (buy 754 bytes, sell 722 bytes, limit 1,232) | none |

Run on devnet on 2026-10-07; reports with Solscan links are in `scripts/devnet-tests/reports/`. Fake $FORGE (devnet): `ES4otaE7FckJGJEKwpk3noaCZBt4FQZhuhWqUDdhuBEF` (6 decimals).

Findings to apply in `@forge/core`:
- `FORGE_PLATFORM_FEE_WALLET` (and any fresh fee recipient) must already be rent-exempt, otherwise the whole swap transaction fails: check it at startup.
- `createPoolWithFirstBuy`: the pool creator **and** the mint sign; the client is the fee payer and the buyer.
- DBC events come through self-CPI (event authority), not log lines; in `evtSwap`, `tradingFee` is partner + creator only.
- Migration is scriptable (`migrationDammV2CreateMetadata` through the SDK's program object, then `migrateToDammV2`); the production threshold stays 10 SOL.
- Confirm transactions by polling `getSignatureStatuses` (websocket subscriptions get rate-limited).
- Never hard-code rent: read `getMinimumBalanceForRentExemption`.
