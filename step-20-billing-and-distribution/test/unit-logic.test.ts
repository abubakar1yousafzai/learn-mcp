import { describe, expect, it } from "vitest";
import { canonicalArguments, matchesArguments } from "../src/events/match";
import { pageProgress, progressOf, sizeOf } from "../src/reports/progress";
import { computeTotals, monthsBetween, summarize } from "../src/reports/totals";
import { REPORT_PAGE_SIZE, type ReportSummary } from "../src/schemas/report-status";
import type { OrderLine } from "../src/schemas/reports";
import { changeFrom, dateRange, formatCount, formatMoney, monthLabel } from "../widgets/src/shared/format";
import baselineText from "../evals/tool-choice-baseline.json?raw";
import { partScore, toolChoiceBaselineSchema, toolChoiceRegressions } from "../evals/tool-choice";

// Step 17: unit tests for the server's pure logic. No database, no network,
// no sign-in: each function is called directly with the exact input that
// matters, so a wrong edge case shows up in milliseconds with its input.
// The integration tests over MCP (test/two-users.test.ts and the rest) prove
// the same code works behind sign-in, validation and row-level security.

describe("events: matchesArguments", () => {
  it("order.created with no filter matches every order", () => {
    expect(matchesArguments("order.created", {}, { total: 0 })).toBe(true);
    expect(matchesArguments("order.created", {}, { total: 9_999 })).toBe(true);
  });

  it("order.created with min_total matches at the limit and above, not below", () => {
    expect(matchesArguments("order.created", { min_total: 100 }, { total: 99.99 })).toBe(false);
    expect(matchesArguments("order.created", { min_total: 100 }, { total: 100 })).toBe(true);
    expect(matchesArguments("order.created", { min_total: 100 }, { total: 250 })).toBe(true);
  });

  it("an event with no number total never matches a min_total filter", () => {
    expect(matchesArguments("order.created", { min_total: 1 }, {})).toBe(false);
    expect(matchesArguments("order.created", { min_total: 1 }, { total: "500" })).toBe(false);
  });

  it("unknown or bad arguments match nothing (fail closed)", () => {
    expect(matchesArguments("order.created", { customer_id: 4 }, { total: 500 })).toBe(false);
    expect(matchesArguments("order.created", { min_total: -5 }, { total: 500 })).toBe(false);
  });

  it("sales.threshold_reached has no filter, so it always matches", () => {
    expect(matchesArguments("sales.threshold_reached", {}, { month: "2026-12" })).toBe(true);
  });
});

describe("events: canonicalArguments", () => {
  it("writes the same arguments the same way whatever the key order", () => {
    expect(canonicalArguments({ b: 2, a: 1 })).toBe(canonicalArguments({ a: 1, b: 2 }));
    expect(canonicalArguments({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it("different arguments stay different", () => {
    expect(canonicalArguments({ min_total: 100 })).not.toBe(canonicalArguments({ min_total: 200 }));
    expect(canonicalArguments({})).toBe("{}");
  });
});

describe("reports: monthsBetween", () => {
  it("lists each month from the start up to, not including, the end", () => {
    expect(monthsBetween("2026-03-01", "2026-06-01")).toEqual(["2026-03", "2026-04", "2026-05"]);
  });

  it("crosses a year end", () => {
    expect(monthsBetween("2025-11-01", "2026-02-01")).toEqual(["2025-11", "2025-12", "2026-01"]);
  });

  it("a one-month period and an empty period", () => {
    expect(monthsBetween("2024-02-01", "2024-03-01")).toEqual(["2024-02"]);
    expect(monthsBetween("2026-05-01", "2026-05-01")).toEqual([]);
  });

  it("a 36-month period has 36 months", () => {
    const months = monthsBetween("2024-01-01", "2027-01-01");
    expect(months).toHaveLength(36);
    expect(months[0]).toBe("2024-01");
    expect(months.at(-1)).toBe("2026-12");
  });
});

const line = (o: Partial<OrderLine>): OrderLine => ({
  orderId: 1,
  productId: 1,
  customerId: 1,
  month: "2026-01",
  productName: "Gloves",
  customerName: "Blue Door Bakery",
  units: 1,
  cents: 100,
  ...o,
});

describe("reports: computeTotals and summarize", () => {
  it("no lines: every month is still listed, with zeros", () => {
    const t = computeTotals([], "2026-01-01", "2026-03-01");
    expect(t).toMatchObject({ orders: 0, units: 0, revenueCents: 0, byProduct: [], byCustomer: [] });
    expect(t.byMonth.map((m) => m.month)).toEqual(["2026-01", "2026-02"]);
    expect(summarize(t)).toBe("Sales report 2026-01 to 2026-02: no orders in this period.");
  });

  it("an order with two lines counts once as an order and twice in units and money", () => {
    const t = computeTotals(
      [line({ orderId: 7, productId: 1, units: 2, cents: 500 }), line({ orderId: 7, productId: 2, productName: "Tape", units: 3, cents: 250 })],
      "2026-01-01",
      "2026-02-01",
    );
    expect(t.orders).toBe(1);
    expect(t.units).toBe(5);
    expect(t.revenueCents).toBe(750);
    expect(t.byMonth).toEqual([{ month: "2026-01", orders: 1, units: 5, revenueCents: 750 }]);
    expect(t.byCustomer).toEqual([{ customerId: 1, name: "Blue Door Bakery", orders: 1, revenueCents: 750 }]);
  });

  it("money in cents adds up exactly (no 0.1 + 0.2 drift)", () => {
    const lines = Array.from({ length: 1_000 }, (_, i) => line({ orderId: i, cents: 10 }));
    expect(computeTotals(lines, "2026-01-01", "2026-02-01").revenueCents).toBe(10_000);
  });

  it("a line outside the period counts in the totals but in no month", () => {
    const t = computeTotals([line({ month: "2025-12", cents: 300 })], "2026-01-01", "2026-02-01");
    expect(t.revenueCents).toBe(300);
    expect(t.byMonth).toEqual([{ month: "2026-01", orders: 0, units: 0, revenueCents: 0 }]);
  });

  it("best sellers come first, ties broken by id, at most 20", () => {
    const lines = Array.from({ length: 25 }, (_, i) => line({ orderId: i, productId: 25 - i, productName: `P${25 - i}`, cents: 100 }));
    lines.push(line({ orderId: 99, productId: 13, cents: 5_000 }));
    const t = computeTotals(lines, "2026-01-01", "2026-02-01");
    expect(t.byProduct).toHaveLength(20);
    expect(t.byProduct[0]?.productId).toBe(13);
    expect(t.byProduct.slice(1, 4).map((p) => p.productId)).toEqual([1, 2, 3]);
  });

  it("the same lines in another order give the same totals", () => {
    const lines = [line({ orderId: 1, productId: 1, cents: 100 }), line({ orderId: 2, productId: 2, cents: 100 }), line({ orderId: 3, productId: 3, cents: 400 })];
    const a = computeTotals(lines, "2026-01-01", "2026-02-01");
    const b = computeTotals([...lines].reverse(), "2026-01-01", "2026-02-01");
    expect(b).toEqual(a);
  });

  it("summarize names the best month, product and customer in dollars", () => {
    const t = computeTotals(
      [line({ month: "2026-01", cents: 123_456 }), line({ orderId: 2, month: "2026-02", cents: 50 })],
      "2026-01-01",
      "2026-03-01",
    );
    const text = summarize(t);
    expect(text).toContain("2 orders");
    expect(text).toContain("$1,235.06 revenue");
    expect(text).toContain("Best month 2026-01 ($1,234.56)");
    expect(text).toContain("Top customer Blue Door Bakery");
  });
});

const summary = (o: Partial<ReportSummary>): ReportSummary => ({
  run_id: "00000000-0000-4000-8000-000000000000",
  status: "running",
  finished: false,
  current_step: null,
  period_start: "2026-01",
  period_end: "2026-12",
  error: null,
  expected_lines: null,
  expected_orders: null,
  created_at: "2026-12-18T00:00:00Z",
  updated_at: "2026-12-18T00:00:00Z",
  ...o,
});

describe("reports: progress in words", () => {
  it("no page step yet: no progress", () => {
    expect(pageProgress(summary({ current_step: null }))).toBeNull();
    expect(progressOf(summary({ current_step: "compute-totals" }))).toBeNull();
  });

  it("page X of Y from the counted lines", () => {
    const s = summary({ current_step: "read-orders-page-3", expected_lines: REPORT_PAGE_SIZE * 5 + 1 });
    expect(pageProgress(s)).toEqual({ page: 3, pages: 6 });
    expect(progressOf(s)).toBe("Reading orders: page 3 of 6.");
  });

  it("lines not counted (older report): page only", () => {
    expect(progressOf(summary({ current_step: "read-orders-page-2" }))).toBe("Reading orders: page 2.");
  });

  it("never shows a page past the last, and zero lines is still one page", () => {
    expect(pageProgress(summary({ current_step: "read-orders-page-9", expected_lines: 10 }))).toEqual({ page: 1, pages: 1 });
    expect(pageProgress(summary({ current_step: "read-orders-page-1", expected_lines: 0 }))).toEqual({ page: 1, pages: 1 });
  });

  it("a step name that only looks like a page is not one", () => {
    expect(pageProgress(summary({ current_step: "read-orders-page-" }))).toBeNull();
    expect(pageProgress(summary({ current_step: "x-read-orders-page-2" }))).toBeNull();
  });

  it("sizeOf counts both end months, across a year end", () => {
    expect(sizeOf(summary({ period_start: "2025-11", period_end: "2026-02" }))).toBe("This report covers 4 months (2025-11 to 2026-02).");
    expect(sizeOf(summary({ period_start: "2026-01", period_end: "2026-12", expected_orders: 260 }))).toBe(
      "This report covers 12 months (2026-01 to 2026-12) and about 260 orders.",
    );
  });
});

describe("widgets: number formats", () => {
  // The widgets format in the browser's locale; the Workers runtime uses
  // en-US, so these pin the shape (currency sign, two decimals, grouping).
  it("money has a dollar sign and two decimals", () => {
    expect(formatMoney(1234.5)).toBe("$1,234.50");
    expect(formatMoney(0)).toBe("$0.00");
  });

  it("counts are whole numbers with grouping", () => {
    expect(formatCount(1234.6)).toBe("1,235");
    expect(formatCount(7)).toBe("7");
  });

  it("months are named, and anything else comes back as it is", () => {
    expect(monthLabel("2026-03")).toBe("Mar 2026");
    expect(monthLabel("Acme")).toBe("Acme");
  });

  it("an open end of a date range is said in words", () => {
    expect(dateRange(null, null)).toBe("All dates");
    expect(dateRange("2026-07-01", "2026-09-30")).toBe("2026-07-01 to 2026-09-30");
    expect(dateRange(null, "2026-09-30")).toBe("First order to 2026-09-30");
  });

  it("a change is a whole percent, and never a percent of nothing", () => {
    expect(changeFrom(120, 100)).toEqual({ direction: "up", text: "Up 20%" });
    expect(changeFrom(75, 100)).toEqual({ direction: "down", text: "Down 25%" });
    expect(changeFrom(1001, 1000)).toEqual({ direction: "flat", text: "About the same" });
    expect(changeFrom(5, 0)).toEqual({ direction: "up", text: "None the period before" });
    expect(changeFrom(0, 0)).toEqual({ direction: "flat", text: "None in either period" });
  });
});

// Step 18: the release gate that CI runs on staging before the production
// approval (npm run evals -- --gate).
describe("evals: the tool-choice release gate", () => {
  const baseline = { choice: 25, connector: 11 };

  it("counts pass and also_ok as passed, and nothing else", () => {
    expect(partScore(["pass", "also_ok", "wrong_tool", "wrong_args", "no_tool"])).toEqual({ passed: 2, total: 5 });
  });

  it("releases at the baseline and above", () => {
    expect(toolChoiceRegressions({ choice: { passed: 25, total: 30 }, connector: { passed: 11, total: 11 } }, baseline)).toEqual([]);
    expect(toolChoiceRegressions({ choice: { passed: 30, total: 30 }, connector: { passed: 11, total: 11 } }, baseline)).toEqual([]);
  });

  it("blocks when one case fewer passes in either part", () => {
    expect(toolChoiceRegressions({ choice: { passed: 24, total: 30 }, connector: { passed: 11, total: 11 } }, baseline)).toEqual([
      "choice: 24 of 30 passed, the baseline is 25",
    ]);
    expect(toolChoiceRegressions({ choice: { passed: 25, total: 30 }, connector: { passed: 10, total: 11 } }, baseline)).toHaveLength(1);
  });

  it("does not judge a part that did not run", () => {
    expect(toolChoiceRegressions({ choice: { passed: 25, total: 30 }, connector: { passed: 0, total: 0 } }, baseline)).toEqual([]);
  });

  it("the committed baseline file parses and names the default model", () => {
    const parsed = toolChoiceBaselineSchema.parse(JSON.parse(baselineText));
    expect(parsed["claude-sonnet-5-5"]).toBeDefined();
  });
});
