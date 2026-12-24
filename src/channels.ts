// Delivery channels. Each is a small object, so adding Slack, Discord or SMS later is one more function.
import { ChannelError } from "./deliver.js";
import type { Channel, HeraldEvent } from "./types.js";

export function format(e: HeraldEvent) {
  const head = Object.entries(e.fields ?? {}).map(([k, v]) => `${k}: ${v}`);
  return [...head, head.length && e.body ? "" : null, e.body ?? null, e.url ? `\n${e.url}` : null]
    .filter((l) => l !== null).join("\n").trim();
}

/** Cuts long text and says so, so a shortened message never looks complete. */
function cut(text: string, max: number) {
  const note = "… [shortened]";
  return text.length <= max ? text : text.slice(0, max - note.length) + note;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function formatHtml(e: HeraldEvent) {
  const text = (s: string) => escapeHtml(s).replace(/\r?\n/g, "<br>");
  const rows = Object.entries(e.fields ?? {}).map(([k, v]) =>
    `<tr><td style="padding:4px 16px 4px 0;color:#666;vertical-align:top;white-space:nowrap">${escapeHtml(k)}</td><td style="padding:4px 0">${text(v)}</td></tr>`).join("");
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:600px">`
    + `<h2 style="font-size:18px;margin:0 0 12px">${escapeHtml(e.title)}</h2>`
    + (rows && `<table style="border-collapse:collapse;font-size:15px;margin:0 0 16px">${rows}</table>`)
    + (e.body ? `<div>${text(e.body)}</div>` : "")
    + (e.url ? `<p><a href="${escapeHtml(e.url)}">${escapeHtml(e.url)}</a></p>` : "")
    + (e.replyTo ? `<p style="color:#666;font-size:13px;margin-top:20px">Reply to this email to answer ${escapeHtml(e.replyTo)}.</p>` : "")
    + `</div>`;
}

const post = (url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });

/** The service's own explanation, for the delivery log. */
async function reason(res: Response) {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    return String(j.error?.message ?? j.message ?? j.description ?? "").slice(0, 200);
  } catch { return ""; }
}
const fail = async (name: string, res: Response) => new ChannelError(`${name} ${res.status} ${await reason(res)}`.trim(), res.status);

async function sha256(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Email through Resend (free: 3,000 a month, 100 a day). The recommended main channel.
 * `to` may be several addresses separated by commas.
 */
export function resendEmail(apiKey: string, to: string, from: string): Channel {
  const recipients = to.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    name: "email",
    idempotent: true,
    withRecipient: (other) => resendEmail(apiKey, other, from),
    async send(e, ctx) {
      const send = async (replyTo?: string) => {
        const mail = { from, to: recipients, reply_to: replyTo, subject: e.title.replace(/\s+/g, " ").trim(), text: format(e) || e.title, html: formatHtml(e) };
        // Resend drops a repeat of the same key for 24 hours, and rejects a known key with different content,
        // so the content is part of the key: a retry after fixing the sender address is a new send.
        const key: Record<string, string> = ctx?.id ? { "Idempotency-Key": `herald-${ctx.id}-${(await sha256(JSON.stringify(mail))).slice(0, 16)}`.slice(-256) } : {};
        return post("https://api.resend.com/emails", { Authorization: `Bearer ${apiKey}`, ...key }, mail, ctx?.signal);
      };
      let res = await send(e.replyTo);
      // An odd visitor address must not block the notification. It is still in the text.
      if (res.status === 422 && e.replyTo) res = await send();
      if (!res.ok) throw await fail("email", res);
    },
  };
}

/** Template parameters can't hold line breaks, tabs or long runs of spaces, and can't be empty. */
const param = (s: string, max: number) =>
  cut(s.replace(/\s*[\r\n]+\s*/g, " · ").replace(/\s+/g, " ").trim() || "-", max);

export type WhatsAppCloudOptions = {
  /** Permanent system user token with whatsapp_business_messaging permission. */
  token: string;
  /** The sender's phone number ID from Meta, not the phone number itself. */
  phoneNumberId: string;
  /** Your own WhatsApp number, with country code. */
  to: string;
  /** Name of an approved template whose body has {{1}} title, {{2}} details and {{3}} message. */
  template: string;
  /** Template language code. Default "en". */
  language?: string;
  apiVersion?: string;
};

/**
 * WhatsApp through Meta's official Cloud API. Needs an approved template, and Meta charges per message.
 * Success means Meta accepted the message; later delivery problems are only reported to a Meta webhook.
 */
export function whatsappCloud(o: WhatsAppCloudOptions): Channel {
  return {
    name: "whatsapp-cloud",
    withRecipient: (to) => whatsappCloud({ ...o, to }),
    async send(e, ctx) {
      const details = Object.entries(e.fields ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n");
      const values = [param(e.title, 150), param(details, 350), param([e.body, e.url].filter(Boolean).join("\n"), 350)];
      const res = await post(`https://graph.facebook.com/${o.apiVersion ?? "v26.0"}/${o.phoneNumberId}/messages`, { Authorization: `Bearer ${o.token}` }, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: o.to.replace(/[^\d+]/g, ""),
        type: "template",
        template: {
          name: o.template,
          language: { code: o.language ?? "en" },
          components: [{ type: "body", parameters: values.map((text) => ({ type: "text", text })) }],
        },
      }, ctx?.signal);
      if (!res.ok) throw await fail("whatsapp-cloud", res);
    },
  };
}

/** Telegram bot: free, official, instant push. Create a bot with @BotFather, message it, then read your chat id from getUpdates. */
export function telegram(token: string, chatId: string): Channel {
  return {
    name: "telegram",
    withRecipient: (to) => telegram(token, to),
    async send(e, ctx) {
      const res = await post(`https://api.telegram.org/bot${token}/sendMessage`, {},
        { chat_id: chatId, text: cut(`${e.title}\n\n${format(e)}`.trim(), 4000), disable_web_page_preview: true }, ctx?.signal);
      if (!res.ok) throw await fail("telegram", res);
    },
  };
}

/** WhatsApp to your own number through CallMeBot (free, unofficial, personal use only). */
export function whatsappCallMeBot(phone: string, apiKey: string): Channel {
  return {
    name: "whatsapp",
    async send(e, ctx) {
      const q = new URLSearchParams({ phone, apikey: apiKey, text: cut(`*${e.title}*\n\n${format(e)}`.trim(), 1500) });
      const res = await fetch(`https://api.callmebot.com/whatsapp.php?${q}`, { signal: ctx?.signal });
      if (!res.ok) throw new ChannelError(`whatsapp ${res.status}`, res.status);
    },
  };
}

/** Settings of a channel added in the portal: who receives it, plus what the service needs. The key comes separately. */
export type ChannelConfig = { to?: string; from?: string; phoneNumberId?: string; template?: string; language?: string };

/** Builds a channel by name. Throws when something is missing. */
export function buildChannel(name: string, secret: string, c: ChannelConfig): Channel {
  const need = (k: keyof ChannelConfig) => { const v = c[k]?.trim(); if (!v) throw new Error(`${name}: "${k}" is missing`); return v; };
  if (!secret) throw new Error(`${name}: the key is missing`);
  switch (name) {
    case "email": return resendEmail(secret, need("to"), need("from"));
    case "whatsapp-cloud": return whatsappCloud({ token: secret, phoneNumberId: need("phoneNumberId"), to: need("to"), template: need("template"), language: c.language?.trim() || undefined });
    case "telegram": return telegram(secret, need("to"));
    case "whatsapp": return whatsappCallMeBot(need("to"), secret);
    default: throw new Error(`Unknown channel "${name}"`);
  }
}

type Env = Record<string, string | undefined>;

/** Every channel whose env vars are set. HERALD_* names, with the older CONTACT_* names as fallback. */
export function channelsFromEnv(env: Env = process.env): Channel[] {
  const v = (k: string) => env[`HERALD_${k}`] || env[`CONTACT_${k}`];
  const out: Channel[] = [];
  const to = v("EMAIL_TO"), from = v("EMAIL_FROM");
  if (env.RESEND_API_KEY && to && from) out.push(resendEmail(env.RESEND_API_KEY, to, from));
  const token = env.HERALD_WHATSAPP_CLOUD_TOKEN, phoneNumberId = env.HERALD_WHATSAPP_CLOUD_PHONE_NUMBER_ID;
  const cloudTo = env.HERALD_WHATSAPP_CLOUD_TO, template = env.HERALD_WHATSAPP_CLOUD_TEMPLATE;
  if (token && phoneNumberId && cloudTo && template) {
    out.push(whatsappCloud({ token, phoneNumberId, to: cloudTo, template, language: env.HERALD_WHATSAPP_CLOUD_LANG || undefined, apiVersion: env.HERALD_WHATSAPP_CLOUD_API_VERSION || undefined }));
  }
  const tgToken = v("TELEGRAM_BOT_TOKEN"), tgChat = v("TELEGRAM_CHAT_ID");
  if (tgToken && tgChat) out.push(telegram(tgToken, tgChat));
  const waPhone = v("WHATSAPP_PHONE"), waKey = v("WHATSAPP_APIKEY");
  if (waPhone && waKey) out.push(whatsappCallMeBot(waPhone, waKey));
  return out;
}
