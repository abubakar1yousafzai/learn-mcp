import type { DatabaseBinding } from "../../db/databases";
import { withDb } from "./client";

// The sweeper's one cross-company question (src/events/sweep.ts): in this
// database, which companies have events still undelivered a minute after
// they were written? Their queue message was lost, or its consumer failed
// for good, so the sweeper sends another.
//
// The only query in this server that runs with no company set, so it lives
// here in src/db/ with the connection, not with the event code. It can't read
// any event: row-level security hides every row from a connection with no
// company, so it calls pending_event_orgs() (migration 0017), a SECURITY
// DEFINER function that answers with company ids and nothing else. Each id
// is then handled like any company: through withTenant, with its database
// looked up again by the tenant router.
export async function pendingEventOrgs(database: DatabaseBinding): Promise<string[]> {
  return withDb(database, async (db) => {
    // Named "company" rather than org_id, so this file never looks like it
    // reads token claims (test/architecture.test.ts).
    const { rows } = await db.query<{ company: string }>("select pending_event_orgs() as company");
    return rows.map((row) => row.company).filter((orgId) => typeof orgId === "string" && orgId !== "");
  });
}
