import { monthOf, monthStart } from "./period";

// The dashboard's forecast: the average of the last 3 complete months,
// carried onto the next 3. Deliberately simple, so a manager can check it
// with a calculator, and it says what it doesn't know. Pure.

const MONTHS = 3;

export type MonthRevenue = { month: string; revenue: number };
export type Forecast = { actual: MonthRevenue[]; estimate: MonthRevenue[]; method: string };

const label = (month: number) => monthStart(month).slice(0, 7);

/** The dates of the months the estimate is based on. */
export function forecastBasis(today: string): { first: number; last: number } {
  const last = monthOf(today) - 1; // this month isn't complete
  return { first: last - MONTHS + 1, last };
}

/**
 * `sales` holds the months with sales; one that is missing sold nothing.
 * `firstOrder` is the company's first order date, or null without orders.
 */
export function forecast(today: string, sales: MonthRevenue[], firstOrder: string | null): Forecast {
  const { first, last } = forecastBasis(today);
  const actual = Array.from({ length: MONTHS }, (_, i) => ({
    month: label(first + i),
    revenue: sales.find((row) => row.month === label(first + i))?.revenue ?? 0,
  }));
  // A company that started later has fewer than 3 months to go by; a month
  // before its first order isn't a month without sales.
  if (firstOrder === null || monthOf(firstOrder) > first) {
    return { actual: [], estimate: [], method: `No estimate: it needs ${MONTHS} complete months of sales, and the company has fewer.` };
  }
  if (actual.every((row) => row.revenue === 0)) {
    return { actual: [], estimate: [], method: `No estimate: there were no sales in the last ${MONTHS} complete months (${label(first)} to ${label(last)}).` };
  }
  // In cents, so the average isn't off by a floating-point crumb.
  const average = Math.round(actual.reduce((sum, row) => sum + Math.round(row.revenue * 100), 0) / MONTHS) / 100;
  return {
    actual,
    estimate: Array.from({ length: MONTHS }, (_, i) => ({ month: label(last + 1 + i), revenue: average })),
    method:
      `A simple estimate: each month is the average of the last ${MONTHS} complete months (${label(first)} to ${label(last)}). ` +
      "It doesn't know about seasons, trends or orders already placed.",
  };
}
