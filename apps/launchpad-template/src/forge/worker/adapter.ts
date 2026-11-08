/**
 * LOCKED ZONE. SERVER ONLY (FORGE site Worker). Runs a Next.js Pages API handler
 * (`(req, res) => Promise<void>`) on a Fetch API `Request` and turns what it wrote into a
 * `Response`, so that the two API routes of the site (`src/pages/api/coins.ts` and `upload.ts`)
 * run unchanged on Cloudflare Workers.
 *
 * The request object holds what the handlers read, nothing more:
 * - `method`, `url` (path and query) and `query` (parsed like Next: a repeated key is an array);
 * - `headers`: lowercase names, `host` taken from the request URL, and without the client address
 *   headers a client can forge on Workers (`x-forwarded-for`, `x-real-ip`, `true-client-ip`, ...):
 *   Cloudflare passes them through as the client wrote them. `cf-connecting-ip` (set by
 *   Cloudflare, never by the client) is kept and is also the socket address;
 * - the body, read as a stream through async iteration (`bodyParser: false` routes read it with
 *   their own size cap): nothing is buffered here, and a handler that stops reading early (413)
 *   cancels the stream.
 *
 * The response object supports `status`, `setHeader`, `getHeader`, `removeHeader`, `json`,
 * `send` and `end`. A handler that throws before answering, or returns without answering, gives
 * a 500 `{ error }` (the error itself is logged, never sent).
 */

export interface ApiRequest extends AsyncIterable<Uint8Array> {
  method: string;
  url: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  socket: { remoteAddress?: string };
}

export type ApiHeaderValue = string | number | readonly string[];

export interface ApiResponse {
  statusCode: number;
  /** True once the handler answered (`json`, `send` or `end`). */
  readonly writableEnded: boolean;
  status(code: number): ApiResponse;
  setHeader(name: string, value: ApiHeaderValue): ApiResponse;
  getHeader(name: string): string | undefined;
  removeHeader(name: string): void;
  json(body: unknown): void;
  send(body: unknown): void;
  end(body?: string | Uint8Array): void;
}

/**
 * A Pages API handler. Typed loosely on purpose: the route modules are typed with Next's
 * `NextApiRequest`/`NextApiResponse`, of which `ApiRequest`/`ApiResponse` implement the part the
 * FORGE handlers use.
 */
export type ApiHandler = (req: any, res: any) => unknown;

/**
 * Client address headers a client can set to any value on Workers: never handed to a handler.
 * `cf-connecting-ip` is the only client address Cloudflare guarantees.
 */
export const UNTRUSTED_ADDRESS_HEADERS: ReadonlySet<string> = new Set([
  'x-forwarded-for',
  'x-real-ip',
  'true-client-ip',
  'x-vercel-forwarded-for',
  'x-client-ip',
  'x-cluster-client-ip',
  'forwarded',
]);

export const CLIENT_ADDRESS_HEADER = 'cf-connecting-ip';

/** Reads a body stream chunk by chunk; cancels it when the reader stops before the end. */
async function* streamChunks(body: ReadableStream<Uint8Array> | null): AsyncGenerator<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value && value.byteLength > 0) yield value;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function toApiRequest(request: Request, url: URL = new URL(request.url)): ApiRequest {
  // Null prototype, like Node's own header and query objects: a `__proto__` key stays a key.
  const headers = Object.create(null) as Record<string, string>;
  request.headers.forEach((value, name) => {
    if (!UNTRUSTED_ADDRESS_HEADERS.has(name)) headers[name] = value;
  });
  headers.host = url.host;
  const query = Object.create(null) as Record<string, string | string[]>;
  url.searchParams.forEach((value, key) => {
    const previous = query[key];
    query[key] =
      previous === undefined
        ? value
        : Array.isArray(previous)
          ? [...previous, value]
          : [previous, value];
  });
  const body = request.body;
  return {
    method: request.method.toUpperCase(),
    url: `${url.pathname}${url.search}`,
    query,
    headers,
    socket: { remoteAddress: request.headers.get(CLIENT_ADDRESS_HEADER) ?? undefined },
    [Symbol.asyncIterator]: () => streamChunks(body),
  };
}

/** Statuses whose response has no body (`Response` refuses one). */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface CollectedResponse {
  res: ApiResponse;
  /** Resolves when the handler answered. */
  ended: Promise<void>;
  /** The answer as a `Response`, or null when the handler has not answered. */
  toResponse(method: string): Response | null;
}

export function createApiResponse(): CollectedResponse {
  let statusCode = 200;
  const headers = new Headers();
  let body: string | Uint8Array<ArrayBuffer> | null = null;
  let ended = false;
  let markEnded!: () => void;
  const endedPromise = new Promise<void>((resolve) => {
    markEnded = resolve;
  });
  const finish = (content: string | Uint8Array | null) => {
    if (ended) return;
    // Bytes are copied: the handler may reuse its buffer once it answered.
    body = content instanceof Uint8Array ? new Uint8Array(content) : content;
    ended = true;
    markEnded();
  };

  const res: ApiResponse = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      if (!ended) statusCode = code;
    },
    get writableEnded() {
      return ended;
    },
    status(code) {
      if (!ended) statusCode = code;
      return res;
    },
    setHeader(name, value) {
      if (ended) return res;
      if (Array.isArray(value)) {
        headers.delete(name);
        for (const item of value) headers.append(name, String(item));
      } else {
        headers.set(name, String(value));
      }
      return res;
    },
    getHeader(name) {
      return headers.get(name) ?? undefined;
    },
    removeHeader(name) {
      if (!ended) headers.delete(name);
    },
    json(value) {
      if (ended) return;
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json; charset=utf-8');
      }
      finish(JSON.stringify(value));
    },
    send(value) {
      if (ended) return;
      if (value instanceof Uint8Array) {
        if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
        finish(value);
      } else if (typeof value === 'string') {
        if (!headers.has('content-type')) headers.set('content-type', 'text/plain; charset=utf-8');
        finish(value);
      } else if (value === undefined || value === null) {
        finish(null);
      } else {
        res.json(value);
      }
    },
    end(value) {
      finish(value ?? null);
    },
  };

  return {
    res,
    ended: endedPromise,
    toResponse(method) {
      if (!ended) return null;
      const noBody = NULL_BODY_STATUSES.has(statusCode) || method === 'HEAD';
      return new Response(noBody ? null : body, { status: statusCode, headers });
    },
  };
}

/** The 500 answer of a handler that failed or did not answer. */
export function internalErrorResponse(): Response {
  return new Response(JSON.stringify({ error: 'Internal error.' }), {
    status: 500,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export interface RunApiOptions {
  log?: (message: string) => void;
  /** Keeps the handler running after an early answer (`ExecutionContext.waitUntil`). */
  waitUntil?: (promise: Promise<unknown>) => void;
}

function describe(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
  return text.slice(0, 200);
}

/** Runs `handler` on `request` and returns its answer (500 when it fails or never answers). */
export async function runApiHandler(
  handler: ApiHandler,
  request: Request,
  options: RunApiOptions = {},
): Promise<Response> {
  const log = options.log ?? ((message: string) => console.error(message));
  const url = new URL(request.url);
  const collected = createApiResponse();
  let failed = false;
  const run = (async () => handler(toApiRequest(request, url), collected.res))().then(
    () => undefined,
    (error: unknown) => {
      failed = true;
      log(`site-worker: ${url.pathname} failed: ${describe(error)}`);
    },
  );
  // Answer as soon as the handler did, even if it keeps running.
  await Promise.race([run, collected.ended]);
  if (collected.res.writableEnded) options.waitUntil?.(run);
  else await run;
  try {
    const response = collected.toResponse(request.method.toUpperCase());
    if (response) return response;
    if (!failed) log(`site-worker: ${url.pathname} returned without an answer`);
  } catch (error) {
    // An invalid status or header value set by the handler.
    log(`site-worker: ${url.pathname} gave an invalid answer: ${describe(error)}`);
  }
  return internalErrorResponse();
}
