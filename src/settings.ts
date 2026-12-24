// Per-site settings, edited in the Herald portal and stored in herald.sites. Channels come from env vars, from the
// portal, or both: the portal's version wins, and the env vars are the backup when the database can't be reached.
import { buildChannel, type ChannelConfig } from "./channels.js";
import { withTimeout } from "./deliver.js";
import { openSecret } from "./secrets.js";
import type { Store } from "./store.js";
import type { Channel } from "./types.js";

export type SpamMode = "email" | "digest" | "all";

export type SiteSettings = {
  /** sealed is the channel's key, encrypted with HERALD_SETTINGS_KEY. Without it, only an env var channel is adjusted. */
  channels?: Record<string, { enabled?: boolean; to?: string; config?: ChannelConfig; sealed?: string }>;
  /** Suspected spam: by email only (default), only listed in the daily summary, or like any other enquiry. */
  spam?: SpamMode;
  digestHourUtc?: number;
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

/** Adds the channels set up in the portal to those from the env vars. A channel that can't be read is left as it was. */
export async function portalChannels(env: Channel[], settings: SiteSettings, site: string, key = process.env.HERALD_SETTINGS_KEY) {
  const channels = [...env], problems: Record<string, string> = {};
  for (const [name, c] of Object.entries(settings.channels ?? {})) {
    if (!c?.sealed) continue;
    try {
      if (!key) throw new Error("HERALD_SETTINGS_KEY is not set on this site");
      const secret = await openSecret(key, site, name, c.sealed).catch(() => { throw new Error("HERALD_SETTINGS_KEY doesn't match the portal"); });
      const channel = buildChannel(name, secret, { ...c.config, to: c.to });
      const i = channels.findIndex((x) => x.name === name);
      if (i < 0) channels.push(channel); else channels[i] = channel;
    } catch (err) {
      problems[name] = err instanceof Error ? err.message : String(err);
      console.error(`[herald] channel ${name} from the portal is not usable: ${problems[name]}`);
    }
  }
  return { channels, problems };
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
