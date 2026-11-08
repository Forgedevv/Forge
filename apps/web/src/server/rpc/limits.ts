/*
 * Rate limits of the RPC relay: weighted token buckets.
 *
 * Every HTTP request costs REQUEST_OVERHEAD unit, then each JSON-RPC call costs its method weight
 * (methods.ts). `sendTransaction` additionally draws from a dedicated, much smaller bucket.
 *
 * Buckets per caller tier (handler.ts). An Origin header is not an identity (any non-browser
 * client can send one), so it never buys a larger per-IP budget:
 * - browser (allowed Origin) and anonymous (no Origin, no token): the SAME per-client-IP bucket
 *   (`ip:<ip>`, IPv6 by /64) + the ceiling of the caller's class;
 * - server (valid X-Forge-Relay-Token): per launchpad slug + the ceiling of the server class,
 *   never per IP. Client sites run on Cloudflare Workers, and every Worker of every Cloudflare
 *   customer reaches this app with the same `CF-Connecting-IP` (2a06:98c0:3600::103, one /64
 *   bucket): keyed on its IP, any Worker, an attacker's included, could drain the budget of every
 *   client site. The token names the launchpad and is the only key of these calls.
 *   Fair share inside the server class (`serverShares`): anyone can make a site's server routes
 *   call the relay (they are public pages' API routes), so a few flooded sites must not starve
 *   the others. One slug never gets more than `SERVER_SLUG_MAX_SHARE` of the class ceiling (its
 *   `server:<slug>` bucket is capped to it). Within its fair share (`server-fair:<slug>`,
 *   `SERVER_FAIR_SHARE` of the ceiling) a slug draws on the class ceiling alone; past it, it also
 *   draws on one overflow bucket shared by every slug over its share (`global:server-overflow`,
 *   `SERVER_OVERFLOW_SHARE` of the ceiling). Flooded sites together thus spend at most the
 *   overflow plus their fair shares, and the rest of the class ceiling stays for the sites within
 *   theirs (with the defaults: at least half of it for up to 25 flooded sites at once).
 * Class ceilings (enforced, `global:<class>`): the FORGE site (and localhost outside production),
 * client sites (recorded client and sleeping sites, previews), server-token callers, anonymous
 * callers. Each class has its own ceiling, so traffic of one class (e.g. rotating IPs without an
 * Origin) can never spend the budget of another and cut the FORGE site or the client sites off.
 * Alert-only buckets (never refuse, only log when exceeded): per origin, and all anonymous
 * traffic. Enforcing them would let anyone drain a site's origin bucket (or the anonymous one)
 * by sending its Origin header, and deny service to its real visitors.
 *
 * `RelayRateLimitStore` is the seam for a shared store (Redis / Upstash with a Lua script doing the
 * same all-or-nothing draw). The in-memory store below is per server process: the web runs as one
 * Node process on its server, so the limits are exact; several processes would each count
 * separately until a shared store is plugged in.
 */

export interface BucketRule {
  /** Burst size (units). */
  capacity: number;
  /** Sustained rate (units per second). */
  refillPerSecond: number;
}

/**
 * Caller classes, each with its own enforced ceiling:
 * - `forge`: the FORGE site's origin (and localhost outside production);
 * - `sites`: client sites (draft, live or sleeping, at their slug or recorded host) and previews;
 * - `server`: server-token callers (client sites' server routes);
 * - `anonymous`: neither an Origin nor a token (only when RPC_RELAY_ANONYMOUS is on).
 */
export type CallerClass = 'forge' | 'sites' | 'server' | 'anonymous';

export const CALLER_CLASSES: readonly CallerClass[] = ['forge', 'sites', 'server', 'anonymous'];

export interface RelayLimits {
  /** Per client IP, browser and anonymous tiers alike. */
  ip: BucketRule;
  /** Alert-only: logged when one origin exceeds it, never refused. */
  origin: BucketRule;
  /** Per launchpad on the server tier (capped to `SERVER_SLUG_MAX_SHARE` of `globalServer`). */
  server: BucketRule;
  /** Fair share of one launchpad in the server class (`SERVER_FAIR_SHARE` of `globalServer`). */
  serverFairShare: BucketRule;
  /**
   * What launchpads over their fair share draw on, all together (`SERVER_OVERFLOW_SHARE` of
   * `globalServer`).
   */
  globalServerOverflow: BucketRule;
  /** Alert-only: logged when all anonymous traffic together exceeds it, never refused. */
  anonymousGlobal: BucketRule;
  /** sendTransaction calls per browser / anonymous caller (client IP). */
  sendPerCaller: BucketRule;
  /** sendTransaction calls per launchpad on the server tier. */
  sendServer: BucketRule;
  /** Enforced ceiling of the FORGE site class. */
  globalForge: BucketRule;
  /** Enforced ceiling of the client sites class. */
  globalSites: BucketRule;
  /** Enforced ceiling of the server-token class. */
  globalServer: BucketRule;
  /** Enforced ceiling of the anonymous class. */
  globalAnonymous: BucketRule;
}

/** The enforced ceiling of a caller class. */
export function classCeiling(limits: RelayLimits, callerClass: CallerClass): BucketRule {
  switch (callerClass) {
    case 'forge':
      return limits.globalForge;
    case 'sites':
      return limits.globalSites;
    case 'server':
      return limits.globalServer;
    case 'anonymous':
      return limits.globalAnonymous;
  }
}

/** Units charged for every HTTP request, valid or not. */
export const REQUEST_OVERHEAD = 1;
/** Largest number of units one HTTP request may cost (checked before any upstream call). */
export const MAX_REQUEST_COST = 60;
/** Largest number of sendTransaction calls in one HTTP request. */
export const MAX_SENDS_PER_REQUEST = 2;

const perMinute = (units: number, burstSeconds: number): BucketRule => ({
  capacity: Math.max(MAX_REQUEST_COST, Math.round((units / 60) * burstSeconds)),
  refillPerSecond: units / 60,
});

const sendsPerMinute = (sends: number, burst: number): BucketRule => ({
  capacity: Math.max(MAX_SENDS_PER_REQUEST, burst),
  refillPerSecond: sends / 60,
});

/** Total of the class ceilings, units per minute (RPC_RELAY_GLOBAL_UNITS_PER_MINUTE). */
export const DEFAULT_GLOBAL_UNITS_PER_MINUTE = 60_000;
/** Burst of a class ceiling, in seconds of its sustained rate. */
const CLASS_BURST_SECONDS = 10;

/**
 * Share of the total each class gets by default. Client sites carry the trading traffic; the FORGE
 * site serves the dashboard and launches; server routes are uploads and coin creation; anonymous
 * callers get the least (they are off by default in production).
 */
export const CLASS_SHARES: Readonly<Record<CallerClass, number>> = {
  forge: 0.25,
  sites: 0.5,
  server: 0.15,
  anonymous: 0.1,
};

/** Ceiling of a class sharing `totalUnitsPerMinute`. */
export function classCeilingRule(
  callerClass: CallerClass,
  totalUnitsPerMinute: number,
): BucketRule {
  return perMinute(totalUnitsPerMinute * CLASS_SHARES[callerClass], CLASS_BURST_SECONDS);
}

/** Largest share of the server class ceiling one launchpad may spend (its `server:<slug>` cap). */
export const SERVER_SLUG_MAX_SHARE = 0.1;
/** Share of the server class ceiling each launchpad draws on without touching the overflow. */
export const SERVER_FAIR_SHARE = 0.02;
/** Share of the server class ceiling all launchpads over their fair share draw on, together. */
export const SERVER_OVERFLOW_SHARE = 0.5;
/** Burst of the fair-share buckets, in seconds of their sustained rate. */
const SERVER_SHARE_BURST_SECONDS = 30;

const unitsPerMinute = (rule: BucketRule): number => rule.refillPerSecond * 60;

/**
 * The server-tier buckets sized from the server class ceiling (`globalServer`): the per-launchpad
 * rule capped to `SERVER_SLUG_MAX_SHARE` of it, the fair share and the overflow. A per-launchpad
 * rule already below the cap is kept as it is.
 */
export function serverShares(
  globalServer: BucketRule,
  server: BucketRule,
): Pick<RelayLimits, 'server' | 'serverFairShare' | 'globalServerOverflow'> {
  const ceiling = unitsPerMinute(globalServer);
  const cap = ceiling * SERVER_SLUG_MAX_SHARE;
  return {
    server:
      unitsPerMinute(server) <= cap
        ? server
        : {
            capacity: Math.max(
              MAX_REQUEST_COST,
              Math.round(server.capacity * (cap / unitsPerMinute(server))),
            ),
            refillPerSecond: cap / 60,
          },
    serverFairShare: perMinute(ceiling * SERVER_FAIR_SHARE, SERVER_SHARE_BURST_SECONDS),
    globalServerOverflow: perMinute(ceiling * SERVER_OVERFLOW_SHARE, CLASS_BURST_SECONDS),
  };
}

const DEFAULT_GLOBAL_SERVER = classCeilingRule('server', DEFAULT_GLOBAL_UNITS_PER_MINUTE);

/**
 * Defaults, per server instance. A trade on a client site costs about 40-80 units over a minute
 * (quote reads, simulation, send, then status polling); a page view with balance polling a few
 * units per poll. Several visitors can share one IP (mobile carriers), hence the per-IP headroom.
 */
export const DEFAULT_LIMITS: RelayLimits = {
  ip: perMinute(600, 30),
  origin: perMinute(12_000, 30),
  // 1 200 units a minute asked for one launchpad, capped to 10% of the server class (900).
  ...serverShares(DEFAULT_GLOBAL_SERVER, perMinute(1_200, 30)),
  anonymousGlobal: perMinute(600, 30),
  sendPerCaller: sendsPerMinute(6, 6),
  sendServer: sendsPerMinute(30, 10),
  globalForge: classCeilingRule('forge', DEFAULT_GLOBAL_UNITS_PER_MINUTE),
  globalSites: classCeilingRule('sites', DEFAULT_GLOBAL_UNITS_PER_MINUTE),
  globalServer: DEFAULT_GLOBAL_SERVER,
  globalAnonymous: classCeilingRule('anonymous', DEFAULT_GLOBAL_UNITS_PER_MINUTE),
};

export interface BucketDraw {
  /** Bucket key, e.g. `ip:203.0.113.7`. */
  key: string;
  cost: number;
  rule: BucketRule;
}

export interface RateDecision {
  allowed: boolean;
  /** Seconds until the request could pass (0 when allowed). */
  retryAfterSeconds: number;
  /** Key of the first bucket that refused (for logs; never shown to the caller). */
  refusedBy?: string;
}

export interface RelayRateLimitStore {
  /** All-or-nothing: draws `cost` from every bucket, or from none if one of them is short. */
  take(draws: readonly BucketDraw[]): Promise<RateDecision>;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export const MAX_BUCKETS = 50_000;

export class MemoryRateLimitStore implements RelayRateLimitStore {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxBuckets = MAX_BUCKETS,
  ) {}

  take(draws: readonly BucketDraw[]): Promise<RateDecision> {
    const now = this.now();
    let retryAfter = 0;
    let refusedBy: string | undefined;
    const current = draws.map((draw) => {
      const tokens = this.level(draw.key, draw.rule, now);
      if (tokens < draw.cost) {
        const missing = Math.min(draw.cost, draw.rule.capacity) - tokens;
        const wait =
          draw.cost > draw.rule.capacity
            ? 60
            : Math.max(1, Math.ceil(missing / draw.rule.refillPerSecond));
        if (wait > retryAfter) retryAfter = wait;
        refusedBy ??= draw.key;
      }
      return tokens;
    });
    if (refusedBy !== undefined) {
      return Promise.resolve({ allowed: false, retryAfterSeconds: retryAfter, refusedBy });
    }
    draws.forEach((draw, i) => {
      this.buckets.delete(draw.key);
      this.buckets.set(draw.key, { tokens: (current[i] ?? 0) - draw.cost, updatedAt: now });
    });
    if (this.buckets.size > this.maxBuckets) this.evict(draws);
    return Promise.resolve({ allowed: true, retryAfterSeconds: 0 });
  }

  get size(): number {
    return this.buckets.size;
  }

  private level(key: string, rule: BucketRule, now: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return rule.capacity;
    const elapsed = Math.max(0, now - bucket.updatedAt) / 1000;
    return Math.min(rule.capacity, bucket.tokens + elapsed * rule.refillPerSecond);
  }

  /**
   * Insertion order is last-use order (a bucket is re-inserted on every draw): drop the least
   * recently used buckets. A dropped bucket restarts full, which only ever favours the caller,
   * and the oldest ones are the most likely to be full already.
   */
  private evict(keep: readonly BucketDraw[]): void {
    const protectedKeys = new Set(keep.map((d) => d.key));
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= this.maxBuckets) break;
      if (!protectedKeys.has(key)) this.buckets.delete(key);
    }
  }
}
