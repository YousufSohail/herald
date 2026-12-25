import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { ChannelError, createContactHandler, createCronHandler } from "../dist/index.js";
import { postgresStore } from "../dist/postgres.js";
import { VERSION } from "../dist/version.js";
import { readFileSync } from "node:fs";
import { channel, cronRequest, database, fast, form, post, read } from "./helpers.mjs";

let db, site, portal;
before(async () => {
  db = await database();
  site = await db.asSite(await db.addSite("one"));
  await db.addSite("two");
  portal = await db.asSite(await db.addPortal());
});
beforeEach(async () => { await db.query("truncate herald.submissions, herald.deliveries, herald.digests"); });
after(() => db.close());

const settings = (s) => portal("update herald.sites set settings = $1::jsonb where site = 'one'", [JSON.stringify(s)]);
// A new store each time, because settings are cached per store.
const submit = async (channels, body = form, store = postgresStore({ query: site })) => read(await createContactHandler({ store, site: "one", channels, send: fast })(post(body)));
const cron = async (channels, o = {}) => read(await createCronHandler({ store: postgresStore({ query: site }), site: "one", channels, secret: "test-secret", send: fast, digest: false, ...o })(cronRequest()));
const withRecipient = (c) => Object.assign(c, { withRecipient: (to) => ({ ...c, send: (e, ctx) => c.send({ ...e, to }, ctx) }) });

test("switched-off channels are skipped and recipients can be changed", async () => {
  await settings({ channels: { telegram: { enabled: false }, email: { to: "new@example.com" } } });
  const email = withRecipient(channel("email")), tg = channel("telegram");
  await submit([email, tg]);
  assert.equal(email.sent[0].e.to, "new@example.com");
  assert.equal(tg.sent.length, 0);
});

test("switching a channel off ends its waiting deliveries, without hiding an undelivered enquiry", async () => {
  await settings({});
  const down = () => Promise.reject(new ChannelError("x", 503)), email = channel("email", down), tg = channel("telegram", down);
  await submit([email, tg]);
  await settings({ channels: { telegram: { enabled: false } } });
  await db.query("update herald.submissions set created_at = now() - interval '1 hour'");
  email.behave = async () => {};
  await cron([email, tg], { digest: { hourUtc: 0 } });
  assert.deepEqual((await db.query("select status from herald.deliveries order by channel")).map((r) => r.status), ["pending", "skipped"]);
  assert.match(email.sent.at(-1).e.title, /1 undelivered/);
  assert.doesNotMatch(email.sent.at(-1).e.body, /telegram/);
});

test("switching everything off is ignored", async () => {
  await settings({ channels: { email: { enabled: false } } });
  const email = channel("email");
  await submit([email]);
  assert.equal(email.sent.length, 1);
});

test("spam only in the summary, but sent directly when it can't be saved", async () => {
  await settings({ spam: "digest" });
  const email = channel("email"), bot = { ...form, name: "Bot", _hp: "x" };
  assert.equal((await submit([email], bot)).ok, true);
  assert.equal((await cron([email])).retried, 0);
  assert.equal(email.sent.length, 0);
  await cron([email], { digest: { hourUtc: 0 } });
  assert.match(email.sent[0].e.body, /Suspected spam[^]*Bot <ada@example.com>/);
  const store = { ...postgresStore({ query: site }), save: () => Promise.reject(new Error("down")) };
  assert.equal((await submit([email], bot, store)).ok, true);
  assert.equal(email.sent.length, 2);
});

test("unreadable settings fall back to the env vars", async () => {
  const email = channel("email");
  const store = { ...postgresStore({ query: site }), settings: () => Promise.reject(new Error("down")) };
  assert.equal((await submit([email], form, store)).ok, true);
  assert.equal(email.sent.length, 1);
});

test("'send again' from the portal uses a new id, and the job reports in", async () => {
  await settings({});
  const email = channel("email");
  await submit([email]);
  await portal("update herald.deliveries set status = 'pending', attempts = 0, round = round + 1, next_attempt_at = now(), leased_until = null");
  assert.equal((await cron([email])).delivered, 1);
  assert.equal(email.sent[1].id, `${email.sent[0].id}-again-1`);
  const [s] = await portal("select reported, seen_at from herald.sites where site = 'one'");
  assert.deepEqual(s.reported, { channels: [{ name: "email", canChangeRecipient: false }], version: VERSION });
  assert.ok(Date.now() - new Date(s.seen_at) < 60_000);
});

test("logins are limited: sites can't edit settings, the portal can't edit enquiries", async () => {
  await submit([channel("email", () => Promise.reject(new ChannelError("x", 400)))]);
  await assert.rejects(site("update herald.sites set settings = '{}'"));
  await assert.rejects(site("select * from herald.portal_attempts"));
  assert.equal((await site("update herald.sites set seen_at = now() where site = 'two' returning site")).length, 0);
  assert.deepEqual((await site("select site from herald.sites")).map((r) => r.site), ["one"]);
  await assert.rejects(portal("update herald.submissions set message = ''"));
  await assert.rejects(portal("delete from herald.submissions"));
  await assert.rejects(portal("select db_role from herald.sites"));
  assert.equal((await portal("select 1 from herald.submissions")).length, 1);
});

test("the portal can add a site, which then works, but a site can't", async () => {
  const add = (q, name, rotate = false) => q("select herald.add_site($1, $2, $3) as role", [name, "x".repeat(40), rotate]);
  const [{ role }] = await add(portal, "three");
  const three = postgresStore({ query: await db.asSite({ role, password: "x".repeat(40) }) });
  assert.deepEqual(await three.settings("three"), {});
  await assert.rejects(add(portal, "three"), /already exists/);
  await assert.rejects(add(portal, "four", true), /does not exist/);
  await db.query('create role "herald_owner" login');
  await assert.rejects(add(portal, "owner"), /already exists/);
  await assert.rejects(add(portal, "owner", true), /does not exist/, "can't take over a login that isn't a site's");
  await assert.rejects(add(portal, 'x"; drop'), /Invalid site name/);
  await assert.rejects(portal("select herald.add_site('five', 'weak', false)"), /Invalid password/);
  await assert.rejects(add(site, "six"), /permission denied/);
  await assert.rejects(portal('create role "evil"'), /permission denied/);
});

test("the title can be changed, and old enquiries deleted, from the portal", async () => {
  await settings({ title: "Lead", retentionDays: 90 });
  const email = channel("email");
  await submit([email]);
  assert.equal(email.sent[0].e.title, "Lead · Ada");
  await db.query("update herald.submissions set created_at = now() - interval '100 days'");
  assert.equal((await cron([email])).pruned, 1);
});

test("the reported version is the package version", () => {
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
});

test("problems only: silent when all is well, one email a day when an enquiry hasn't arrived", async () => {
  // 24 is what the portal saves so that 0.2.0, which doesn't know "problems", stays quiet.
  await settings({ digest: "problems", digestHourUtc: 24 });
  const on = { digest: undefined }, broken = channel("telegram", () => Promise.reject(new ChannelError("telegram 401", 401))), email = channel("email");
  const age = (t) => db.query("update herald.submissions set created_at = now() - $1::interval", [t]);
  await submit([email]);
  await age("2 hours");
  assert.equal((await cron([email], on)).digest, "no_problems");
  await submit([broken], { ...form, name: "Lost" });
  assert.equal((await cron([email], on)).digest, "no_problems", "too early to worry");
  await age("40 minutes");
  assert.equal((await cron([email], on)).digest, "sent");
  assert.equal(email.sent.length, 2);
  assert.match(email.sent[1].e.title, /Problem · one: 1 enquiry hasn't reached you/);
  assert.match(email.sent[1].e.body, /Lost <ada@example.com>[^]*telegram: 1 waiting \(telegram 401\)/);
  assert.equal((await cron([email], on)).digest, "not_due", "once a day");
  await db.query("truncate herald.digests");
  await portal("update herald.submissions set handled_at = now()");
  assert.equal((await cron([email], on)).digest, "no_problems", "answered");
});

test("problems only: a channel that keeps failing counts, even if another one delivered", async () => {
  const email = channel("email"), wa = channel("whatsapp-cloud", () => Promise.reject(new ChannelError("whatsapp-cloud 401 Token expired", 401)));
  await submit([email, wa]);
  assert.equal((await cron([email, wa], { digest: "problems" })).digest, "no_problems");
  await db.query("update herald.deliveries set attempts = 3 where channel = 'whatsapp-cloud'");
  assert.equal((await cron([email, wa], { digest: "problems" })).digest, "sent");
  assert.match(email.sent.at(-1).e.title, /a channel isn't working/);
});

test("summaries can be off, and code that says off wins", async () => {
  await settings({ digest: "off" });
  assert.equal((await cron([channel("email")], { digest: { hourUtc: 0 } })).digest, "off");
  await settings({ digest: "daily", digestHourUtc: 0 });
  assert.equal((await cron([channel("email")])).digest, "off");
  assert.equal((await cron([channel("email")], { digest: undefined })).digest, "sent");
});
