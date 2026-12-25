// Scheduled work: retry what is undelivered, and send one summary a day so that silence is noticed.
//   export const GET = createCronHandler({ store: postgresStore() });
import { channelsFromEnv } from "./channels.js";
import { deliver, type SendOptions } from "./deliver.js";
import { MAX_ATTEMPTS, record, toUpdate } from "./dispatch.js";
import { applySettings, loadSettings, spamChannels, type DigestMode, type SpamMode } from "./settings.js";
import { resolveSite } from "./site.js";
import { VERSION } from "./version.js";
import type { ClaimedDelivery, Store, Summary, SummaryItem } from "./store.js";
import type { Channel, HeraldEvent } from "./types.js";

export type CronOptions = {
  store: Store;
  /** Defaults to HERALD_SITE. */
  site?: string;
  channels?: Channel[] | (() => Channel[]);
  /**
   * Daily summary: sent on the first run at or after this UTC hour. Default 5. "problems" sends an email only when an
   * enquiry hasn't reached you, once a day at most. false turns it off.
   */
  digest?: { hourUtc?: number } | "problems" | false;
  /** Delete delivered enquiries and suspected spam older than this. At least 30. Default: keep everything. */
  retentionDays?: number;
  /** Defaults to CRON_SECRET, which Vercel sends with every cron call. */
  secret?: string;
  send?: SendOptions;
  /** Stop starting new sends after this long, to stay within the function's time limit. Default 40 seconds. */
  budgetMs?: number;
};

export type CronResult = { ok: boolean; retried: number; delivered: number; digest: "sent" | "failed" | "not_due" | "off" | "no_problems"; pruned: number; error?: string };

function sameSecret(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

const list = (items: SummaryItem[], total: number) =>
  [...items.map((i) => `- ${i.name} <${i.email}>, ${i.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC`),
    ...(total > items.length ? [`- and ${total - items.length} more`] : [])].join("\n");

const channelProblems = (s: Summary) => {
  const problems = s.channels.filter((c) => c.pending || c.failed || c.unconfirmed);
  return problems.length ? `Channel problems in the last 30 days:\n${problems.map((c) =>
    `- ${c.channel}: ${[c.pending && `${c.pending} waiting`, c.failed && `${c.failed} failed`, c.unconfirmed && `${c.unconfirmed} unconfirmed`].filter(Boolean).join(", ")}${c.lastError ? ` (${c.lastError})` : ""}`).join("\n")}` : "";
};
const undelivered = (s: Summary) => s.undelivered ? `NOT DELIVERED BY ANY CHANNEL, please answer these:\n${list(s.undeliveredItems, s.undelivered)}` : "";

export function problemEvent(site: string, s: Summary): HeraldEvent {
  const n = s.undelivered;
  return {
    title: `Problem · ${site}: ${n ? `${n} ${n === 1 ? "enquiry hasn't" : "enquiries haven't"} reached you` : "a channel isn't working"}`,
    body: [undelivered(s), channelProblems(s), "Herald keeps trying for about two days. You get this email once a day at most, and only while there is a problem. An enquiry you mark as answered in the portal no longer counts."].filter(Boolean).join("\n\n"),
  };
}

export function digestEvent(site: string, s: Summary): HeraldEvent {
  const parts = [
    s.received ? `New enquiries:\n${list(s.recent, s.received)}` : "No new enquiries. Herald is running.",
    s.spam ? `Suspected spam, worth a quick look:\n${list(s.spamItems, s.spam)}` : "",
    undelivered(s),
    channelProblems(s),
    "This summary comes every day. If it stops, check the site's cron job and email settings.",
  ];
  const flag = s.undelivered ? `${s.undelivered} undelivered, ` : channelProblems(s) ? "channel problems, " : "";
  return {
    title: `Daily summary · ${site}: ${flag}${s.received} new`,
    fields: { New: String(s.received), "Suspected spam": String(s.spam), Undelivered: String(s.undelivered) },
    body: parts.filter(Boolean).join("\n\n"),
  };
}

export function createCronHandler(opts: CronOptions) {
  const { store, budgetMs = 40_000 } = opts;
  if (opts.retentionDays !== undefined && !(opts.retentionDays >= 30)) throw new Error("[herald] retentionDays must be at least 30");

  async function retry(site: string, channels: Channel[], spam: SpamMode | undefined, deadline: number) {
    let retried = 0, delivered = 0;
    if (!channels.length) return { retried, delivered };
    const names = channels.map((c) => c.name);
    await store.enqueueMissing(site, names, spamChannels(channels, spam).map((c) => c.name));
    while (Date.now() < deadline) {
      const batch = await store.claim(site, names, { limit: 5, maxAttempts: MAX_ATTEMPTS });
      if (!batch.length) break;
      const results = await Promise.all(batch.map(async (d: ClaimedDelivery) => {
        const channel = channels.find((c) => c.name === d.channel)!;
        const r = await deliver(channel, d.event, d.round ? `${d.submissionId}-again-${d.round}` : d.submissionId, opts.send);
        await record(store, site, d.submissionId, [toUpdate(r, { channel, attempts: d.attempts, deliveredElsewhere: d.deliveredElsewhere })]);
        return r.ok;
      }));
      retried += batch.length;
      delivered += results.filter(Boolean).length;
    }
    return { retried, delivered };
  }

  async function digest(site: string, channels: Channel[], settings: { digest?: DigestMode; digestHourUtc?: number }): Promise<CronResult["digest"]> {
    if (opts.digest === false) return "off";
    const now = new Date(), code = opts.digest === "problems" ? undefined : opts.digest;
    const mode = settings.digest ?? (opts.digest === "problems" ? "problems" : "daily");
    if (mode === "off") return "off";
    if (mode === "problems") {
      if (!(store.hasProblems ? await store.hasProblems(site) : (await store.summary(site, now)).undelivered)) return "no_problems";
    } else if (now.getUTCHours() < (settings.digestHourUtc ?? code?.hourUtc ?? 5)) return "not_due";
    const day = now.toISOString().slice(0, 10);
    const claim = await store.claimDigest(site, day);
    if (!claim) return "not_due";
    let sent = false;
    try {
      const summary = await store.summary(site, claim.since);
      const event = mode === "problems" ? problemEvent(site, summary) : digestEvent(site, summary);
      // Email if there is email. If that fails, the others, because a broken email channel is news too.
      const first = spamChannels(channels), rest = channels.filter((c) => !first.includes(c));
      for (const group of [first, rest]) {
        const results = await Promise.all(group.map((c) => deliver(c, event, `digest-${site}-${day}`, opts.send)));
        if (results.some((r) => r.ok)) { sent = true; break; }
      }
    } finally {
      await store.finishDigest(site, day, sent);
    }
    return sent ? "sent" : "failed";
  }

  return async function GET(req: Request): Promise<Response> {
    const secret = opts.secret ?? process.env.CRON_SECRET;
    if (!secret) return Response.json({ ok: false, error: "CRON_SECRET is not set" }, { status: 503 });
    if (!sameSecret(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    const site = resolveSite(opts.site);
    if (!site) return Response.json({ ok: false, error: "HERALD_SITE is not set" }, { status: 503 });

    const configured = (typeof opts.channels === "function" ? opts.channels() : opts.channels) ?? channelsFromEnv();
    const settings = await loadSettings(store, site, { fresh: true });
    const channels = applySettings(configured, settings);
    const result: CronResult = { ok: true, retried: 0, delivered: 0, digest: "not_due", pruned: 0 };
    const off = configured.map((c) => c.name).filter((n) => !channels.some((c) => c.name === n));
    try {
      if (off.length) await store.skip(site, off);
      Object.assign(result, await retry(site, channels, settings.spam, Date.now() + budgetMs));
      result.digest = await digest(site, channels, settings);
      const days = settings.retentionDays && settings.retentionDays >= 30 ? settings.retentionDays : opts.retentionDays;
      if (days) result.pruned = await store.prune(site, days);
      await store.report(site, { channels: configured.map((c) => ({ name: c.name, canChangeRecipient: !!c.withRecipient })), version: VERSION });
    } catch (err) {
      result.ok = false;
      result.error = "storage_failed";
      console.error("[herald] scheduled run failed:", err instanceof Error ? err.message : err);
      // Same id and text all day, so channels that drop repeats send this once a day at most. Others are left out.
      const day = new Date().toISOString().slice(0, 10);
      await Promise.all(channels.filter((c) => c.idempotent).map((c) => deliver(c, {
        title: `Herald problem · ${site}`,
        body: `The scheduled check on ${day} could not use the database, so retries and the daily summary may be delayed. New enquiries are still sent directly while the database is unavailable. Check the database and the site's logs.`,
      }, `storage-alert-${site}-${day}`, opts.send)));
    }
    if (result.digest === "failed") result.ok = false;
    return Response.json(result, { status: result.ok ? 200 : 500 });
  };
}
