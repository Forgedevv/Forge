# @forge/builder

The builder worker (VPS 1): it picks up jobs, has the site-coding agent work in a sandbox,
scans its changes, builds the site, pushes to the client repository, deploys previews on Vercel
and asks the signer to wire up Meteora. Task sheet: `tasks/04-BUILDER.md`; sandbox and images:
`docker/README.md`; threat model: `docs/SECURITY.md`; configuration: `.env.example`.

## Cloudflare hosting (in progress)

Client sites move to Cloudflare Workers (`SPEC-CLOUDFLARE.md`, design B: static Next export served
as Worker assets, plus a small FORGE-written API Worker). `src/cloudflare/` holds the API client
(versions, deployments, `workers.dev` routes, custom domains, scripts), the assets upload
(manifest, session, buckets, completion token), the Worker names and version annotations, the
FORGE maintenance and stub Workers, and the start-up checks. The token is used from the host only:
the sandbox can neither receive it nor reach `api.cloudflare.com`. With
`BUILDER_SITE_HOSTING=cloudflare` the builder checks the account at start-up (active token,
`workers.dev` subdomain, zone) and the pipeline publishes on Cloudflare:

- preview (`building`): the check build is the static export; the committed bytes are packaged
  in a fresh folder (`src/sandbox/package.ts`, docker/README.md) and published on a Worker of
  their own, `pv-<slug>-<12 random base32>`, annotated `forge1:<jobId>:<sha>`, probed over HTTPS
  (exact CSP, `nosniff`, `noindex`) before `preview_url` is returned
  (`src/pipeline/cloudflare-preview.ts`);
- release (`deploying`): the approved commit is read from the preview Worker's annotation, the
  release commit is packaged and deployed on `lp-<slug>` (launchpad and `deploys_paused` read
  again right before), and `site_host` is the host derived from the slug
  (`lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev`, or `<slug>.<CLIENTS_DOMAIN>` with a zone),
  written right after the deployment, with no listing and no wait; the launchpad's previews are
  then deleted (`src/pipeline/cloudflare-release.ts`);
- sleep and wake-up (`src/sleep.ts`, `src/pipeline/cloudflare-mode.ts`): the `mode` commit on
  the default branch is packaged in a fresh folder and deployed on `lp-<slug>` as a version
  annotated `forge1:mode-<mode>:<sha>`, with the live site's bindings; `deploys_paused` is read
  again before the commit, the version and the deployment, the launchpad right before the
  deployment; `site_host` does not change. Each packaging takes a build slot
  (`src/build-slots.ts`): the worker takes one per job before claiming it, so jobs and sleep
  packagings never exceed `BUILDER_CONCURRENCY` together;
- cut of a disabled launchpad (`src/disable.ts`, decision D24), at startup and every
  `BUILDER_DISABLED_SWEEP_MINUTES`, also while `deploys_paused` is set: the FORGE maintenance
  version (static 503 page, no client code, no binding, no asset) is deployed on `lp-<slug>`
  without any build, native preview URLs are turned off (`workers.dev` and a custom domain stay:
  they serve the maintenance page), every `pv-<slug>-*` is deleted, then `mode: disabled` is
  committed when deploys are not paused. A site counts as cut only when `lp-<slug>` serves
  exactly one version annotated `forge-cut` / `forge1:cut:<its launchpad id>`, native preview
  URLs are off and no preview is left;
- re-enable, by the team, after setting `launchpads.status` back to `live`:
  `pnpm --filter @forge/builder exec tsx src/index.ts --reenable <slug>` commits `mode: live`,
  packages and deploys it like a wake-up (refused while `deploys_paused` is set), then exits. It
  runs next to the builder process, outside its build slots;
- sweep of orphan previews (`src/cloudflare/sweep.ts`), every hour: a `pv-*` Worker is kept while
  the job its version names is in flight, or failed at the on-chain or deploy stage less than 14
  days ago; a preview that serves no job's version (a stub left by a crash) is kept 3 hours after
  its creation; everything else is deleted.

In Cloudflare mode the upkeep tasks run on their own timers (`src/upkeep.ts`): the cut never waits
behind a sleep cycle.

## Vercel deployments

Client projects on Vercel are not linked to GitHub. To deploy a commit, the builder lists its
tree with the GitHub App (read-only token scoped to the client repo), uploads the files Vercel
does not hold yet and creates the deployment from that file list, with the commit sha in the
deployment metadata. Vercel never needs access to the organization: no Vercel GitHub app, and the
Hobby plan's refusal of private organization repositories does not apply. Symlinks and submodules
are refused; file count and sizes are capped; an earlier deployment of the same commit that has
not failed is reused. Details: the module comment of `src/vercel.ts`.

## Visual review (`BUILDER_VISUAL_REVIEW=on`)

Off by default. When on (and `FORGE_SANDBOX_REVIEW_IMAGE` is set), a new site gets a second
agent pass after the first one has been scanned and built: the built site is rendered in a
headless browser with no network (`/`, `/create-pool`, `/about`, `/creator-fees`, desktop
1440x900 and mobile 390x844 with real device emulation), the screenshots and a measured layout
report (horizontal overflow per element) go to the agent in `.forge-review/`, and its result goes
through the same scan and build. Any failure keeps the first pass. Code:
`src/pipeline/review/`, prompt: `src/prompts/review.ts`.

## Local site test tool

A development tool, never used in production, that reproduces the building step on a laptop
without Docker, GitHub, Vercel, the chain or payments: the same template
(`prepare-template-repo.mjs`), `forge.config.json`, prompts, agent argv, scan and capture script
as the pipeline.

Needs: `pnpm install`, `pnpm --filter @forge/shared --filter @forge/core build`, the agent CLI
installed and logged in (for `agent`, `review`, `all`), and Chrome or Edge (for `capture`;
`--browser <path>` if it is not found). Use absolute paths, and an output folder outside the
repository (the tool refuses one inside).

Quick start, with a brief such as
`{"name": "Neko Pad", "slug": "neko-pad", "theme": {"primaryColor": "#FF2D95", "accentColor": "#00E5FF", "darkMode": true, "tagline": "...", "designNotes": "..."}, "launchpadCoin": {"name": "Neko", "symbol": "NEKO", "description": "..."}}`:

```
pnpm --filter @forge/builder site-test prepare --brief /abs/briefs/neko.json --out /abs/sitetest/neko
pnpm --filter @forge/builder site-test agent --out /abs/sitetest/neko
pnpm --filter @forge/builder site-test capture --out /abs/sitetest/neko
```

Or everything at once: `site-test all --brief <file> --out <new folder>` (prepare, agent, scan,
capture, review, scan, capture again, then prints where to look).

| Command   | What it does                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare` | Standalone template into `<out>/site`, `forge.config.json` from the brief (other spec fields get valid dummies, a random owner key), baseline and prompts (`<out>/prompts`). The output folder must be empty. |
| `agent`   | First pass with the local CLI, exact production argv (file tools only), model `claude-sonnet-5-5` (`--model`). Prints turns, cost, duration and summary; raw result in `<out>/agent-pass1.json`.              |
| `scan`    | The production gate (`gateTree`: scan, `forge.config.json` check, file modes) against the baseline. It leaves out only what the tool itself created, and says so.                                             |
| `serve`   | Links the template's installed dependencies into the site, writes a devnet `.env.local` whose RPC relay is a local proxy to `https://api.devnet.solana.com`, runs `next dev` (port 3100) until Ctrl+C.        |
| `capture` | Runs the pipeline's capture script with a local Chrome or Edge on the site (starting `serve` if needed) into `<out>/capture-<time>/`, and checks the output like the pipeline.                                |
| `review`  | Copies the latest capture into `.forge-review/`, runs the second pass with the review prompt, then removes `.forge-review/`.                                                                                  |

Options: `--port` (default 3100), `--rpc-port` (default 3101), `--model`, `--agent-bin`,
`--max-turns`, `--browser`, `--capture <dir>`. Ports 3001, 3002 and 8899 are always refused.

Differences with production, on purpose: the agent runs with your local CLI login and no
container (file tools only, but run only briefs you trust); the site runs in `next dev` on the
template's installed dependencies instead of a frozen install and `next build`, with public devnet
values in `.env.local`; the browser is your Chrome or Edge instead of the review image's Chromium.
