// Delivery channels. Each is a small object, so adding Slack, Discord or SMS later is one more function.
import type { Channel, HeraldEvent } from "./types.js";

export function format(e: HeraldEvent) {
  const head = Object.entries(e.fields ?? {}).map(([k, v]) => `${k}: ${v}`);
  return [...head, head.length && e.body ? "" : null, e.body ?? null, e.url ? `\n${e.url}` : null]
    .filter((l) => l !== null).join("\n").trim();
}

/** Telegram bot: free, official, instant push. Create a bot with @BotFather, message it, then read your chat id from getUpdates. */
export function telegram(token: string, chatId: string): Channel {
  return {
    name: "telegram",
    async send(e) {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: `${e.title}\n\n${format(e)}`.trim().slice(0, 4000), disable_web_page_preview: true }),
      });
      if (!res.ok) throw new Error(`telegram ${res.status}`);
    },
  };
}

/** WhatsApp to your own number through CallMeBot (free, unofficial, personal use only). */
export function whatsappCallMeBot(phone: string, apiKey: string): Channel {
  return {
    name: "whatsapp",
    async send(e) {
      const q = new URLSearchParams({ phone, apikey: apiKey, text: `*${e.title}*\n\n${format(e)}`.trim().slice(0, 1500) });
      const res = await fetch(`https://api.callmebot.com/whatsapp.php?${q}`);
      if (!res.ok) throw new Error(`whatsapp ${res.status}`);
    },
  };
}

/** Email through Resend (free: 3,000 a month, 100 a day). */
export function resendEmail(apiKey: string, to: string, from: string): Channel {
  return {
    name: "email",
    async send(e) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to, reply_to: e.replyTo, subject: e.title, text: format(e) || e.title }),
      });
      if (!res.ok) throw new Error(`email ${res.status}`);
    },
  };
}

type Env = Record<string, string | undefined>;

/** Every channel whose env vars are set. HERALD_* names, with the older CONTACT_* names as fallback. */
export function channelsFromEnv(env: Env = process.env): Channel[] {
  const v = (k: string) => env[`HERALD_${k}`] ?? env[`CONTACT_${k}`];
  const out: Channel[] = [];
  const tgToken = v("TELEGRAM_BOT_TOKEN"), tgChat = v("TELEGRAM_CHAT_ID");
  if (tgToken && tgChat) out.push(telegram(tgToken, tgChat));
  const waPhone = v("WHATSAPP_PHONE"), waKey = v("WHATSAPP_APIKEY");
  if (waPhone && waKey) out.push(whatsappCallMeBot(waPhone, waKey));
  const to = v("EMAIL_TO"), from = v("EMAIL_FROM");
  if (env.RESEND_API_KEY && to && from) out.push(resendEmail(env.RESEND_API_KEY, to, from));
  return out;
}
