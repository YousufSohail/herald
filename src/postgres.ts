// Postgres storage. Uses Neon's HTTP driver by default, or any driver you pass as `query`.
import type { Query } from "./schema.js";
import type { Store, SummaryItem } from "./store.js";

export { migrate, addSite, addPortal, portalStatements, schemaStatements, type Query } from "./schema.js";

export type PostgresOptions = {
  /** Defaults to HERALD_DATABASE_URL, then DATABASE_URL. Needs @neondatabase/serverless and a Neon database. */
  connectionString?: string;
  /** Use another driver, e.g. pg: (text, params) => pool.query(text, params).then((r) => r.rows) */
  query?: Query;
};

/** Connects on first use, so a missing variable fails that request (and falls back to direct sending), not the build. */
export function neonQuery(connectionString?: string): Query {
  let ready: Promise<Query> | undefined;
  const connect = async (): Promise<Query> => {
    const url = connectionString || process.env.HERALD_DATABASE_URL || process.env.DATABASE_URL;
    if (!url) throw new Error("HERALD_DATABASE_URL is not set");
    const { neon } = await import("@neondatabase/serverless");
    // Next.js caches fetch in some setups. A database call must never be answered from a cache.
    const sql = neon(url, { fetchOptions: { cache: "no-store" } });
    return (text, params) => sql.query(text, params) as Promise<Record<string, any>[]>;
  };
  return async (text, params) => {
    ready ??= connect().catch((err) => { ready = undefined; throw err; });
    return (await ready)(text, params);
  };
}

// Longer than one full round of sending (two 10 second attempts), so nobody else picks up a send in progress.
const LEASE = "interval '2 minutes'";

const item = (r: Record<string, any>): SummaryItem => ({ name: r.name, email: r.email, createdAt: new Date(r.created_at) });

// Every operation is a single statement, so each one either happens completely or not at all without a transaction.
export function postgresStore(opts: PostgresOptions = {}): Store {
  const query = opts.query ?? neonQuery(opts.connectionString);
  return {
    async save(s, channels) {
      const rows = await query(
        `with s as (
           insert into herald.submissions (id, site, name, email, message, data, event, spam)
           values ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
           on conflict (id) do nothing returning id, site
         ), d as (
           insert into herald.deliveries (submission_id, site, channel, attempts, leased_until)
           select s.id, s.site, c, 1, now() + ${LEASE} from s, unnest($9::text[]) c
         )
         select id from s`,
        [s.id, s.site, s.name, s.email, s.message, JSON.stringify(s.data), JSON.stringify(s.event), s.spam, channels]);
      return { created: rows.length > 0 };
    },

    async record(site, submissionId, updates) {
      await query(
        `update herald.deliveries d
         set status = u.status, last_error = u.error, leased_until = null,
             delivered_at = case when u.status = 'delivered' then now() end,
             next_attempt_at = now() + coalesce(u."retryInMs", 0) * interval '1 millisecond'
         from jsonb_to_recordset($3::jsonb) as u(channel text, status text, error text, "retryInMs" float8)
         where d.site = $1 and d.submission_id = $2::uuid and d.channel = u.channel and d.status <> 'delivered'`,
        [site, submissionId, JSON.stringify(updates)]);
    },

    async enqueueMissing(site, channels, spamChannels) {
      await query(
        `insert into herald.deliveries (submission_id, site, channel)
         select s.id, s.site, c from herald.submissions s, unnest($2::text[]) c
         where s.site = $1 and s.created_at > now() - interval '7 days'
           and (s.spam is null or c = any($3::text[]))
           and not exists (select 1 from herald.deliveries d where d.submission_id = s.id)
         on conflict do nothing`,
        [site, channels, spamChannels]);
    },

    async claim(site, channels, { limit, maxAttempts }) {
      const rows = await query(
        `with due as (
           select submission_id, channel from herald.deliveries
           where site = $1 and channel = any($2::text[]) and status = 'pending' and attempts < $4::int
             and next_attempt_at <= now() and (leased_until is null or leased_until <= now())
           order by next_attempt_at limit $3::int for update skip locked
         )
         update herald.deliveries d set attempts = d.attempts + 1, leased_until = now() + ${LEASE}
         from due, herald.submissions s
         where d.submission_id = due.submission_id and d.channel = due.channel and s.id = d.submission_id
         returning d.submission_id, d.channel, d.attempts, d.round, s.event,
           exists (select 1 from herald.deliveries o where o.submission_id = d.submission_id and o.status = 'delivered') as delivered_elsewhere`,
        [site, channels, limit, maxAttempts]);
      return rows.map((r) => ({ submissionId: r.submission_id, channel: r.channel, attempts: Number(r.attempts), round: Number(r.round), event: r.event, deliveredElsewhere: r.delivered_elsewhere }));
    },

    async skip(site, channels) {
      await query(`update herald.deliveries set status = 'skipped', leased_until = null
        where site = $1 and channel = any($2::text[]) and status = 'pending' and (leased_until is null or leased_until <= now())`, [site, channels]);
    },

    async summary(site, since) {
      const undelivered = `from herald.submissions s where s.site = $1 and s.spam is null and s.handled_at is null and s.created_at > now() - interval '30 days'
        and s.created_at < now() - ${LEASE}
        and not exists (select 1 from herald.deliveries d where d.submission_id = s.id and d.status = 'delivered')`;
      const [counts, recent, spamItems, missing, missingItems, channels] = await Promise.all([
        query(`select count(*) filter (where spam is null) as received, count(*) filter (where spam is not null) as spam
               from herald.submissions where site = $1 and created_at > $2::timestamptz`, [site, since.toISOString()]),
        query(`select name, email, created_at from herald.submissions
               where site = $1 and spam is null and created_at > $2::timestamptz order by created_at desc limit 20`, [site, since.toISOString()]),
        query(`select name, email, created_at from herald.submissions
               where site = $1 and spam is not null and created_at > $2::timestamptz order by created_at desc limit 20`, [site, since.toISOString()]),
        query(`select count(*) as n ${undelivered}`, [site]),
        query(`select s.name, s.email, s.created_at ${undelivered} order by s.created_at desc limit 20`, [site]),
        query(`select d.channel, count(*) filter (where d.status = 'pending') as pending, count(*) filter (where d.status = 'failed') as failed,
                 count(*) filter (where d.status = 'unconfirmed') as unconfirmed,
                 (array_agg(d.last_error order by s.created_at desc) filter (where d.last_error is not null))[1] as last_error
               from herald.deliveries d join herald.submissions s on s.id = d.submission_id
               where d.site = $1 and d.status not in ('delivered', 'skipped') and s.created_at > now() - interval '30 days'
                 and (d.leased_until is null or d.leased_until <= now())
               group by d.channel order by d.channel`, [site]),
      ]);
      return {
        received: Number(counts[0].received), spam: Number(counts[0].spam), recent: recent.map(item), spamItems: spamItems.map(item),
        undelivered: Number(missing[0].n), undeliveredItems: missingItems.map(item),
        channels: channels.map((c) => ({ channel: c.channel, pending: Number(c.pending), failed: Number(c.failed), unconfirmed: Number(c.unconfirmed), lastError: c.last_error })),
      };
    },

    async hasProblems(site) {
      const [row] = await query(
        `select exists (
           select 1 from herald.submissions s where s.site = $1 and s.spam is null and s.handled_at is null
             and s.created_at between now() - interval '30 days' and now() - interval '30 minutes'
             and not exists (select 1 from herald.deliveries d where d.submission_id = s.id and d.status = 'delivered')
         ) or exists (
           select 1 from herald.submissions s join herald.deliveries d on d.submission_id = s.id
           where s.site = $1 and s.spam is null and s.handled_at is null and s.created_at > now() - interval '3 days'
             and (d.status in ('failed', 'unconfirmed') or (d.status = 'pending' and d.attempts >= 3 and d.last_error is not null))
         ) as problems`, [site]);
      return row.problems;
    },

    async claimDigest(site, day) {
      const rows = await query(
        `insert into herald.digests as g (site, day, since, leased_until)
         values ($1, $2::date, coalesce((select max(until) from herald.digests where site = $1 and sent_at is not null), now() - interval '1 day'), now() + ${LEASE})
         on conflict (site, day) do update set leased_until = excluded.leased_until, until = now()
           where g.sent_at is null and (g.leased_until is null or g.leased_until <= now())
         returning since`, [site, day]);
      return rows.length ? { since: new Date(rows[0].since) } : null;
    },

    async finishDigest(site, day, sent) {
      await query(`update herald.digests set leased_until = null, sent_at = case when $3::boolean then now() end where site = $1 and day = $2::date`, [site, day, sent]);
    },

    async prune(site, days) {
      const rows = await query(
        `delete from herald.submissions s where s.site = $1 and s.created_at < now() - $2::int * interval '1 day'
           and (s.spam is not null or exists (select 1 from herald.deliveries d where d.submission_id = s.id and d.status = 'delivered'))
         returning s.id`, [site, days]);
      return rows.length;
    },

    async settings(site) {
      const [row] = await query(`select settings from herald.sites where site = $1`, [site]);
      return row?.settings ?? null;
    },

    async report(site, info) {
      await query(`update herald.sites set reported = $2::jsonb, seen_at = now() where site = $1`, [site, JSON.stringify(info)]);
    },
  };
}
