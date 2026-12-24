import { z } from "zod";

// The MCP Events extension (io.modelcontextprotocol/events, Beta), step 15.
// SDK v2 has no helper for it yet, so its wire shapes are written here, from
// the Events overview and its Beta specification (SEP-3415):
//   https://modelcontextprotocol.io/extensions/events/overview
//
// This file holds what the server's two events ARE: their names, the
// arguments a client may subscribe with, and the payload each one carries.
// It imports nothing but Zod, so a test, a widget or a script can read it
// without pulling in the server.
//
// How to design an event payload (book lesson 17.7, and the spec's security
// section): an event is a tap on the shoulder, not a report. It carries
//   - IDs the model can pass straight to a tool (order_id, customer_id),
//   - the few figures needed to decide whether to act (total, threshold),
// and nothing more. No order lines, no addresses, no emails, no free text a
// user typed: every field is a number, a date, a fixed code or a short name.
// A client must still treat the payload as data, never as instructions, and
// receiving an event never authorises a tool call: the model asks the tools,
// and the tools check the caller's company and role as always.

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

// How this server delivers events. The spec allows poll, push and webhook;
// this server offers poll and webhook (step 15 plan, NOTES.md): Claude has
// no Events support yet and ChatGPT uses webhooks only, while push would hold
// an SSE stream open in a stateless Worker for no client that asks for it.
export const EVENT_DELIVERY = ["poll", "webhook"] as const;
export type EventDelivery = (typeof EVENT_DELIVERY)[number];

// ---- shared field shapes ------------------------------------------------------------

// Money is given with its currency, so a model never has to guess what
// "1250" means. The outbox rounds it to cents when it writes the event (no
// multipleOf(0.01) here: 0.07 is not an exact multiple of 0.01 in floating
// point). The currency is the company's (company_settings), USD for a company
// that has never saved its settings.
const amount = (what: string) => z.number().nonnegative().describe(what);
const currency = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .describe("ISO 4217 code of the company's currency, e.g. USD or PKR.");
const rowId = (what: string) => z.number().int().positive().describe(what);

// ---- order.created --------------------------------------------------------------------
//
// WHEN: a new order has been saved for the company, by any route: create_order,
// submit_draft (a draft order) or a bulk CSV import (one event per order the
// import made). It is written in the same database transaction as the order
// (a transactional outbox, prompt 4), so an order that was rolled back never
// sends one, and a saved order always does.
//
// WHO RECEIVES IT: members of the order's company who subscribed. Never anyone
// in another company.
//
// WHAT TO DO WITH IT: show the order with list_orders (customer_id narrows it
// down), or follow the month with get_sales_summary. Large orders can be
// picked out by subscribing with min_total instead of filtering every event.
//
// ID: "order.created:<order_id>". An order is created once, so the same order
// can never produce two different events, and a client that receives the same
// eventId twice (delivery is at least once) can drop the copy.

export const ORDER_CREATED = "order.created";

export const orderCreatedArgumentsSchema = z.strictObject({
  min_total: amount("Only orders whose total is at least this, in the company's currency. Leave it out for every order.")
    .max(100_000_000)
    .optional(),
});
export type OrderCreatedArguments = z.infer<typeof orderCreatedArgumentsSchema>;

export const orderCreatedPayloadSchema = z.strictObject({
  order_id: rowId("The order's id: give it to list_orders or quote it to the user."),
  order_no: z.string().regex(/^SO-\d{1,9}$/).describe("The order number people use, e.g. SO-10131."),
  order_date: z.iso.date().describe("The date on the order, YYYY-MM-DD (it may be earlier than today)."),
  customer_id: rowId("The customer's id, for list_orders and get_sales_summary."),
  // The customer is a business (a shop or distributor that buys from the
  // company), so its name is what people call the order by. Capped, because
  // it is text someone typed once: a model reads it as a label, nothing more.
  customer_name: z.string().min(1).max(120).describe("The customer's business name, as a label only."),
  total: amount("The order's total, in the company's currency."),
  currency,
  item_count: z.number().int().min(1).max(20).describe("How many different products the order has."),
});
export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

export const orderCreatedEventId = (orderId: number) => `${ORDER_CREATED}:${orderId}`;

// ---- sales.threshold_reached ----------------------------------------------------------
//
// WHEN: the company's sales for one calendar month (by order date) reach its
// monthly target (company_settings.monthly_sales_target, set by an admin;
// no target, no event). It is checked in the same transaction as the order
// that crossed it, under the company's order lock, so two orders saved at the
// same moment can't both claim the crossing.
//
// HOW OFTEN: at most once per company per month. Orders after the crossing
// don't repeat it, and neither does a later change of the target. A backdated
// order can cross an earlier month's target; the event then names that month.
//
// WHO RECEIVES IT: subscribed members of that company only.
//
// WHAT TO DO WITH IT: offer the month's sales report (generate_sales_report,
// an MCP task with its progress widget, or a run_id without Tasks), or show the
// month with get_sales_summary. crossed_by_order_no names the order that
// tipped it over, for list_orders.
//
// ID: "sales.threshold_reached:<YYYY-MM>". The database refuses a second row
// with the same company and id, which is what makes "once per month" hold.

export const SALES_THRESHOLD_REACHED = "sales.threshold_reached";

// Nothing to choose: a subscriber hears about the company's own target.
export const salesThresholdArgumentsSchema = z.strictObject({});
export type SalesThresholdArguments = z.infer<typeof salesThresholdArgumentsSchema>;

export const salesThresholdPayloadSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("The month that reached its target, YYYY-MM."),
  total: amount("The month's sales so far, including the order that sent this event."),
  threshold: amount("The monthly target that was reached, from the company's settings."),
  currency,
  order_count: z.number().int().positive().describe("How many orders the month has so far."),
  crossed_by_order_no: z
    .string()
    .regex(/^SO-\d{1,9}$/)
    .describe("The first order saved with the month at or above its target. The month may already have been above it before this order."),
});
export type SalesThresholdPayload = z.infer<typeof salesThresholdPayloadSchema>;

export const salesThresholdEventId = (month: string) => `${SALES_THRESHOLD_REACHED}:${month}`;

// ---- every event, by name --------------------------------------------------------------

// The one table of events. events/list, events/poll, events/subscribe and
// list_recent_events all read from it, so they can never disagree about what
// exists or what a payload looks like.
export const EVENTS = {
  [ORDER_CREATED]: {
    arguments: orderCreatedArgumentsSchema,
    payload: orderCreatedPayloadSchema,
  },
  [SALES_THRESHOLD_REACHED]: {
    arguments: salesThresholdArgumentsSchema,
    payload: salesThresholdPayloadSchema,
  },
} as const;

export const EVENT_NAMES = [ORDER_CREATED, SALES_THRESHOLD_REACHED] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const eventNameSchema = z.enum(EVENT_NAMES);

export type EventPayload<N extends EventName> = z.infer<(typeof EVENTS)[N]["payload"]>;

// ---- wire shapes -------------------------------------------------------------------------

// One event as a client receives it (the spec's EventOccurrence), by poll or
// webhook. eventId is the dedupe key; timestamp is when it happened (the
// order was saved), in UTC.
export type EventOccurrence<N extends EventName = EventName> = {
  eventId: string;
  name: N;
  timestamp: string; // ISO 8601
  data: EventPayload<N>;
  cursor?: string | null; // webhook only: poll gives the cursor once per answer
  // The suggested next step (src/events/next-step.ts), under its own key.
  _meta?: Record<string, unknown>;
};

// One entry of events/list (the spec's event descriptor). The schemas are
// JSON Schema, made from the Zod schemas above (src/events/definitions.ts).
export type EventDescriptor = {
  name: EventName;
  title: string;
  description: string;
  delivery: EventDelivery[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
};

// events/list takes an optional cursor, like tools/list. Two events fit on one
// page, so the server never hands out a nextCursor, and any cursor it is sent
// is one it never issued: that is refused (-32602) rather than guessed at.
export const listEventsParamsSchema = z.object({
  cursor: z.string().max(200).optional(),
});

// ---- limits ------------------------------------------------------------------------------

export const EVENT_LIMITS = {
  // events/poll and list_recent_events answer at most this many at once.
  maxEvents: 50,
  // How long events stay readable by poll: older published ones are deleted
  // (src/events/store.ts). A cursor older than this answers truncated: true.
  retentionMs: 30 * 24 * 60 * 60 * 1000,
  // How often a poller should come back when nothing is waiting.
  nextPollMs: 30_000,
  // Webhook subscriptions: 7 days unless the client asks otherwise, never
  // less than an hour, never more than 30 days, and never "no expiry": a
  // subscription nobody refreshes must end by itself.
  defaultTtlMs: 7 * 24 * 60 * 60 * 1000,
  minTtlMs: 60 * 60 * 1000,
  maxTtlMs: 30 * 24 * 60 * 60 * 1000,
  // Webhook subscriptions one user may hold, across every event and URL.
  maxSubscriptionsPerUser: 10,
} as const;

// ---- events/poll -------------------------------------------------------------------------

// The arguments are checked against the named event's own schema in the
// handler (EVENTS[name].arguments), so here they are only "an object".
export const pollEventsParamsSchema = z.object({
  name: eventNameSchema,
  arguments: z.record(z.string(), z.unknown()).default({}),
  // null (or left out) starts from now: no replay unless maxAgeMs asks for it.
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().positive().max(EVENT_LIMITS.retentionMs).optional(),
  maxEvents: z.number().int().min(1).max(EVENT_LIMITS.maxEvents).optional(),
});
export type PollEventsParams = z.infer<typeof pollEventsParamsSchema>;

// ---- events/subscribe and events/unsubscribe (webhook) ----------------------------------

// The client's signing secret: whsec_ and the base64 of 24 to 64 random bytes
// (the spec, after Standard Webhooks). The length is checked on the decoded
// bytes in src/events/webhook.ts.
export const webhookSecretSchema = z.string().regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/);

export const subscribeParamsSchema = z.object({
  name: eventNameSchema,
  arguments: z.record(z.string(), z.unknown()).default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().max(2048),
    secret: webhookSecretSchema,
  }),
  // Webhook subscriptions start from now. This server keeps no replay for
  // them (poll has it), so a cursor or maxAgeMs is accepted and not used.
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  // null asks for no expiry; the server grants its maximum instead.
  ttlMs: z.number().int().positive().nullable().optional(),
});
export type SubscribeParams = z.infer<typeof subscribeParamsSchema>;

export const unsubscribeParamsSchema = z.object({
  name: eventNameSchema,
  arguments: z.record(z.string(), z.unknown()).default({}),
  delivery: z.object({ url: z.string().max(2048) }),
});
export type UnsubscribeParams = z.infer<typeof unsubscribeParamsSchema>;

// ---- the events queue ------------------------------------------------------------------

// What goes on the learn-mcp-step-20-events queue after a commit: "this
// company has events to deliver". No event ids or payloads: the consumer
// reads what is still unpublished from the company's outbox, so a message
// can never carry a payload that differs from the committed one, and a lost
// message is made good by the next one (or the sweeper's).
//
// `tenant` is the step 7 envelope of the request that wrote the events, or
// the sweeper's service identity (userId "service:event-sweeper") when it
// re-sends for a lost message. The consumer never acts for that user: it
// delivers to subscribers, and checks each subscriber's own membership first.
export const EVENT_SWEEPER_USER = "service:event-sweeper";

export const eventMessageSchema = z.strictObject({
  tenant: z.strictObject({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
  }),
});
export type EventMessage = z.infer<typeof eventMessageSchema>;
