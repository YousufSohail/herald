// What Herald needs from storage. src/postgres.ts is the built-in implementation.
import type { SiteSettings } from "./settings.js";
import type { HeraldEvent } from "./types.js";

export type Submission = {
  /** UUID. Saving the same id twice keeps the first copy. */
  id: string;
  site: string;
  name: string;
  email: string;
  message: string;
  /** Everything the form sent, untouched, including fields that aren't forwarded. */
  data: Record<string, unknown>;
  /** The notification as sent, so a retry sends exactly the same thing. */
  event: HeraldEvent;
  /** Why it looks like spam, or null. */
  spam: string | null;
};

/**
 * pending: will be retried. failed: gave up.
 * unconfirmed: no answer from the service, not retried because another channel delivered and a retry could send twice.
 * skipped: the channel was switched off before it went out.
 */
export type DeliveryStatus = "pending" | "delivered" | "failed" | "unconfirmed" | "skipped";

export type DeliveryUpdate = { channel: string; status: DeliveryStatus; error?: string; retryInMs?: number };

export type ClaimedDelivery = {
  submissionId: string;
  channel: string;
  /** Including the attempt this claim is for. */
  attempts: number;
  /** 0, then one more each time someone presses "Send again", so the service doesn't drop it as a repeat. */
  round: number;
  event: HeraldEvent;
  /** True when another channel already delivered this enquiry. */
  deliveredElsewhere: boolean;
};

export type SummaryItem = { name: string; email: string; createdAt: Date };
export type Summary = {
  received: number;
  spam: number;
  spamItems: SummaryItem[];
  /** The newest real enquiries of the period, at most 20. */
  recent: SummaryItem[];
  /** Unanswered enquiries of the last 30 days that no channel has delivered. At most 20 listed. */
  undelivered: number;
  undeliveredItems: SummaryItem[];
  /** Problems per channel, last 30 days. */
  channels: { channel: string; pending: number; failed: number; unconfirmed: number; lastError: string | null }[];
};

export type SiteReport = { channels: { name: string; canChangeRecipient: boolean }[]; version?: string };

export interface Store {
  /**
   * Saves the enquiry and one delivery per channel in one step. The deliveries count as being sent right now,
   * so claim() leaves them alone until the lease runs out. Returns created: false when the id already exists.
   */
  save(s: Submission, channels: string[]): Promise<{ created: boolean }>;
  record(site: string, submissionId: string, updates: DeliveryUpdate[]): Promise<void>;
  /** Adds deliveries for recent enquiries that were saved while no channel was set up. */
  enqueueMissing(site: string, channels: string[], spamChannels: string[]): Promise<void>;
  /** Takes deliveries that are due, so that no other run picks up the same ones. */
  claim(site: string, channels: string[], opts: { limit: number; maxAttempts: number }): Promise<ClaimedDelivery[]>;
  /** Stops waiting deliveries on channels that were switched off in the settings. */
  skip(site: string, channels: string[]): Promise<void>;
  summary(site: string, since: Date): Promise<Summary>;
  /**
   * True when an unanswered enquiry hasn't reached you after 30 minutes, or a recent delivery keeps failing.
   * Used for problems-only summaries. Without it, Herald looks at summary().undelivered.
   */
  hasProblems?(site: string): Promise<boolean>;
  /** Returns the start of the period to report, or null when today's summary was sent or is being sent. */
  claimDigest(site: string, day: string): Promise<{ since: Date } | null>;
  finishDigest(site: string, day: string, sent: boolean): Promise<void>;
  /** Deletes enquiries older than this many days, except real ones that no channel delivered. */
  prune(site: string, days: number): Promise<number>;
  settings(site: string): Promise<SiteSettings | null>;
  /** Tells the portal that the scheduled job ran and which channels this site has keys for. */
  report(site: string, info: SiteReport): Promise<void>;
}
