// Contact form endpoint. In a Next.js route:
//   export const POST = createContactHandler({ title: "New message · example.com" });
// With a store, the enquiry is saved first and the visitor sees success even if every notification fails.
import { channelsFromEnv } from "./channels.js";
import { deliver, withTimeout, type SendOptions } from "./deliver.js";
import { record, toUpdate } from "./dispatch.js";
import { HONEYPOT, readForm } from "./form.js";
import { applySettings, loadSettings, portalChannels, spamChannels } from "./settings.js";
import { resolveSite } from "./site.js";
import type { Store, Submission } from "./store.js";
import type { Channel, HeraldEvent } from "./types.js";

export type ContactOptions = {
  title?: string;
  /** Extra form fields to forward, mapped to the label shown, e.g. { budget: "Budget" }. */
  extraFields?: Record<string, string>;
  /** A list, or a function returning one. Defaults to the channels configured in env vars. */
  channels?: Channel[] | (() => Channel[]);
  /** Where enquiries are saved, e.g. postgresStore(). Without it, nothing is stored. */
  store?: Store;
  /** Name of this site in the store. Defaults to HERALD_SITE. */
  site?: string;
  /** Next.js: pass `after` from "next/server" to answer the visitor right after saving and notify in the background. */
  after?: (task: () => Promise<void>) => void;
  /** Max submissions per IP per window. Default 5 per 10 minutes. false turns it off. */
  rateLimit?: { max: number; windowMs: number } | false;
  /** Name of the hidden honeypot input. Default "_hp", plus "company" from Herald 0.1 unless that is one of extraFields. */
  honeypot?: string;
  /** Mark submissions sent faster than this after the form loaded as suspected spam. Default 2500 ms. */
  minFillMs?: number;
  requireMessage?: boolean;
  /** Timeouts and immediate retries for notifications. */
  send?: SendOptions;
  /** Give up on one attempt to save after this long. Default 4 seconds, tried twice. */
  storeTimeoutMs?: number;
};

export type ContactResult = { ok: true } | { ok: false; error: "invalid" | "rate_limited" | "not_configured" | "delivery_failed" };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_BODY = 100_000;
const hits = new Map<string, number[]>();

// Best effort: memory is per serverless instance. For strict limits add a Vercel WAF rate-limit rule.
function limited(ip: string, max: number, windowMs: number) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}

const json = (r: ContactResult, status: number) => Response.json(r, { status });

/** Removes what Postgres can't store in text: null characters and broken emoji halves. */
const storable = (s: string) => s.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

function clean(v: unknown): unknown {
  if (typeof v === "string") return storable(v);
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k), clean(x)]));
  return v;
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  try {
    if (!(req.headers.get("content-type") ?? "").includes("application/json")) return clean(readForm(await req.formData())) as Record<string, unknown>;
    const text = await req.text();
    if (text.length > MAX_BODY) return null;
    const body = clean(JSON.parse(text));
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The same form sent twice gets the same id. Editing it, or a new visit, gives a new one. */
async function submissionId(clientId: unknown, data: Record<string, unknown>) {
  if (typeof clientId !== "string" || clientId.length < 16) return crypto.randomUUID();
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([clientId, data])));
  const h = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createContactHandler(opts: ContactOptions = {}) {
  const { title = "New contact form message", extraFields = {}, minFillMs = 2500, requireMessage = false, storeTimeoutMs = 4000 } = opts;
  const rl = opts.rateLimit === undefined ? { max: 5, windowMs: 10 * 60_000 } : opts.rateLimit;
  const honeypots = opts.honeypot ? [opts.honeypot] : [HONEYPOT, "company"].filter((k) => !(k in extraFields));

  function spamReason(s: (k: string) => string, body: Record<string, unknown>): string | null {
    if (honeypots.some((k) => s(k))) return "The hidden field was filled in";
    // _elapsed is measured on the visitor's clock alone. _t (Herald 0.1) is compared with ours, so a
    // negative difference only means their clock runs ahead.
    const elapsed = body._elapsed !== undefined ? Number(body._elapsed) : Number(body._t) ? Date.now() - Number(body._t) : NaN;
    if (minFillMs && elapsed >= 0 && elapsed < minFillMs) return "Sent within seconds of opening the page";
    return null;
  }

  async function save(store: Store, sub: Submission, channels: string[]) {
    for (let i = 0; i < 2; i++) {
      try { return await withTimeout(storeTimeoutMs, "saving", () => store.save(sub, channels)); }
      catch (err) { console.error(`[herald] could not save enquiry ${sub.id}:`, err instanceof Error ? err.message : err); }
    }
    return null;
  }

  return async function POST(req: Request): Promise<Response> {
    const body = await readBody(req);
    if (!body) return json({ ok: false, error: "invalid" }, 400);
    const s = (k: string) => { const v = body[k]; return (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim(); };

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
    if (rl && limited(ip, rl.max, rl.windowMs)) return json({ ok: false, error: "rate_limited" }, 429);

    const name = s("name").slice(0, 120), email = s("email"), message = s("message"), page = s("page").slice(0, 300);
    if (!name || email.length > 254 || !EMAIL.test(email) || (requireMessage && !message)) return json({ ok: false, error: "invalid" }, 400);

    const { store } = opts;
    const site = store ? resolveSite(opts.site) : null;
    const settings = store && site ? await loadSettings(store, site) : {};
    const spam = spamReason(s, body);
    const fields: Record<string, string> = { From: `${name} <${email}>` };
    for (const [key, label] of Object.entries(extraFields)) { const v = s(key); if (v) fields[label] = v; }
    if (page) fields.Page = page;
    if (spam) fields["Possible spam"] = spam;
    const event: HeraldEvent = { title: `${spam ? "Possible spam · " : ""}${settings.title || title} · ${name}`, body: message || "(no message)", fields, replyTo: email };

    const configured = (typeof opts.channels === "function" ? opts.channels() : opts.channels) ?? channelsFromEnv();
    const all = applySettings(site ? (await portalChannels(configured, settings, site)).channels : configured, settings);
    const channels = spam ? spamChannels(all, settings.spam) : all;

    const { _t, _elapsed, _id, ...data } = body;
    const id = await submissionId(_id, data);
    const sendAll = (e: HeraldEvent, to = channels) => Promise.all(to.map((c) => deliver(c, e, id, opts.send)));

    if (store) {
      const saved = site ? await save(store, { id, site, name, email, message, data, event, spam }, channels.map((c) => c.name)) : null;
      if (!site) console.error("[herald] enquiry not saved: set HERALD_SITE or the site option");
      if (saved && !saved.created) return json({ ok: true }, 200); // sent twice by the browser: already handled
      if (saved) {
        if (!all.length) console.error("[herald] enquiry saved, but no channel is configured to notify you");
        const task = async () => {
          const results = await sendAll(event);
          await record(store, site!, id, results.map((r) => toUpdate(r, {
            channel: channels.find((c) => c.name === r.channel),
            attempts: 1,
            deliveredElsewhere: results.some((o) => o.ok && o !== r),
          })));
        };
        if (channels.length) {
          let background = false;
          if (opts.after) try { opts.after(task); background = true; } catch (err) { console.error("[herald] after() failed, notifying before answering:", err); }
          if (!background) await task();
        }
        return json({ ok: true }, 200);
      }
    }

    // Nothing is stored, so the visitor may only see success once a channel has the message.
    const direct = channels.length ? channels : spamChannels(all);
    if (!direct.length) return json({ ok: false, error: "not_configured" }, 503);
    const results = await sendAll(store ? { ...event, fields: { ...fields, Warning: "This enquiry could not be saved to the database. This message may be the only copy." } } : event, direct);
    return results.some((r) => r.ok) ? json({ ok: true }, 200) : json({ ok: false, error: "delivery_failed" }, 502);
  };
}
