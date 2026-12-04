import { env } from "cloudflare:workers";
import { Client } from "pg";

// The only place the Worker opens a connection to Neon.
//
// One Client per call, closed before the call returns. A Worker can't keep a
// database socket open between requests (each request gets its own I/O), and
// nothing may live in memory between requests anyway, so there is no global
// pool here. Step 06 puts Hyperdrive in front of Neon, which keeps warm
// connections for us; then only the connection string below changes.
//
// Usage, inside a tool:
//   const rows = await withDb(async (db) => (await db.query("select ...", [orgId])).rows);
export async function withDb<T>(work: (db: Client) => Promise<T>): Promise<T> {
  // A secret: `wrangler secret put DATABASE_URL` in production, .dev.vars
  // locally, and a branch made for the run in the tests.
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Add it to .dev.vars locally, or with `wrangler secret put DATABASE_URL`.");
  }

  const client = new Client({ connectionString });

  // A Client is an EventEmitter. If the connection drops while it is idle
  // (Neon restarts, the network blips), it emits "error". With no listener,
  // Node-style emitters throw that as an unhandled error, which fails the
  // whole request. With one, we log it and the query that was waiting
  // rejects normally, so the tool can return a clear, recoverable error.
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "db_connection_error", error: String(error) }));
  });

  try {
    await client.connect();
    return await work(client);
  } finally {
    // Always close, even when the query failed, so no socket is left open.
    // A failure to close is logged, never allowed to hide the real result.
    await client.end().catch((error: unknown) => {
      console.error(JSON.stringify({ event: "db_close_error", error: String(error) }));
    });
  }
}
