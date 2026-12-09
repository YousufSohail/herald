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

export type Channel = { name: string; send(e: HeraldEvent): Promise<void> };

export type NotifyResult = { ok: boolean; delivered: string[]; failed: string[] };
