// Database for tests: a real server when TEST_DATABASE_URL is set (needed for the concurrency tests), else embedded.
import { addPortal, addSite, migrate, postgresStore } from "../dist/postgres.js";

export const REAL = process.env.TEST_DATABASE_URL;

export async function database() {
  let query, asSite, close;
  if (REAL) {
    const { default: pg } = await import("pg");
    const pools = [];
    const connect = (url) => { const pool = new pg.Pool({ connectionString: url, max: 20 }); pools.push(pool); return (t, p) => pool.query(t, p).then((r) => r.rows); };
    query = connect(REAL);
    asSite = async ({ role, password }) => { const u = new URL(REAL); u.username = role; u.password = password; return connect(u.toString()); };
    close = async () => { for (const p of pools) await p.end(); };
    await query("drop schema if exists herald cascade");
    for (const r of await query("select rolname from pg_roles where rolname like 'herald\\_%' or rolname = 'herald-portal'")) await query(`drop role "${r.rolname}"`);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    // One connection plays every role, so switch and always switch back.
    let queue = Promise.resolve();
    const run = (role, t, p) => (queue = queue.catch(() => {}).then(async () => {
      if (role) await db.exec(`set session authorization "${role}"`);
      try { return (await db.query(t, p)).rows; } finally { if (role) await db.exec("set session authorization postgres"); }
    }));
    query = (t, p) => run(null, t, p);
    asSite = async ({ role }) => (t, p) => run(role, t, p);
    close = () => db.close();
  }
  await migrate(query);
  return { query, asSite, close, store: postgresStore({ query }), addSite: (s, o) => addSite(query, s, o), addPortal: (o) => addPortal(query, o) };
}

export function channel(name, behave = async () => {}, extra = {}) {
  const sent = [];
  return { name, sent, behave, ...extra, async send(e, ctx) { sent.push({ e, id: ctx?.id }); await this.behave(e, ctx); } };
}

export const never = () => new Promise(() => {});
export const fast = { timeoutMs: 40, retryDelayMs: 1 };
export const form = { name: "Ada", email: "ada@example.com", message: "Hello" };

let ip = 0;
export const post = (body, headers = {}) => new Request("http://localhost/api/contact", {
  method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `test-${ip++}`, ...headers }, body: JSON.stringify(body),
});
export const cronRequest = (secret = "test-secret") => new Request("http://localhost/api/cron", { headers: { authorization: `Bearer ${secret}` } });
export const read = async (res) => ({ status: res.status, ...(await res.json()) });

console.error = () => {}; // failures are provoked on purpose
