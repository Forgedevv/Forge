import { createHmac, timingSafeEqual } from 'node:crypto';

/*
 * Server-to-server tier of the relay.
 *
 * Calls from a client site's SERVER (the site Worker's /api/upload builds the launch transaction
 * through the relay, /api/coins reads the chain) come from Cloudflare Workers, and every Worker of
 * every Cloudflare customer reaches this app with the same `CF-Connecting-IP`
 * (2a06:98c0:3600::103): a per-IP limit is meaningless there (one bucket for all of them,
 * attackers' Workers included) and the request carries no Origin. Such calls may present a
 * per-launchpad token in the `X-Forge-Relay-Token` header, which then keys their limits instead
 * of the IP:
 *
 *   token = "v1." + slug + "." + hex(HMAC-SHA256(RPC_RELAY_TOKEN_SECRET, "forge-rpc-relay:v1:" + slug))
 *
 * - RPC_RELAY_TOKEN_SECRET (>= 32 bytes) lives only in the FORGE web app and in the builder, one
 *   value per FORGE environment (devnet, mainnet).
 * - The builder derives the token of each launchpad and binds it to that site's Worker as the
 *   secret FORGE_RPC_RELAY_TOKEN (never NEXT_PUBLIC_, never in a build file).
 * - A client site's environment must be assumed readable (it runs generated code), so the token
 *   grants nothing but a higher, per-launchpad rate limit on the same method allowlist. It only
 *   works while the launchpad is active (draft or live), so disabling a site revokes it; rotating
 *   the secret revokes all tokens at once.
 * - Browsers cannot send it cross-origin (the header is not in Access-Control-Allow-Headers), and a
 *   request carrying both an Origin and a token is refused.
 * - The coin upload routes (src/server/uploads/handlers.ts) require the same token in the same
 *   header: it identifies the calling site and keys their limits.
 *
 * `deriveRelayToken` is the one implementation of the derivation in apps/web; the builder needs
 * the same function to inject FORGE_RPC_RELAY_TOKEN (it cannot import apps/web, see the change
 * request to move it to packages/shared).
 */

export const RELAY_TOKEN_HEADER = 'x-forge-relay-token';
const VERSION = 'v1';
const SLUG_RE = /^[a-z0-9-]{3,32}$/;
const MAX_TOKEN_LENGTH = 128;

function mac(secret: Buffer, slug: string): Buffer {
  return createHmac('sha256', secret).update(`forge-rpc-relay:${VERSION}:${slug}`).digest();
}

/** Token of one launchpad (used by tests and tooling; the builder computes the same value). */
export function deriveRelayToken(secret: Buffer, slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error('invalid slug');
  return `${VERSION}.${slug}.${mac(secret, slug).toString('hex')}`;
}

/** Returns the slug of a well-formed, correctly signed token, or null. Constant-time compare. */
export function verifyRelayToken(secret: Buffer, token: string): string | null {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [version, slug, hex] = parts as [string, string, string];
  if (version !== VERSION || !SLUG_RE.test(slug) || !/^[0-9a-f]{64}$/.test(hex)) return null;
  const expected = mac(secret, slug);
  const given = Buffer.from(hex, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return slug;
}

/** Same secret as the relay's server tier (config.ts): at least this many bytes. */
export const MIN_SERVER_TOKEN_SECRET_BYTES = 32;

/**
 * RPC_RELAY_TOKEN_SECRET as bytes, null when unset or empty, or `'invalid'` when too short. Used
 * by every route that accepts the per-launchpad server token (RPC relay, coin uploads).
 */
export function readServerTokenSecret(
  env: Readonly<Record<string, string | undefined>>,
): Buffer | null | 'invalid' {
  const raw = env.RPC_RELAY_TOKEN_SECRET;
  if (raw === undefined || raw === '') return null;
  const bytes = Buffer.from(raw, 'utf8');
  return bytes.length < MIN_SERVER_TOKEN_SECRET_BYTES ? 'invalid' : bytes;
}
