import { channelsFromEnv } from "./channels.js";
import { deliver, type SendOptions } from "./deliver.js";
import type { Channel, HeraldEvent, NotifyResult } from "./types.js";

export type NotifyOptions = SendOptions & {
  channels?: Channel[];
  /** Pick channels by name, e.g. ["email"]. */
  only?: string[];
  /** Set your own id to make repeated calls for the same thing safe on channels that support it (email). */
  id?: string;
};

/**
 * Sends an event to every channel at once. Never throws: check the result.
 *   await notify({ title: "New signup", fields: { Email: email } });
 * Pass `only` to pick channels by name, e.g. { only: ["telegram"] } for noisy alerts.
 */
export async function notify(e: HeraldEvent, opts: NotifyOptions = {}): Promise<NotifyResult> {
  let channels = opts.channels ?? channelsFromEnv();
  if (opts.only) channels = channels.filter((c) => opts.only!.includes(c.name));
  const id = opts.id ?? crypto.randomUUID();
  const results = await Promise.all(channels.map((c) => deliver(c, e, id, opts)));
  const delivered = results.filter((r) => r.ok).map((r) => r.channel);
  const failed = results.filter((r) => !r.ok).map((r) => r.channel);
  return { ok: delivered.length > 0, delivered, failed };
}
