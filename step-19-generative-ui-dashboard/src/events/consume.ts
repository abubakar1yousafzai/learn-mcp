import { errorForLog } from "../db/log-error";
import { placementOf } from "../db/router";
import { withTenant } from "../db/tenant";
import { EVENT_NAMES, type EventMessage, eventMessageSchema, type EventName } from "../schemas/events";
import { formerMemberStateFor, memberStateFor } from "../state/user-state-client";
import type { DeliveryReport, EventToDeliver } from "../state/user-state";
import { resolveEnvelope } from "../tenant/context";
import { encodeCursor, markPublished, removeSubscriber, type StoredEvent, subscribersFor, unpublishedEvents } from "./store";

// The events queue's consumers (step 15), called by src/index.ts.
//
// A message says only "this company has events to deliver" (its tenant
// envelope). The consumer then:
//   1. finds the company's database with the tenant router (placementOf),
//      never from anything in the message but the company id;
//   2. reads the company's undelivered events from its outbox, and the
//      users subscribed to them from the subscriber index, both under the
//      company's row-level security, so it can only ever see this company;
//   3. for each subscriber, reads their membership in D1 again
//      (resolveEnvelope) right before sending: a user removed since they
//      subscribed gets nothing, and their subscriptions end;
//   4. hands the events to that user's own UserState object, which sends
//      each one once to each matching webhook (see deliverEvents);
//   5. marks the events published when every subscriber has them.
//
// So an event only ever reaches subscribers of the company it happened in:
// the events come from that company's rows, the subscribers from that
// company's rows, and each user's object is named from the same company.
//
// Queues deliver at least once, so the same message may come twice, or two
// messages for one company may overlap: everything here can run again
// safely. Events already delivered are skipped by the user's object, and
// marking published twice changes nothing. maxConcurrency is 1
// (cloudflare.config.ts), which keeps overlaps rare and each company's
// events in order.

// Events handled per message. A company with more waiting gets another
// message at the end, so one big import can't hold the consumer for long.
const BATCH = 50;

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

// A webhook that keeps failing is tried this many times (about 3 minutes
// with the delays below), as the spec suggests (a few tries over minutes,
// not forever). Then the events are marked published anyway, so a receiver
// that is down can't keep its company's events in the queue for good. They
// stay readable by events/poll and list_recent_events for 30 days.
const MAX_DELIVERY_TRIES = 4;

// Wait longer after each failed try: 30 s, 60 s, 90 s... up to 5 minutes.
const retryDelay = (attempts: number) => Math.min(30 * attempts, 300);

export const isEventsQueue = (queue: string) => /-events(-dlq)?$/.test(queue);

export type Publisher = (tenant: EventMessage["tenant"]) => Promise<void>;

export async function consumeEventBatch(batch: MessageBatch<unknown>, publish: Publisher): Promise<void> {
  for (const message of batch.messages) {
    const outcome = await consumeEventMessage(message.body, message.attempts, publish);
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

// The dead-letter queue: messages that failed 5 times (a receiver down for
// a long time, Neon unreachable). Nothing is lost by dropping them: the
// events stay unpublished in the outbox, so the sweeper sends a fresh
// message for them a minute later and delivery starts over. This only
// leaves a trace in the log.
export async function consumeEventDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = eventMessageSchema.safeParse(message.body);
    log("event_dead_letter", { orgId: parsed.success ? parsed.data.tenant.orgId : null, attempts: message.attempts });
    message.ack();
  }
}

export async function consumeEventMessage(body: unknown, attempts: number, publish: Publisher): Promise<"ack" | "retry"> {
  const parsed = eventMessageSchema.safeParse(body);
  if (!parsed.success) {
    // Not something publishEvents sends. Retrying can't fix it.
    log("event_message_malformed", { issues: parsed.error.issues.length });
    return "ack";
  }
  const { tenant } = parsed.data;
  const ids = { orgId: tenant.orgId, requestId: tenant.requestId, attempts };

  try {
    const { database } = await placementOf(tenant.orgId);

    // 2. What to deliver, and to whom: this company's rows only.
    const { events, subscribers } = await withTenant(
      tenant.orgId,
      async (db) => {
        const events = await unpublishedEvents(db, tenant.orgId, BATCH);
        const names = [...new Set(events.map((e) => e.name))];
        return { events, subscribers: names.length > 0 ? await subscribersFor(db, tenant.orgId, names) : [] };
      },
      database,
    );
    if (events.length === 0) return "ack";

    // 3 and 4, one user at a time.
    const users = [...new Set(subscribers.map((s) => s.userId))];
    const toDeliver: EventToDeliver[] = events.map((event: StoredEvent) => {
      const { seq, ...occurrence } = event;
      return { ...occurrence, cursor: encodeCursor({ seq, at: Date.now() }) };
    });
    let failed = 0;
    const cleanup: { userId: string; names?: EventName[] }[] = [];

    for (const userId of users) {
      // The subscriber's own membership, now. Not the envelope's user (who
      // made the order): the person receiving is the one whose right counts.
      const member = await resolveEnvelope({ orgId: tenant.orgId, userId, requestId: tenant.requestId });
      if (!member) {
        const ended = await formerMemberStateFor(tenant.orgId, userId).stub.endAllSubscriptions(
          { orgId: tenant.orgId, userId },
          "You are no longer a member of this company, so its events have stopped.",
        );
        cleanup.push({ userId });
        log("event_subscriber_removed", { ...ids, userId, subscriptionsEnded: ended });
        continue;
      }
      const { stub, owner } = memberStateFor(member);
      const report: DeliveryReport = await stub.deliverEvents(owner, toDeliver);
      failed += report.failed;
      for (const end of report.ended) log("event_subscription_ended", { ...ids, userId, subscriptionId: end.id, reason: end.reason });
      // Index rows for events this user no longer has any subscription to.
      const gone = EVENT_NAMES.filter((name) => !report.namesLeft.includes(name));
      if (gone.length > 0) cleanup.push({ userId, names: gone });
      log("event_delivery", { ...ids, userId, delivered: report.delivered, skipped: report.skipped, failed: report.failed });
    }

    // 5. Published only when nobody is waiting for a retry, so a failed
    // send is tried again (and the sweeper sees it if this message dies),
    // until MAX_DELIVERY_TRIES.
    const retry = failed > 0 && attempts < MAX_DELIVERY_TRIES;
    await withTenant(
      tenant.orgId,
      async (db) => {
        for (const { userId, names } of cleanup) await removeSubscriber(db, tenant.orgId, userId, names);
        if (!retry) await markPublished(db, tenant.orgId, events.map((e) => e.seq));
      },
      database,
    );
    if (retry) {
      log("event_retry", { ...ids, stage: "delivery", failed });
      return "retry";
    }
    if (failed > 0) log("event_delivery_gave_up", { ...ids, failed });
    // More waiting: a fresh message for the next batch.
    if (events.length === BATCH) await publish(tenant);
    return "ack";
  } catch (error) {
    log("event_retry", { ...ids, stage: "read", error: errorForLog(error) });
    return "retry";
  }
}
