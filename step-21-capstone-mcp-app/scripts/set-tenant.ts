// npm run db:tenant -- <org id>                                   show where it lives
// npm run db:tenant -- <org id> enterprise --db <BINDING> [--prod]  give it its own database
// npm run db:tenant -- <org id> shared [--prod]                     back to the shared tables
//
// Writes the company's row in the tenants table (migration 0002), in the
// shared database, as the owner. This is an operator's job: no tool can do
// it, and the Worker's role can only read the table.
//
// Stockroom Inventory has no enterprise database yet (db/databases.ts), so
// today this only shows where a company lives; "enterprise" is refused until
// a dedicated database is added.
//
// It refuses to move a company that already has data where it is now:
// moving rows between databases isn't built, and flipping the row alone would
// make that data disappear from the company's view.
import { Client } from "pg";
import { DATABASES, type DatabaseBinding, isDatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";
import { databaseArg, describe, targetOf, type OwnerTarget, ownerUrlFor } from "./owner-url.ts";

const args = process.argv.slice(2);
const [orgId = "", tier] = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--db");
if (orgId === "" || (tier !== undefined && tier !== "shared" && tier !== "enterprise")) {
  console.error("Usage: npm run db:tenant -- <org id> [shared | enterprise --db <BINDING>] [--prod]");
  process.exit(1);
}
const env = targetOf(args);

// The tier a configured database is for, widened to both tiers: today's list
// (db/databases.ts) holds only the shared database.
const tierOf = (binding: DatabaseBinding): "shared" | "enterprise" => DATABASES[binding].tier;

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

// The company's business tables. Each new business table is added here, so
// a company with data is never moved away from it.
const BUSINESS_TABLES = ["company_settings"] as const;

// How many business rows the company has in one database (the owner sees
// all rows). The table names are the fixed list above, never input.
async function rowsIn(database: DatabaseBinding): Promise<number> {
  return withClient(ownerUrlFor(database, env), async (client) => {
    let total = 0;
    for (const table of BUSINESS_TABLES) {
      const { rows } = await client.query<{ n: number }>(`select count(*)::int as n from ${table} where org_id = $1`, [orgId]);
      total += rows[0]?.n ?? 0;
    }
    return total;
  });
}

try {
  const shared = ownerUrlFor(SHARED_DATABASE, env);
  const current = await withClient(shared, async (client) => {
    const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
      "select tier, database_binding from tenants where org_id = $1",
      [orgId],
    );
    return rows[0];
  });
  const from: DatabaseBinding = isDatabaseBinding(current?.database_binding) ? current.database_binding : SHARED_DATABASE;
  console.log(`Company ${orgId} is now ${current?.tier ?? "shared (no row)"}, in ${from}.`);
  if (tier === undefined) process.exit(0);

  let to: DatabaseBinding = SHARED_DATABASE;
  if (tier === "enterprise") {
    to = databaseArg(args);
    if (tierOf(to) !== "enterprise") {
      console.error("An enterprise company needs --db with a dedicated database's binding (see db/databases.ts).");
      process.exit(1);
    }
  }
  if (to === from) {
    console.log("Nothing to change.");
    process.exit(0);
  }

  const leftBehind = await rowsIn(from);
  if (leftBehind > 0) {
    console.error(`Refused: the company has ${leftBehind} business row(s) in ${from}. Moving data isn't built.`);
    process.exit(1);
  }

  await withClient(shared, (client) =>
    client.query(
      `insert into tenants (org_id, tier, database_binding) values ($1, $2, $3)
       on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding, updated_at = now()`,
      [orgId, tier, tier === "enterprise" ? to : null],
    ),
  );
  console.log(`Done: ${orgId} is ${tier}, in ${to} (row written in ${describe(shared)}).`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
