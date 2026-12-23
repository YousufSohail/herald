// One send to one channel, with a timeout and a short retry. Never throws.
import type { Channel, HeraldEvent } from "./types.js";

/** Thrown by channels when the service answered with an error status. */
export class ChannelError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ChannelError"; }
}

export type SendOptions = {
  /** Give up on one attempt after this long. Default 10 seconds. */
  timeoutMs?: number;
  /** Immediate extra attempts after a temporary failure. Default 1. */
  retries?: number;
  retryDelayMs?: number;
};

export type SendResult =
  | { channel: string; ok: true }
  /** ambiguous: no answer came back, so the message may or may not have gone out. */
  | { channel: string; ok: false; error: string; ambiguous: boolean };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Rejects after ms, even if the work ignores the abort signal. */
export async function withTimeout<T>(ms: number, label: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error(`${label} timed out after ${ms} ms`)); ctl.abort(); }, ms);
  });
  try {
    return await Promise.race([work(ctl.signal), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

export async function deliver(c: Channel, e: HeraldEvent, id: string, opts: SendOptions = {}): Promise<SendResult> {
  const { timeoutMs = 10_000, retries = 1, retryDelayMs = 500 } = opts;
  let ambiguous = false;
  for (let attempt = 0; ; attempt++) {
    try {
      await withTimeout(timeoutMs, c.name, async (signal) => c.send(e, { signal, id }));
      return { channel: c.name, ok: true };
    } catch (err) {
      const status = err instanceof ChannelError ? err.status : undefined;
      // Without a status we never got an answer. Once that has happened, the outcome stays uncertain.
      if (status === undefined) ambiguous = true;
      const temporary = status === undefined || status === 429 || status >= 500;
      const mayDuplicate = ambiguous && !c.idempotent;
      if (attempt < retries && temporary && !mayDuplicate) { await sleep(retryDelayMs); continue; }
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      console.error(`[herald] ${c.name} failed: ${error}`);
      return { channel: c.name, ok: false, error, ambiguous };
    }
  }
}
