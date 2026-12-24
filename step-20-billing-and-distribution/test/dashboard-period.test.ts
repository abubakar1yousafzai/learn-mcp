import { describe, expect, it } from "vitest";
import { forecast } from "../src/sales/forecast";
import { type DateRange, resolvePeriod } from "../src/sales/period";
import type { PeriodName } from "../src/schemas/dashboard";

// Step 19: the dashboard's dates and its forecast, worked out by hand. Pure
// functions: no database, no network, and "today" is given.

const range = (from: string, to: string): DateRange => ({ from, to });

describe("resolvePeriod", () => {
  // [period, today, first month of the fiscal year, dates, compared with, partial]
  it.each<[PeriodName, string, number, DateRange, DateRange, boolean]>([
    ["last_month", "2026-12-23", 1, range("2026-11-01", "2026-11-30"), range("2026-10-01", "2026-10-31"), false],
    ["last_month", "2026-01-05", 1, range("2025-12-01", "2025-12-31"), range("2025-11-01", "2025-11-30"), false], // the turn of the year
    ["this_month", "2026-12-23", 1, range("2026-12-01", "2026-12-23"), range("2026-11-01", "2026-11-23"), true],
    ["this_month", "2027-03-31", 1, range("2027-03-01", "2027-03-31"), range("2027-02-01", "2027-02-28"), true], // February has no 31st
    ["last_month", "2028-03-10", 1, range("2028-02-01", "2028-02-29"), range("2028-01-01", "2028-01-31"), false], // a leap year
    ["last_quarter", "2026-12-23", 1, range("2026-07-01", "2026-09-30"), range("2026-04-01", "2026-06-30"), false],
    ["last_quarter", "2026-02-10", 1, range("2025-10-01", "2025-12-31"), range("2025-07-01", "2025-09-30"), false],
    ["last_quarter", "2026-12-23", 2, range("2026-08-01", "2026-10-31"), range("2026-05-01", "2026-07-31"), false], // February start
    ["this_quarter", "2026-12-23", 4, range("2026-10-01", "2026-12-23"), range("2026-07-01", "2026-09-22"), true],
    ["this_fiscal_year", "2026-12-23", 7, range("2026-07-01", "2026-12-23"), range("2025-07-01", "2025-12-23"), true],
    ["this_fiscal_year", "2026-03-15", 7, range("2025-07-01", "2026-03-15"), range("2024-07-01", "2025-03-15"), true],
    ["last_fiscal_year", "2026-03-15", 4, range("2024-04-01", "2025-03-31"), range("2023-04-01", "2024-03-31"), false],
    ["last_fiscal_year", "2026-12-23", 1, range("2025-01-01", "2025-12-31"), range("2024-01-01", "2024-12-31"), false],
    ["last_12_months", "2026-12-23", 7, range("2025-12-01", "2026-11-30"), range("2024-12-01", "2025-11-30"), false],
  ])("%s on %s, fiscal year from month %i", (name, today, fiscalYearStart, dates, previous, partial) => {
    expect(resolvePeriod(name, { today, fiscalYearStart })).toEqual({ range: dates, previous, partial });
  });

  it("all_time has no dates and nothing to compare with", () => {
    expect(resolvePeriod("all_time", { today: "2026-12-23" })).toEqual({ range: null, previous: null, partial: false });
  });

  it.each([
    ["a whole month, with the month before", range("2026-11-01", "2026-11-30"), range("2026-10-01", "2026-10-31")],
    ["whole months, with as many before", range("2026-01-01", "2026-02-28"), range("2025-11-01", "2025-12-31")],
    ["any other days, with as many before", range("2026-11-10", "2026-11-16"), range("2026-11-03", "2026-11-09")],
    ["one day, with the day before", range("2026-03-01", "2026-03-01"), range("2026-02-28", "2026-02-28")],
  ])("custom compares %s", (_, custom, previous) => {
    expect(resolvePeriod("custom", { today: "2026-12-23", custom })).toEqual({ range: custom, previous, partial: false });
  });

  it("custom dates past today stop at today", () => {
    expect(resolvePeriod("custom", { today: "2026-12-23", custom: range("2026-12-20", "2026-12-26") })).toEqual({
      range: range("2026-12-20", "2026-12-23"),
      previous: range("2026-12-16", "2026-12-19"),
      partial: true,
    });
  });
});

describe("forecast", () => {
  const sales = [
    { month: "2026-09", revenue: 100 },
    { month: "2026-10", revenue: 200.5 },
    { month: "2026-11", revenue: 300 },
  ];

  it("carries the average of the last 3 complete months onto the next 3", () => {
    const result = forecast("2026-12-23", sales, "2024-01-05");
    expect(result.actual).toEqual(sales);
    // (100 + 200.50 + 300) / 3 = 200.1666...
    expect(result.estimate).toEqual(["2026-12", "2027-01", "2027-02"].map((month) => ({ month, revenue: 200.17 })));
    expect(result.method).toMatch(/simple estimate/);
  });

  it("counts a month without sales as zero", () => {
    expect(forecast("2026-12-01", [sales[0]!, sales[2]!], "2024-01-05").estimate[0]).toEqual({ month: "2026-12", revenue: 133.33 });
  });

  it.each([
    ["the company has no orders", [], null, /fewer/],
    ["it has fewer than 3 months of them", sales.slice(1), "2026-10-02", /fewer/],
    ["nothing was sold in those months", [], "2024-01-05", /no sales/],
  ])("gives no number when %s", (_, rows, firstOrder, why) => {
    const result = forecast("2026-12-23", rows, firstOrder);
    expect(result.estimate).toEqual([]);
    expect(result.method).toMatch(why);
  });
});
