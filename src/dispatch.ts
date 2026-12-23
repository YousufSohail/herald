// Decides what a send result means for the delivery log.
import type { SendResult } from "./deliver.js";
import type { DeliveryUpdate, Store } from "./store.js";
import type { Channel } from "./types.js";

export const MAX_ATTEMPTS = 14;

/** 5 min, 10, 20, 40, 80, 160, 320, then every 6 hours: about two days in total. */
export const backoffMs = (attempts: number) => Math.min(5 * 2 ** Math.max(0, attempts - 1), 360) * 60_000;

export function toUpdate(r: SendResult, o: { channel?: Channel; attempts: number; deliveredElsewhere: boolean }): DeliveryUpdate {
  if (r.ok) return { channel: r.channel, status: "delivered" };
  if (r.ambiguous && !o.channel?.idempotent && o.deliveredElsewhere) return { channel: r.channel, status: "unconfirmed", error: r.error };
  if (o.attempts >= MAX_ATTEMPTS) return { channel: r.channel, status: "failed", error: r.error };
  return { channel: r.channel, status: "pending", error: r.error, retryInMs: backoffMs(o.attempts) };
}

/** A lost record would make a later run send again, so try twice. Never throws. */
export async function record(store: Store, site: string, id: string, updates: DeliveryUpdate[]) {
  for (let i = 0; i < 2; i++) {
    try { return await store.record(site, id, updates); }
    catch (err) { if (i) console.error(`[herald] could not record deliveries of ${id}:`, err instanceof Error ? err.message : err); }
  }
}

/** Suspected spam goes by email only when there is email, so a bot can't cost you paid messages. */
export const spamChannels = (channels: Channel[]) => {
  const email = channels.filter((c) => c.name === "email");
  return email.length ? email : channels;
};
