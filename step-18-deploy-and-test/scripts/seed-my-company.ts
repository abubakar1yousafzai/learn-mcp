// npm run db:seed -- <your company's org id>          dev branches
// npm run db:seed -- <your company's org id> --staging   staging
// npm run db:seed -- <your company's org id> --prod   production
//
// Copies the demo company's sales (loaded by migration 0004) into your own
// company, so your signed-in account has data to ask about. It writes as the
// owner role, with the connection strings in .env.migrate (see
// scripts/owner-url.ts).
//
// It writes to the company's own database: it reads the company's tenants
// row in the shared database first (npm run db:tenant sets it), so an
// enterprise company is seeded in its dedicated database, never in the
// shared one. Set the tier before you seed.
//
// Your company's org id is in the auth database (D1), in the organization
// table. Sign in once, then:
//   npx cf d1 query <AUTH_DB id> --local --sql "select id, name from organization"   (npm run dev)
//   npx cf d1 query <AUTH_DB id> --sql "select id, name from organization"           (deployed)
// The id is AUTH_DB's id in cloudflare.config.ts (cf takes the id, not the
// name, and reads the remote database unless you add --local).
//
// Safe to run again: rows the company already has are left alone.
import { Client } from "pg";
import { isDatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";
import { seedCompany } from "../db/seed.ts";
import { describe, targetOf, type OwnerTarget, ownerUrlFor } from "./owner-url.ts";

const args = process.argv.slice(2);
const orgId = args.find((arg) => !arg.startsWith("--")) ?? "";
if (orgId === "") {
  console.error("Usage: npm run db:seed -- <org id> [--staging | --prod]   (your company's id from the organization table)");
  process.exit(1);
}
const env = targetOf(args);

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

try {
  // Where does this company live?
  const shared = ownerUrlFor(SHARED_DATABASE, env);
  const binding = await withClient(shared, async (client) => {
    const { rows } = await client.query<{ database_binding: string | null }>(
      "select database_binding from tenants where org_id = $1",
      [orgId],
    );
    return rows[0]?.database_binding ?? SHARED_DATABASE;
  });
  if (!isDatabaseBinding(binding)) throw new Error(`The tenants row names ${binding}, which db/databases.ts doesn't list.`);

  const target = binding === SHARED_DATABASE ? shared : ownerUrlFor(binding, env);
  console.log(`Seeding company ${orgId} in ${describe(target)}`);
  const copied = await withClient(target, (client) => seedCompany(client, orgId));
  for (const [table, rows] of Object.entries(copied)) console.log(`  ${table.padEnd(12)} ${rows} row(s) copied`);
  console.log("Done.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
