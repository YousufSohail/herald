/** Anything worth telling you about: a contact form message, a signup, a daily visitor summary. */
export type HeraldEvent = {
  /** First line / email subject, e.g. "New contact · example.com". */
  title: string;
  /** Free text, e.g. the visitor's message. */
  body?: string;
  /** Key/value lines shown above the body, e.g. { Visitors: "128", "Top page": "/writing" }. */
  fields?: Record<string, string>;
  /** Optional link shown at the end. */
  url?: string;
  /** Email only: where replies go, e.g. the visitor's address. */
  replyTo?: string;
};

export type SendContext = {
  /** Aborted when the send times out. Pass it to fetch. */
  signal?: AbortSignal;
  /** Stable id of this notification, the same on every retry. Use it as an idempotency key where the service has one. */
  id?: string;
};

export type Channel = {
  name: string;
  send(e: HeraldEvent, ctx?: SendContext): Promise<void>;
  /** True when the service drops a repeat of the same ctx.id, so retrying after a timeout can't send twice. */
  idempotent?: boolean;
  /** Same channel, other recipient. Lets the Herald portal change who is notified. */
  withRecipient?(to: string): Channel;
};

export type NotifyResult = { ok: boolean; delivered: string[]; failed: string[] };
