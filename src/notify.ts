import { channelsFromEnv } from "./channels.js";
import type { Channel, HeraldEvent, NotifyResult } from "./types.js";

/**
 * Sends an event to every channel at once. Never throws: check the result.
 *   await notify({ title: "New signup", fields: { Email: email } });
 * Pass `only` to pick channels by name, e.g. { only: ["telegram"] } for noisy alerts.
 */
export async function notify(e: HeraldEvent, opts: { channels?: Channel[]; only?: string[] } = {}): Promise<NotifyResult> {
  let channels = opts.channels ?? channelsFromEnv();
  if (opts.only) channels = channels.filter((c) => opts.only!.includes(c.name));
  const results = await Promise.allSettled(channels.map((c) => c.send(e)));
  const delivered: string[] = [], failed: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") delivered.push(channels[i].name);
    else { failed.push(channels[i].name); console.error(`[herald] ${channels[i].name} failed:`, r.reason); }
  });
  return { ok: delivered.length > 0, delivered, failed };
}
