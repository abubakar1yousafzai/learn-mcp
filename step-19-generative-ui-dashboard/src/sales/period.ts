import type { PeriodName } from "../schemas/dashboard";

// Turns a period in words ("last_quarter") into dates, so the model never
// works them out itself. Pure: today and the company's fiscal year start are
// given, so every edge (the turn of the year, a leap day) can be tested.
//
// Dates are YYYY-MM-DD in UTC, like order_date. Months are counted from year
// 0 (year * 12 + month), which makes "three months earlier" a subtraction,
// also across a new year.

export type DateRange = { from: string; to: string };

export type Period = {
  /** Null for all_time: from the first order to the latest. */
  range: DateRange | null;
  /** The period is still running, so `to` is today and the figures will grow. */
  partial: boolean;
  /** What to compare with: the period just before, equally long. */
  previous: DateRange | null;
};

const DAY_MS = 86_400_000;
const time = (day: string) => Date.parse(`${day}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, days: number) => iso(time(day) + days * DAY_MS);
const daysBetween = (from: string, to: string) => Math.round((time(to) - time(from)) / DAY_MS);

/** "2026-12-23" -> its month's number. */
export const monthOf = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
/** The first day of a month, by its number. */
export const monthStart = (month: number) =>
  `${String(Math.floor(month / 12)).padStart(4, "0")}-${String((month % 12) + 1).padStart(2, "0")}-01`;
export const monthEnd = (month: number) => addDays(monthStart(month + 1), -1);

// `count` whole months from `first`. One still running stops at today, and is
// compared with the same number of days of the one before: 23 days of
// December against 23 days of November, not against all of it.
function months(first: number, count: number, today: string): Period {
  const from = monthStart(first);
  const end = monthEnd(first + count - 1);
  const partial = from <= today && today <= end;
  const to = partial ? today : end;
  const before = { from: monthStart(first - count), to: monthEnd(first - 1) };
  if (partial) {
    const sameDays = addDays(before.from, daysBetween(from, to));
    if (sameDays < before.to) before.to = sameDays;
  }
  return { range: { from, to }, partial, previous: before };
}

function customDates(from: string, to: string, today: string): Period {
  // Whole calendar months ("November 2026") compare with the months before.
  if (from === monthStart(monthOf(from)) && to === monthEnd(monthOf(to))) {
    return months(monthOf(from), monthOf(to) - monthOf(from) + 1, today);
  }
  const partial = from <= today && today <= to;
  const end = partial ? today : to;
  const days = daysBetween(from, end) + 1;
  return { range: { from, to: end }, partial, previous: { from: addDays(from, -days), to: addDays(from, -1) } };
}

/** The periods whose dates depend on the month the fiscal year starts. */
export const FISCAL_PERIODS: readonly PeriodName[] = ["this_quarter", "last_quarter", "this_fiscal_year", "last_fiscal_year"];

export function resolvePeriod(
  name: PeriodName,
  { today, fiscalYearStart = 1, custom }: { today: string; fiscalYearStart?: number; custom?: DateRange },
): Period {
  const now = monthOf(today);
  // Months since the fiscal year began, 0 to 11.
  const intoYear = (((now % 12) - (fiscalYearStart - 1)) + 12) % 12;
  const yearStart = now - intoYear;
  const quarterStart = yearStart + Math.floor(intoYear / 3) * 3;
  switch (name) {
    case "this_month":
      return months(now, 1, today);
    case "last_month":
      return months(now - 1, 1, today);
    case "this_quarter":
      return months(quarterStart, 3, today);
    case "last_quarter":
      return months(quarterStart - 3, 3, today);
    case "this_fiscal_year":
      return months(yearStart, 12, today);
    case "last_fiscal_year":
      return months(yearStart - 12, 12, today);
    case "last_12_months":
      return months(now - 12, 12, today); // the last 12 complete ones
    case "all_time":
      return { range: null, partial: false, previous: null };
    case "custom":
      if (!custom) throw new Error("A custom period needs its dates.");
      return customDates(custom.from, custom.to, today);
  }
}
