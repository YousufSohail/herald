import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { ChannelError, createContactHandler, createCronHandler } from "../dist/index.js";
import { channel, cronRequest, database, fast, form, never, post, read, REAL } from "./helpers.mjs";

let db;
before(async () => { db = await database(); });
beforeEach(async () => { await db.query("truncate herald.submissions, herald.deliveries, herald.digests"); });
after(() => db.close());

const down = () => Promise.reject(new ChannelError("down 503", 503));
const submit = (channels, body = form, site = "one") => createContactHandler({ store: db.store, site, channels, send: fast })(post(body));
const cron = async (channels, o = {}) => read(await createCronHandler({ store: db.store, site: "one", channels, secret: "test-secret", send: fast, digest: false, ...o })(cronRequest()));
const makeDue = () => db.query("update herald.deliveries set next_attempt_at = now() - interval '1 second', leased_until = null");
const digestNow = { digest: { hourUtc: 0 } };

test("rejects callers without the secret, and refuses to run when none is set", async () => {
  const GET = createCronHandler({ store: db.store, site: "one", secret: "test-secret" });
  assert.equal((await GET(cronRequest("wrong"))).status, 401);
  assert.equal((await GET(new Request("http://localhost"))).status, 401);
  assert.equal((await createCronHandler({ store: db.store, site: "one" })(cronRequest("undefined"))).status, 503);
});

test("retries only what is undelivered, once", async () => {
  const email = channel("email"), wa = channel("whatsapp-cloud", down);
  await submit([email, wa]);
  assert.equal((await cron([email, wa])).retried, 0, "not due yet");
  await makeDue();
  wa.behave = async () => {};
  wa.sent.length = 0;
  assert.deepEqual(await cron([email, wa]), { status: 200, ok: true, retried: 1, delivered: 1, digest: "off", pruned: 0 });
  await makeDue();
  assert.equal((await cron([email, wa])).retried, 0);
  assert.equal(email.sent.length, 1);
  assert.equal(wa.sent.length, 1);
});

test("a send in progress is left alone; after a crash it is picked up with the same id and content", async () => {
  const c = channel("email");
  let task;
  await createContactHandler({ store: db.store, site: "one", channels: [c], after: (t) => { task = t; } })(post(form));
  assert.equal((await cron([c])).retried, 0, "leased by the request");
  await makeDue();
  assert.equal((await cron([c])).delivered, 1);
  await task();
  assert.deepEqual(c.sent[0], c.sent[1], "identical, so the service drops the repeat");
});

test("gives up after the last attempt, and the summary says so", async () => {
  const c = channel("telegram", down);
  await submit([c]);
  await db.query("update herald.deliveries set attempts = 13");
  await db.query("update herald.submissions set created_at = now() - interval '1 hour'");
  await makeDue();
  await cron([c]);
  assert.equal((await db.query("select status from herald.deliveries"))[0].status, "failed");
  const email = channel("email");
  await cron([email], digestNow);
  assert.match(email.sent[0].e.title, /1 undelivered, 1 new/);
  assert.match(email.sent[0].e.body, /NOT DELIVERED[^]*Ada <ada@example.com>[^]*telegram: 1 failed \(down 503\)/);
});

test("a timeout on a retry isn't repeated when another channel delivered", async () => {
  const wa = channel("whatsapp-cloud", down);
  await submit([channel("email"), wa]);
  await makeDue();
  wa.behave = never;
  await cron([wa]);
  assert.equal((await db.query("select status from herald.deliveries where channel = 'whatsapp-cloud'"))[0].status, "unconfirmed");
});

test("enquiries saved before any channel existed go out once one does, spam by email only", async () => {
  await submit([]);
  await submit([], { ...form, name: "Bot", _hp: "x" });
  const email = channel("email"), wa = channel("whatsapp-cloud");
  await cron([email, wa]);
  assert.equal(email.sent.length, 2);
  assert.equal(wa.sent.length, 1);
});

test("a removed channel is left waiting, not marked as failed", async () => {
  await submit([channel("telegram", down)]);
  await makeDue();
  assert.equal((await cron([channel("email")])).retried, 0);
  assert.equal((await db.query("select status from herald.deliveries"))[0].status, "pending");
});

test("daily summary: once a day, also when nothing happened", async () => {
  const c = channel("email");
  assert.equal((await cron([c], digestNow)).digest, "sent");
  assert.equal((await cron([c], digestNow)).digest, "not_due");
  assert.equal(c.sent.length, 1);
  assert.match(c.sent[0].e.body, /No new enquiries\. Herald is running/);
});

test("daily summary: uses another channel when email is broken, and is retried when all are", async () => {
  const email = channel("email", down), other = channel("telegram", down);
  const r = await cron([email, other], digestNow);
  assert.equal(r.digest, "failed");
  assert.equal(r.status, 500);
  other.behave = async () => {};
  assert.equal((await cron([email, other], digestNow)).digest, "sent");
});

test("database down: reports failure and warns once a day through email only", async () => {
  const email = channel("email", undefined, { idempotent: true }), wa = channel("whatsapp-cloud");
  const store = { enqueueMissing: () => Promise.reject(new Error("no database")) };
  const r = await cron([email, wa], { store });
  assert.equal(r.status, 500);
  await cron([email, wa], { store });
  assert.deepEqual(email.sent[0], email.sent[1], "identical, so the service drops the repeat");
  assert.equal(wa.sent.length, 0);
});

test("clean-up keeps recent and undelivered enquiries", async () => {
  const c = channel("email");
  await submit([c], { ...form, name: "Delivered" });
  await submit([c], { ...form, name: "Spam", _hp: "x" });
  await submit([channel("telegram", down)], { ...form, name: "Undelivered" });
  await db.query("update herald.submissions set created_at = now() - interval '100 days'");
  await submit([c], { ...form, name: "Recent" });
  assert.equal((await cron([], { retentionDays: 90 })).pruned, 2);
  assert.deepEqual((await db.query("select name from herald.submissions order by name")).map((r) => r.name), ["Recent", "Undelivered"]);
  assert.throws(() => createCronHandler({ store: db.store, retentionDays: 7 }));
});

test("a site's login works, and can't see, change or fake another site's rows", async () => {
  await submit([channel("email", down)], { ...form, name: "Other" }, "two");
  const { postgresStore } = await import("../dist/postgres.js");
  const query = await db.asSite(await db.addSite("one"));
  const store = postgresStore({ query }), c = channel("email", down);
  await createContactHandler({ store, site: "one", channels: [c], send: fast })(post(form));
  await makeDue();
  c.behave = async () => {};
  const r = await cron([c], { store, retentionDays: 30, ...digestNow });
  assert.deepEqual([r.retried, r.delivered, r.digest], [1, 1, "sent"]);
  assert.deepEqual((await query("select name from herald.submissions")).map((x) => x.name), ["Ada"]);
  assert.equal((await query("update herald.deliveries set status = 'failed' where site = 'two' returning 1")).length, 0);
  assert.equal((await query("delete from herald.submissions returning 1")).length, 0, "recent rows can't be deleted");
  await assert.rejects(store.save({ id: crypto.randomUUID(), site: "two", ...form, data: {}, event: { title: "" }, spam: null }, []));
  await assert.rejects(query("select * from herald.sites"));
  await assert.rejects(db.addSite("one"), /already exists/);
  await db.addSite("one", { rotate: true });
  await assert.rejects(db.addSite('x"; drop'), /lower-case/);
});

test("overlapping scheduled runs send each notification once", { skip: !REAL && "needs TEST_DATABASE_URL" }, async () => {
  const broken = channel("telegram", down);
  await Promise.all(Array.from({ length: 30 }, (_, i) => submit([broken], { ...form, name: `N${i}` })));
  await makeDue();
  const c = channel("telegram", () => new Promise((r) => setTimeout(r, 5)));
  const runs = await Promise.all(Array.from({ length: 6 }, () => cron([c], digestNow)));
  const alerts = c.sent.filter((s) => s.id.startsWith("digest"));
  assert.equal(alerts.length, 1);
  assert.equal(c.sent.length - 1, 30);
  assert.equal(new Set(c.sent.map((s) => s.id)).size, 31);
  assert.equal(runs.reduce((n, r) => n + r.delivered, 0), 30);
});
