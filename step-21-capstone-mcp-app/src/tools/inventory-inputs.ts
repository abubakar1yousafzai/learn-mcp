import { z } from "zod";
import { isPlainLine, isPlainText } from "../schemas/plain-text";

// Input pieces the inventory tools share, so a SKU or an order number means
// the same thing, with the same message, in every tool. Every string has a
// maxLength and every number a range (test/input-limits.test.ts). Text that
// people type and others later read (names, notes, reasons) must be plain:
// one line, or plain text for notes, with no invisible characters that could
// hide an instruction from the person reading it.

export const sku = (field = "sku") =>
  z
    .string({ error: `${field} must be a product code like GLV-100, from list_stock_levels or find_products.` })
    .max(32, { error: `${field} can be at most 32 characters.` })
    .regex(/^[A-Z0-9][A-Z0-9-]{0,31}$/, {
      error: `${field} must be a product code in capitals, letters, digits and dashes, like GLV-100.`,
    });

export const poNumber = z
  .number({ error: "po_number must be the order's number, e.g. 12 for PO-12, from list_purchase_orders." })
  .int({ error: "po_number must be a whole number, e.g. 12 for PO-12." })
  .min(1, { error: "po_number must be at least 1." })
  .max(2_147_483_647, { error: "po_number is too large to be an order number." })
  .describe("The order's number: 12 for PO-12. From list_purchase_orders or an earlier result.");

export const supplierId = z
  .number({ error: "supplier_id must be a whole number from list_suppliers." })
  .int({ error: "supplier_id must be a whole number from list_suppliers." })
  .min(1, { error: "supplier_id must be at least 1." })
  .max(2_147_483_647, { error: "supplier_id is too large to be an id." });

export const units = (field: string, min = 1) =>
  z
    .number({ error: `${field} must be a whole number of units from ${min} to 1,000,000.` })
    .int({ error: `${field} must be a whole number of units.` })
    .min(min, { error: `${field} must be at least ${min}.` })
    .max(1_000_000, { error: `${field} can be at most 1,000,000.` });

// One plain line, 1 to max characters.
export const line = (field: string, max: number) =>
  z
    .string({ error: `${field} must be text.` })
    .min(1, { error: `${field} can't be empty.` })
    .max(max, { error: `${field} can be at most ${max} characters.` })
    .refine((text) => text.trim() !== "", { error: `${field} can't be only spaces.` })
    .refine(isPlainLine, { error: `${field} must be one line of plain text, with no line breaks or invisible characters.` });

// A note: several lines are fine, invisible characters are not.
export const note = (field: string, max = 1000) =>
  z
    .string({ error: `${field} must be text.` })
    .max(max, { error: `${field} can be at most ${max} characters.` })
    .refine(isPlainText, { error: `${field} must be plain text, with no invisible characters.` });

// Chosen by the client for each new write and sent again, unchanged, if the
// same call is retried: the second call then returns the first result
// instead of recording the movement twice.
export const idempotencyKey = z
  .string({ error: "idempotency_key must be 8 to 64 letters, digits, - or _." })
  .regex(/^[A-Za-z0-9_-]{8,64}$/, { error: "idempotency_key must be 8 to 64 letters, digits, - or _." })
  .max(64, { error: "idempotency_key can be at most 64 characters." })
  .describe(
    "A new random text (8 to 64 letters, digits, - or _) for each new movement, e.g. a UUID. If the call fails " +
      "or times out, retry with the SAME key: the movement is then recorded once, never twice.",
  );

export const pageSize = (fallback = 20) =>
  z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int({ error: "limit must be a whole number from 1 to 50." })
    .min(1, { error: "limit must be at least 1." })
    .max(50, { error: "limit can be at most 50." })
    .default(fallback)
    .describe("How many per page, 1 to 50.");
