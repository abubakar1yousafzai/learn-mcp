// npm run db:migrate                        the shared database, step-18-dev branch
// npm run db:migrate -- --staging           the shared database, step-18-staging
// npm run db:migrate -- --prod              the shared database, step-18 (production)
// npm run db:migrate -- --db <BINDING>      one other database (see db/databases.ts)
// npm run db:migrate:all                    EVERY tenant database, dev branches
// npm run db:migrate:all -- --staging       EVERY tenant database, staging
// npm run db:migrate:all -- --prod          EVERY tenant database, production
//
// Applies the numbered files in db/migrations/ in order, as the owner role,
// and records each one in schema_migrations. Every database gets the same
// files (TENANCY.md, section 3), so a dedicated database never drifts from
// the shared one. The connection strings come from .env.migrate (see
// scripts/owner-url.ts).
//
// --all goes through the databases one at a time, shared first, and stops at
// the first one that fails, so you fix it before the others move on. At the
// end it shows where every database stands, and checks that every database
// the tenants table names is one this script knows.
//
// Run by Node directly (it strips the TypeScript types), so no build step.
import { Client } from "pg";
import { DATABASES, type DatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";
import { migrate } from "../db/migrate.ts";
import { readMigrationFiles } from "../db/read-migrations.ts";
import { databaseArg, describe, targetOf, type OwnerTarget, ownerUrlFor } from "./owner-url.ts";

const args = process.argv.slice(2);
const env = targetOf(args);
const all = args.includes("--all");

// Shared first: it holds the tenants table the Worker reads on every request.
const databases: DatabaseBinding[] = all
  ? [SHARED_DATABASE, ...(Object.keys(DATABASES) as DatabaseBinding[]).filter((name) => name !== SHARED_DATABASE)]
  : [databaseArg(args)];

// Read every string before touching any database, so a missing one stops the
// run before anything has changed, not halfway through.
const targets = databases.map((database) => ownerUrlFor(database, env));
const files = await readMigrationFiles();
const latest = files.map((file) => file.name).sort().at(-1) ?? "(none)";

async function withClient<T>(target: OwnerTarget, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: target.connectionString });
  client.on("error", (error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const done: string[] = [];
for (const target of targets) {
  console.log(`Migrating ${describe(target)}`);
  try {
    const { applied, skipped } = await withClient(target, (client) => migrate(client, files));
    for (const name of skipped) console.log(`  already ran  ${name}`);
    for (const name of applied) console.log(`  applied      ${name}`);
    console.log(applied.length === 0 ? "  Up to date." : `  Applied ${applied.length} migration(s).`);
    done.push(target.database);
  } catch (error) {
    console.error(`  FAILED: ${error instanceof Error ? error.message : error}`);
    const notRun = targets.map((t) => t.database).filter((name) => !done.includes(name) && name !== target.database);
    if (notRun.length > 0) console.error(`  Not migrated, because this one failed: ${notRun.join(", ")}`);
    process.exit(1);
  }
}

if (all) {
  console.log(`\nEvery database is at ${latest}: ${done.join(", ")}.`);

  // A company whose row names a database this script doesn't migrate would
  // be served from a schema nobody keeps up to date. The owner reads every
  // row (it bypasses row-level security on Neon).
  const shared = targets.find((target) => target.database === SHARED_DATABASE);
  if (shared) {
    const { rows } = await withClient(shared, (client) =>
      client.query<{ database_binding: string; companies: number }>(
        `select database_binding, count(*)::int as companies from tenants
          where database_binding is not null group by database_binding order by database_binding`,
      ),
    );
    const unknown = rows.filter((row) => !Object.hasOwn(DATABASES, row.database_binding));
    for (const row of rows) console.log(`  ${row.database_binding}: ${row.companies} company(ies) in the tenants table`);
    if (unknown.length > 0) {
      console.error(`The tenants table names databases not in db/databases.ts: ${unknown.map((r) => r.database_binding).join(", ")}`);
      process.exitCode = 1;
    }
  }
}
