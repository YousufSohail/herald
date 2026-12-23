#!/usr/bin/env node
// Database set-up. Run it once with the database owner's connection string; sites never need that one.
import { addSite, migrate, neonQuery, schemaStatements } from "./postgres.js";

const usage = `Usage:
  herald setup                      Create or update Herald's tables
  herald add-site <site> [--rotate] Create a database login limited to one site, and print its connection string
  herald sql                        Print the table set-up as SQL

setup and add-site read the owner's connection string from HERALD_ADMIN_DATABASE_URL.`;

const [command, site, ...flags] = process.argv.slice(2);

function admin() {
  const url = process.env.HERALD_ADMIN_DATABASE_URL;
  if (!url) { console.error("Set HERALD_ADMIN_DATABASE_URL to the database owner's connection string."); process.exit(1); }
  return { url, query: neonQuery(url) };
}

try {
  if (command === "sql") console.log(schemaStatements.map((s) => `${s};`).join("\n\n"));
  else if (command === "setup") { await migrate(admin().query); console.log("Herald's tables are ready."); }
  else if (command === "add-site" && site) {
    const { url, query } = admin();
    const { role, password } = await addSite(query, site, { rotate: flags.includes("--rotate") });
    const own = new URL(url);
    own.username = role;
    own.password = password;
    console.log(`Add these to the site's environment variables. The password is not shown again.\n\nHERALD_SITE=${site}\nHERALD_DATABASE_URL=${own}`);
  } else { console.log(usage); process.exitCode = command ? 1 : 0; }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
