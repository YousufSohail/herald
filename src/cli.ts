#!/usr/bin/env node
// Database set-up. Run it once with the database owner's connection string; sites never need that one.
import { addPortal, addSite, migrate, neonQuery, schemaStatements } from "./postgres.js";

const usage = `Usage:
  herald setup                      Create or update Herald's tables
  herald add-site <site> [--rotate] Create a database login limited to one site, and print its connection string
  herald add-portal [--rotate]      Create the database login for the Herald portal, and print its connection string
  herald sql                        Print the table set-up as SQL

setup, add-site and add-portal read the owner's connection string from HERALD_ADMIN_DATABASE_URL.`;

const [command, ...rest] = process.argv.slice(2);
const site = rest.find((a) => !a.startsWith("--")), rotate = rest.includes("--rotate");

function admin() {
  const url = process.env.HERALD_ADMIN_DATABASE_URL;
  if (!url) { console.error("Set HERALD_ADMIN_DATABASE_URL to the database owner's connection string."); process.exit(1); }
  return { url, query: neonQuery(url) };
}

function connectionString(url: string, login: { role: string; password: string }) {
  const own = new URL(url);
  own.username = login.role;
  own.password = login.password;
  return own;
}

try {
  if (command === "sql") console.log(schemaStatements.map((s) => `${s};`).join("\n\n"));
  else if (command === "setup") { await migrate(admin().query); console.log("Herald's tables are ready."); }
  else if (command === "add-site" && site) {
    const { url, query } = admin();
    const own = connectionString(url, await addSite(query, site, { rotate }));
    console.log(`Add these to the site's environment variables. The password is not shown again.\n\nHERALD_SITE=${site}\nHERALD_DATABASE_URL=${own}`);
  } else if (command === "add-portal") {
    const { url, query } = admin();
    console.log(`Add this to the portal's environment variables. The password is not shown again.\n\nHERALD_DATABASE_URL=${connectionString(url, await addPortal(query, { rotate }))}`);
  } else { console.log(usage); process.exitCode = command ? 1 : 0; }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
