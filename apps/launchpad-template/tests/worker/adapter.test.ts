import { describe, expect, it, vi } from 'vitest';
import {
  UNTRUSTED_ADDRESS_HEADERS,
  createApiResponse,
  runApiHandler,
  toApiRequest,
  type ApiRequest,
  type ApiResponse,
} from '@/forge/worker/adapter';
import { MAX_BODY_BYTES, createPrepareHandler } from '@/forge/create/prepare-handler';
import type { LaunchBuilder } from '@/forge/create/launch-builder';
import type { UploadClient } from '@/forge/create/upload-client';

const SITE = 'https://lp-moon.forgesites.workers.dev';

/** A body stream that records how much was pulled and whether it was cancelled. */
function trackedStream(chunks: Uint8Array[]) {
  const state = { pulled: 0, cancelled: false };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      state.pulled += 1;
      controller.enqueue(chunks[index++] as Uint8Array);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

function post(path: string, body: BodyInit | ReadableStream<Uint8Array>, headers = {}) {
  return new Request(`${SITE}${path}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
    // Required by the Fetch spec for a stream body.
    duplex: 'half',
  } as RequestInit);
}

async function collect(req: ApiRequest): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const chunk of req) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

describe('site Worker adapter: request', () => {
  it('passes the method, the path and query, and parses the query like Next', () => {
    const req = toApiRequest(
      new Request(`${SITE}/api/coins?mint=abc&tag=a&tag=b&empty=`, { method: 'get' }),
    );
    expect(req.method).toBe('GET');
    expect(req.url).toBe('/api/coins?mint=abc&tag=a&tag=b&empty=');
    expect({ ...req.query }).toEqual({ mint: 'abc', tag: ['a', 'b'], empty: '' });
    // Null prototype: a hostile key stays a plain key.
    const proto = toApiRequest(new Request(`${SITE}/api/coins?__proto__=x`));
    expect(Object.getPrototypeOf(proto.query)).toBeNull();
    expect(proto.query.__proto__).toBe('x');
  });

  it('keeps cf-connecting-ip as the socket address and drops the client-forgeable address headers', () => {
    const headers: Record<string, string> = {
      'cf-connecting-ip': '203.0.113.7',
      'content-type': 'application/json',
      'user-agent': 'test',
      host: 'evil.example',
    };
    for (const name of UNTRUSTED_ADDRESS_HEADERS) headers[name] = '1.2.3.4';
    const req = toApiRequest(new Request(`${SITE}/api/upload`, { headers }));
    expect(req.socket.remoteAddress).toBe('203.0.113.7');
    expect(req.headers['cf-connecting-ip']).toBe('203.0.113.7');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['user-agent']).toBe('test');
    for (const name of UNTRUSTED_ADDRESS_HEADERS) expect(req.headers[name]).toBeUndefined();
    // The host is the one the request was routed to.
    expect(req.headers.host).toBe('lp-moon.forgesites.workers.dev');
    expect(toApiRequest(new Request(`${SITE}/api/upload`)).socket.remoteAddress).toBeUndefined();
  });

  it('streams the body chunk by chunk, and an empty body yields nothing', async () => {
    const encoder = new TextEncoder();
    const { stream, state } = trackedStream([
      encoder.encode('{"a":'),
      encoder.encode('1,'),
      encoder.encode('"b":2}'),
    ]);
    const req = toApiRequest(post('/api/upload', stream));
    expect(await collect(req)).toBe('{"a":1,"b":2}');
    expect(state.pulled).toBe(3);
    expect(state.cancelled).toBe(false);
    expect(await collect(toApiRequest(new Request(`${SITE}/api/upload`)))).toBe('');
  });

  it('cancels the body stream when the reader stops early', async () => {
    const big = new Uint8Array(64 * 1024).fill(0x61);
    const { stream, state } = trackedStream(Array.from({ length: 100 }, () => big));
    const req = toApiRequest(post('/api/upload', stream));
    let read = 0;
    for await (const chunk of req) {
      read += chunk.byteLength;
      if (read >= 3 * big.byteLength) break;
    }
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10);
  });
});

describe('site Worker adapter: response', () => {
  it('collects the status, the headers and a JSON body', async () => {
    const { res, toResponse } = createApiResponse();
    expect(toResponse('GET')).toBeNull();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Count', 3);
    res.setHeader('Set-Cookie', ['a=1', 'b=2']);
    res.status(201).json({ ok: true });
    expect(res.writableEnded).toBe(true);
    // Nothing changes once answered.
    res.status(500).setHeader('Cache-Control', 'public');
    res.json({ ok: false });
    const response = toResponse('GET') as Response;
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-count')).toBe('3');
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('supports send, end, getHeader, removeHeader and statusCode', async () => {
    const text = createApiResponse();
    text.res.setHeader('X-A', '1');
    expect(text.res.getHeader('x-a')).toBe('1');
    text.res.removeHeader('X-A');
    expect(text.res.getHeader('x-a')).toBeUndefined();
    text.res.statusCode = 202;
    text.res.send('hello');
    const t = text.toResponse('GET') as Response;
    expect(t.status).toBe(202);
    expect(t.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await t.text()).toBe('hello');

    const bytes = createApiResponse();
    const buffer = new Uint8Array([1, 2, 3]);
    bytes.res.send(buffer);
    buffer[0] = 9; // the answer was copied
    expect(new Uint8Array(await (bytes.toResponse('GET') as Response).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );

    const object = createApiResponse();
    object.res.send({ a: 1 });
    expect(await (object.toResponse('GET') as Response).json()).toEqual({ a: 1 });

    const empty = createApiResponse();
    empty.res.status(204).end();
    const e = empty.toResponse('GET') as Response;
    expect(e.status).toBe(204);
    expect(e.body).toBeNull();
  });

  it('sends no body to a HEAD request or with a null-body status', async () => {
    const head = createApiResponse();
    head.res.status(200).json({ a: 1 });
    expect((head.toResponse('HEAD') as Response).body).toBeNull();
    const notModified = createApiResponse();
    notModified.res.status(304).json({ a: 1 });
    expect((notModified.toResponse('GET') as Response).status).toBe(304);
  });
});

describe('site Worker adapter: running a handler', () => {
  const request = () => new Request(`${SITE}/api/coins`);

  it('returns what the handler answered', async () => {
    const response = await runApiHandler(async (_req: ApiRequest, res: ApiResponse) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(400).json({ error: 'Invalid mint address.' });
    }, request());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid mint address.' });
  });

  it('answers 500 (error logged, never sent) when the handler throws', async () => {
    const log = vi.fn();
    const response = await runApiHandler(
      async () => {
        throw new Error('relay token abc leaked?');
      },
      request(),
      { log },
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).toBe('{"error":"Internal error."}');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/coins failed'));
  });

  it('answers 500 when the handler throws synchronously or returns without answering', async () => {
    const log = vi.fn();
    const sync = await runApiHandler(
      () => {
        throw new Error('boom');
      },
      request(),
      { log },
    );
    expect(sync.status).toBe(500);
    const silent = await runApiHandler(async () => undefined, request(), { log });
    expect(silent.status).toBe(500);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('returned without an answer'));
  });

  it('answers 500 when the handler sets an invalid status or header', async () => {
    const log = vi.fn();
    const badStatus = await runApiHandler(
      async (_req: ApiRequest, res: ApiResponse) => res.status(42).json({}),
      request(),
      { log },
    );
    expect(badStatus.status).toBe(500);
    const badHeader = await runApiHandler(
      async (_req: ApiRequest, res: ApiResponse) => {
        res.setHeader('X-Evil', 'a\r\nSet-Cookie: x=1');
        res.json({});
      },
      request(),
      { log },
    );
    expect(badHeader.status).toBe(500);
  });

  it('answers as soon as the handler did and keeps the rest running through waitUntil', async () => {
    let release!: () => void;
    const after = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitUntil = vi.fn();
    const response = await runApiHandler(
      async (_req: ApiRequest, res: ApiResponse) => {
        res.status(200).json({ early: true });
        await after;
      },
      request(),
      { waitUntil },
    );
    expect(response.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    release();
    await waitUntil.mock.calls[0]?.[0];
  });
});

describe('site Worker adapter: the coin preparation handler', () => {
  const launchBuilder = {
    loadConfig: vi.fn(async () => {
      throw new Error('not reached');
    }),
    build: vi.fn(),
  } as unknown as LaunchBuilder;
  const uploadClient = { uploadCoin: vi.fn() } as unknown as UploadClient;
  const handler = () =>
    createPrepareHandler({
      mode: 'live',
      slug: 'moon',
      launchpadConfig: 'So11111111111111111111111111111111111111112',
      poolCreationFeeLamports: BigInt(0),
      launchBuilder,
      uploadClient,
      log: () => undefined,
    });

  it('reads the streamed body (400 for a body of the wrong shape)', async () => {
    const response = await runApiHandler(
      handler(),
      post('/api/upload', JSON.stringify({ tokenName: 'x' })),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'The request is missing fields or has extra ones.',
    });
  });

  it('refuses a body above the cap with 413 and stops reading it', async () => {
    const chunk = new Uint8Array(256 * 1024).fill(0x20);
    const count = Math.ceil((MAX_BODY_BYTES * 2) / chunk.byteLength);
    const { stream, state } = trackedStream(Array.from({ length: count }, () => chunk));
    const response = await runApiHandler(handler(), post('/api/upload', stream));
    expect(response.status).toBe(413);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(count);
  });

  it('refuses a declared length above the cap before reading', async () => {
    const { stream } = trackedStream([new TextEncoder().encode('{}')]);
    const request = post('/api/upload', stream, {
      'content-length': String(MAX_BODY_BYTES + 1),
    });
    const response = await runApiHandler(handler(), request);
    expect(response.status).toBe(413);
    // The body was never read (no reader was taken).
    expect(request.bodyUsed).toBe(false);
    expect(stream.locked).toBe(false);
  });

  it('answers 405 to another method, with Allow', async () => {
    const response = await runApiHandler(handler(), new Request(`${SITE}/api/upload`));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });
});
