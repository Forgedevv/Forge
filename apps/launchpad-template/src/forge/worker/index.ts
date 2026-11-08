import { Buffer } from 'node:buffer';
import nodeProcess from 'node:process';
import type { ApiRouteLoader } from './site-worker';
import { createSiteWorker } from './site-worker';

/**
 * LOCKED ZONE. Entry of the FORGE site Worker (Cloudflare Workers, design B), bundled by
 * `build.mjs` into `.forge-worker/worker.js` (one ES module). See `site-worker.ts`.
 *
 * Needs the `nodejs_compat` compatibility flag (the handlers use `node:crypto` and `Buffer`).
 * `Buffer` and `process` are globals under `nodejs_compat`; they are set here as well, so a
 * handler never runs without them.
 */

const globals = globalThis as { Buffer?: unknown; process?: unknown };
globals.Buffer ??= Buffer;
globals.process ??= nodeProcess;

// The API route modules are loaded on the first request that needs them (never for a page).
const routes: Record<string, ApiRouteLoader> = {
  '/api/coins': () => import('../../pages/api/coins') as unknown as ReturnType<ApiRouteLoader>,
  '/api/upload': () => import('../../pages/api/upload') as unknown as ReturnType<ApiRouteLoader>,
};

export default createSiteWorker({ routes });
