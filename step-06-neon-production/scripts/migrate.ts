// npm run db:migrate            the step-06-dev branch
// npm run db:migrate -- --prod  the step-06 branch (production)
//
// Applies the numbered files in db/migrations/ in order, as the owner role,
// and records each one in schema_migrations. The connection strings come from
// .env.migrate (see scripts/owner-url.ts).
//
// Run by Node directly (it strips the TypeScript types), so no build step.
import { Client } from "pg";
import { migrate } from "../db/migrate.ts";
import { readMigrationFiles } from "../db/read-migrations.ts";
import { ownerUrl } from "./owner-url.ts";

const { connectionString, branch } = ownerUrl(process.argv.slice(2));

// Show where we are migrating, without the password.
const target = new URL(connectionString);
console.log(`Migrating ${branch}: ${target.hostname}${target.pathname} as ${target.username}`);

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
