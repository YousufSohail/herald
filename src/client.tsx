"use client";
// Headless client side: bring your own markup and styles.
//   const { state, onSubmit } = useContactForm("/api/contact/");
//   <form onSubmit={onSubmit}> ...name, email, message inputs... <Honeypot /> </form>
import { useEffect, useRef, useState, type FormEvent } from "react";
import { HONEYPOT, randomId, readForm, type FormValues } from "./form.js";

export type ContactState = "idle" | "sending" | "sent" | "error" | "rate_limited";

export function useContactForm(endpoint: string, extra: () => FormValues = () => ({})) {
  const [state, setState] = useState<ContactState>("idle");
  const started = useRef<number | null>(null);
  // Kept until a send succeeds, so pressing Send again after an error can't create a second enquiry.
  const id = useRef<string | null>(null);

  useEffect(() => { started.current = performance.now(); }, []);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    id.current ??= randomId();
    const data: FormValues = { ...readForm(new FormData(form)), ...extra(), page: location.pathname, _id: id.current };
    // Time spent, measured on one clock. The visitor's clock and the server's can differ by hours.
    if (started.current !== null) data._elapsed = String(Math.round(performance.now() - started.current));
    setState("sending");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45_000);
    try {
      const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data), signal: ctl.signal });
      if (res.status === 429) return setState("rate_limited");
      if (!res.ok) throw new Error(String(res.status));
      id.current = null;
      setState("sent");
      form.reset();
    } catch {
      setState("error");
    } finally {
      clearTimeout(timer);
    }
  }

  return { state, setState, onSubmit };
}

/** Hidden field that only bots fill in. The data attributes ask password managers to leave it alone. */
export function Honeypot({ name = HONEYPOT }: { name?: string }) {
  return (
    <input name={name} type="text" tabIndex={-1} autoComplete="off" aria-hidden="true" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
      style={{ position: "absolute", left: "-9999px", width: 1, height: 1, opacity: 0 }} />
  );
}
