import { type OrderLine, REPORT_LIMITS, type ReportTotals } from "../schemas/reports";

// The compute-totals step's work: plain functions of the lines the page
// steps read. No database, no clock, no randomness, so the same lines always
// give the same totals, which is what makes the step safe to run twice.

// "2025-12-01", "2026-12-01" -> ["2025-12", ..., "2026-11"]
export function monthsBetween(periodStart: string, periodEnd: string): string[] {
  const months: string[] = [];
  let [year, month] = periodStart.split("-").map(Number) as [number, number];
  const end = periodEnd.slice(0, 7);
  for (let key = periodStart.slice(0, 7); key < end; ) {
    months.push(key);
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
    key = `${year}-${String(month).padStart(2, "0")}`;
  }
  return months;
}

export function computeTotals(lines: OrderLine[], periodStart: string, periodEnd: string): ReportTotals {
  const months = new Map(monthsBetween(periodStart, periodEnd).map((m) => [m, { orders: new Set<number>(), units: 0, cents: 0 }]));
  const products = new Map<number, { name: string; units: number; cents: number }>();
  const customers = new Map<number, { name: string; orders: Set<number>; cents: number }>();
  const orders = new Set<number>();
  let units = 0;
  let cents = 0;

  for (const line of lines) {
    orders.add(line.orderId);
    units += line.units;
    cents += line.cents;

    const m = months.get(line.month);
    if (m) {
      m.orders.add(line.orderId);
      m.units += line.units;
      m.cents += line.cents;
    }

    const p = products.get(line.productId) ?? { name: line.productName, units: 0, cents: 0 };
    p.units += line.units;
    p.cents += line.cents;
    products.set(line.productId, p);

    const c = customers.get(line.customerId) ?? { name: line.customerName, orders: new Set<number>(), cents: 0 };
    c.orders.add(line.orderId);
    c.cents += line.cents;
    customers.set(line.customerId, c);
  }

  // Best first; ties broken by id so the order never depends on the input's.
  const byRevenue = <T extends { revenueCents: number }>(id: (x: T) => number) => (a: T, b: T) =>
    b.revenueCents - a.revenueCents || id(a) - id(b);

  return {
    orders: orders.size,
    units,
    revenueCents: cents,
    byMonth: [...months].map(([month, m]) => ({ month, orders: m.orders.size, units: m.units, revenueCents: m.cents })),
    byProduct: [...products]
      .map(([productId, p]) => ({ productId, name: p.name, units: p.units, revenueCents: p.cents }))
      .sort(byRevenue((x) => x.productId))
      .slice(0, REPORT_LIMITS.topProducts),
    byCustomer: [...customers]
      .map(([customerId, c]) => ({ customerId, name: c.name, orders: c.orders.size, revenueCents: c.cents }))
      .sort(byRevenue((x) => x.customerId))
      .slice(0, REPORT_LIMITS.topCustomers),
  };
}

const money = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// A few sentences for the user and the model; the numbers are in `totals`.
export function summarize(t: ReportTotals): string {
  const first = t.byMonth[0]?.month;
  const last = t.byMonth.at(-1)?.month;
  const period = `${first} to ${last}`;
  if (t.orders === 0) return `Sales report ${period}: no orders in this period.`;

  const best = t.byMonth.reduce((a, b) => (b.revenueCents > a.revenueCents ? b : a));
  const parts = [
    `Sales report ${period}: ${t.orders} orders, ${t.units} units, ${money(t.revenueCents)} revenue.`,
    `Best month ${best.month} (${money(best.revenueCents)}).`,
  ];
  if (t.byProduct[0]) parts.push(`Top product ${t.byProduct[0].name} (${money(t.byProduct[0].revenueCents)}).`);
  if (t.byCustomer[0]) parts.push(`Top customer ${t.byCustomer[0].name} (${money(t.byCustomer[0].revenueCents)}).`);
  return parts.join(" ");
}
