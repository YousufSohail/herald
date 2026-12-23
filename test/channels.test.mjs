import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { channelsFromEnv, notify, resendEmail, whatsappCloud } from "../dist/index.js";
import { readForm } from "../dist/form.js";
import { channel, never } from "./helpers.mjs";

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
function mock(...responses) {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) }); const [status, body] = responses[Math.min(calls.length, responses.length) - 1]; return Response.json(body ?? {}, { status }); };
  return calls;
}
const event = { title: "New\nmessage", body: "<b>Hi</b>\nline 2", fields: { From: "A & B" }, replyTo: "visitor@example.com" };

test("email: reply-to, several recipients, escaped HTML, same key for the same content", async () => {
  const calls = mock([200]);
  const c = resendEmail("key", "a@example.com, b@example.com", "site@example.com");
  await c.send(event, { id: "1" });
  await c.send(event, { id: "1" });
  await c.send({ ...event, body: "x" }, { id: "1" });
  assert.deepEqual(calls[0].body.to, ["a@example.com", "b@example.com"]);
  assert.equal(calls[0].body.reply_to, "visitor@example.com");
  assert.equal(calls[0].body.subject, "New message");
  assert.match(calls[0].body.html, /&#60;b&#62;Hi&#60;\/b&#62;<br>line 2/);
  const keys = calls.map((x) => x.headers["Idempotency-Key"]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});

test("email: a visitor address the service rejects doesn't block the notification", async () => {
  const calls = mock([422, { message: "Invalid reply_to" }], [200]);
  await resendEmail("key", "a@example.com", "s@example.com").send(event);
  assert.equal(calls[1].body.reply_to, undefined);
});

test("whatsapp-cloud: template parameters have no line breaks and are never empty", async () => {
  const calls = mock([200], [401, { error: { message: "Token expired" } }]);
  const c = whatsappCloud({ token: "t", phoneNumberId: "123", to: "+00 000", template: "enquiry" });
  await c.send({ title: "T", body: "one\n\ntwo\t     three " + "x".repeat(900) });
  const [title, details, body] = calls[0].body.template.components[0].parameters.map((p) => p.text);
  assert.deepEqual([title, details], ["T", "-"]);
  assert.match(body, /^one · two three x+… \[shortened\]$/);
  assert.equal(body.length, 350);
  await assert.rejects(c.send({ title: "T" }), /whatsapp-cloud 401 Token expired/);
});

test("env vars: older CONTACT_* names work, WhatsApp Cloud stays off until fully set", () => {
  const names = (env) => channelsFromEnv(env).map((c) => c.name);
  assert.deepEqual(names({ RESEND_API_KEY: "k", CONTACT_EMAIL_TO: "a", CONTACT_EMAIL_FROM: "b", CONTACT_TELEGRAM_BOT_TOKEN: "t", CONTACT_TELEGRAM_CHAT_ID: "1", CONTACT_WHATSAPP_PHONE: "1", CONTACT_WHATSAPP_APIKEY: "k" }), ["email", "telegram", "whatsapp"]);
  const cloud = { HERALD_WHATSAPP_CLOUD_TOKEN: "t", HERALD_WHATSAPP_CLOUD_PHONE_NUMBER_ID: "1", HERALD_WHATSAPP_CLOUD_TO: "1" };
  assert.deepEqual(names(cloud), []);
  assert.deepEqual(names({ ...cloud, HERALD_WHATSAPP_CLOUD_TEMPLATE: "x" }), ["whatsapp-cloud"]);
});

test("notify never throws and gives up on a channel that hangs", async () => {
  const old = { name: "custom", async send(e) { assert.ok(e.title); } }; // a 0.1 channel
  assert.deepEqual(await notify({ title: "T" }, { channels: [old, channel("slow", never)], timeoutMs: 20 }), { ok: true, delivered: ["custom"], failed: ["slow"] });
});

test("readForm keeps every value of a multi-select", () => {
  const f = new FormData();
  f.append("goals", "a"); f.append("goals", "b"); f.append("name", "n");
  assert.deepEqual(readForm(f), { goals: ["a", "b"], name: "n" });
});
