# SECURITY — threats and protections

Every protection below is **mandatory** in the MVP. Agents that touch one of these areas must implement and test it.

## 1. Client site booby-trapped by the agent

**Threat**: a client asks the agent to add a token approval request, replace our fee addresses, or inject an external script. The site becomes a phishing site hosted by us.

**Protections** (agent 4, with agent 2 for the template structure):
- `@forge/core` and `@forge/shared` installed from npm (`@forgedevv/core`, `@forgedevv/shared`) at an exact pinned version. The scan rejects any change to `package.json` on these dependencies (including overrides), any `patch-package`, any file in `node_modules`.
- The template clearly separates `src/forge/` (untouchable, wired to `@forge/core`) from the rest (design, pages, content).
- **Blocking scan before every push**:
  - no modification under `src/forge/` (which holds the mode gate and the mode pages), `src/pages/_app.*`, `src/pages/_document.*`, `src/pages/creator-fees.*`, `src/components/modes/**`, `forge.config.json#onchain` and `#mode`, `next.config.*` (security headers), `package.json#dependencies['@forge/core']`;
  - free-zone pages are static: no `getServerSideProps` or `getInitialProps`, no use of the response object (`res.end`, `res.write`, headers...), no second React root (`react-dom/client`);
  - no added base58 string of 32 to 44 characters (Solana address);
  - no external `<script src=`, no `fetch`/`import` to a domain outside the allowlist;
  - no use of `approve`, `setAuthority`, `createApproveInstruction`, `signAllTransactions` outside `src/forge/`;
  - no `eval`, `new Function`, `dangerouslySetInnerHTML` with dynamic content;
  - no hosting or build-chain file, wherever it is: `wrangler.toml|json|jsonc`, `open-next.config.*`, `_headers`, `_redirects`, `_routes.json`, `_worker.*`, `.assetsignore`, `.dev.vars*`, `.wrangler/`, `.open-next/`, `vercel.json`, `.vercel/` (the builder writes the hosting configuration itself; rule per file in `scan/paths.ts`);
  - rule `forge-toolchain-locked` (`scan/manifest.ts`): no change to the presence, section or version of `next`, `react`, `react-dom`, `esbuild`, `wrangler` or `@opennextjs/cloudflare` in `package.json`, since the sandbox build of the site is what gets published;
  - rule `cookie-access` (`scan/code.ts`): no `document.cookie` (on any receiver, read or write), no Cookie Store API (`cookieStore`), no `cookie` key in `Object.assign`. Every client site and preview lives under one registrable domain (`<sub>.workers.dev`: only `workers.dev` is a public suffix), so a cookie written by one site with `Domain=<sub>.workers.dev` would reach all the others. The other paths to the cookie setter (aliasing `document`, `Reflect`, `Object.defineProperty`, computed keys, `<meta http-equiv="set-cookie">`) were already refused, and the FORGE site Worker drops any `Set-Cookie` from its responses (assets and API routes);
  - no hosting platform domain is ever allowed for `fetch`, `import` or scripts, whatever the configuration says: `cloudflare.com`, `cloudflareinsights.com`, `cloudflareaccess.com`, `workers.dev`, `pages.dev`, `vercel.com`, `vercel.app` and the Vercel script hosts (`NEVER_ALLOWED_DOMAINS` in `scan/config.ts`).
- Strict Content-Security-Policy in the template (Jupiter domains, Helius via relay, R2). It is one pure function shared by the template and the builder (`packages/shared/src/site-csp.ts`). On Cloudflare the builder writes the `_headers` rules of every version itself (CSP, `nosniff`, `X-Frame-Options`, Referrer-Policy, Permissions-Policy, HSTS; `X-Robots-Tag: noindex` on previews), and the FORGE site Worker sends the same headers on its own responses. After a preview is published, the builder fetches it over HTTPS and refuses to show it unless the status, the exact CSP, `nosniff` on an asset and `noindex` are right (a failed probe deletes the preview); after a release the same probe only raises `site_unreachable`. The CSP has no Cloudflare or Vercel entry: the site is `'self'` and no beacon or `/cdn-cgi/` script is injected. Zone settings that rewrite HTML or inject scripts stay off (`docs/MAINNET.md` section 3.4).
- Preview approved by the client before any production release.

## 2. Anthropic API key exposed

**Protections** (agent 4): the real key stays on the host machine, in the gateway. The container receives `ANTHROPIC_BASE_URL` (gateway) + `ANTHROPIC_AUTH_TOKEN` (temporary token, budget `OPS.agentBudgetUsdPerJob`, expires at the end of the job). Monthly spending limit also set in the Anthropic console.

## 3. Agent's GitHub access

**Protections** (agent 4): organization GitHub App; temporary installation token, limited to the client's repo only, `contents:write` permission only. No access to the FORGE monorepo.
- One read sees one more repo: whether a client repo was created from the template (`template_repository`, which GitHub only fills for a token that can see the template) is read with a metadata-only token (`metadata:read`, nothing else, no write) scoped to that client repo plus the template repo.

## 4. Sandbox network egress

**Protections** (agent 4): Docker network with an egress allowlist: AI gateway, `github.com`, `registry.npmjs.org`. Everything else is denied. No host folder mounted outside the job's working folder.

**Packaging for Cloudflare Workers** (agent 4, `BUILDER_SITE_HOSTING=cloudflare`, `src/sandbox/package.ts`; commands and limits in `apps/builder/docker/README.md`): what is published is built again, after the scan and the check build, in a **fresh folder** written by the host from the scanned bytes (the job's commit for a preview, the release commit read back from GitHub for production), never in the folder where the agent's code already ran (a build can write anywhere in it, `node_modules` included).
- Three runs, each with the least privilege: a frozen, script-less install (npm registry only); the bundle of the FORGE site Worker, no network, which only reads files (no site code runs); the static export of the pages, no network, which does run the site's code. The host reads `.forge-worker/worker.js` and hashes it right after the second run, so the export can no longer change the Worker.
- No secret enters any run. The only `.env*` file of the folder during the export is FORGE's `.env.production` (public values only, never the relay token), written by the host and removed right after; any other `.env*` file refuses the packaging, because `next build` would read it.
- Everything the runs leave is untrusted bytes (`cloudflare/artifacts.ts`): only `.forge-worker/worker.js` (alone in its folder) and `out/**` are read, entry by entry with `lstat` and `O_NOFOLLOW`; symlinks, special files, hidden names, `_headers`, `_redirects`, `_routes.json`, `_worker.js`, an `api` entry at the top of `out/`, and too many or too large files are refused. The metadata of the version (bindings, `_headers`, compatibility date and flags) is built by the host, never read from the output. A Worker above the FORGE size cap (20 MiB uncompressed, well under Cloudflare's 64 MiB) or a version whose startup takes more than 400 ms is refused and never deployed.
- `api.cloudflare.com` is never part of an egress preset (`egressHostProblem` in `sandbox/policy.ts` refuses it whatever the operator configures); the upload happens from the host.

**Visual review capture** (agent 4, `BUILDER_VISUAL_REVIEW=on`, off by default): after the first agent pass of a new site has been scanned and built, a separate container renders it so a second pass can fix what it sees.
- It runs the agent's site (`next start`) and a headless Chromium, so it gets the strictest run: review image only (`FORGE_SANDBOX_REVIEW_IMAGE`, pinned, no agent CLI), network `none` (loopback only; the runner refuses the review image with any other network or with a secret), the same hardening flags and resource limits as every sandbox run, the job folder mounted read-only, and one fresh output folder (inside the jobs root, separate from the job folder) as the only writable host path. In the browser, every external request is intercepted: the Jupiter data API gets empty lists, the rest fails, and no host name resolves.
- Its output is untrusted: the host reads only the expected file names, never through a link, with size caps; the report is parsed with zod and checked against the contract (pages, viewports, sizes); each PNG is checked chunk by chunk and rebuilt from its critical chunks; every string is cut short and reduced to a safe character set before it reaches the agent.
- The second pass runs like the first (gateway only, job token, what is left of the job budget, capped). Its review input (`.forge-review/`) is removed before the scan, then the same scan against the same baseline and the same install and build run again. Any failure of the review (capture, agent, scan, build, time, budget) keeps the first pass, already scanned and built; the files of the two passes are never mixed.

## 5. Theft of a creator wallet key

**Threat**: a pool's creator role is **transferable** (`transferPoolCreator`). A stolen key = the whole creator share diverted forever.

**Protections** (agent 5):
- One creator wallet per launchpad, keys encrypted at rest (`SIGNER_KEYSTORE_PASSPHRASE`), only on VPS 2.
- The signer never calls `transferPoolCreator`. On-chain monitoring alerts immediately (Telegram) if a creator transfer appears on one of our pools.
- Creator wallets keep only enough to pay transaction fees; everything claimed goes straight to the multisig.

## 6. Signer called by anyone

**Protections** (agent 5): API reachable only from VPS 1's IP (firewall), HMAC-signed requests bound to the method, the path, a timestamp, a single-use nonce and the body, and the signer **rereads everything in Supabase** (job, spec, confirmed payment) instead of trusting the request body.

## 7. Treasury drained

**Protections**: Squads multisig. Current decision (owner, 2026-10-17, `docs/DECISIONS.md` D36): at launch the vault has two keys of the owner (main wallet and backup wallet) with a threshold of 1, plus the buyback bot as a member without permission; more members come later. The original proposal was 2 signatures out of 3. Residual risk: with a threshold of 1, one compromised owner key can move everything the vault holds, so keep the two keys on separate devices and raise the threshold when members are added (2 as soon as a second person or an independent key joins). The buyback bot only has a daily spending limit to its own wallet.

## 7b. Revenue wallet hot key (D34)

**Threat**: the revenue wallet's key lives in the signer keystore (VPS 2), like the cashbox's. A compromise of the machine exposes what the wallet holds, and a bug in the job could send its balance elsewhere.

**Protections** (agent 5):
- The wallet only ever holds about one day of revenue: the job forwards everything above a small reserve to the multisig every day (`SIGNER_REVENUE_INTERVAL_HOURS`), and the key is never used for anything else.
- The forward is a single policy-checked transfer whose destination is pinned to `FORGE_MULTISIG_VAULT` before signing; the unwrap is pinned instruction by instruction (ephemeral account seeded from the wallet, transfers only into it, closed only to the wallet); the swaps go through the conversion policy (allowlist and simulation). Any other transaction is refused before the keystore signs.
- Fail-closed startup on mainnet-beta: the key, `FORGE_PLATFORM_FEE_WALLET` and the owner of the Meteora referral account must agree with `FORGE_REVENUE_WALLET`. Kill switch `revenue_paused` (fail closed), read again before every signature.
- The outflow watcher treats the wallet like the cashbox (vault as the only allowed destination, token accounts included), and the job alerts on any native drop it cannot explain by its own fees.

## 8. Buyback front-run by bots (MEV)

**Protections** (agent 5): small amounts, random times, capped slippage (1%), never a predictable amount.

## 9. Abuse of the agent and of costs

**Protections**: modification quota, payment before each job, budget and timeout per job (`OPS`), rate limit on the design chat.

## 10. Forged payment

**Protections** (agent 3): `POST /api/payments/confirm` verifies the transaction on-chain: signer = session wallet = launchpad owner (`spec.ownerWallet`), recipient = cashbox, exact quoted amount, memo `forge:job:<jobId>`, quote not expired, signature never used before.

## 11. RPC relay abused

**Protections** (agent 3): JSON-RPC method allowlist with strict params, per-IP rate limit weighted per method, bounded request and response size.
- `getRecentPrioritizationFees` (the priority fee of every transaction core builds) is served to every tier, sleeping sites included (their creator fee claim is priced): no params, or one list of at most 32 writable accounts, nothing else; it weighs 2 units.
- `getProgramAccounts` is refused in every shape but two: the creator pools query of the creator fee claim (Meteora SDK `getPoolsByCreator`): the DBC program, a pool account discriminator at offset 0 and exactly one 32-byte creator key at offset 104, base64 data, no dataSlice, dataSize, withContext or extra filter; and the config pools query of the on-chain coin list fallback (SDK `getPoolsByConfig`): the same shape with the key at offset 72, served to the server-token tier only (a client site's `/api/coins` route, which caches it for all its visitors; a browser, sleeping or anonymous caller gets "method not allowed"). They weigh 20 and 30 units (an account read weighs 1) and keep the response size cap. Any other shape answers "method not allowed".
- Callers: the FORGE site, draft and live client sites, previews awaiting approval, and sleeping client sites. A sleeping site's origin gets only the methods of the creator fee claim (D29); the server-token tier (client server routes, uploads) serves draft and live launchpads only.
- Client site origins are exact (D30, D37): `https://<slug>.<CLIENTS_DOMAIN>`, or `https://<site_host>` where `launchpads.site_host` is the production host the builder recorded for the launchpad. On Cloudflare that host is **derived from the launchpad's own slug**, never read from a list: `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev` or `<slug>.<CLIENTS_DOMAIN>`. A `*.<our subdomain>.workers.dev` name can only be created by the FORGE Cloudflare account, so there is no look-alike name to defend against, and a corrupted row cannot make a host speak for another launchpad: on read, a recorded host is trusted only when it is exactly one of those two forms for the row's own slug (`trustedSiteHost` in `packages/shared`), and the database refuses any other `workers.dev` form (migration 0018: exactly `lp-<slug of the row>.<one label>.workers.dev`, no `xn--` label, never a preview name). Any other value is ignored. A hostname is never matched by pattern. Previews awaiting approval keep their own rule: the exact origin of `jobs.preview_url` while the job is `preview_ready`, and only when its host is exactly `pv-<slug>-<12 characters of [a-z2-7]>.<CF_WORKERS_SUBDOMAIN>.workers.dev` for that launchpad; the job leaving `preview_ready` revokes it. Until CF-15 only, with `FORGE_TRUST_VERCEL_HOSTS=on` (devnet; the web refuses `on` on mainnet-beta), a recorded `<one label>.vercel.app` host and a Vercel preview are also trusted. When the database cannot be read, the relay keeps trusting recorded hosts from its last snapshot for 2 minutes at most (slugs: 15 minutes). The upload route accepts the same recorded host as the signed `auth.host`.
- **Client address**: every per-IP limit keys on the address the proxy in front of the app sets. Behind the Cloudflare tunnel only `cf-connecting-ip` is read (`FORGE_TRUSTED_PROXY=cloudflare`, required in production: the readiness check fails otherwise), because Cloudflare passes `x-vercel-forwarded-for`, `x-real-ip`, `true-client-ip` and `x-forwarded-for` through as the client wrote them. The app listens on `127.0.0.1` only, so nothing reaches it around the tunnel. The client sites' own Worker does the same for `/api/upload` (it drops those headers and uses `cf-connecting-ip`), but its per-IP limits live in memory per isolate and are best effort: FORGE enforces the real limits behind the route.
- **Shared Cloudflare egress address**: every Cloudflare Worker, of every customer, reaches the web with the same `cf-connecting-ip` (measured `2a06:98c0:3600::103` in spike CF-00), so a per-IP bucket would be one bucket for all the sites, and for any attacker's Worker. Calls that carry a valid site server token (relay server tier, coin uploads) are therefore limited **per launchpad, keyed on the token**, never on the IP (`RPC_RELAY_SERVER_UNITS_PER_MINUTE`, `RPC_RELAY_SERVER_SENDS_PER_MINUTE`, `UPLOAD_PRE_LIMITS`); the per-IP limits only bind callers without a valid token. The server class is shared fairly so that a few flooded sites never starve the others (one launchpad at most 10 % of the class, past a 2 % fair share it draws on an overflow capped at 50 %: `rpc/limits.ts` `serverShares`), and the site Worker rate-limits each client of a site (`cf-connecting-ip` bucket) before its API routes call the relay (`SITE_RATE_LIMITS` of packages/shared). On the zone that fronts the web, do not enable Bot Fight Mode and skip the Browser Integrity Check for `/api/rpc` and `/api/launchpads/*/uploads*`, or server calls without a browser User-Agent may be challenged (`docs/MAINNET.md` section 3.4).

## 11a. Cloudflare account and API token of the client sites (D37)

**Threat**: the token that publishes the sites is account-wide (`Workers Scripts:Edit`): stolen, it rewrites every client site, and a build container that held it would put it within reach of code written by the AI agent.

**Protections** (agent 4, with the operator):
- The token lives on the builder host only (`FORGE_CF_API_TOKEN`, deliberately not named `CLOUDFLARE_API_TOKEN` so no `wrangler` run on the host picks it up). `NEVER_IN_SANDBOX` refuses `FORGE_CF_API_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CF_API_TOKEN` and `CLOUDFLARE_API_KEY` by name and by value, outputs are redacted, and the API client never puts it in an error message, a retry event or a log. Workers Builds is never used: its build container would hold the token, and a push would deploy.
- A Cloudflare account **dedicated to the client sites**, with no FORGE service in it, a FORGE address (the version and deployment metadata expose the account's `author_email` through the API), a token limited to that account, with zone permissions only on the `CLIENTS_DOMAIN` zone, a client IP filter set to the builder VPS, and a rotation every quarter (`docs/MAINNET.md` section 3.4 lists the permissions).
- The API client only accepts FORGE names (`lp-<slug>`, `pv-<slug>-<suffix>`): it can never read or delete another Worker of the account. Annotations (`forge1:<jobId>:<sha>`, `forge1:mode-<mode>:<sha>`, `forge1:cut:<launchpadId>`) can only be written with the builder's token, which is why the approved commit, the idempotent re-run and the "already cut" check can rely on them.
- The builder refuses to start on a token that is not active, a `workers.dev` subdomain that is not `CF_WORKERS_SUBDOMAIN`, or a zone that is not `CLIENTS_DOMAIN` on the account.
- Deleting a Worker is the only way to stop a preview, and a version cannot be deleted: native version-preview URLs are therefore always off (`previews_enabled: false`, the only value the client sends), one Worker per job carries each preview, and the preview Workers are deleted when the site goes live, when the job ends or is refunded, when the site is cut, and by the hourly sweep.

## 11b. Priority fees used to drain a wallet

**Threat**: a compromised server or a bug sets a huge compute unit price (or a second price, a heap frame request...) on a transaction a user or a FORGE wallet signs: the priority fee is burnt from the fee payer, nothing in the instructions shows it.

**Protections** (core, with agents 2, 3 and 5):
- One builder of the price, in `@forge/core` (`priority-fee.ts`): a percentile of the recent fees of the transaction's writable accounts, floor, cap per compute unit and cap per transaction (user transactions: at most 1,000,000 micro-lamports per CU and 0.0005 SOL; hard ceilings 10 lamports per CU and 0.01 SOL). A failed read prices at the floor, it never removes the cap.
- Every check that reads instruction lists accepts Compute Budget instructions in their exact form only: no account, `SetComputeUnitLimit` or `SetComputeUnitPrice`, at most one of each, bounded: core `checkComputeBudgetInstructions` and `verifyLaunchCoinTransaction` (0.01 SOL), the FORGE site's browser checks (0.01 SOL), the template's browser checks (its own cap, 0.0005 SOL; a price without a limit is refused), the signer policies (1 lamport per CU, 0.001 SOL; a price without a limit is counted for 1.4M CU).
- Shown before signing: the template's trade quote shows the most the priority fee can be (0.00015 SOL per swap) and counts it in the total; its coin creation and claim summaries show the fee computed from the transaction itself.

## 12. Scam launchpads

**Protections**: terms of use; per-launchpad `disabled` flag that cuts the site (we host it). On Cloudflare (D24, D37) the builder deploys a maintenance version written by FORGE on the production Worker (static 503 page, `cache-control: no-store`, `noindex`, CSP `default-src 'none'`, no client code, no binding so no relay token, no asset), turns native preview URLs off and deletes every preview Worker; a site counts as cut only when its Worker serves exactly one version annotated `forge-cut` / `forge1:cut:<launchpad id>`, with previews off and none left. It needs no build and is allowed while `deploys_paused` is set, so it works even when the client's code is broken, and a sweep every 15 minutes checks every disabled launchpad. Until CF-15 on Vercel it deploys the maintenance page and pauses the Vercel project instead. The coin stays on-chain but the site disappears. Re-enabling is manual: status back to `live`, then `--reenable <slug>` on Cloudflare (`docs/OPERATIONS.md`).
