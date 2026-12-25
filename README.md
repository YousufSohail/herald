# herald

Contact form enquiries that don't get lost. Herald saves each one in your Postgres database first, then notifies you by email, WhatsApp or Telegram, retries what fails, and sends a daily summary so you notice if something breaks. It also sends any other alert: signups, errors, visitor counts.

The database is optional, and the core has no runtime dependencies.

## Install

```bash
npm i @yousufsohail/herald @neondatabase/serverless
```

`@neondatabase/serverless` is only needed for storage. Next.js 13.4+ with the App Router (15.1+ for the `after` option), or any server with Node 20+.

## Contact form

Route, e.g. `app/api/contact/route.ts`:

```ts
import { after } from "next/server";
import { createContactHandler } from "@yousufsohail/herald";
import { postgresStore } from "@yousufsohail/herald/postgres";

export const POST = createContactHandler({
  title: "New enquiry · example.com",
  extraFields: { phone: "Phone", goals: "Goals", budget: "Budget" },
  store: postgresStore(),
  after,
});
```

Form, with your own markup:

```tsx
"use client";
import { useContactForm, Honeypot } from "@yousufsohail/herald/client";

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
      {state === "error" && <p>That didn't work. Please email hello@example.com instead.</p>}
      {state === "rate_limited" && <p>Too many messages. Please wait a few minutes or email hello@example.com.</p>}
    </form>
  );
}
```

Always show a fallback contact for `error` and `rate_limited`: they are the only cases where the enquiry did not reach you.

What the visitor sees:

| Saved? | Notified? | Visitor sees |
| --- | --- | --- |
| Yes | Yes | Success |
| Yes | No | Success. The scheduled job retries. |
| No | Yes | Success. The notification warns you it may be the only copy. |
| No | No | `error` |

- **Fields:** `name` and `email` are required. `message` and `page` are optional. List any others in `extraFields` to include them in notifications. Everything the form sends is saved either way. Fields with several values keep all of them.
- **Suspected spam is flagged, never dropped.** A filled hidden field, or a form sent within 2.5 seconds, is saved and emailed as "Possible spam". If email is set up, it goes to no other channel.
- **Rate limit:** 5 per IP per 10 minutes, in memory per serverless instance, so best effort. Add a Vercel WAF rule for strict limits.
- **`after`** answers the visitor as soon as the enquiry is saved. Without it, they wait for the notifications too.
- **Other options:** `site`, `channels`, `rateLimit`, `honeypot`, `minFillMs`, `requireMessage`, `send` (timeouts and immediate retries), `storeTimeoutMs`.

## Database

One Postgres database can serve all your sites. Each site gets its own login that can only reach its own rows. It can't delete enquiries newer than 29 days.

Run this once in the project where you installed Herald, with the database owner's connection string. Sites never need that one. Keep the `--no`: without it, and without Herald installed, npx would download an unrelated package that is also called herald.

```bash
export HERALD_ADMIN_DATABASE_URL="postgres://owner:...@.../..."
npx --no herald setup                # create or update the tables
npx --no herald add-site my-site     # prints HERALD_SITE and HERALD_DATABASE_URL for that site
```

For the Herald portal, `npx --no herald add-portal` prints its own login, which can read every site but only change settings, flags and deliveries.

`npx --no herald add-site my-site --rotate` replaces a site's password. `npx --no herald sql` prints the table set-up instead of running it. Tables live in their own `herald` schema.

`postgresStore()` reads `HERALD_DATABASE_URL`, then `DATABASE_URL`, and uses Neon's HTTP driver. For any other Postgres, pass a driver:

```ts
postgresStore({ query: (text, params) => pool.query(text, params).then((r) => r.rows) }) // pg
```

For something other than Postgres, implement the exported `Store` type.

## Retries and the daily summary

`app/api/herald/route.ts`:

```ts
import { createCronHandler } from "@yousufsohail/herald";
import { postgresStore } from "@yousufsohail/herald/postgres";

export const maxDuration = 120;
export const GET = createCronHandler({ store: postgresStore() });
```

`vercel.json`:

```json
{ "crons": [{ "path": "/api/herald", "schedule": "*/15 * * * *" }] }
```

Set `CRON_SECRET` in Vercel (16 characters or more): the route refuses to run without it. Vercel's Hobby plan runs cron jobs once a day at most, so use a daily schedule there, after 05:00 UTC.

Every run wakes the database. On Neon's free plan (100 compute hours a month per project, asleep after 5 idle minutes), every 15 minutes uses roughly 65 hours and every 10 minutes roughly 95, and Neon suspends a project that runs out. Give sites that share a database the same schedule.

Each run:

- **Retries undelivered notifications** after 5, 10, 20 minutes and so on up to every 6 hours, for 14 attempts, about two days.
- **Sends one summary a day**, on the first run after 05:00 UTC (`digest: { hourUtc: 5 }`), even when there is nothing new. If it stops coming, something is broken. If email fails, it goes to your other channels.
- **Or only when something is wrong:** with `digest: "problems"`, it emails you when an enquiry hasn't reached you after 30 minutes, or a channel keeps failing. Once a day at most, and nothing otherwise. You give up the daily sign that Herald itself is running.
- **Emails you once a day** if it can't reach the database.
- **Deletes old enquiries**, only if you set `retentionDays` (30 or more). Undelivered ones are kept.

**Duplicates:** Resend drops a repeated email for 24 hours. WhatsApp and Telegram can't, so if one of them times out and another channel has delivered, Herald doesn't try it again and lists it as unconfirmed in the summary. If nothing has delivered, it does retry: a possible duplicate is better than a lost lead.

**What "delivered" means:** the service accepted the message. Bounces and later WhatsApp failures are only visible in Resend and Meta.

## Settings from the portal

The Herald portal (a separate app) can add sites, and for each site switch channels off, change who receives them, and set the notification title, how suspected spam reaches you, which summaries to send and when, and how long enquiries are kept.

Keys stay in the site's env vars, and so do the defaults: if the settings can't be read, Herald uses the last ones it knew, then the env vars. That way enquiries still go out when the database is down. Switching every channel off is ignored.

## Send anything

```ts
import { notify } from "@yousufsohail/herald";

await notify({ title: "New signup · example.com", fields: { Email: email, Plan: "Free" } });
await notify({ title: "Checkout failed", body: err.message }, { only: ["email"] });
```

`notify` sends to every configured channel at once, never throws, and returns `{ ok, delivered, failed }`. It stores nothing.

## Channels

| Channel | Env vars | Cost and notes |
| --- | --- | --- |
| Email via Resend (recommended) | `RESEND_API_KEY`, `HERALD_EMAIL_TO` (commas for several), `HERALD_EMAIL_FROM` | Free up to 3,000 a month and 100 a day, 3 domains. The sender must be on a domain verified in Resend. Replies go to the visitor. |
| WhatsApp Cloud API | `HERALD_WHATSAPP_CLOUD_TOKEN`, `HERALD_WHATSAPP_CLOUD_PHONE_NUMBER_ID`, `HERALD_WHATSAPP_CLOUD_TO`, `HERALD_WHATSAPP_CLOUD_TEMPLATE`, optional `HERALD_WHATSAPP_CLOUD_LANG` (default `en`) and `HERALD_WHATSAPP_CLOUD_API_VERSION` | Official. Meta charges per template message, by country. Off until the first four are set. Set-up below. |
| Telegram | `HERALD_TELEGRAM_BOT_TOKEN`, `HERALD_TELEGRAM_CHAT_ID` | Free and official, but blocked in some countries. Message @BotFather, send `/newbot`, copy the token. Message your bot, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, copy `message.chat.id`. |
| WhatsApp via CallMeBot | `HERALD_WHATSAPP_PHONE` (with country code), `HERALD_WHATSAPP_APIKEY` | Free, personal use only, unofficial: an extra ping, not for leads. See callmebot.com for a key. |

The older `CONTACT_*` names still work for email, Telegram and CallMeBot. Any other service is one more `Channel` (`{ name, send(event, { signal, id }) }`) passed via `channels`.

### WhatsApp Cloud API set-up

1. Create a Meta developer app with WhatsApp, linked to a WhatsApp Business account.
2. Add a sender number you own that can receive a call or SMS. It can't be in use on WhatsApp, and it needs Meta's register step as well as verification. To try things first, Meta's test number can message up to 5 numbers you list.
3. Create a **Utility** template in language `en` with this body, and wait for approval:

   ```
   Website notification: {{1}}

   Details: {{2}}

   Message: {{3}}

   The full text is in your email.
   ```
4. Create a permanent system user token with the `whatsapp_business_messaging` permission.
5. Set the four variables. `PHONE_NUMBER_ID` is Meta's ID for the sender, `TO` is your own WhatsApp number.

## Upgrading from 0.1

No code or variable changes are needed. Without a `store`, nothing is saved, as before. What changes:

- Suspected spam now reaches you marked "Possible spam". 0.1 discarded it, including some real messages.
- Fields with several values keep all of them.
- Every send has a 10 second timeout and one immediate retry.
- `<Honeypot />` is now named `_hp`, because browsers can autofill `company`. If your form has its own hidden `company` field it still works, but switch to `<Honeypot />`.

## Development

`npm test` uses an embedded Postgres. Set `TEST_DATABASE_URL` to an empty test database to run it on a real server, including the concurrency test. It **deletes** the `herald` schema and `herald_*` roles there.

## License

MIT
