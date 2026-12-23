import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { ChannelError, createContactHandler } from "../dist/index.js";
import { channel, database, fast, form, never, post, read } from "./helpers.mjs";

let db;
before(async () => { db = await database(); });
beforeEach(async () => { await db.query("truncate herald.submissions, herald.deliveries, herald.digests"); });
after(() => db.close());

const handler = (o) => createContactHandler({ store: db.store, site: "one", send: fast, storeTimeoutMs: 1000, ...o });
const submissions = () => db.query("select * from herald.submissions");
const deliveries = () => db.query("select * from herald.deliveries order by channel");
const down = () => Promise.reject(new ChannelError("down 503", 503));
const brokenStore = { save: () => Promise.reject(new Error("database down")) };

test("saves everything the form sent and notifies every channel", async () => {
  const a = channel("email"), b = channel("whatsapp-cloud");
  const POST = handler({ channels: [a, b], extraFields: { phone: "Phone", goals: "Goals", budget: "Budget" } });
  const r = await read(await POST(post({ ...form, phone: "000", goals: ["Web", "App"], budget: "10k", unlisted: "kept", page: "/contact", _elapsed: "9000" })));
  assert.deepEqual(r, { status: 200, ok: true });
  assert.deepEqual(a.sent[0].e.fields, { From: "Ada <ada@example.com>", Phone: "000", Goals: "Web, App", Budget: "10k", Page: "/contact" });
  assert.equal(a.sent[0].e.replyTo, "ada@example.com");
  const [s] = await submissions();
  assert.deepEqual(s.data.goals, ["Web", "App"]);
  assert.equal(s.data.unlisted, "kept");
  assert.equal(s.data._elapsed, undefined);
  assert.deepEqual((await deliveries()).map((d) => [d.channel, d.status, d.attempts]), [["email", "delivered", 1], ["whatsapp-cloud", "delivered", 1]]);
});

test("one channel down: success, and only that channel is left to retry", async () => {
  const bad = channel("whatsapp-cloud", down);
  assert.equal((await read(await handler({ channels: [channel("email"), bad] })(post(form)))).ok, true);
  assert.equal(bad.sent.length, 2, "one immediate retry");
  const [email, wa] = await deliveries();
  assert.equal(email.status, "delivered");
  assert.equal(wa.status, "pending");
  assert.equal(wa.last_error, "down 503");
  assert.ok(wa.next_attempt_at > new Date());
});

test("all channels down: still success, because it is saved", async () => {
  const r = await read(await handler({ channels: [channel("email", down), channel("telegram", down)] })(post(form)));
  assert.equal(r.ok, true);
  assert.equal((await submissions()).length, 1);
  assert.ok((await deliveries()).every((d) => d.status === "pending"));
});

test("storage down: the channel gets it, marked as unsaved", async () => {
  const c = channel("email");
  const r = await read(await handler({ store: brokenStore, channels: [c] })(post(form)));
  assert.equal(r.ok, true);
  assert.match(c.sent[0].e.fields.Warning, /could not be saved/);
});

test("storage hangs: gives up and sends directly", async () => {
  const c = channel("email");
  assert.equal((await read(await handler({ store: { save: never }, storeTimeoutMs: 20, channels: [c] })(post(form)))).ok, true);
  assert.equal(c.sent.length, 1);
});

test("storage and every channel down: the visitor is told", async () => {
  assert.deepEqual(await read(await handler({ store: brokenStore, channels: [channel("email", down)] })(post(form))), { status: 502, ok: false, error: "delivery_failed" });
});

test("storage down with after(): waits for the channels before answering", async () => {
  let deferred = 0;
  const r = await read(await handler({ store: brokenStore, after: () => { deferred++; }, channels: [channel("email", down)] })(post(form)));
  assert.equal(r.status, 502);
  assert.equal(deferred, 0);
});

test("after(): answers once saved, notifies later, and a crash in between leaves it to the scheduled run", async () => {
  let task;
  const c = channel("email");
  assert.equal((await read(await handler({ after: (t) => { task = t; }, channels: [c] })(post(form)))).ok, true);
  assert.equal(c.sent.length, 0);
  assert.equal((await deliveries())[0].status, "pending");
  await task();
  assert.equal((await deliveries())[0].status, "delivered");
});

test("missing site name: not saved, but still delivered with a warning", async () => {
  const c = channel("email");
  assert.equal((await read(await handler({ site: "Not Valid", channels: [c] })(post(form)))).ok, true);
  assert.ok(c.sent[0].e.fields.Warning);
});

test("timeout: gives up, and email (which drops repeats) is retried with the same id", async () => {
  const c = channel("email", never, { idempotent: true });
  assert.equal((await read(await handler({ channels: [c] })(post(form)))).ok, true);
  assert.equal(c.sent.length, 2);
  assert.equal(c.sent[0].id, c.sent[1].id);
  assert.match((await deliveries())[0].last_error, /timed out/);
});

test("timeout on a channel that can't drop repeats: never sent twice when another channel delivered", async () => {
  const wa = channel("whatsapp-cloud", never);
  await handler({ channels: [channel("email"), wa] })(post(form));
  assert.equal(wa.sent.length, 1);
  assert.equal((await deliveries())[1].status, "unconfirmed");
});

test("visitor's clock an hour ahead or behind (Herald 0.1 form): not spam", async () => {
  const c = channel("email"), POST = handler({ channels: [c] });
  await POST(post({ ...form, _t: String(Date.now() + 3600_000) }));
  await POST(post({ ...form, _t: String(Date.now() - 3600_000) }));
  assert.equal(c.sent.length, 2);
  assert.ok((await submissions()).every((s) => s.spam === null));
});

test("autofilled hidden field: saved, flagged, and emailed but not sent to WhatsApp", async () => {
  for (const field of ["company", "_hp"]) {
    const email = channel("email"), wa = channel("whatsapp-cloud");
    assert.equal((await read(await handler({ channels: [email, wa] })(post({ ...form, [field]: "Acme" })))).ok, true);
    assert.match(email.sent[0].e.title, /^Possible spam · /);
    assert.equal(wa.sent.length, 0);
  }
  const rows = await submissions();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((s) => s.spam));
});

test("filled in too fast: flagged, not dropped", async () => {
  const c = channel("email");
  await handler({ channels: [c] })(post({ ...form, _elapsed: "300" }));
  assert.match(c.sent[0].e.fields["Possible spam"], /seconds/);
});

test("company can be a real field", async () => {
  const c = channel("email");
  await handler({ channels: [c], extraFields: { company: "Company" } })(post({ ...form, company: "Acme" }));
  assert.equal(c.sent[0].e.fields.Company, "Acme");
  assert.doesNotMatch(c.sent[0].e.title, /spam/);
});

test("pressing Send twice creates one enquiry; editing it creates another", async () => {
  const c = channel("email"), POST = handler({ channels: [c] }), _id = "0123456789abcdef0123";
  await POST(post({ ...form, _id, _elapsed: "5000" }));
  assert.equal((await read(await POST(post({ ...form, _id, _elapsed: "9000" })))).ok, true);
  assert.equal(c.sent.length, 1);
  await POST(post({ ...form, message: "Changed", _id }));
  assert.equal((await submissions()).length, 2);
});

test("characters Postgres can't store don't lose the enquiry", async () => {
  await handler({ channels: [] })(post({ ...form, message: "a\u0000b \ud83d" }));
  assert.equal((await submissions())[0].message, "ab \ufffd");
});

test("a plain HTML form keeps every selected goal", async () => {
  const f = new FormData();
  for (const [k, v] of [...Object.entries(form), ["goals", "Web"], ["goals", "App"]]) f.append(k, v);
  const c = channel("email");
  await handler({ channels: [c], extraFields: { goals: "Goals" } })(new Request("http://localhost", { method: "POST", body: f }));
  assert.equal(c.sent[0].e.fields.Goals, "Web, App");
});

test("without a store, like 0.1.0", async () => {
  const run = async (channels, body = form, o = {}) => read(await createContactHandler({ channels, send: fast, ...o })(post(body)));
  assert.deepEqual(await run([channel("x")]), { status: 200, ok: true });
  assert.deepEqual(await run([channel("x", down)]), { status: 502, ok: false, error: "delivery_failed" });
  assert.deepEqual(await run([]), { status: 503, ok: false, error: "not_configured" });
  assert.deepEqual(await run([channel("x")], { ...form, email: "nope" }), { status: 400, ok: false, error: "invalid" });
  assert.equal((await run([channel("x")], null)).status, 400);
  const spam = channel("telegram");
  assert.equal((await run([spam], { ...form, company: "Acme" })).ok, true);
  assert.match(spam.sent[0].e.title, /^Possible spam/);
});

test("rate limit", async () => {
  const POST = createContactHandler({ channels: [channel("x")], rateLimit: { max: 1, windowMs: 60_000 } });
  const h = { "x-forwarded-for": "limited" };
  assert.equal((await POST(post(form, h))).status, 200);
  assert.equal((await POST(post(form, h))).status, 429);
});
