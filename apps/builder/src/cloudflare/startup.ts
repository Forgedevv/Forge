import type { CloudflareClient, TokenKind } from './client.js';

/*
 * Start-up checks of the Cloudflare hosting (SPEC-CLOUDFLARE section 2.13). The builder refuses
 * to start unless:
 *
 * - the API token is active;
 * - the `workers.dev` subdomain of the account is exactly `CF_WORKERS_SUBDOMAIN` (every site host
 *   `lp-<slug>.<sub>.workers.dev` the builder records, and the web trusts, is derived from it);
 * - when `CF_CLIENTS_ZONE_ID` is set: that zone is `CLIENTS_DOMAIN` and belongs to the account.
 *
 * Errors name the setting that does not match, never a token or a value read from the account.
 */

export interface CloudflareExpectations {
  /** `CF_WORKERS_SUBDOMAIN`. */
  workersSubdomain: string;
  /** `CF_CLIENTS_ZONE_ID`, when custom domains are configured. */
  zoneId?: string | undefined;
  /** `CLIENTS_DOMAIN`: the name the zone must have. */
  clientsDomain?: string | undefined;
}

export interface CloudflareAccountCheck {
  tokenKind: TokenKind;
  workersSubdomain: string;
  /** The checked zone, or null when no zone is configured. */
  zone: { id: string; name: string; status: string } | null;
}

/** Thrown when the account does not match the configuration (the builder must not start). */
export class CloudflareStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudflareStartupError';
  }
}

export async function checkCloudflareAccount(
  client: Pick<CloudflareClient, 'accountId' | 'verifyToken' | 'getAccountSubdomain' | 'getZone'>,
  expected: CloudflareExpectations,
): Promise<CloudflareAccountCheck> {
  const token = await client.verifyToken();
  if (token.status !== 'active') {
    throw new CloudflareStartupError(
      `the Cloudflare API token (FORGE_CF_API_TOKEN) is not active: ${token.status.slice(0, 20)}`,
    );
  }
  const subdomain = await client.getAccountSubdomain();
  if (subdomain !== expected.workersSubdomain) {
    throw new CloudflareStartupError(
      'CF_WORKERS_SUBDOMAIN does not match the workers.dev subdomain of the Cloudflare account',
    );
  }
  let zone: CloudflareAccountCheck['zone'] = null;
  if (expected.zoneId !== undefined) {
    if (expected.clientsDomain === undefined) {
      throw new CloudflareStartupError('CF_CLIENTS_ZONE_ID needs CLIENTS_DOMAIN');
    }
    const info = await client.getZone(expected.zoneId);
    if (info.id !== expected.zoneId || info.name !== expected.clientsDomain.toLowerCase()) {
      throw new CloudflareStartupError(
        'the zone CF_CLIENTS_ZONE_ID is not CLIENTS_DOMAIN on the Cloudflare account',
      );
    }
    if (info.accountId !== undefined && info.accountId !== client.accountId) {
      throw new CloudflareStartupError(
        'the zone CF_CLIENTS_ZONE_ID belongs to another account than FORGE_CF_ACCOUNT_ID',
      );
    }
    zone = { id: info.id, name: info.name, status: info.status };
  }
  return { tokenKind: token.kind, workersSubdomain: subdomain, zone };
}
