import type { SiteHostTrust } from '@forge/shared';
import type { CoinImageRehoster } from '../../coin-images';
import { harness as jobsHarness } from '../../jobs/__tests__/fakes';
import { createClaimsService } from '../claims';
import { createLaunchpadsHandlers } from '../handlers';
import { createModificationsService, type GatingResult } from '../modifications';
import { createReactivateService } from '../reactivate';
import { createRetryService } from '../retry';
import { createLaunchpadReads } from '../summary';
import { FakeClaimsChain } from './fake-chain';

export const NOW = Date.UTC(2026, 9, 11, 9, 0, 0);

/** Default image copy of the harness: any call fails the test (no image changed). */
const noImages = (): CoinImageRehoster => {
  throw new Error('unexpected coin image copy');
};

/** The workers.dev subdomain of the client sites in these tests (CF_WORKERS_SUBDOMAIN). */
export const WORKERS_SUBDOMAIN = 'forgesites';

export function launchpadsHarness(
  opts: {
    clientsDomain?: string | null;
    /** Overrides the trusted site hosts (default: CLIENTS_DOMAIN, the subdomain, Vercel). */
    siteHosts?: Partial<SiteHostTrust>;
    images?: () => CoinImageRehoster;
  } = {},
) {
  const base = jobsHarness();
  const chain = new FakeClaimsChain();
  const gate: { result: GatingResult | Error } = { result: { enabled: false, ok: true } };
  const gating = async (): Promise<GatingResult> => {
    if (gate.result instanceof Error) throw gate.result;
    return gate.result;
  };
  const handlers = createLaunchpadsHandlers({
    reads: createLaunchpadReads({
      store: base.store,
      chain,
      logger: base.logger,
      siteHosts: {
        clientsDomain: opts.clientsDomain === undefined ? 'sites.example.com' : opts.clientsDomain,
        workersSubdomain: WORKERS_SUBDOMAIN,
        trustVercelApp: true,
        ...opts.siteHosts,
      },
      now: () => NOW,
    }),
    claims: createClaimsService({ store: base.store, chain, logger: base.logger }),
    modifications: createModificationsService({
      store: base.store,
      logger: base.logger,
      gating,
      images: opts.images ?? noImages,
    }),
    reactivation: createReactivateService({
      store: base.store,
      logger: base.logger,
      now: () => NOW,
    }),
    retries: createRetryService({
      store: base.store,
      logger: base.logger,
      gating,
      now: () => NOW,
    }),
    rateLimiter: base.rateLimiter,
    logger: base.logger,
  });
  return { ...base, claimsChain: chain, gate, handlers };
}
