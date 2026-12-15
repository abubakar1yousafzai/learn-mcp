import { EVENTS, type EventName, ORDER_CREATED } from "../schemas/events";

// Does an event match what a subscriber asked for? The arguments were parsed
// with the event's own schema when they subscribed, so only known filters
// are here. One place, used by webhook delivery (UserState); events/poll
// applies the same filter in SQL (src/events/store.ts).
export function matchesArguments(name: EventName, args: Record<string, unknown>, data: unknown): boolean {
  if (name === ORDER_CREATED) {
    const parsed = EVENTS[ORDER_CREATED].arguments.safeParse(args);
    if (!parsed.success) return false;
    const minTotal = parsed.data.min_total;
    const total = (data as { total?: unknown }).total;
    return minTotal === undefined || (typeof total === "number" && total >= minTotal);
  }
  return true;
}

// The same arguments always written the same way (keys sorted), so
// { a, b } and { b, a } are one subscription, not two.
export function canonicalArguments(args: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))));
}
