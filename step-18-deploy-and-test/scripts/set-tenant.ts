// npm run db:tenant -- <org id>                                   show where it lives
// npm run db:tenant -- <org id> enterprise --db <BINDING> [--staging | --prod]  give it its own database
// npm run db:tenant -- <org id> shared [--staging | --prod]                     back to the shared tables
//
// Writes the company's row in the tenants table (migration 0007), in the
// shared database, as the owner. This is an operator's job: no tool can do
// it, and the Worker's role can only read the table.
//
// It refuses to move a company that already has data where it is now:
// moving rows between databases isn't built in this step (TENANCY.md,
// section 6), and flipping the row alone would make that data disappear
// from the company's view. Set the tier first, then seed (npm run db:seed).
import { Client } from "pg";
import { DATABASES, type DatabaseBinding, isDatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";
import { databaseArg, describe, targetOf, type OwnerTarget, ownerUrlFor } from "./owner-url.ts";

const args = process.argv.slice(2);
const [orgId = "", tier] = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--db");
if (orgId === "" || (tier !== undefined && tier !== "shared" && tier !== "enterprise")) {
  console.error("Usage: npm run db:tenant -- <org id> [shared | enterprise --db <BINDING>] [--staging | --prod]");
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

// How many orders the company has in one database (the owner sees all rows).
async function ordersIn(database: DatabaseBinding): Promise<number> {
  return withClient(ownerUrlFor(database, env), async (client) => {
    const { rows } = await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId]);
    return rows[0]?.n ?? 0;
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
    if (DATABASES[to].tier !== "enterprise") {
      console.error("An enterprise company needs --db with a dedicated database's binding (see db/databases.ts).");
      process.exit(1);
    }
  }
  if (to === from) {
    console.log("Nothing to change.");
    process.exit(0);
  }

  const leftBehind = await ordersIn(from);
  if (leftBehind > 0) {
    console.error(`Refused: the company has ${leftBehind} order(s) in ${from}. Moving data isn't built in this step.`);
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
