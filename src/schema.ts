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
  // Runs with the owner's rights, so that the portal can add sites without being able to do anything else as owner.
  `create or replace function herald.add_site(p_site text, p_password text, p_rotate boolean) returns text language plpgsql security definer set search_path = pg_catalog
as $$
declare r text := 'herald_' || replace(p_site, '-', '_'); found boolean;
begin
  if p_site is null or p_site !~ '^[a-z0-9][a-z0-9-]{0,39}$' then raise exception 'Invalid site name'; end if;
  if p_password is null or p_password !~ '^[A-Za-z0-9-]{32,100}$' then raise exception 'Invalid password'; end if;
  found := exists (select 1 from pg_roles where rolname = r);
  if found and not p_rotate then raise exception 'Site % already exists', p_site; end if;
  -- Only logins this function made. Another one could have a matching name, such as the database owner's.
  if p_rotate and not exists (select 1 from herald.sites where site = p_site and db_role = r) then raise exception 'Site % does not exist', p_site; end if;
  execute format('%s role %I login password %L', case when found then 'alter' else 'create' end, r, p_password);
  insert into herald.sites (site, db_role) values (p_site, r) on conflict (site) do update set db_role = excluded.db_role;
  execute format('grant usage on schema herald to %I', r);
  execute format('grant select (site, settings), update (reported, seen_at) on herald.sites to %I', r);
  execute format('grant select, insert, delete on herald.submissions to %I', r);
  execute format('grant select, insert, update on herald.deliveries, herald.digests to %I', r);
  return r;
end $$`,
  `revoke all on function herald.add_site(text, text, boolean) from public`,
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

export const newPassword = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") + "-Aa1";
};

/** Creates a site and a database login that can only reach that site's rows. With rotate, gives an existing login a new password. */
export async function addSite(query: Query, site: string, opts: { rotate?: boolean } = {}): Promise<{ role: string; password: string }> {
  if (!SITE_NAME.test(site)) throw new Error("Site names use lower-case letters, digits and dashes, 40 at most");
  const password = newPassword();
  const [{ role }] = await query(`select herald.add_site($1, $2, $3) as role`, [site, password, !!opts.rotate]);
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
  `grant execute on function herald.add_site(text, text, boolean) to "${PORTAL_ROLE}"`,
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
