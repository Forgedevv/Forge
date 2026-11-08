import { createClient } from '@supabase/supabase-js';
import { readSiteHostTrustLenient } from '../site-hosts';
import { createCoinMetaHandler, type CoinMetaSource } from './handler';
import { CoinMetaReadError, createSupabaseCoinMetaSource } from './supabase-source';

/*
 * Production wiring of GET /api/coin-meta/:slug, built from the environment at the first request
 * (a build without secrets succeeds):
 * - SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY: launchpad reads;
 * - CLIENTS_DOMAIN, CF_WORKERS_SUBDOMAIN, FORGE_TRUST_VERCEL_HOSTS (optional, site-hosts.ts):
 *   `external_url` = https://<site_host> when the launchpad has a recorded `site_host` that is
 *   trusted, else https://<slug>.<CLIENTS_DOMAIN>. Read leniently: this public route never fails
 *   on them, an invalid or refused value is dropped (fail closed: fewer links, never a wrong one).
 * Log lines name variables and error names, never values or database messages.
 */

export type Env = Readonly<Record<string, string | undefined>>;

export class CoinMetaConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoinMetaConfigError';
  }
}

export function readSupabaseEnv(env: Env): { url: string; serviceRoleKey: string } {
  const url = env.SUPABASE_URL?.trim() || env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url) throw new CoinMetaConfigError('SUPABASE_URL is not set');
  if (!serviceRoleKey) throw new CoinMetaConfigError('SUPABASE_SERVICE_ROLE_KEY is not set');
  return { url, serviceRoleKey };
}

let handler: ((slug: string) => Promise<Response>) | null = null;
let source: CoinMetaSource | null = null;

export function handleCoinMeta(slug: string): Promise<Response> {
  handler ??= createCoinMetaHandler({
    source: () => {
      if (source) return source;
      const { url, serviceRoleKey } = readSupabaseEnv(process.env);
      source = createSupabaseCoinMetaSource(
        createClient(url, serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        }),
      );
      return source;
    },
    siteHosts: () => readSiteHostTrustLenient(process.env),
    onError: (event, error) => {
      console.error(
        JSON.stringify({
          scope: 'coin-meta',
          level: 'error',
          event,
          error: error instanceof Error ? error.name : typeof error,
          // Config messages name the variable only; read errors carry the Postgres code only.
          detail: error instanceof CoinMetaConfigError ? error.message : undefined,
          dbCode: error instanceof CoinMetaReadError ? (error.dbCode ?? null) : undefined,
        }),
      );
    },
  });
  return handler(slug);
}
