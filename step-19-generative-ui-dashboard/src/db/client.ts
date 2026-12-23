import { env } from "cloudflare:workers";
import { Client } from "pg";
import { type DatabaseBinding, isDatabaseBinding } from "../../db/databases";
import { inSpan } from "../observability/span";
import { errorForLog } from "./log-error";

// The only place the Worker opens a connection to Neon.
//
// Through Hyperdrive, as the connector role stockroom_app (no BYPASSRLS, no
// schema changes). The Worker holds no connection string or password of its
// own: the HYPERDRIVE binding hands it a short-lived local one that leads to
// Hyperdrive's pool, which keeps warm connections to the step-19 branch.
//
// One Client per call, closed before the call returns. A Worker can't keep a
// database socket open between requests (each request gets its own I/O), and
// nothing may live in memory between requests anyway. That is cheap now:
// "connecting" reaches Hyperdrive next to the Worker, not Neon across the
// internet, so there is no TLS and login round trip to Neon per call.
//
// Where each binding leads (HYPERDRIVE shown; HYPERDRIVE_ENTERPRISE_1 is the
// same in the enterprise company's own Neon project):
//   deployed   Hyperdrive config learn-mcp-step-19-db (query caching off),
//              then the step-19 branch
//   npm run dev  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in
//              .env: the step-19-dev branch, straight from your machine
//   npm test   the branch made for the run (vitest.config.ts)
// All three connect as stockroom_app, so local runs obey the same grants.
//
// Tools never call withDb: they call forTenant (src/db/tenant.ts), which
// wraps it in a transaction with the company set. Only src/db/ imports this
// file (test/architecture.test.ts checks).

// Where the connection string comes from: the Hyperdrive binding of the
// database asked for (db/databases.ts lists them). A function on an object,
// so one test (the query check in test/data-matrix.test.ts) can point the
// tools at a role that bypasses row-level security, to prove every query
// also filters by company on its own. Nothing else changes it.
export const connection = {
  url: (database: DatabaseBinding): string | undefined => env[database]?.connectionString,
};

// Opens one connection to the database whose Hyperdrive binding is named.
// Only src/db/ calls this; tools go through forTenant, which asks the tenant
// router which database the company uses.
export async function withDb<T>(database: DatabaseBinding, work: (db: Client) => Promise<T>): Promise<T> {
  // The type already says so; this guards a name that came from data.
  if (!isDatabaseBinding(database)) throw new Error(`${String(database)} is not one of this server's databases.`);
  const connectionString = connection.url(database);
  if (!connectionString) {
    throw new Error(`The ${database} binding is missing. Check the hyperdrive entries in cloudflare.config.ts.`);
  }

  const client = new Client({ connectionString });

  // A Client is an EventEmitter. If the connection drops while it is idle
  // (Neon restarts, the network blips), it emits "error". With no listener,
  // Node-style emitters throw that as an unhandled error, which fails the
  // whole request. With one, we log it and the query that was waiting
  // rejects normally, so the tool can return a clear, recoverable error.
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "db_connection_error", error: errorForLog(error) }));
  });

  // Step 17: one span per connection ("db <binding>"), with the connect
  // time as its own child span, so a trace shows whether a slow call waited
  // on Neon itself or on reaching it. The binding name only: never the SQL,
  // its values or the connection string.
  try {
    return await inSpan(`db ${database}`, { "db.system": "postgresql", "db.binding": database }, async () => {
      await inSpan("db connect", { "db.binding": database }, () => client.connect());
      return work(client);
    });
  } finally {
    // Always close, even when the query failed, so no socket is left open.
    // A failure to close is logged, never allowed to hide the real result.
    await client.end().catch((error: unknown) => {
      console.error(JSON.stringify({ event: "db_close_error", error: errorForLog(error) }));
    });
  }
}
