import { z } from "zod";
import type { NewOrder } from "../sales/create-order";
import { IMPORT_COLUMNS, type ImportRow } from "../schemas/imports";

// Checks one CSV row's values before any database work: the same rules as
// create_order (whole-number ids, quantity 1 to 1000, a real date that is
// not in the future and not before 2000). Whether the customer and product
// exist in the company is checked by createOrder itself, inside the
// transaction.

const todayUtc = () => new Date().toISOString().slice(0, 10);

// A YYYY-MM-DD date that exists (not 2026-02-30). Never throws: an invalid
// Date is caught by getTime() before toISOString() could throw.
const isRealDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

const id = (field: string) =>
  z
    .string()
    .regex(/^[0-9]{1,10}$/, { error: `${field} must be a whole number, like 3.` })
    .transform(Number)
    .refine((value) => value >= 1 && value <= 2_147_483_647, { error: `${field} must be a positive whole number.` });

const rowSchema = z.object({
  customer_id: id("customer_id"),
  product_id: id("product_id"),
  quantity: z
    .string()
    .regex(/^[0-9]{1,4}$/, { error: "quantity must be a whole number from 1 to 1000." })
    .transform(Number)
    .refine((value) => value >= 1 && value <= 1000, { error: "quantity must be a whole number from 1 to 1000." }),
  order_date: z
    .string()
    .transform((value) => (value === "" ? todayUtc() : value))
    .refine(isRealDate, { error: "order_date must be a real date like 2026-12-01, or empty for today." })
    .refine((value) => value <= todayUtc(), { error: "order_date can't be in the future." })
    .refine((value) => value >= "2000-01-01", { error: "order_date must be 2000-01-01 or later." }),
});

export type RowCheck = { ok: true; order: NewOrder } | { ok: false; reason: string };

export function checkRow(row: ImportRow): RowCheck {
  if (row.fields.length !== IMPORT_COLUMNS.length) {
    const has = row.fields.length > IMPORT_COLUMNS.length ? "more than 4 values" : `${row.fields.length} value(s)`;
    return { ok: false, reason: `The row has ${has}; it needs exactly 4 (${IMPORT_COLUMNS.join(", ")}).` };
  }
  const [customer_id, product_id, quantity, order_date] = row.fields;
  const parsed = rowSchema.safeParse({ customer_id, product_id, quantity, order_date });
  if (!parsed.success) return { ok: false, reason: parsed.error.issues[0]!.message };
  const value = parsed.data;
  return {
    ok: true,
    order: {
      customer_id: value.customer_id,
      order_date: value.order_date,
      items: [{ product_id: value.product_id, quantity: value.quantity }],
    },
  };
}
