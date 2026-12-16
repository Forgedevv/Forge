import {
  isPreviewHostOf,
  isVercelAppHost,
  trustedSiteHost,
  type SiteHostTrust,
} from '@forge/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NO_SITE_HOST_TRUST } from '../site-hosts';
import type { SnapshotLoader } from './origins';

/*
 * Loads the launchpad directory snapshot from Supabase (service role: `launchpads` is not readable
 * by anon under RLS). Two bounded queries per refresh, whatever the traffic:
 * - launchpads whose site may call the relay: id + slug + status + site_host, paged. Active ones
 *   (`draft` or `live`) get every tier; sleeping ones only the browser origin of their site, for
 *   the creator fee claim (decision D29). A recorded `site_host` (migrations 0011 and 0018) adds
 *   the exact origin `https://<site_host>` for that launchpad only, when it is one the launchpad
 *   may have (trustedSiteHost, site-hosts.ts): exactly `lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev`
 *   or `<slug>.<CLIENTS_DOMAIN>`, and `<one label>.vercel.app` only while FORGE_TRUST_VERCEL_HOSTS
 *   is on. Any other value (another subdomain, another launchpad's host, a preview host) is
 *   ignored. A host listed for two launchpads is dropped for both (the column is unique: never
 *   expected);
 * - jobs waiting for the client's approval (`preview_ready`) with their preview URL (active
 *   launchpads only). The exact origin of the URL is kept only when its host has the shape of a
 *   preview of THAT launchpad (trustedPreviewOrigin): `pv-<slug>-<12 x [a-z2-7]>.<CF_WORKERS_SUBDOMAIN>.workers.dev`,
 *   a name only the FORGE Cloudflare account can create; a Vercel preview (`<one label>.vercel.app`)
 *   only while FORGE_TRUST_VERCEL_HOSTS is on.
 */

const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const MAX_PREVIEWS = 1000;
const ACTIVE_STATUSES = ['draft', 'live'];
const SLEEPING_STATUS = 'sleeping';
const LISTED_STATUSES = [...ACTIVE_STATUSES, SLEEPING_STATUS];
const SLUG_RE = /^[a-z0-9-]{3,32}$/;

export class DirectoryLoadError extends Error {
  constructor(what: string) {
    // Never the Supabase error message (it can echo the request).
    super(`launchpad directory: ${what} failed`);
    this.name = 'DirectoryLoadError';
  }
}

/**
 * The exact origin of the stored `jobs.preview_url` of launchpad `slug`, when the relay may serve
 * it: https, default port, no credentials, and a host that is a preview of this launchpad on the
 * configured workers.dev subdomain (`isPreviewHostOf`), or a Vercel preview while
 * `trust.trustVercelApp`. Else null.
 */
export function trustedPreviewOrigin(
  previewUrl: unknown,
  slug: string,
  trust: SiteHostTrust,
): string | null {
  if (typeof previewUrl !== 'string') return null;
  let url: URL;
  try {
    url = new URL(previewUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return null;
  const host = url.hostname;
  if (isPreviewHostOf(host, slug, trust.workersSubdomain)) return url.origin;
  if (trust.trustVercelApp === true && isVercelAppHost(host)) return url.origin;
  return null;
}

/**
 * `https://<site_host>` of the stored `launchpads.site_host` of launchpad `slug`, or null when
 * absent, malformed or not a host the launchpad may have (trustedSiteHost).
 */
export function siteOriginOf(siteHost: unknown, slug: string, trust: SiteHostTrust): string | null {
  const host = trustedSiteHost(siteHost, slug, trust);
  return host === null ? null : `https://${host}`;
}

export interface SnapshotLoaderOptions {
  /**
   * Which recorded hosts and preview hosts are trusted (site-hosts.ts). Default: none (fail
   * closed), so only the `<slug>.<CLIENTS_DOMAIN>` origins of the relay policy remain.
   */
  siteHosts?: SiteHostTrust;
}

export function createSupabaseSnapshotLoader(
  db: SupabaseClient,
  options: SnapshotLoaderOptions = {},
): SnapshotLoader {
  const trust = options.siteHosts ?? NO_SITE_HOST_TRUST;
  return async () => {
    const slugById = new Map<string, string>();
    const sleepingSlugs = new Set<string>();
    const siteOrigins = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const from = page * PAGE_SIZE;
      const { data, error } = await db
        .from('launchpads')
        .select('id, slug, status, site_host')
        .in('status', LISTED_STATUSES)
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw new DirectoryLoadError('launchpads select');
      const rows = (data ?? []) as {
        id?: unknown;
        slug?: unknown;
        status?: unknown;
        site_host?: unknown;
      }[];
      for (const row of rows) {
        if (typeof row.id !== 'string' || typeof row.slug !== 'string') continue;
        if (!SLUG_RE.test(row.slug)) continue;
        if (typeof row.status === 'string' && ACTIVE_STATUSES.includes(row.status)) {
          slugById.set(row.id, row.slug);
        } else if (row.status === SLEEPING_STATUS) {
          sleepingSlugs.add(row.slug);
        } else {
          continue;
        }
        const origin = siteOriginOf(row.site_host, row.slug, trust);
        if (origin === null) continue;
        const other = siteOrigins.get(origin);
        if (other !== undefined && other !== row.slug) ambiguous.add(origin);
        siteOrigins.set(origin, row.slug);
      }
      if (rows.length < PAGE_SIZE) break;
    }

    const { data, error } = await db
      .from('jobs')
      .select('launchpad_id, preview_url')
      .eq('status', 'preview_ready')
      .not('preview_url', 'is', null)
      .order('updated_at', { ascending: false })
      .limit(MAX_PREVIEWS);
    if (error) throw new DirectoryLoadError('jobs select');
    const previewOrigins = new Map<string, string>();
    for (const row of (data ?? []) as { launchpad_id?: unknown; preview_url?: unknown }[]) {
      const slug =
        typeof row.launchpad_id === 'string' ? slugById.get(row.launchpad_id) : undefined;
      const origin = slug ? trustedPreviewOrigin(row.preview_url, slug, trust) : null;
      if (slug && origin) previewOrigins.set(origin, slug);
    }

    const activeSlugs = new Set(slugById.values());
    // Slugs are unique; should a row ever say otherwise, the active status wins.
    for (const slug of activeSlugs) sleepingSlugs.delete(slug);
    for (const origin of ambiguous) siteOrigins.delete(origin);
    return { activeSlugs, sleepingSlugs, siteOrigins, previewOrigins };
  };
}
