// Shared by the browser and the server.
export type FormValues = Record<string, string | string[]>;

/** Hidden field that only bots should fill in. A name no browser or password manager recognises. */
export const HONEYPOT = "_hp";

/** Like Object.fromEntries(form), but a field with several values (checkboxes, multi-select) keeps all of them. */
export function readForm(form: FormData): FormValues {
  const out: FormValues = {};
  for (const key of new Set(form.keys())) {
    const values = form.getAll(key).map((v) => (typeof v === "string" ? v : v.name));
    out[key] = values.length > 1 ? values : values[0];
  }
  return out;
}

export function randomId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  // randomUUID is missing on plain http pages and older browsers.
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
}
