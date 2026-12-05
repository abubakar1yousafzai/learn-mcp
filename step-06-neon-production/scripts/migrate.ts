// npm run db:migrate
//
// Applies the numbered files in db/migrations/ to the database in
// DATABASE_URL, in order, and records each one in schema_migrations.
//
// DATABASE_URL comes from .dev.vars (your dev branch) unless you set it in
// the shell first, which wins. So the same command migrates any branch:
//   PowerShell:  $env:DATABASE_URL = "<step-06 branch string>"; npm run db:migrate
//
// Run by Node directly (it strips the TypeScript types), so no build step.
import { Client } from "pg";
import { migrate } from "../db/migrate.ts";
import { readMigrationFiles } from "../db/read-migrations.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put your dev branch's connection string in .dev.vars.");
  process.exit(1);
}

// Show where we are migrating, without the password.
const target = new URL(connectionString);
console.log(`Migrating ${target.hostname}${target.pathname} as ${target.username}`);

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Connection error: ${error.message}`));

try {
  await client.connect();
  const files = await readMigrationFiles();
  const { applied, skipped } = await migrate(client, files);
  for (const name of skipped) console.log(`  already ran  ${name}`);
  for (const name of applied) console.log(`  applied      ${name}`);
  console.log(applied.length === 0 ? "Up to date." : `Applied ${applied.length} migration(s).`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
