import { type EventName, type EventPayload, ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../schemas/events";

// From an event to what the model can do about it (step 15, prompt 5).
//
// An event on its own is just news. To turn it into something useful the
// model needs to know which tool to call, with which arguments, and what the
// user will see. So every event this server sends (by poll, by webhook, and
// in list_recent_events) carries a suggested next step in its _meta, beside
// the payload rather than inside it: the payload stays the small, fixed
// shape its schema describes, and a client that doesn't know this key just
// ignores it (the spec allows any namespaced _meta key).
//
//   order.created            -> list_orders for that customer on that day:
//                               the orders table widget, with the new order
//                               in it.
//   sales.threshold_reached  -> generate_sales_report for that month: an MCP
//                               task where the client supports Tasks, with
//                               the TaskStatus widget showing its progress.
//
// The suggestion is a hint, never an instruction. The event-response skill
// (src/skills/sales-events/SKILL.md) tells the model to show the news first
// and to ask before starting a report, and the tool checks the caller's
// company and role as always: an event never authorises a tool call.

export const NEXT_STEP_META_KEY = "app.stockroom/next-step";

export type NextStep = {
  tool: "list_orders" | "generate_sales_report";
  arguments: Record<string, unknown>;
  // What the user will see when the tool runs.
  shows: string;
  // Whether the model should ask the user before calling it.
  ask_first: boolean;
  why: string;
};

export function nextStepFor<N extends EventName>(name: N, data: EventPayload<N>): NextStep {
  if (name === ORDER_CREATED) {
    const order = data as EventPayload<typeof ORDER_CREATED>;
    return {
      tool: "list_orders",
      arguments: { customer_id: order.customer_id, from: order.order_date, to: order.order_date },
      shows: "the orders table widget, with this order in it",
      // Read only: showing the order changes nothing.
      ask_first: false,
      why: `See ${order.order_no} beside the customer's other orders that day.`,
    };
  }
  if (name === SALES_THRESHOLD_REACHED) {
    const month = data as EventPayload<typeof SALES_THRESHOLD_REACHED>;
    return {
      tool: "generate_sales_report",
      arguments: { end_month: month.month, months: 1 },
      shows: "the TaskStatus widget, following the report as it is built (an MCP task where the client supports Tasks)",
      // A report is a background job an admin then approves: offer it, don't
      // start it unasked.
      ask_first: true,
      why: `${month.month} reached its sales target; a one-month report shows what drove it.`,
    };
  }
  // Every event has a next step; a new event without one fails the typecheck
  // below rather than ship without guidance.
  const never: never = name as never;
  throw new Error(`No next step for ${String(never)}`);
}

// The _meta an event goes out with.
export function nextStepMeta<N extends EventName>(name: N, data: EventPayload<N>): Record<string, unknown> {
  return { [NEXT_STEP_META_KEY]: nextStepFor(name, data) };
}
