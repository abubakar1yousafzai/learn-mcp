// npm run db:seed -- <your company's org id>
//
// Copies the demo company's sales (loaded by migration 0004) into your own
// company, so your signed-in account has data to ask about. It writes to the
// database in DATABASE_URL: your dev branch from .dev.vars, unless you set
// DATABASE_URL in the shell first (as for db:migrate).
//
// Your company's org id is in the auth database (D1), in the organization
// table. Sign in once, then:
//   npx wrangler d1 execute AUTH_DB --local  --command "select id, name from organization"   (npm run dev)
//   npx wrangler d1 execute AUTH_DB --remote --command "select id, name from organization"   (deployed)
//
// Safe to run again: rows the company already has are left alone.
import { Client } from "pg";
import { seedCompany } from "../db/seed.ts";

const orgId = process.argv[2] ?? "";
if (orgId === "") {
  console.error("Usage: npm run db:seed -- <org id>   (your company's id from the organization table)");
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put your dev branch's connection string in .dev.vars.");
  process.exit(1);
}

const target = new URL(connectionString);
console.log(`Seeding company ${orgId} on ${target.hostname}${target.pathname}`);

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Connection error: ${error.message}`));

try {
  await client.connect();
  const copied = await seedCompany(client, orgId);
  for (const [table, rows] of Object.entries(copied)) console.log(`  ${table.padEnd(12)} ${rows} row(s) copied`);
  console.log("Done.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
