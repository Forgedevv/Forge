import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import { PublicKey, type Keypair } from '@solana/web3.js';
import { siteRuntime, type SiteRuntime } from '../site-runtime';

/**
 * LOCKED ZONE. Server-only guards of the coin preparation route: per-IP rate limit, single-use
 * nonces and ed25519 verification of the wallet authorization.
 *
 * The limiter and the nonce store live in the memory of one server instance. They are best effort:
 * on a serverless host instances do not share them, and on Cloudflare Workers each isolate has its
 * own copy (Cloudflare starts many isolates, so a client spread over them is rarely limited here).
 * The real limits are enforced by FORGE, keyed by this site's server token (`../server-relay.ts`):
 * the RPC relay and the FORGE upload endpoint count per launchpad, per
 * wallet, and consume each `(wallet, nonce)` once, durably. Server-to-FORGE calls from Workers all
 * reach FORGE from one shared Cloudflare address, so the token, not the IP, identifies the site.
 */

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the next request is accepted (0 when allowed). */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  take(key: string): RateLimitDecision;
}

export interface RateLimitOptions {
  /** Requests allowed per key per window. */
  limit: number;
  windowMs: number;
  /** Keys tracked at most (oldest dropped first) so memory stays bounded. */
  maxKeys?: number;
  now?: () => number;
}

/** Sliding-window limiter (timestamps per key). */
export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 10_000;
  const hits = new Map<string, number[]>();
  return {
    take(key) {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((at) => t - at < options.windowMs);
      if (recent.length >= options.limit) {
        hits.set(key, recent);
        const oldest = recent[0] as number;
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((oldest + options.windowMs - t) / 1000)),
        };
      }
      recent.push(t);
      hits.delete(key);
      hits.set(key, recent);
      while (hits.size > maxKeys) {
        const first = hits.keys().next().value as string;
        hits.delete(first);
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

export interface NonceStore {
  /** True the first time `(wallet, nonce)` is seen within the TTL, false on a replay. */
  consume(wallet: string, nonce: string): boolean;
}

export function createNonceStore(options: {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
}): NonceStore {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 50_000;
  const seen = new Map<string, number>();
  return {
    consume(wallet, nonce) {
      const t = now();
      for (const [key, expiry] of seen) {
        if (expiry > t) break;
        seen.delete(key);
      }
      const key = `${wallet}:${nonce}`;
      const expiry = seen.get(key);
      if (expiry !== undefined && expiry > t) return false;
      seen.set(key, t + options.ttlMs);
      while (seen.size > maxEntries) {
        const first = seen.keys().next().value as string;
        seen.delete(first);
      }
      return true;
    },
  };
}

const MAX_IP_CHARS = 45;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** The eight 16-bit groups of an IPv6 address (embedded IPv4 tail accepted), or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  if (lastColon < 0) return null;
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!IPV4_RE.test(tail)) return null;
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    const hex = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hex(a, b)}:${hex(c, d)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if (head === null || rest === null) return null;
  const known = head.length + rest.length;
  if (halves.length === 1) return known === 8 ? head : null;
  if (known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest];
}

/**
 * Rate-limit key of one address: an IPv4 address as is, an IPv6 address by its /64 prefix (one
 * subscriber line usually holds a whole /64; keying on the full address would let one client
 * rotate through 2^64 keys), an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) as its IPv4 address.
 * Null for anything that is not an IP address. Same keys as the FORGE web app (`client-ip.ts`).
 */
export function ipBucket(address: string): string | null {
  const value = address.trim();
  if (value.length === 0 || value.length > MAX_IP_CHARS) return null;
  if (IPV4_RE.test(value)) return value;
  if (!value.includes(':')) return null;
  const groups = ipv6Groups(value);
  if (groups === null) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi, lo] = [groups[6] ?? 0, groups[7] ?? 0];
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/**
 * Client IP, the key of the per-IP limits. Depends on the host (`siteRuntime()`):
 *
 * - `cloudflare` (the FORGE site Worker): `cf-connecting-ip` only, bucketed by `ipBucket`, else
 *   `unknown` (one shared key, so a missing header never disables the limit). Cloudflare sets it
 *   to the address of the connection and drops a value sent by the client, while
 *   `x-forwarded-for`, `true-client-ip` and the like reach the Worker exactly as the client wrote
 *   them: none of them, nor the socket address, is read.
 * - `vercel` (until CF-15): the first `X-Forwarded-For` hop (Vercel overwrites the header), else
 *   `X-Real-IP`, else the socket address.
 */
export function clientIp(
  headers: Record<string, string | string[] | undefined>,
  socketAddress?: string,
  runtime: SiteRuntime = siteRuntime(),
): string {
  const header = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  if (runtime === 'cloudflare') {
    const connecting = header('cf-connecting-ip');
    return (connecting ? ipBucket(connecting) : null) ?? 'unknown';
  }
  const forwarded = header('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded.slice(0, 64);
  const real = header('x-real-ip')?.trim();
  if (real) return real.slice(0, 64);
  return (socketAddress ?? 'unknown').slice(0, 64);
}

export function sha256HexNode(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// DER prefix of an ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Verifies an ed25519 signature by a Solana wallet (base58 address) over `message`. */
export function verifyWalletSignature(
  wallet: string,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (signature.length !== 64) return false;
  let raw: Uint8Array;
  try {
    raw = new PublicKey(wallet).toBytes();
  } catch {
    return false;
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
      format: 'der',
      type: 'spki',
    });
    return verifySignature(null, Buffer.from(message), key, Buffer.from(signature));
  } catch {
    return false;
  }
}

/** A launch the server prepared, kept so it can be rebuilt without a new upload. */
export interface PreparedLaunch {
  wallet: string;
  name: string;
  symbol: string;
  /** The fresh mint generated for this launch (it only signs this coin's creation). */
  mint: Keypair;
  metadataUri: string;
  /** Rebuilds served so far (bounded by `maxRebuilds`). */
  rebuilds: number;
}

export interface PreparedLaunchStore {
  /** Stores a prepared launch and returns the rebuild capability (43 base64url characters). */
  put(launch: Omit<PreparedLaunch, 'rebuilds'>): string;
  /**
   * The launch of `mint` when `token` is its capability and it has not expired, else null.
   * Comparison in constant time.
   */
  get(mint: string, token: string): PreparedLaunch | null;
}

/**
 * Prepared launches by mint, in the memory of one server instance, for `ttlMs`. The capability is
 * a random 256-bit token handed to the browser that prepared the launch (it already proved the
 * wallet with a signed message); only its SHA-256 is stored. A miss (another instance, a restart,
 * an expiry) only means the browser prepares the launch again: nothing depends on this store.
 */
export function createPreparedLaunchStore(options: {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
}): PreparedLaunchStore {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 1_000;
  const entries = new Map<
    string,
    { launch: PreparedLaunch; tokenHash: Buffer; expiresAt: number }
  >();
  const prune = (t: number) => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt > t) break;
      entries.delete(key);
    }
  };
  return {
    put(launch) {
      const t = now();
      prune(t);
      const token = randomBytes(32).toString('base64url');
      const key = launch.mint.publicKey.toBase58();
      entries.delete(key);
      entries.set(key, {
        launch: { ...launch, rebuilds: 0 },
        tokenHash: createHash('sha256').update(token).digest(),
        expiresAt: t + options.ttlMs,
      });
      while (entries.size > maxEntries) {
        const first = entries.keys().next().value as string;
        entries.delete(first);
      }
      return token;
    },
    get(mint, token) {
      const t = now();
      prune(t);
      const entry = entries.get(mint);
      if (!entry || entry.expiresAt <= t) return null;
      const hash = createHash('sha256').update(token).digest();
      return timingSafeEqual(hash, entry.tokenHash) ? entry.launch : null;
    },
  };
}
