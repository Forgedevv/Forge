-- Site hosts of the client sites on Cloudflare Workers (SPEC-CLOUDFLARE section 4, decision D30).
--
-- Each launchpad gets one production Worker named lp-<slug> (no new column: the script name is
-- derived from the slug, which never changes). During devnet its site is served at
-- lp-<slug>.<CF_WORKERS_SUBDOMAIN>.workers.dev; later at <slug>.<CLIENTS_DOMAIN> (a Workers custom
-- domain, already a valid shape). The builder computes the host and records it when the site goes
-- live; nothing is read from a list that fills in later.
--
-- This replaces the CHECK of 0011 with the same rule plus one branch: under workers.dev, a site
-- host is exactly lp-<slug of the same row>.<one label>.workers.dev, where the label (the account
-- subdomain) is a lowercase DNS label that is not reserved (no xn-- punycode, no -- in third and
-- fourth position). Preview Workers (pv-<slug>-<random>) are never site hosts, nor is any other
-- name under workers.dev, nor workers.dev itself. The same rule is `isSiteHost(host, slug)` in
-- packages/shared/src/site-host.ts. The slug is compared as a string (never spliced into a
-- regular expression) and must have the Slug shape of packages/shared (3 to 32 characters,
-- lowercase letters, digits and single inner dashes): a host follows its own row's slug only, so
-- a corrupted row cannot point at the site of another launchpad, and a slug change is refused
-- while such a host is recorded.
--
-- Unchanged: lowercase DNS name without scheme, port, path or trailing dot; one label under
-- vercel.app (the rows recorded on Vercel stay valid until 0019 removes that branch); unique.
-- Every existing row keeps passing: the builder never recorded a workers.dev host before this.
--
-- Apply before deploying the apps/web and builder versions that record or trust workers.dev hosts.

alter table public.launchpads drop constraint launchpads_site_host_check;

alter table public.launchpads add constraint launchpads_site_host_check check (
  site_host is null or (
    octet_length(site_host) between 4 and 253
    and site_host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
    and site_host not in ('vercel.app', 'workers.dev')
    and (
      site_host !~ '\.vercel\.app$'
      or site_host ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$'
    )
    and (
      site_host !~ '\.workers\.dev$'
      or (
        slug ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'
        and strpos(slug, '--') = 0
        and left(site_host, length(slug) + 4) = 'lp-' || slug || '.'
        and substr(site_host, length(slug) + 5) ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$'
        and substr(site_host, length(slug) + 5) !~ '^[a-z0-9]{2}--'
      )
    )
  )
);
