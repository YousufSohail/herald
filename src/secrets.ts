// Channel keys added in the portal are stored encrypted (AES-256-GCM). The key is in the env vars of the site and is
// different for every site, so neither the database nor another site can read them.
const bytes = (hex: string) => {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("The settings key must be 64 hexadecimal characters");
  return Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
};
const encode = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const importKey = (hex: string) => crypto.subtle.importKey("raw", bytes(hex), "AES-GCM", false, ["encrypt", "decrypt"]);
// Ties the text to its place, so a value copied to another site or channel doesn't open.
const place = (site: string, channel: string) => new TextEncoder().encode(`herald:${site}:${channel}`);

export async function sealSecret(key: string, site: string, channel: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: place(site, channel) }, await importKey(key), new TextEncoder().encode(secret));
  return `v1.${encode(iv)}.${encode(new Uint8Array(text))}`;
}

export async function openSecret(key: string, site: string, channel: string, sealed: string): Promise<string> {
  const [version, iv, text] = sealed.split(".");
  if (version !== "v1" || !iv || !text) throw new Error("Unknown secret format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(iv), additionalData: place(site, channel) }, await importKey(key), decode(text));
  return new TextDecoder().decode(plain);
}
