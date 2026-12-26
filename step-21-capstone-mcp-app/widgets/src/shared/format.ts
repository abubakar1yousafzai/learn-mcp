// Number and date formats shared by the widgets. The data is in dollars (see
// the tools' output schemas), shown in the browser's own locale.

const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
// Short money for axis ticks: $1.2K, $35K, $1.5M.
const compactDollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });

export const formatMoney = (value: number): string => dollars.format(value);
export const formatCompactMoney = (value: number): string => compactDollars.format(value);
export const formatCount = (value: number): string => whole.format(value);

/** "2026-03" -> "Mar 2026", in the browser's language. Anything else comes back as it is. */
export function monthLabel(value: string): string {
  const [year, month] = value.split("-").map(Number);
  if (!year || !month) return value;
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
}

/** The dates a block covers; an open end is said in words. */
export function dateRange(from: string | null, to: string | null): string {
  return !from && !to ? "All dates" : `${from ?? "First order"} to ${to ?? "latest"}`;
}

export type Change = { direction: "up" | "down" | "flat"; text: string };

/** How a figure moved from the period before, in words and a whole percent. */
export function changeFrom(current: number, previous: number): Change {
  if (previous === 0) {
    // No percentage of nothing: say what happened instead.
    return current === 0 ? { direction: "flat", text: "None in either period" } : { direction: "up", text: "None the period before" };
  }
  const percent = Math.round(((current - previous) / previous) * 100);
  if (percent === 0) return { direction: "flat", text: "About the same" };
  return percent > 0 ? { direction: "up", text: `Up ${formatCount(percent)}%` } : { direction: "down", text: `Down ${formatCount(-percent)}%` };
}
