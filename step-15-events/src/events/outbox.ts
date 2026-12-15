import type { ClientBase } from "pg";
import {
  ORDER_CREATED,
  orderCreatedEventId,
  orderCreatedPayloadSchema,
  SALES_THRESHOLD_REACHED,
  salesThresholdEventId,
  salesThresholdPayloadSchema,
} from "../schemas/events";
import type { TenantEnvelope } from "../tenant/names";

// Writing events into the outbox (migration 0017), the transactional outbox
// pattern. Called by createOrder (src/sales/create-order.ts) inside the
// order's own transaction, after its lines are saved and while the company's
// order lock is held. So:
//   - the order and its events commit together: a rolled-back order (a
//     refused product, a dropped connection, a bulk-import row undone by its
//     savepoint) leaves no event, and a saved order always has one;
//   - nothing here talks to the network: no queue, no webhook. Delivery
//     starts only after the commit (src/events/publish.ts), so a slow or
//     dead subscriber can never hold up or undo an order;
//   - two orders of one company never run this at the same time (the lock),
//     so they can't both see the month "just below" its target and both
//     claim the crossing; the unique (org_id, event_id) is the second guard.

export type OrderForEvents = {
  order_id: number;
  order_no: string;
  order_date: string; // YYYY-MM-DD
  customer_id: number;
  customer: string;
  total: number;
  lines: unknown[];
};

const cents = (value: number) => Math.round(value * 100) / 100;

// The company's currency and monthly target, read in the same transaction.
// No settings yet: dollars and no target, so no threshold event.
async function eventSettings(db: ClientBase, orgId: string): Promise<{ currency: string; target: number | null }> {
  const { rows } = await db.query<{ currency: string; monthly_sales_target: string | null }>(
    "select currency, monthly_sales_target from company_settings where org_id = $1",
    [orgId],
  );
  const row = rows[0];
  return {
    currency: row?.currency ?? "USD",
    // numeric comes back as text from pg.
    target: row?.monthly_sales_target == null ? null : Number(row.monthly_sales_target),
  };
}

async function insertEvent(
  db: ClientBase,
  orgId: string,
  actor: TenantEnvelope,
  event: { eventId: string; name: string; data: unknown },
): Promise<boolean> {
  // "on conflict do nothing": the same event id again (the threshold of a
  // month already announced) writes nothing and is not an error.
  const { rowCount } = await db.query(
    `insert into event_outbox (org_id, event_id, name, data, actor_user_id, request_id)
     values ($1, $2, $3, $4::jsonb, $5, $6)
     on conflict (org_id, event_id) do nothing`,
    [orgId, event.eventId, event.name, JSON.stringify(event.data), actor.userId, actor.requestId],
  );
  return (rowCount ?? 0) > 0;
}

// Writes order.created for this order and, if it took its month to the
// company's target, sales.threshold_reached. Returns the names written.
export async function recordOrderEvents(
  db: ClientBase,
  orgId: string,
  order: OrderForEvents,
  actor: TenantEnvelope,
): Promise<string[]> {
  // The envelope's company must be the one whose transaction this is. Never
  // false today (every caller passes the verified company twice); if a bug
  // ever made it so, refuse rather than file an event under the wrong one.
  if (actor.orgId !== orgId) throw new Error("recordOrderEvents: the envelope's company is not the transaction's company.");

  const { currency, target } = await eventSettings(db, orgId);
  const written: string[] = [];

  // Parsed with the event's own schema before it is stored: a payload that
  // grew a field by mistake fails here, inside the transaction, and the
  // order rolls back with it rather than send more than the schema allows.
  const created = orderCreatedPayloadSchema.parse({
    order_id: order.order_id,
    order_no: order.order_no,
    order_date: order.order_date,
    customer_id: order.customer_id,
    customer_name: order.customer.slice(0, 120),
    total: cents(order.total),
    currency,
    item_count: order.lines.length,
  });
  if (await insertEvent(db, orgId, actor, { eventId: orderCreatedEventId(order.order_id), name: ORDER_CREATED, data: created })) {
    written.push(ORDER_CREATED);
  }

  if (target === null) return written;

  // The order's own month (by order date), this order included: row-level
  // security and the org_id filter both keep it to this company.
  const month = order.order_date.slice(0, 7);
  const { rows } = await db.query<{ total: string; orders: string }>(
    `select coalesce(sum(oi.quantity * oi.unit_price), 0) as total, count(distinct o.order_id) as orders
       from orders o
       join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where o.org_id = $1
        and o.order_date >= $2::date
        and o.order_date < ($2::date + interval '1 month')`,
    [orgId, `${month}-01`],
  );
  const total = cents(Number(rows[0]!.total));
  if (total < target) return written;

  const reached = salesThresholdPayloadSchema.parse({
    month,
    total,
    threshold: cents(target),
    currency,
    order_count: Number(rows[0]!.orders),
    crossed_by_order_no: order.order_no,
  });
  if (await insertEvent(db, orgId, actor, { eventId: salesThresholdEventId(month), name: SALES_THRESHOLD_REACHED, data: reached })) {
    written.push(SALES_THRESHOLD_REACHED);
  }
  return written;
}
