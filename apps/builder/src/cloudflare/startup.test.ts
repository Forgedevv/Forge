/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { json, stubFetch, type Route } from '../http-mock.js';
import { createCloudflareClient } from './client.js';
import { checkCloudflareAccount, CloudflareStartupError } from './startup.js';

const TOKEN = 'cfTokenSecretValue_0123456789abcdefABCDEF';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ZONE = 'fedcba9876543210fedcba9876543210';
const A = `/client/v4/accounts/${ACCOUNT}`;

const ok = (result: unknown): Response => json({ success: true, errors: [], result });

function account(
  over: { token?: Route; extra?: Route[]; subdomain?: string; zone?: Record<string, unknown> } = {},
) {
  const stub = stubFetch([
    ...(over.extra ?? []),
    over.token ?? {
      method: 'GET',
      path: '/client/v4/user/tokens/verify',
      handler: () => ok({ id: 'tok', status: 'active' }),
    },
    {
      method: 'GET',
      path: `${A}/workers/subdomain`,
      handler: () => ok({ subdomain: over.subdomain ?? 'forgesites' }),
    },
    {
      method: 'GET',
      path: `/client/v4/zones/${ZONE}`,
      handler: () =>
        ok({
          id: ZONE,
          name: 'forge-sites.app',
          status: 'active',
          account: { id: ACCOUNT },
          ...over.zone,
        }),
    },
  ]);
  const client = createCloudflareClient({
    token: TOKEN,
    accountId: ACCOUNT,
    fetch: stub.fetch,
    sleep: async () => {},
  });
  return { stub, client };
}

async function messageOf(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e: unknown) => e,
  );
  return err instanceof Error ? err.message : String(err);
}

describe('Cloudflare start-up checks', () => {
  it('passes when the token is active and the subdomain and zone match', async () => {
    const { client, stub } = account();
    expect(
      await checkCloudflareAccount(client, {
        workersSubdomain: 'forgesites',
        zoneId: ZONE,
        clientsDomain: 'forge-sites.app',
      }),
    ).toEqual({
      tokenKind: 'user',
      workersSubdomain: 'forgesites',
      zone: { id: ZONE, name: 'forge-sites.app', status: 'active' },
    });
    expect(stub.calls.map((c) => c.path)).toEqual([
      '/client/v4/user/tokens/verify',
      `${A}/workers/subdomain`,
      `/client/v4/zones/${ZONE}`,
    ]);
  });

  it('reads no zone when none is configured', async () => {
    const { client, stub } = account();
    expect(
      (await checkCloudflareAccount(client, { workersSubdomain: 'forgesites' })).zone,
    ).toBeNull();
    expect(stub.find('GET', `/client/v4/zones/${ZONE}`)).toEqual([]);
  });

  it('refuses a token that is not active', async () => {
    const { client } = account({
      token: {
        method: 'GET',
        path: '/client/v4/user/tokens/verify',
        handler: () => ok({ id: 'tok', status: 'expired' }),
      },
    });
    const message = await messageOf(
      checkCloudflareAccount(client, { workersSubdomain: 'forgesites' }),
    );
    expect(message).toBe('the Cloudflare API token (FORGE_CF_API_TOKEN) is not active: expired');
  });

  it('refuses another workers.dev subdomain, without printing it', async () => {
    const { client } = account({ subdomain: 'alibenyezza1994' });
    const p = checkCloudflareAccount(client, { workersSubdomain: 'forgesites' });
    await expect(p).rejects.toBeInstanceOf(CloudflareStartupError);
    const message = await messageOf(
      checkCloudflareAccount(client, { workersSubdomain: 'forgesites' }),
    );
    expect(message).toMatch(/CF_WORKERS_SUBDOMAIN does not match/);
    expect(message).not.toContain('alibenyezza1994');
  });

  it('refuses a zone that is not CLIENTS_DOMAIN or belongs to another account', async () => {
    const expected = {
      workersSubdomain: 'forgesites',
      zoneId: ZONE,
      clientsDomain: 'forge-sites.app',
    };
    expect(
      await messageOf(
        checkCloudflareAccount(account({ zone: { name: 'other.app' } }).client, expected),
      ),
    ).toMatch(/CF_CLIENTS_ZONE_ID is not CLIENTS_DOMAIN/);
    expect(
      await messageOf(
        checkCloudflareAccount(
          account({ zone: { account: { id: 'f'.repeat(32) } } }).client,
          expected,
        ),
      ),
    ).toMatch(/another account/);
    expect(
      await messageOf(
        checkCloudflareAccount(account().client, { workersSubdomain: 'forgesites', zoneId: ZONE }),
      ),
    ).toMatch(/needs CLIENTS_DOMAIN/);
  });

  it('fails when the API refuses the token, without the token in the error', async () => {
    const { client } = account({
      token: {
        method: 'GET',
        path: '/client/v4/user/tokens/verify',
        handler: () =>
          json({ success: false, errors: [{ code: 1_000, message: `bad ${TOKEN}` }] }, 401),
      },
      extra: [
        {
          method: 'GET',
          path: `${A}/tokens/verify`,
          handler: () =>
            json({ success: false, errors: [{ code: 1_000, message: `bad ${TOKEN}` }] }, 401),
        },
      ],
    });
    const message = await messageOf(
      checkCloudflareAccount(client, { workersSubdomain: 'forgesites' }),
    );
    expect(message).toMatch(/failed with 401/);
    expect(message).not.toContain(TOKEN);
  });
});
