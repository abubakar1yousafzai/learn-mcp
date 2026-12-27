// Number and date formats shared by the widgets, in the browser's own locale.
// Stockroom Inventory's money arrives in cents of the company's currency
// (formatCents); the dollar formats are kept for the shared chart block.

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

/**
 * Cents in the company's currency: 123456 and "EUR" -> "€1,234.56". Before a
 * manager saves the settings there is no currency, so the number is shown
 * plainly rather than in a currency it may not be.
 */
export function formatCents(cents: number, currency: string | null): string {
  const value = cents / 100;
  if (currency) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(value);
    } catch {
      // An unknown code: fall through to the plain number with the code after it.
    }
  }
  const plain = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  return currency ? `${plain} ${currency}` : plain;
}
