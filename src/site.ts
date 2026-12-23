/** Site names are shared with the database, where each site can only see its own rows. */
export const SITE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function resolveSite(site?: string): string | null {
  const s = site ?? process.env.HERALD_SITE;
  if (!s) return null;
  if (!SITE_NAME.test(s)) { console.error(`[herald] invalid site name "${s}": use lower-case letters, digits and dashes`); return null; }
  return s;
}
