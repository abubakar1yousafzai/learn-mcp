import { z } from "zod";

// Input pieces several sales tools share, so a date or an id means the same
// thing, with the same error message, in every tool.

// A calendar date. The regex keeps the format exact; the refine catches
// dates that match it but don't exist, like 2026-02-30. Zod runs the refine
// even when the regex already failed, so it must not throw on text like
// "May 2026" (an invalid Date's toISOString() would).
const isRealDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return true; // the regex reports this one
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

export const day = (field: string) =>
  z
    .string({ error: `${field} must be a date like 2026-05-01.` })
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: `${field} must be a date like 2026-05-01.` })
    .refine(isRealDate, { error: `${field} is not a real calendar date.` });

// A row id from another tool's output (customer_id, product_id...). Ids are
// positive whole numbers; Postgres integers stop at 2147483647.
export const rowId = (field: string) =>
  z
    .number({ error: `${field} must be a whole number taken from another tool's output.` })
    .int({ error: `${field} must be a whole number taken from another tool's output.` })
    .min(1, { error: `${field} must be at least 1.` })
    .max(2_147_483_647, { error: `${field} is too large to be an id.` });

// A whole number between min and max, with one message for every way of
// getting it wrong.
export const count = (field: string, min: number, max: number, fallback: number) =>
  z
    .number({ error: `${field} must be a whole number from ${min} to ${max}.` })
    .int({ error: `${field} must be a whole number from ${min} to ${max}.` })
    .min(min, { error: `${field} must be at least ${min}.` })
    .max(max, { error: `${field} can be at most ${max}.` })
    .default(fallback);

// from must not be after to. Returns the message for a tool error, or null.
export function dateRangeError(from: string | undefined, to: string | undefined): string | null {
  return from && to && from > to ? `from (${from}) is after to (${to}). Swap them, or leave one out.` : null;
}
