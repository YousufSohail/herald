// Per-site settings, edited in the Herald portal and stored in herald.sites. Env vars hold the keys and the
// defaults; settings can only switch channels off or change who receives them.
import { withTimeout } from "./deliver.js";
import type { Store } from "./store.js";
import type { Channel } from "./types.js";

export type SpamMode = "email" | "digest" | "all";

/** daily: one summary a day. problems: only when an enquiry hasn't reached you. */
export type DigestMode = "daily" | "problems" | "off";

export type SiteSettings = {
  channels?: Record<string, { enabled?: boolean; to?: string }>;
  /** Suspected spam: by email only (default), only listed in the daily summary, or like any other enquiry. */
  spam?: SpamMode;
  digestHourUtc?: number;
  /** Which summary emails to send. Default daily. */
  digest?: DigestMode;
  /** Start of the notification title. */
  title?: string;
  /** Delete old enquiries after this many days, at least 30. */
  retentionDays?: number;
};

const TTL = 60_000;
const cache = new WeakMap<Store, Map<string, { at: number; value: SiteSettings }>>();

/** Never throws: falls back to the last known settings, then to none. */
export async function loadSettings(store: Store, site: string, opts: { fresh?: boolean; timeoutMs?: number } = {}): Promise<SiteSettings> {
  let sites = cache.get(store);
  if (!sites) cache.set(store, (sites = new Map()));
  const known = sites.get(site);
  if (known && !opts.fresh && Date.now() - known.at < TTL) return known.value;
  try {
    const value = (await withTimeout(opts.timeoutMs ?? 2500, "loading settings", () => store.settings(site))) ?? {};
    sites.set(site, { at: Date.now(), value });
    return value;
  } catch (err) {
    console.error("[herald] could not load settings:", err instanceof Error ? err.message : err);
    return known?.value ?? {};
  }
}

export function applySettings(channels: Channel[], settings: SiteSettings): Channel[] {
  const on = channels.filter((c) => settings.channels?.[c.name]?.enabled !== false);
  // Everything switched off would mean silence, which is never what a contact form wants.
  return (on.length ? on : channels).map((c) => {
    const to = settings.channels?.[c.name]?.to;
    return typeof to === "string" && to.trim() && c.withRecipient ? c.withRecipient(to.trim()) : c;
  });
}

/** By default suspected spam goes by email only when there is email, so a bot can't cost you paid messages. */
export function spamChannels(channels: Channel[], mode: SpamMode = "email"): Channel[] {
  if (mode === "digest") return [];
  const email = channels.filter((c) => c.name === "email");
  return mode === "email" && email.length ? email : channels;
}
