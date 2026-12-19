import { env } from "cloudflare:workers";
import { errorForLog } from "../db/log-error";
import { inSpan } from "../observability/span";
import type { EventMessage } from "../schemas/events";
import type { TenantEnvelope } from "../tenant/names";

// The only code that sends to the EVENTS queue (test/architecture.test.ts).
//
// Called right AFTER the transaction that wrote events to the outbox has
// committed, never inside it: a message sent before the commit could be
// consumed before the events exist (or for an order that then rolls back).
//
// It never throws. The events are already safe in the outbox, so a failed
// send only delays them: the sweeper (src/events/sweep.ts) finds events still
// undelivered a minute later and sends for them. That way a queue hiccup
// never turns a saved order into an error the model would retry (and so
// order twice).
export async function publishEvents(tenant: TenantEnvelope): Promise<void> {
  const message: EventMessage = { tenant: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId } };
  try {
    // Step 17: a span per send (ids only, as in every log line).
    await inSpan("queue send EVENTS", { "messaging.destination": "EVENTS", "messaging.batch.message_count": 1 }, () => env.EVENTS.send(message));
  } catch (error) {
    // Ids only, as in every log line.
    console.error(JSON.stringify({ event: "event_publish_failed", orgId: tenant.orgId, requestId: tenant.requestId, error: errorForLog(error) }));
  }
}

// The same for many companies at once (the sweeper).
export async function publishEventsFor(tenants: TenantEnvelope[]): Promise<void> {
  if (tenants.length === 0) return;
  const messages = tenants.map((tenant): { body: EventMessage } => ({
    body: { tenant: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId } },
  }));
  await inSpan("queue send EVENTS", { "messaging.destination": "EVENTS", "messaging.batch.message_count": messages.length }, () =>
    env.EVENTS.sendBatch(messages),
  );
}
