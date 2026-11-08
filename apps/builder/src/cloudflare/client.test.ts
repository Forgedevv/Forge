/// <reference types="node" />
import { SITE_RATE_LIMITS } from '@forge/shared';
import { describe, expect, it } from 'vitest';
import { json, stubFetch, type RecordedCall, type Route } from '../http-mock.js';
import { ServiceError, type RetryEvent } from '../http.js';
import { clientProjectVars, pickProjectEnv, siteWorkerBindings } from '../site-env.js';
import { assetHash, siteAssetsConfig, type AssetFile } from './assets.js';
import {
  API_REQUEST_BUDGET,
  ASSETS_BINDING,
  cloudflareSettingsFromEnv,
  createCloudflareClient,
  encodeAssetBucket,
  FORGE_USER_AGENT,
  isCloudflareError,
  SITE_BUNDLE_TOO_LARGE,
  SITE_COMPATIBILITY_FLAGS,
  SITE_PREVIEW_BINDING,
  SITE_STARTUP_TOO_SLOW,
  type CloudflareClientOptions,
  type VersionInput,
} from './client.js';
import { MAINTENANCE_WORKER, STUB_WORKER } from './maintenance.js';
import { jobAnnotations } from './names.js';

const TOKEN = 'cfTokenSecretValue_0123456789abcdefABCDEF';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ZONE = 'fedcba9876543210fedcba9876543210';
const A = `/client/v4/accounts/${ACCOUNT}`;
const JOB = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
const LAUNCHPAD = 'bbbbbbbb-cccc-4ddd-8eee-000000000002';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const VERSION = '11111111-2222-4333-8444-555555555555';
const SESSION_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzZXNzaW9uIjoxfQ.c2Vzc2lvbi1zaWduYXR1cmU';
const COMPLETION_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJjb21wbGV0ZSI6MX0.Y29tcGxldGlvbi1zaWduYXR1cmU';

const ok = (result: unknown, extra: Record<string, unknown> = {}, status = 200): Response =>
  json({ success: true, errors: [], messages: [], result, ...extra }, status);
const fail = (status: number, code: number, message: string): Response =>
  json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);

function make(routes: Route[], extra: Partial<CloudflareClientOptions> = {}) {
  const stub = stubFetch(routes);
  const sleeps: number[] = [];
  const retries: RetryEvent[] = [];
  const client = createCloudflareClient({
    token: TOKEN,
    accountId: ACCOUNT,
    fetch: stub.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    retryBaseMs: 10,
    onRetry: (e) => retries.push(e),
    ...extra,
  });
  return { stub, client, sleeps, retries };
}

async function formOf(call: RecordedCall): Promise<FormData> {
  expect(call.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  return new Response(call.raw as Uint8Array<ArrayBuffer>, {
    headers: { 'content-type': call.headers['content-type']! },
  }).formData();
}

async function metadataOf(call: RecordedCall): Promise<Record<string, unknown>> {
  const part = (await formOf(call)).get('metadata');
  expect(part).toBeInstanceOf(Blob);
  return JSON.parse(await (part as Blob).text()) as Record<string, unknown>;
}

const ADDR = 'So11111111111111111111111111111111111111112';
const ADDR2 = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const RELAY_SECRET = 'relay-secret-for-tests-0123456789abcdef';

function siteVars(): Record<string, string> {
  const picked = pickProjectEnv({
    SOLANA_CLUSTER: 'devnet',
    FORGE_REVENUE_WALLET: ADDR,
    FORGE_METEORA_REFERRAL_ACCOUNT: ADDR2,
    FORGE_PLATFORM_FEE_WALLET: ADDR,
    FORGE_JUPITER_REFERRAL_ACCOUNT: ADDR2,
    NEXT_PUBLIC_FORGE_RPC_RELAY_URL: 'https://forge.example/api/rpc',
    R2_PUBLIC_URL: 'https://cdn.forge.example',
  });
  return clientProjectVars(picked.vars, { slug: 'moon', relayTokenSecret: RELAY_SECRET });
}

function siteVersion(over: Partial<VersionInput> = {}): VersionInput {
  const vars = siteVars();
  return {
    modules: [
      { name: 'index.js', content: 'export default { fetch() { return new Response("ok"); } };' },
      { name: 'chunk.wasm', content: new Uint8Array([0, 97, 115, 109]) },
    ],
    mainModule: 'index.js',
    annotations: jobAnnotations(JOB, SHA),
    bindings: siteWorkerBindings(vars),
    assets: {
      jwt: COMPLETION_JWT,
      config: siteAssetsConfig(vars, { preview: true }),
    },
    ...over,
  };
}

describe('request budget (the token rate limit)', () => {
  const subdomain = {
    method: 'GET',
    path: `${A}/workers/subdomain`,
    handler: () => ok({ subdomain: 'forgesites' }),
  } as const;

  it('keeps every client below the Cloudflare limit of 1 200 requests per 5 minutes', () => {
    const perFiveMinutes = (API_REQUEST_BUDGET.requests / API_REQUEST_BUDGET.perMs) * 300_000;
    expect(perFiveMinutes).toBeLessThan(1_200);
    expect(API_REQUEST_BUDGET.burst).toBeLessThan(1_200);
  });

  it('paces calls past the burst, waiting rather than failing', async () => {
    let now = 0;
    const waits: number[] = [];
    const { client, stub } = make([subdomain], {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      requestBudget: { requests: 2, perMs: 1_000, burst: 2 },
    });
    for (let i = 0; i < 4; i++) expect(await client.getAccountSubdomain()).toBe('forgesites');
    expect(stub.calls).toHaveLength(4);
    expect(waits).toEqual([500, 500]);
    // Time passing refills the budget.
    now += 1_000;
    waits.length = 0;
    await client.getAccountSubdomain();
    await client.getAccountSubdomain();
    expect(waits).toEqual([]);
  });

  it('terminates with a clock that never moves (the wait itself refills)', async () => {
    const { client } = make([subdomain], {
      now: () => 0,
      sleep: async () => undefined,
      requestBudget: { requests: 1, perMs: 100, burst: 1 },
    });
    for (let i = 0; i < 5; i++) await client.getAccountSubdomain();
  });

  it('shares one budget between concurrent calls, and can be turned off', async () => {
    let now = 0;
    const waits: number[] = [];
    const paced = make([subdomain], {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      requestBudget: { requests: 1, perMs: 100, burst: 1 },
    });
    await Promise.all([1, 2, 3].map(() => paced.client.getAccountSubdomain()));
    expect(paced.stub.calls).toHaveLength(3);
    expect(waits.length).toBeGreaterThanOrEqual(2);
    const free = make([subdomain], {
      sleep: async (ms) => {
        throw new Error(`no wait expected (${ms} ms)`);
      },
      requestBudget: null,
    });
    for (let i = 0; i < 300; i++) await free.client.getAccountSubdomain();
    expect(() => make([], { requestBudget: { requests: 0, perMs: 1_000, burst: 1 } })).toThrow(
      /request budget/,
    );
  });
});

describe('client options', () => {
  it('reads the Cloudflare settings, naming invalid variables only', () => {
    const env = {
      FORGE_CF_API_TOKEN: TOKEN,
      FORGE_CF_ACCOUNT_ID: ACCOUNT,
      CF_WORKERS_SUBDOMAIN: 'forgesites',
      CF_CLIENTS_ZONE_ID: '',
      CF_WORKERS_PLAN: '',
      CLIENTS_DOMAIN: 'forge-sites.app',
    };
    expect(cloudflareSettingsFromEnv(env)).toEqual({
      token: TOKEN,
      accountId: ACCOUNT,
      workersSubdomain: 'forgesites',
      zoneId: undefined,
      clientsDomain: 'forge-sites.app',
      plan: 'free',
      compatibilityDate: '2026-10-01',
      siteRateLimits: true,
    });
    expect(
      cloudflareSettingsFromEnv({ ...env, CF_CLIENTS_ZONE_ID: ZONE, CF_WORKERS_PLAN: 'paid' }),
    ).toMatchObject({ zoneId: ZONE, plan: 'paid' });
    expect(cloudflareSettingsFromEnv({ ...env, CF_SITE_RATE_LIMITS: 'off' }).siteRateLimits).toBe(
      false,
    );
    expect(() => cloudflareSettingsFromEnv({ ...env, CF_SITE_RATE_LIMITS: 'no' })).toThrow(
      /CF_SITE_RATE_LIMITS/,
    );
    let message = '';
    try {
      cloudflareSettingsFromEnv({
        ...env,
        FORGE_CF_API_TOKEN: 'short',
        CF_WORKERS_SUBDOMAIN: 'Not A Label',
        CF_COMPATIBILITY_DATE: 'yesterday',
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(
      'invalid Cloudflare environment: FORGE_CF_API_TOKEN, CF_WORKERS_SUBDOMAIN, CF_COMPATIBILITY_DATE',
    );
    expect(() =>
      cloudflareSettingsFromEnv({ ...env, CF_CLIENTS_ZONE_ID: ZONE, CLIENTS_DOMAIN: undefined }),
    ).toThrow(/CF_CLIENTS_ZONE_ID needs CLIENTS_DOMAIN/);
    expect(() => cloudflareSettingsFromEnv({ ...env, CLIENTS_DOMAIN: 'x.workers.dev' })).toThrow(
      /CLIENTS_DOMAIN/,
    );
  });

  it('refuses an invalid token, account, zone, domain or date without echoing them', () => {
    const base = { token: TOKEN, accountId: ACCOUNT };
    for (const [opts, re] of [
      [{ ...base, token: 'short token' }, /invalid Cloudflare API token/],
      [{ ...base, accountId: 'ACCOUNT' }, /invalid Cloudflare account id/],
      [{ ...base, zoneId: 'zone' }, /invalid Cloudflare zone id/],
      [{ ...base, clientsDomain: 'vercel.app' }, /invalid clients domain/],
      [{ ...base, compatibilityDate: '2026-13-01' }, /invalid compatibility date/],
    ] as const) {
      expect(() => createCloudflareClient(opts)).toThrow(re);
    }
    try {
      createCloudflareClient({ ...base, token: `${TOKEN} x` });
    } catch (err) {
      expect(String((err as Error).message)).not.toContain(TOKEN);
    }
  });
});

describe('requests', () => {
  it('sends the token as a Bearer, a descriptive User-Agent, and reads the envelope', async () => {
    const { client, stub } = make([
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        handler: () => ok({ subdomain: 'forgesites' }),
      },
    ]);
    expect(await client.getAccountSubdomain()).toBe('forgesites');
    const call = stub.calls[0]!;
    expect(call.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(call.headers['user-agent']).toBe(FORGE_USER_AGENT);
    expect(FORGE_USER_AGENT).toMatch(
      /^forge-builder\/\S+ \(\+https:\/\/github\.com\/Forgedevv\/Forge\)$/,
    );
  });

  it('turns success:false into a typed error, even on a 200', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        handler: () =>
          json({ success: false, errors: [{ code: 10_013, message: 'nope' }], result: null }),
      },
    ]);
    const err = await client.getAccountSubdomain().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err).toMatchObject({
      name: 'CloudflareError',
      service: 'cloudflare',
      apiCode: '10013',
      status: 200,
      message: 'Cloudflare account subdomain failed: nope',
    });
    expect(isCloudflareError(err, '10013')).toBe(true);
    expect(isCloudflareError(err, '1')).toBe(false);
  });

  it('reads the Cloudflare error body of a non-2xx answer', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        handler: () => fail(403, 9_109, 'Unauthorized'),
      },
    ]);
    await expect(client.getAccountSubdomain()).rejects.toMatchObject({
      kind: 'forbidden',
      status: 403,
      apiCode: '9109',
      message: expect.stringContaining('Unauthorized'),
    });
  });

  it('refuses an answer of an unexpected shape', async () => {
    for (const body of [
      { result: { subdomain: 'x' } },
      { success: true, result: { name: 'x' } },
      { success: true, result: null },
      'not an envelope',
    ]) {
      const { client } = make([
        { method: 'GET', path: `${A}/workers/subdomain`, handler: () => json(body) },
      ]);
      await expect(client.getAccountSubdomain()).rejects.toMatchObject({
        kind: 'invalid_response',
      });
    }
  });

  it('retries idempotent calls on 429 and 5xx', async () => {
    const { client, stub, sleeps, retries } = make([
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        times: 1,
        handler: () => fail(503, 10_013, 'busy'),
      },
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        times: 1,
        handler: () => json({ success: false, errors: [] }, 429, { 'retry-after': '2' }),
      },
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        handler: () => ok({ subdomain: 'forgesites' }),
      },
    ]);
    expect(await client.getAccountSubdomain()).toBe('forgesites');
    expect(stub.calls).toHaveLength(3);
    expect(sleeps).toEqual([10, 2_000]);
    expect(retries.map((r) => r.status)).toEqual([503, 429]);
    // The workers.dev setting and the custom domain upsert are idempotent too.
    const sub = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/subdomain`,
        times: 1,
        handler: () => fail(500, 1, 'x'),
      },
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/subdomain`,
        handler: () => ok({ enabled: true, previews_enabled: false }),
      },
    ]);
    await sub.client.setSubdomain('lp-moon', { enabled: true });
    expect(sub.stub.calls).toHaveLength(2);
  });

  it('never replays a version upload, a deployment or a script creation (429 and 5xx included)', async () => {
    for (const [status, headers] of [
      [500, {}],
      [429, { 'retry-after': '1' }],
    ] as const) {
      const v = make([
        {
          method: 'POST',
          path: `${A}/workers/scripts/lp-moon/versions`,
          handler: () =>
            json({ success: false, errors: [{ code: 1, message: 'x' }] }, status, headers),
        },
        {
          method: 'POST',
          path: `${A}/workers/scripts/lp-moon/deployments`,
          handler: () =>
            json({ success: false, errors: [{ code: 1, message: 'x' }] }, status, headers),
        },
        {
          method: 'GET',
          path: `${A}/workers/scripts/lp-moon/settings`,
          handler: () => fail(404, 10_007, 'This Worker does not exist on your account.'),
        },
        {
          method: 'PUT',
          path: `${A}/workers/scripts/lp-moon`,
          handler: () =>
            json({ success: false, errors: [{ code: 1, message: 'x' }] }, status, headers),
        },
      ]);
      await expect(v.client.uploadVersion('lp-moon', siteVersion())).rejects.toMatchObject({
        status,
      });
      await expect(v.client.deployVersion('lp-moon', VERSION)).rejects.toMatchObject({ status });
      await expect(v.client.ensureScript('lp-moon')).rejects.toMatchObject({ status });
      expect(v.stub.find('POST', `${A}/workers/scripts/lp-moon/versions`)).toHaveLength(1);
      expect(v.stub.find('POST', `${A}/workers/scripts/lp-moon/deployments`)).toHaveLength(1);
      expect(v.stub.find('PUT', `${A}/workers/scripts/lp-moon`)).toHaveLength(1);
      expect(v.sleeps).toEqual([]);
      const err = await v.client.deployVersion('lp-moon', VERSION).catch((e: unknown) => e);
      expect((err as ServiceError).kind).toBe(status === 429 ? 'rate_limited' : 'server');
    }
  });

  it('never puts the token in an error, a stack or a retry event', async () => {
    const echo = `Invalid header: Authorization Bearer ${TOKEN} and raw ${TOKEN}`;
    const { client, retries } = make([
      {
        method: 'GET',
        path: `${A}/workers/subdomain`,
        handler: () => fail(503, 10_000, echo),
      },
      {
        method: 'GET',
        path: `${A}/workers/scripts`,
        handler: () => json({ success: false, errors: [{ code: 10_000, message: echo }] }),
      },
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/deployments`,
        handler: () => {
          throw new Error(`socket closed for ${TOKEN}`);
        },
      },
    ]);
    const errors = [
      await client.getAccountSubdomain().catch((e: unknown) => e),
      await client.listScripts().catch((e: unknown) => e),
      await client.listDeployments('lp-moon').catch((e: unknown) => e),
    ];
    expect(retries.length).toBeGreaterThan(0);
    for (const err of errors) {
      expect(err).toBeInstanceOf(ServiceError);
      const e = err as ServiceError;
      const dump = [e.message, e.stack ?? '', JSON.stringify(e), String(e)].join('\n');
      expect(dump).not.toContain(TOKEN);
      expect(dump).not.toContain(TOKEN.slice(0, 20));
    }
    expect(JSON.stringify(retries)).not.toContain(TOKEN);
  });
});

describe('token, account and zone', () => {
  it('verifies a user token, else an account token', async () => {
    const user = make([
      {
        method: 'GET',
        path: '/client/v4/user/tokens/verify',
        handler: () => ok({ id: 't1', status: 'active' }),
      },
    ]);
    expect(await user.client.verifyToken()).toEqual({ id: 't1', status: 'active', kind: 'user' });

    const account = make([
      {
        method: 'GET',
        path: '/client/v4/user/tokens/verify',
        handler: () => fail(401, 1_000, 'Invalid API Token'),
      },
      {
        method: 'GET',
        path: `${A}/tokens/verify`,
        handler: () => ok({ id: 't2', status: 'active' }),
      },
    ]);
    expect(await account.client.verifyToken()).toEqual({
      id: 't2',
      status: 'active',
      kind: 'account',
    });

    const forced = make(
      [
        {
          method: 'GET',
          path: `${A}/tokens/verify`,
          handler: () => ok({ id: 't3', status: 'expired' }),
        },
      ],
      { tokenKind: 'account' },
    );
    expect(await forced.client.verifyToken()).toEqual({
      id: 't3',
      status: 'expired',
      kind: 'account',
    });
    expect(forced.stub.find('GET', '/client/v4/user/tokens/verify')).toEqual([]);

    const down = make([
      {
        method: 'GET',
        path: '/client/v4/user/tokens/verify',
        handler: () => fail(400, 6_003, 'bad request'),
      },
    ]);
    await expect(down.client.verifyToken()).rejects.toMatchObject({ kind: 'validation' });
    expect(down.stub.find('GET', `${A}/tokens/verify`)).toEqual([]);
  });

  it('reads a zone', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `/client/v4/zones/${ZONE}`,
        handler: () =>
          ok({
            id: ZONE,
            name: 'Forge-Sites.app',
            status: 'active',
            account: { id: ACCOUNT, name: 'x' },
          }),
      },
    ]);
    expect(await client.getZone(ZONE)).toEqual({
      id: ZONE,
      name: 'forge-sites.app',
      status: 'active',
      accountId: ACCOUNT,
    });
    await expect(client.getZone('../user')).rejects.toMatchObject({ kind: 'invalid_input' });
  });
});

describe('scripts', () => {
  const list = [
    { id: 'lp-moon', created_on: '2026-11-01T00:00:00Z', modified_on: '2026-11-02T00:00:00Z' },
    { id: 'pv-moon-abcdefgh2345' },
    { id: 'pv-moon-pad-abcdefgh2345' },
    { id: 'forge-examples' },
    { id: 'lp-Bad' },
  ];

  it('lists FORGE Workers only, by prefix, and the previews of one launchpad exactly', async () => {
    const { client } = make([
      { method: 'GET', path: `${A}/workers/scripts`, handler: () => ok(list) },
    ]);
    expect((await client.listScripts()).map((s) => s.name)).toEqual([
      'lp-moon',
      'pv-moon-abcdefgh2345',
      'pv-moon-pad-abcdefgh2345',
    ]);
    expect(await client.listScripts({ prefix: 'lp-' })).toEqual([
      { name: 'lp-moon', createdOn: '2026-11-01T00:00:00Z', modifiedOn: '2026-11-02T00:00:00Z' },
    ]);
    expect((await client.listScripts({ prefix: 'pv-moon-' })).map((s) => s.name)).toEqual([
      'pv-moon-abcdefgh2345',
      'pv-moon-pad-abcdefgh2345',
    ]);
    expect((await client.listPreviewScripts('moon')).map((s) => s.name)).toEqual([
      'pv-moon-abcdefgh2345',
    ]);
    await expect(client.listScripts({ prefix: 'forge' })).rejects.toMatchObject({
      kind: 'invalid_input',
    });
  });

  it('refuses an incomplete script list', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts`,
        handler: () => ok(list, { result_info: { total_count: 500, count: list.length } }),
      },
    ]);
    await expect(client.listScripts()).rejects.toThrow(/incomplete/);
  });

  it('never sends a request for a name that is not a FORGE Worker', async () => {
    const { client, stub } = make([]);
    for (const name of ['forge-examples', 'lp-moon/../x', 'pv-moon', '']) {
      await expect(client.deleteScript(name)).rejects.toMatchObject({ kind: 'invalid_input' });
      await expect(client.uploadVersion(name, siteVersion())).rejects.toMatchObject({
        kind: 'invalid_input',
      });
    }
    expect(stub.calls).toEqual([]);
  });

  it('tells an absent script (10007) from another 404', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/settings`,
        handler: () => fail(404, 10_007, 'This Worker does not exist on your account.'),
      },
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-sun/settings`,
        handler: () => ok({ bindings: [] }),
      },
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-mars/settings`,
        handler: () => fail(404, 7_003, 'Could not route'),
      },
    ]);
    expect(await client.scriptExists('lp-moon')).toBe(false);
    expect(await client.scriptExists('lp-sun')).toBe(true);
    await expect(client.scriptExists('lp-mars')).rejects.toMatchObject({ apiCode: '7003' });
  });

  it('creates a missing script with the FORGE stub, then turns workers.dev and previews off', async () => {
    const { client, stub } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345/settings`,
        handler: () => fail(404, 10_007, 'missing'),
      },
      {
        method: 'PUT',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345`,
        handler: () => ok({ id: 'pv-moon-abcdefgh2345', startup_time_ms: 1 }),
      },
      {
        method: 'POST',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345/subdomain`,
        handler: () => ok({ enabled: false, previews_enabled: false }),
      },
    ]);
    expect(await client.ensureScript('pv-moon-abcdefgh2345')).toEqual({ created: true });
    const put = stub.find('PUT', `${A}/workers/scripts/pv-moon-abcdefgh2345`)[0]!;
    const form = await formOf(put);
    expect(await metadataOf(put)).toEqual({
      main_module: 'stub.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: [],
      bindings: [],
      annotations: { 'workers/message': 'forge1:stub', 'workers/tag': 'forge-stub' },
    });
    const module = form.get('stub.js') as File;
    expect(module.type).toBe('application/javascript+module');
    expect(await module.text()).toBe(STUB_WORKER.content);
    expect(
      stub.find('POST', `${A}/workers/scripts/pv-moon-abcdefgh2345/subdomain`)[0]!.body,
    ).toEqual({
      enabled: false,
      previews_enabled: false,
    });
  });

  it('leaves an existing script as it is', async () => {
    const { client, stub } = make([
      { method: 'GET', path: `${A}/workers/scripts/lp-moon/settings`, handler: () => ok({}) },
    ]);
    expect(await client.ensureScript('lp-moon')).toEqual({ created: false });
    expect(stub.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('deletes a script with force, and reports an absent one', async () => {
    const { client, stub } = make([
      {
        method: 'DELETE',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345`,
        handler: () => ok(null),
      },
      {
        method: 'DELETE',
        path: `${A}/workers/scripts/pv-moon-bbbbbbbb2345`,
        handler: () => fail(404, 10_007, 'missing'),
      },
    ]);
    expect(await client.deleteScript('pv-moon-abcdefgh2345')).toBe(true);
    expect(stub.calls[0]!.query.get('force')).toBe('true');
    expect(await client.deleteScript('pv-moon-bbbbbbbb2345')).toBe(false);
  });
});

describe('workers.dev route', () => {
  it('reads and sets the route, previews always off', async () => {
    const { client, stub } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/subdomain`,
        handler: () => ok({ enabled: true, previews_enabled: true }),
      },
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/subdomain`,
        handler: (c) => ok(c.body),
      },
    ]);
    expect(await client.getSubdomain('lp-moon')).toEqual({ enabled: true, previewsEnabled: true });
    expect(await client.setSubdomain('lp-moon', { enabled: true })).toEqual({
      enabled: true,
      previewsEnabled: false,
    });
    expect(stub.find('POST', `${A}/workers/scripts/lp-moon/subdomain`)[0]!.body).toEqual({
      enabled: true,
      previews_enabled: false,
    });
    await expect(
      client.setSubdomain('lp-moon', { enabled: true, previewsEnabled: true } as never),
    ).rejects.toThrow(/never enabled/);
  });

  it('refuses an answer that did not apply the setting', async () => {
    const { client } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/subdomain`,
        handler: () => ok({ enabled: true, previews_enabled: true }),
      },
    ]);
    await expect(client.setSubdomain('lp-moon', { enabled: true })).rejects.toThrow(
      /did not apply/,
    );
  });
});

describe('assets', () => {
  const files: AssetFile[] = [
    { path: '/index.html', content: new TextEncoder().encode('<p>home</p>') },
    { path: '/logo.svg', content: new TextEncoder().encode('<svg/>') },
  ];

  it('opens a session with the manifest and uploads buckets with the session token', async () => {
    const hashes = files.map((f) => assetHash(f.path, f.content));
    const { client, stub } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345/assets-upload-session`,
        handler: () => ok({ jwt: SESSION_JWT, buckets: [[hashes[0]], [hashes[1]]] }),
      },
      {
        method: 'POST',
        path: `${A}/workers/assets/upload`,
        times: 1,
        handler: () => ok({ jwt: null }, {}, 202),
      },
      {
        method: 'POST',
        path: `${A}/workers/assets/upload`,
        handler: () => ok({ jwt: COMPLETION_JWT }, {}, 201),
      },
    ]);
    const out = await client.uploadAssets('pv-moon-abcdefgh2345', files);
    expect(out).toEqual({ jwt: COMPLETION_JWT, files: 2, uploaded: 2 });
    const session = stub.find(
      'POST',
      `${A}/workers/scripts/pv-moon-abcdefgh2345/assets-upload-session`,
    )[0]!;
    expect(session.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(session.body).toEqual({
      manifest: {
        '/index.html': { hash: hashes[0], size: files[0]!.content.byteLength },
        '/logo.svg': { hash: hashes[1], size: files[1]!.content.byteLength },
      },
    });
    const uploads = stub.find('POST', `${A}/workers/assets/upload`);
    expect(uploads).toHaveLength(2);
    for (const call of uploads) {
      // The session token, never the API token.
      expect(call.headers['authorization']).toBe(`Bearer ${SESSION_JWT}`);
      expect(call.query.get('base64')).toBe('true');
      const form = await formOf(call);
      const entries = [...form.entries()] as Array<[string, File]>;
      expect(entries).toHaveLength(1);
      const [hash, part] = entries[0]!;
      const file = files[hashes.indexOf(hash)]!;
      expect(Buffer.from(await part.text(), 'base64').equals(Buffer.from(file.content))).toBe(true);
      expect(part.type).toMatch(file.path.endsWith('.svg') ? /^image\/svg\+xml/ : /^text\/html/);
    }
  });

  it('encodes a bucket into one buffer of the exact size, parsed like a form of File parts', async () => {
    const backing = Buffer.from([9, 9, 9, 0, 255, 1, 2, 3, 4, 5, 6, 7, 8]);
    const contents = [
      new Uint8Array(0),
      new Uint8Array([1]),
      new Uint8Array([1, 2]),
      new Uint8Array([0, 255, 128]),
      // A view into a larger buffer: only its own bytes are sent.
      new Uint8Array(backing.buffer, backing.byteOffset + 3, 7),
      new TextEncoder().encode('<p>café</p>'),
    ];
    const parts = contents.map((content, i) => ({
      hash: `${'a'.repeat(31)}${i}`,
      content,
      contentType: i === 5 ? 'text/html; charset=utf-8' : 'application/octet-stream',
    }));
    const boundary = 'forge-assets-0123456789abcdef';
    const body = encodeAssetBucket(parts, boundary);
    expect(body.contentType).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(body.data.buffer.byteLength).toBe(body.data.byteLength);
    const form = await new Response(body.data, {
      headers: { 'content-type': body.contentType },
    }).formData();
    const entries = [...form.entries()] as Array<[string, File]>;
    expect(entries.map(([name]) => name)).toEqual(parts.map((p) => p.hash));
    for (const [i, [, file]] of entries.entries()) {
      expect(file.name).toBe(parts[i]!.hash);
      expect(file.type).toBe(parts[i]!.contentType);
      expect(Buffer.from(await file.text(), 'base64').equals(Buffer.from(contents[i]!))).toBe(true);
    }
    expect(() => encodeAssetBucket(parts, 'short')).toThrow(/boundary/);
    expect(() =>
      encodeAssetBucket([{ ...parts[0]!, contentType: 'text/html\r\nX-Evil: 1' }], boundary),
    ).toThrow(/invalid asset part/);
    expect(() => encodeAssetBucket([{ ...parts[0]!, hash: 'not-a-hash' }], boundary)).toThrow(
      /invalid asset part/,
    );
  });

  it('uploads one bucket at a time', async () => {
    const hashes = files.map((f) => assetHash(f.path, f.content));
    let inFlight = 0;
    let most = 0;
    let answered = 0;
    const { client } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/assets-upload-session`,
        handler: () => ok({ jwt: SESSION_JWT, buckets: [[hashes[0]], [hashes[1]]] }),
      },
      {
        method: 'POST',
        path: `${A}/workers/assets/upload`,
        handler: async () => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          answered += 1;
          return answered === 2 ? ok({ jwt: COMPLETION_JWT }, {}, 201) : ok({ jwt: null }, {}, 202);
        },
      },
    ]);
    expect((await client.uploadAssets('lp-moon', files)).jwt).toBe(COMPLETION_JWT);
    expect(most).toBe(1);
  });

  it('retries a bucket upload (content-addressed) and keeps the session token out of errors', async () => {
    const hash = assetHash(files[0]!.path, files[0]!.content);
    const { client, stub } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/assets-upload-session`,
        handler: () => ok({ jwt: SESSION_JWT, buckets: [[hash]] }),
      },
      {
        method: 'POST',
        path: `${A}/workers/assets/upload`,
        handler: () => fail(502, 1, `bad gateway for ${SESSION_JWT}`),
      },
    ]);
    const err = (await client
      .uploadAssets('lp-moon', [files[0]!])
      .catch((e: unknown) => e)) as Error;
    expect(stub.find('POST', `${A}/workers/assets/upload`)).toHaveLength(4);
    expect(err.message).toMatch(/failed with 502/);
    expect(err.message).not.toContain(SESSION_JWT);
    expect(err.stack ?? '').not.toContain(SESSION_JWT);
  });
});

describe('versions', () => {
  it('uploads modules, checked bindings, annotations, the assets token and the _headers rules', async () => {
    const { client, stub } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/pv-moon-abcdefgh2345/versions`,
        handler: () => ok({ id: VERSION, number: 3, startup_time_ms: 70 }),
      },
    ]);
    const input = siteVersion();
    expect(await client.uploadVersion('pv-moon-abcdefgh2345', input)).toEqual({
      id: VERSION,
      number: 3,
      startupTimeMs: 70,
    });
    const call = stub.calls[0]!;
    const meta = await metadataOf(call);
    const vars = siteVars();
    expect(meta).toEqual({
      main_module: 'index.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: [...SITE_COMPATIBILITY_FLAGS],
      bindings: [
        ...siteWorkerBindings(vars).map((b) => ({ type: b.type, name: b.name, text: b.text })),
        { type: 'plain_text', name: SITE_PREVIEW_BINDING, text: '1' },
        { type: 'assets', name: ASSETS_BINDING },
      ],
      annotations: jobAnnotations(JOB, SHA),
      assets: {
        jwt: COMPLETION_JWT,
        config: {
          _headers: siteAssetsConfig(vars, { preview: true }).headers,
          run_worker_first: ['/api/*'],
        },
      },
      observability: { enabled: true },
    });
    const bindings = meta.bindings as Array<{ type: string; name: string }>;
    expect(bindings.find((b) => b.name === 'FORGE_RPC_RELAY_TOKEN')?.type).toBe('secret_text');
    const form = await formOf(call);
    expect((form.get('index.js') as File).type).toBe('application/javascript+module');
    expect((form.get('chunk.wasm') as File).type).toBe('application/wasm');
  });

  it('adds the per-client rate-limit bindings of a site version, unless turned off', async () => {
    const route = {
      method: 'POST',
      path: /\/workers\/scripts\/lp-moon\/versions$/,
      handler: () => ok({ id: VERSION, number: 1, startup_time_ms: 5 }),
    } as const;
    const on = make([route]);
    await on.client.uploadVersion('lp-moon', siteVersion({ rateLimits: SITE_RATE_LIMITS }));
    const meta = await metadataOf(on.stub.calls[0]!);
    const limits = (meta.bindings as Array<{ type: string }>).filter((b) => b.type === 'ratelimit');
    expect(limits).toEqual([
      {
        type: 'ratelimit',
        name: 'FORGE_RATE_LIMIT_COINS',
        namespace_id: '7301',
        simple: { limit: 300, period: 60 },
      },
      {
        type: 'ratelimit',
        name: 'FORGE_RATE_LIMIT_UPLOAD',
        namespace_id: '7302',
        simple: { limit: 30, period: 60 },
      },
    ]);
    const off = make([route], { siteRateLimits: false });
    await off.client.uploadVersion('lp-moon', siteVersion({ rateLimits: SITE_RATE_LIMITS }));
    const without = await metadataOf(off.stub.calls[0]!);
    expect((without.bindings as Array<{ type: string }>).some((b) => b.type === 'ratelimit')).toBe(
      false,
    );
    // A malformed or duplicate rule is refused before any request, on or off.
    const coins = SITE_RATE_LIMITS[0]!;
    for (const client of [on.client, off.client]) {
      for (const rateLimits of [
        [{ ...coins, binding: 'ASSETS' }],
        [{ ...coins, period: 30 as 60 }],
        [coins, coins],
      ]) {
        await expect(
          client.uploadVersion('lp-moon', siteVersion({ rateLimits })),
        ).rejects.toMatchObject({ kind: 'invalid_input' });
      }
    }
    expect(on.stub.calls).toHaveLength(1);
    expect(off.stub.calls).toHaveLength(1);
  });

  it('marks a preview Worker version as a preview, and never a production one', async () => {
    const { client, stub } = make([
      {
        method: 'POST',
        path: /\/workers\/scripts\/(?:lp-moon|pv-moon-abcdefgh2345)\/versions$/,
        handler: () => ok({ id: VERSION, number: 1, startup_time_ms: 5 }),
      },
    ]);
    await client.uploadVersion('lp-moon', siteVersion());
    await client.uploadVersion('pv-moon-abcdefgh2345', siteVersion());
    const [prod, preview] = await Promise.all(stub.calls.map((c) => metadataOf(c)));
    const names = (m: Record<string, unknown>) =>
      (m.bindings as Array<{ name: string }>).map((b) => b.name);
    expect(names(prod!)).not.toContain(SITE_PREVIEW_BINDING);
    expect(names(preview!)).toContain(SITE_PREVIEW_BINDING);
    // The caller can never set it, on either kind of Worker.
    const forged = [
      ...siteVersion().bindings!,
      { type: 'plain_text' as const, name: SITE_PREVIEW_BINDING, text: '1' },
    ];
    for (const name of ['lp-moon', 'pv-moon-abcdefgh2345']) {
      await expect(
        client.uploadVersion(name, siteVersion({ bindings: forged })),
      ).rejects.toMatchObject({ kind: 'invalid_input' });
    }
    expect(stub.calls).toHaveLength(2);
  });

  it('refuses forbidden, unknown, mistyped and duplicate bindings before any request', async () => {
    const { client, stub } = make([]);
    const good = siteVersion().bindings!;
    for (const bindings of [
      [
        ...good,
        { type: 'plain_text' as const, name: 'RPC_URL', text: 'https://rpc.example/?api-key=x' },
      ],
      [...good, { type: 'secret_text' as const, name: 'FORGE_CF_API_TOKEN', text: TOKEN }],
      [...good, { type: 'plain_text' as const, name: 'ANYTHING', text: 'x' }],
      good.map((b) =>
        b.name === 'FORGE_RPC_RELAY_TOKEN' ? { ...b, type: 'plain_text' as const } : b,
      ),
      [...good, good[0]!],
    ]) {
      const err = await client
        .uploadVersion('lp-moon', siteVersion({ bindings }))
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: 'invalid_input' });
      expect((err as Error).message).not.toContain(TOKEN);
    }
    expect(stub.calls).toEqual([]);
  });

  it('refuses bad modules, oversized bundles and odd inputs before any request', async () => {
    const { client, stub } = make([], { maxWorkerBytes: 1_000 });
    const cases: Array<[Partial<VersionInput>, RegExp]> = [
      [{ modules: [] }, /invalid module list/],
      [{ modules: [{ name: 'index.cjs', content: 'x' }], mainModule: 'index.cjs' }, /not allowed/],
      [
        { modules: [{ name: '../index.js', content: 'x' }], mainModule: '../index.js' },
        /module name/,
      ],
      [{ mainModule: 'chunk.wasm' }, /main module/],
      [{ mainModule: 'other.js' }, /main module/],
      [{ modules: [{ name: 'index.js', content: 'x'.repeat(1_001) }] }, /too large/],
      [
        { annotations: { 'workers/message': 'x', 'workers/tag': 'a'.repeat(101) } },
        /longer than 100/,
      ],
      [{ annotations: { 'workers/message': '', 'workers/tag': 'x' } }, /invalid workers\/message/],
      [{ compatibilityFlags: ['nodejs compat'] }, /compatibility flag/],
      [
        { assets: { jwt: 'x', config: siteAssetsConfig({}, { preview: false }) } },
        /completion token/,
      ],
      [
        { assets: { jwt: COMPLETION_JWT, config: { headers: '', runWorkerFirst: [] } } },
        /_headers/,
      ],
    ];
    for (const [over, re] of cases) {
      await expect(client.uploadVersion('lp-moon', siteVersion(over)), String(re)).rejects.toThrow(
        re,
      );
    }
    const big = await client
      .uploadVersion(
        'lp-moon',
        siteVersion({ modules: [{ name: 'index.js', content: 'x'.repeat(1_001) }] }),
      )
      .catch((e: unknown) => e);
    expect(big).toMatchObject({ apiCode: SITE_BUNDLE_TOO_LARGE });
    expect(stub.calls).toEqual([]);
  });

  it('refuses a version whose startup is above the cap (it is never deployed)', async () => {
    const { client } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/versions`,
        handler: () => ok({ id: VERSION, startup_time_ms: 650 }),
      },
    ]);
    await expect(client.uploadVersion('lp-moon', siteVersion())).rejects.toMatchObject({
      apiCode: SITE_STARTUP_TOO_SLOW,
      message: expect.stringContaining(VERSION),
    });
  });

  it('reports a version Cloudflare refuses at upload (startup limit 10021)', async () => {
    const { client } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/versions`,
        handler: () => fail(400, 10_021, 'Script startup exceeded CPU time limit.'),
      },
    ]);
    await expect(client.uploadVersion('lp-moon', siteVersion())).rejects.toMatchObject({
      kind: 'validation',
      apiCode: '10021',
    });
  });

  it('uploads the FORGE maintenance version: one static module, no binding, no asset', async () => {
    const { client, stub } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/versions`,
        handler: () => ok({ id: VERSION, startup_time_ms: 1 }),
      },
    ]);
    expect((await client.uploadMaintenanceVersion('lp-moon', LAUNCHPAD)).id).toBe(VERSION);
    const call = stub.calls[0]!;
    expect(await metadataOf(call)).toEqual({
      main_module: 'maintenance.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: [],
      bindings: [],
      annotations: { 'workers/message': `forge1:cut:${LAUNCHPAD}`, 'workers/tag': 'forge-cut' },
      observability: { enabled: false },
    });
    const form = await formOf(call);
    expect([...form.keys()].sort()).toEqual(['maintenance.js', 'metadata']);
    expect(await (form.get('maintenance.js') as File).text()).toBe(MAINTENANCE_WORKER.content);
    await expect(
      client.uploadMaintenanceVersion('pv-moon-abcdefgh2345', LAUNCHPAD),
    ).rejects.toThrow(/production Worker only/);
    await expect(client.uploadMaintenanceVersion('lp-moon', 'x')).rejects.toThrow(/launchpad id/);
  });

  it('reads a version, its annotations and its binding names only', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/versions/${VERSION}`,
        handler: () =>
          ok({
            id: VERSION,
            number: 4,
            metadata: { author_email: 'x@example.com' },
            annotations: {
              'workers/message': `forge1:${JOB}:${SHA}`,
              'workers/tag': SHA.slice(0, 12),
              'workers/triggered_by': 'version_upload',
            },
            resources: {
              bindings: [
                { type: 'plain_text', name: 'SOLANA_CLUSTER', text: 'devnet' },
                { type: 'secret_text', name: 'FORGE_RPC_RELAY_TOKEN' },
              ],
            },
          }),
      },
    ]);
    expect(await client.getVersion('lp-moon', VERSION)).toEqual({
      id: VERSION,
      number: 4,
      annotations: { message: `forge1:${JOB}:${SHA}`, tag: SHA.slice(0, 12) },
      bindings: [
        { type: 'plain_text', name: 'SOLANA_CLUSTER' },
        { type: 'secret_text', name: 'FORGE_RPC_RELAY_TOKEN' },
      ],
    });
    await expect(client.getVersion('lp-moon', 'latest')).rejects.toMatchObject({
      kind: 'invalid_input',
    });
  });

  it('refuses an answer about another version', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/versions/${VERSION}`,
        handler: () => ok({ id: '99999999-2222-4333-8444-555555555555' }),
      },
    ]);
    await expect(client.getVersion('lp-moon', VERSION)).rejects.toThrow(/another version/);
  });
});

describe('deployments', () => {
  it('deploys one version at 100 % and checks the answer', async () => {
    const { client, stub } = make([
      {
        method: 'POST',
        path: `${A}/workers/scripts/lp-moon/deployments`,
        handler: (c) =>
          ok({
            id: 'dep-1',
            created_on: '2026-11-08T00:00:00Z',
            strategy: 'percentage',
            versions: (c.body as { versions: unknown }).versions,
            annotations: { 'workers/message': 'release', 'workers/triggered_by': 'deployment' },
          }),
      },
    ]);
    expect(await client.deployVersion('lp-moon', VERSION, { message: 'release' })).toEqual({
      id: 'dep-1',
      createdOn: '2026-11-08T00:00:00Z',
      strategy: 'percentage',
      versions: [{ versionId: VERSION, percentage: 100 }],
      message: 'release',
    });
    expect(stub.calls[0]!.body).toEqual({
      strategy: 'percentage',
      versions: [{ version_id: VERSION, percentage: 100 }],
      annotations: { 'workers/message': 'release' },
    });
  });

  it('refuses a deployment that is not the version at 100 %', async () => {
    for (const versions of [
      [{ version_id: VERSION, percentage: 50 }],
      [{ version_id: '99999999-2222-4333-8444-555555555555', percentage: 100 }],
      [
        { version_id: VERSION, percentage: 100 },
        { version_id: VERSION, percentage: 0 },
      ],
    ]) {
      const { client } = make([
        {
          method: 'POST',
          path: `${A}/workers/scripts/lp-moon/deployments`,
          handler: () => ok({ id: 'dep-1', strategy: 'percentage', versions }),
        },
      ]);
      await expect(client.deployVersion('lp-moon', VERSION)).rejects.toThrow(/something else/);
    }
  });

  it('lists deployments newest first and reads the active one', async () => {
    const { client } = make([
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-moon/deployments`,
        handler: () =>
          ok({
            deployments: [
              {
                id: 'old',
                created_on: '2026-11-01T00:00:00Z',
                strategy: 'percentage',
                versions: [{ version_id: 'v-old', percentage: 100 }],
              },
              {
                id: 'new',
                created_on: '2026-11-07T00:00:00Z',
                strategy: 'percentage',
                versions: [{ version_id: VERSION, percentage: 100 }],
                annotations: { 'workers/triggered_by': 'deployment' },
              },
            ],
          }),
      },
      {
        method: 'GET',
        path: `${A}/workers/scripts/lp-sun/deployments`,
        handler: () => ok({ deployments: [] }),
      },
    ]);
    expect((await client.listDeployments('lp-moon')).map((d) => d.id)).toEqual(['new', 'old']);
    expect(await client.getActiveDeployment('lp-moon')).toMatchObject({
      id: 'new',
      versions: [{ versionId: VERSION, percentage: 100 }],
      message: undefined,
    });
    expect(await client.getActiveDeployment('lp-sun')).toBeNull();
  });
});

describe('custom domains', () => {
  const domain = {
    id: 'dom1',
    hostname: 'moon.forge-sites.app',
    service: 'lp-moon',
    zone_id: ZONE,
    zone_name: 'forge-sites.app',
    environment: 'production',
    cert_id: 'cert1',
  };

  it('attaches <slug>.<clients domain> to lp-<slug> in the configured zone', async () => {
    const { client, stub } = make(
      [{ method: 'PUT', path: `${A}/workers/domains`, handler: () => ok(domain) }],
      { zoneId: ZONE, clientsDomain: 'forge-sites.app' },
    );
    expect(await client.attachCustomDomain('moon')).toEqual({
      id: 'dom1',
      hostname: 'moon.forge-sites.app',
      service: 'lp-moon',
      zoneId: ZONE,
      zoneName: 'forge-sites.app',
      environment: 'production',
      certId: 'cert1',
    });
    expect(stub.calls[0]!.body).toEqual({
      hostname: 'moon.forge-sites.app',
      service: 'lp-moon',
      zone_id: ZONE,
      environment: 'production',
    });
  });

  it('refuses an attachment to another service or zone, and works only when configured', async () => {
    for (const other of [
      { service: 'lp-sun' },
      { zone_id: 'f'.repeat(32) },
      { hostname: 'x.forge-sites.app' },
    ]) {
      const { client } = make(
        [
          {
            method: 'PUT',
            path: `${A}/workers/domains`,
            handler: () => ok({ ...domain, ...other }),
          },
        ],
        { zoneId: ZONE, clientsDomain: 'forge-sites.app' },
      );
      await expect(client.attachCustomDomain('moon')).rejects.toThrow(/something else/);
    }
    const { client, stub } = make([]);
    await expect(client.attachCustomDomain('moon')).rejects.toThrow(/CF_CLIENTS_ZONE_ID/);
    expect(stub.calls).toEqual([]);
  });

  it('lists the domains of the zone, filters again, and detaches by id', async () => {
    const { client, stub } = make(
      [
        {
          method: 'GET',
          path: `${A}/workers/domains`,
          handler: () =>
            ok([
              domain,
              { ...domain, id: 'dom2', hostname: 'sun.forge-sites.app', service: 'lp-sun' },
              { ...domain, id: 'dom3', zone_id: 'f'.repeat(32) },
            ]),
        },
        { method: 'DELETE', path: `${A}/workers/domains/dom1`, handler: () => ok(null) },
        {
          method: 'DELETE',
          path: `${A}/workers/domains/dom9`,
          handler: () => fail(404, 100_114, 'not found'),
        },
      ],
      { zoneId: ZONE, clientsDomain: 'forge-sites.app' },
    );
    expect((await client.listCustomDomains()).map((d) => d.id)).toEqual(['dom1', 'dom2']);
    expect((await client.listCustomDomains({ service: 'lp-moon' })).map((d) => d.id)).toEqual([
      'dom1',
    ]);
    const query = stub.calls[1]!.query;
    expect(query.get('zone_id')).toBe(ZONE);
    expect(query.get('service')).toBe('lp-moon');
    expect(await client.detachCustomDomain('dom1')).toBe(true);
    expect(await client.detachCustomDomain('dom9')).toBe(false);
    await expect(client.detachCustomDomain('../x')).rejects.toMatchObject({
      kind: 'invalid_input',
    });
  });
});
