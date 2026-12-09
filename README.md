# herald

Notifications from your Next.js sites to your phone and inbox: contact forms, signups, errors, daily visitor summaries. It sends to Telegram, WhatsApp and/or email, whichever you configure. No database, no paid service, no runtime dependencies.

## Install

`npm i github:TayyabTech/herald`, or copy `src/` into the site as `lib/herald/`. Because the repo is private, installing from GitHub on Vercel needs a token, so copying is simpler.

## Send anything

```ts
import { notify } from "@tayyabtech/herald";

await notify({ title: "New signup · example.com", fields: { Email: email, Plan: "Free" } });
await notify({ title: "Checkout failed", body: err.message }, { only: ["telegram"] });
```

`notify` sends to every configured channel at once, never throws, and returns `{ ok, delivered, failed }`.

## Contact form

Route, e.g. `app/api/contact/route.ts`:

```ts
import { createContactHandler } from "@tayyabtech/herald";
export const POST = createContactHandler({ title: "New message · example.com" });
```

Form, with your own markup:

```tsx
"use client";
import { useContactForm, Honeypot } from "@tayyabtech/herald/client";

export function ContactForm() {
  const { state, onSubmit } = useContactForm("/api/contact/");
  return (
    <form onSubmit={onSubmit}>
      <input name="name" required />
      <input name="email" type="email" required />
      <textarea name="message" />
      <Honeypot />
      <button disabled={state === "sending"}>Send</button>
      {state === "sent" && <p>Thanks, I'll get back to you.</p>}
    </form>
  );
}
```

Spam protection: a hidden honeypot field, a minimum fill time (bots submit instantly), and a per-IP rate limit (default 5 per 10 minutes, in memory per serverless instance, so best effort; add a Vercel WAF rule for strict limits). Options: `title`, `extraFields` (e.g. `{ budget: "Budget" }`), `channels`, `rateLimit`, `honeypot`, `minFillMs`, `requireMessage`.

## Scheduled summaries (Vercel Cron)

`vercel.json`:

```json
{ "crons": [{ "path": "/api/daily-summary", "schedule": "0 5 * * *" }] }
```

`app/api/daily-summary/route.ts`:

```ts
import { notify } from "@tayyabtech/herald";

export async function GET(req: Request) {
  if (req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) return new Response("no", { status: 401 });
  const stats = await getStats(); // your data source: your database, an analytics API, etc.
  await notify({ title: "Yesterday on example.com", fields: { Visitors: String(stats.visitors), "Top page": stats.topPage } });
  return Response.json({ ok: true });
}
```

Cron times are UTC. Set `CRON_SECRET` in Vercel and it is sent with every cron call.

## Channels

| Channel | Env vars | Cost and notes |
| --- | --- | --- |
| Telegram (recommended) | `HERALD_TELEGRAM_BOT_TOKEN`, `HERALD_TELEGRAM_CHAT_ID` | Free and official. Message @BotFather, send `/newbot`, copy the token. Message your bot, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, copy `message.chat.id`. One bot can serve all your sites. |
| WhatsApp via CallMeBot | `HERALD_WHATSAPP_PHONE` (with country code), `HERALD_WHATSAPP_APIKEY` | Free, personal use only, unofficial: good as an extra ping, not the only channel. Add +34 663 59 48 46 to contacts, send it "I allow callmebot to send me messages", and it replies with your key. |
| Email via Resend | `RESEND_API_KEY`, `HERALD_EMAIL_TO`, `HERALD_EMAIL_FROM` | Free up to 3,000 a month and 100 a day, 3 domains. The sender must be on a domain verified in Resend. |

The older `CONTACT_*` names still work. The official WhatsApp Cloud API is left out on purpose: since October 2026 Meta charges per message even inside the 24-hour window. Any other service is one more `Channel` (`{ name, send(event) }`) passed via `channels`.
