// Tables live in their own "herald" schema. One database can serve several sites: each site connects with its
// own login, and row level security limits that login to the site's own rows. The owner sees everything.
import { SITE_NAME } from "./site.js";

/** Runs one SQL statement and returns its rows. With pg: (text, params) => pool.query(text, params).then((r) => r.rows) */
export type Query = (text: string, params?: unknown[]) => Promise<Record<string, any>[]>;

/** Safe to run again. */
export const schemaStatements: string[] = [
  `create schema if not exists herald`,
  // settings is written by the Herald portal, reported by the site's scheduled job.
  `create table if not exists herald.sites (
  site text primary key check (site ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  db_role text unique,
  settings jsonb not null default '{}',
  reported jsonb,
  seen_at timestamptz,
  created_at timestamptz not null default now()
)`,
  `create table if not exists herald.submissions (
  id uuid primary key,
  site text not null,
  created_at timestamptz not null default now(),
  name text not null,
  email text not null,
  message text not null,
  data jsonb not null,
  event jsonb not null,
  spam text,
  handled_at timestamptz
)`,
  `create index if not exists submissions_site_created on herald.submissions (site, created_at desc)`,
  `create table if not exists herald.deliveries (
  submission_id uuid not null references herald.submissions (id) on delete cascade,
  site text not null,
  channel text not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed', 'unconfirmed', 'skipped')),
  attempts int not null default 0,
  round int not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  leased_until timestamptz,
  delivered_at timestamptz,
  primary key (submission_id, channel)
)`,
  `create index if not exists deliveries_due on herald.deliveries (site, next_attempt_at) where status = 'pending'`,
  `create table if not exists herald.digests (
  site text not null,
  day date not null,
  since timestamptz not null,
  until timestamptz not null default now(),
  sent_at timestamptz,
  leased_until timestamptz,
  primary key (site, day)
)`,
  // Portal sign-in attempts: for the rate limit, and so that a one-time code works once.
  `create table if not exists herald.portal_attempts (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  ip text not null,
  ok boolean not null default false,
  code_step bigint unique
)`,
  `alter table herald.portal_attempts enable row level security`,
  `create or replace function herald.current_site() returns text language sql stable security definer set search_path = pg_catalog
as $$ select site from herald.sites where db_role = session_user $$`,
  `alter table herald.sites enable row level security`,
  `drop policy if exists own_site_read on herald.sites`,
  `create policy own_site_read on herald.sites for select using (site = (select herald.current_site()))`,
  `drop policy if exists own_site_report on herald.sites`,
  `create policy own_site_report on herald.sites for update using (site = (select herald.current_site())) with check (site = (select herald.current_site()))`,
  ...["submissions", "deliveries", "digests"].flatMap((t) => [
    `alter table herald.${t} enable row level security`,
    `drop policy if exists own_site_read on herald.${t}`,
    `create policy own_site_read on herald.${t} for select using (site = (select herald.current_site()))`,
    `drop policy if exists own_site_insert on herald.${t}`,
    `create policy own_site_insert on herald.${t} for insert with check (site = (select herald.current_site()))`,
  ]),
  ...["deliveries", "digests"].flatMap((t) => [
    `drop policy if exists own_site_update on herald.${t}`,
    `create policy own_site_update on herald.${t} for update using (site = (select herald.current_site())) with check (site = (select herald.current_site()))`,
  ]),
  // A site's login can clean up old enquiries, but can never delete recent ones.
  `drop policy if exists own_site_delete_old on herald.submissions`,
  `create policy own_site_delete_old on herald.submissions for delete using (site = (select herald.current_site()) and created_at < now() - interval '29 days')`,
];

export async function migrate(query: Query) {
  for (const statement of schemaStatements) await query(statement);
}

const newPassword = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") + "-Aa1";
};

/** Creates a site and a database login that can only reach that site's rows. With rotate, gives an existing login a new password. */
export async function addSite(query: Query, site: string, opts: { rotate?: boolean } = {}): Promise<{ role: string; password: string }> {
  // The name goes into SQL that can't take parameters, so this check is also what keeps it safe.
  if (!SITE_NAME.test(site)) throw new Error("Site names use lower-case letters, digits and dashes, 40 at most");
  const role = `herald_${site.replace(/-/g, "_")}`, password = newPassword();
  const [existing] = await query(`select 1 from pg_roles where rolname = $1`, [role]);
  if (existing && !opts.rotate) throw new Error(`Login ${role} already exists. Use --rotate to give it a new password.`);
  const [taken] = await query(`select site from herald.sites where db_role = $1 and site <> $2`, [role, site]);
  if (taken) throw new Error(`Login ${role} belongs to the site ${taken.site}. Choose another name.`);
  await query(`${existing ? "alter" : "create"} role "${role}" login password '${password}'`);
  await query(`insert into herald.sites (site, db_role) values ($1, $2) on conflict (site) do update set db_role = excluded.db_role`, [site, role]);
  for (const grant of [
    `grant usage on schema herald to "${role}"`,
    `grant select (site, settings), update (reported, seen_at) on herald.sites to "${role}"`,
    `grant select, insert, delete on herald.submissions to "${role}"`,
    `grant select, insert, update on herald.deliveries, herald.digests to "${role}"`,
  ]) await query(grant);
  return { role, password };
}

/** The dash keeps it apart from site logins, whose names never have one. */
export const PORTAL_ROLE = "herald-portal";

/** What the portal's login may do: read everything, change settings, flag enquiries and queue deliveries. */
export const portalStatements: string[] = [
  `grant usage on schema herald to "${PORTAL_ROLE}"`,
  `grant select (site, settings, reported, seen_at, created_at), update (settings) on herald.sites to "${PORTAL_ROLE}"`,
  `grant select, update (handled_at, spam) on herald.submissions to "${PORTAL_ROLE}"`,
  `grant select, insert, update on herald.deliveries to "${PORTAL_ROLE}"`,
  `grant select on herald.digests to "${PORTAL_ROLE}"`,
  `grant select, insert, update, delete on herald.portal_attempts to "${PORTAL_ROLE}"`,
  ...["sites", "submissions", "deliveries", "digests", "portal_attempts"].flatMap((t) => [
    `drop policy if exists portal on herald.${t}`,
    `create policy portal on herald.${t} to "${PORTAL_ROLE}" using (true) with check (true)`,
  ]),
];

export async function addPortal(query: Query, opts: { rotate?: boolean } = {}): Promise<{ role: string; password: string }> {
  const password = newPassword();
  const [existing] = await query(`select 1 from pg_roles where rolname = $1`, [PORTAL_ROLE]);
  if (existing && !opts.rotate) throw new Error("The portal login already exists. Use --rotate to give it a new password.");
  await query(`${existing ? "alter" : "create"} role "${PORTAL_ROLE}" login password '${password}'`);
  for (const statement of portalStatements) await query(statement);
  return { role: PORTAL_ROLE, password };
}
