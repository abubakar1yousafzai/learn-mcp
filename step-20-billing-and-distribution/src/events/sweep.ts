import { DATABASES, type DatabaseBinding } from "../../db/databases";
import { errorForLog } from "../db/log-error";
import { pendingEventOrgs } from "../db/pending-events";
import { EVENT_SWEEPER_USER } from "../schemas/events";
import { publishEventsFor } from "./publish";

// The outbox sweeper (step 15), run every 30 minutes by the cron trigger in
// cloudflare.config.ts (src/index.ts, scheduled()).
//
// The transactional outbox makes an event as safe as its order, but the
// queue message that starts its delivery is sent after the commit, and that
// send can fail, or the Worker can stop right between the two. The sweeper
// closes that gap: in every company database it asks which companies have
// events still unpublished a minute after they were written, and sends one
// message for each. Delivery is idempotent (src/events/consume.ts), so a
// message for events already on their way does no harm.
//
// It acts for no person, so it runs under its own service identity (book
// lesson 20.14): the envelope's user is "service:event-sweeper", which every
// log line shows. It never reads an event itself, only company ids, and it
// grants nothing: the consumer checks each subscriber's own membership as
// for any message.
export async function sweepOutbox(requestId: string): Promise<void> {
  for (const database of Object.keys(DATABASES) as DatabaseBinding[]) {
    let orgIds: string[];
    try {
      orgIds = await pendingEventOrgs(database);
    } catch (error) {
      // One database down doesn't stop the others; the next run tries again.
      console.error(JSON.stringify({ event: "event_sweep_error", database, requestId, error: errorForLog(error) }));
      continue;
    }
    if (orgIds.length === 0) continue;
    try {
      await publishEventsFor(orgIds.map((orgId) => ({ orgId, userId: EVENT_SWEEPER_USER, requestId })));
    } catch (error) {
      console.error(JSON.stringify({ event: "event_sweep_send_error", database, requestId, error: errorForLog(error) }));
      continue;
    }
    console.log(JSON.stringify({ event: "event_sweep", actor: EVENT_SWEEPER_USER, database, requestId, companies: orgIds.length }));
  }
}
