"use client";
// Headless client side: bring your own markup and styles.
//   const { state, onSubmit } = useContactForm("/api/contact/");
//   <form onSubmit={onSubmit}> ...name, email, message inputs... <Honeypot /> </form>
import { useRef, useState, type FormEvent } from "react";

export type ContactState = "idle" | "sending" | "sent" | "error" | "rate_limited";

export function useContactForm(endpoint: string, extra: () => Record<string, string> = () => ({})) {
  const [state, setState] = useState<ContactState>("idle");
  const started = useRef(Date.now());

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = { ...Object.fromEntries(new FormData(form)), ...extra(), _t: String(started.current), page: location.pathname };
    setState("sending");
    try {
      const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
      if (res.status === 429) return setState("rate_limited");
      if (!res.ok) throw new Error(String(res.status));
      setState("sent");
      form.reset();
    } catch {
      setState("error");
    }
  }

  return { state, setState, onSubmit };
}

/** Hidden field that only bots fill in. */
export function Honeypot({ name = "company" }: { name?: string }) {
  return <input name={name} tabIndex={-1} autoComplete="off" aria-hidden="true" style={{ position: "absolute", left: "-9999px", width: 1, height: 1, opacity: 0 }} />;
}
