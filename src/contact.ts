// Contact form endpoint built on notify(). In a Next.js route:
//   export const POST = createContactHandler({ title: "New message · example.com" });
import { notify } from "./notify.js";
import type { Channel } from "./types.js";

export type ContactOptions = {
  title?: string;
  /** Extra form fields to forward, mapped to the label shown, e.g. { budget: "Budget" }. */
  extraFields?: Record<string, string>;
  /** A list, or a function returning one. Defaults to the channels configured in env vars. */
  channels?: Channel[] | (() => Channel[]);
  /** Max submissions per IP per window. Default 5 per 10 minutes. false turns it off. */
  rateLimit?: { max: number; windowMs: number } | false;
  /** Name of the hidden honeypot input. Default "company". */
  honeypot?: string;
  /** Silently drop submissions sent faster than this after the form loaded. Default 2500 ms. */
  minFillMs?: number;
  requireMessage?: boolean;
};

export type ContactResult = { ok: true } | { ok: false; error: "invalid" | "rate_limited" | "not_configured" | "delivery_failed" };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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

export function createContactHandler(opts: ContactOptions = {}) {
  const { title = "New contact form message", extraFields = {}, honeypot = "company", minFillMs = 2500, requireMessage = false } = opts;
  const rl = opts.rateLimit === undefined ? { max: 5, windowMs: 10 * 60_000 } : opts.rateLimit;

  return async function POST(req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const type = req.headers.get("content-type") ?? "";
      body = type.includes("application/json") ? await req.json() : Object.fromEntries(await req.formData());
    } catch {
      return json({ ok: false, error: "invalid" }, 400);
    }
    const s = (k: string, max: number) => String(body[k] ?? "").trim().slice(0, max);

    // Bots: pretend success so they don't adapt.
    if (s(honeypot, 200)) return json({ ok: true }, 200);
    const t = Number(body._t);
    if (minFillMs && t && Date.now() - t < minFillMs) return json({ ok: true }, 200);

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
    if (rl && limited(ip, rl.max, rl.windowMs)) return json({ ok: false, error: "rate_limited" }, 429);

    const name = s("name", 120), email = s("email", 200), message = s("message", 5000), page = s("page", 300);
    if (!name || !EMAIL.test(email) || (requireMessage && !message)) return json({ ok: false, error: "invalid" }, 400);

    const fields: Record<string, string> = { From: `${name} <${email}>` };
    for (const [key, label] of Object.entries(extraFields)) { const v = s(key, 200); if (v) fields[label] = v; }
    if (page) fields.Page = page;

    const channels = typeof opts.channels === "function" ? opts.channels() : opts.channels;
    if (channels && !channels.length) return json({ ok: false, error: "not_configured" }, 503);
    const r = await notify({ title: `${title} · ${name}`, body: message || "(no message)", fields, replyTo: email }, { channels });
    if (!r.delivered.length && !r.failed.length) return json({ ok: false, error: "not_configured" }, 503);
    return r.ok ? json({ ok: true }, 200) : json({ ok: false, error: "delivery_failed" }, 502);
  };
}
