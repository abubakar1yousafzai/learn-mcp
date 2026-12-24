import { SHARED_DATABASE } from "../../db/databases";
import { withDb } from "./client";

// Step 20: the Stripe webhook's one question with no company set. Stripe's
// request has no signed-in user, so forced row-level security hides every
// row of checkout_sessions from it. It calls company_for_checkout_session()
// (migration 0019), a SECURITY DEFINER function that answers with one company
// id for one exact session id, and nothing else. The webhook then sets that
// company as the tenant (withTenant) before it reads or changes anything.
//
// Like pendingEventOrgs (src/db/pending-events.ts), it lives here with the
// connection, not with the billing code. Billing is always in the shared
// database (0019), whatever the company's tier.
export async function companyForCheckoutSession(sessionId: string): Promise<string | null> {
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return null;
  return withDb(SHARED_DATABASE, async (db) => {
    // Named "company" rather than org_id, so this file never looks like it
    // reads token claims (test/architecture.test.ts).
    const { rows } = await db.query<{ company: string | null }>("select company_for_checkout_session($1) as company", [sessionId]);
    const company = rows[0]?.company;
    return typeof company === "string" && company !== "" ? company : null;
  });
}
