import { z } from "zod";
import { createdOrderSchema } from "./sales";

// The draft order kept in the user's UserState Durable Object (step 11), and
// what the draft tools return. One schema gives the TypeScript type, the
// tools' output schemas and the check on what the object hands back.

// The same limits as create_order, so a draft that fits is an order that fits.
export const DRAFT_MAX_LINES = 20;
export const DRAFT_MAX_QUANTITY = 1000;

export const draftLineSchema = z.object({
  product_id: z.number(),
  product: z.string().describe("The product's name when it was added."),
  quantity: z.number(),
});

export const draftSchema = z.object({
  draft_id: z.string().describe("This draft's id. The order made from it records it, so it is saved only once."),
  customer_id: z.number().nullable().describe("Null until a customer is chosen; submit_draft needs one."),
  customer: z.string().nullable(),
  items: z.array(draftLineSchema),
  updated_at: z.string().describe("When the draft last changed (UTC)."),
  status: z
    .enum(["open", "submitting"])
    .describe("submitting: a submit started and its result is not known yet. Call submit_draft again; it can't make the order twice."),
});

export type DraftLine = z.infer<typeof draftLineSchema>;
export type Draft = z.infer<typeof draftSchema>;

// view_draft, add_to_draft and clear_draft all answer with the draft as it
// is now, or null when there is none. No prices: those are read when the
// draft is submitted (each line is charged the list price at that moment).
export const draftResultSchema = z.object({
  draft: draftSchema.nullable(),
});

export const submittedDraftSchema = z.object({
  order: createdOrderSchema,
  already_saved: z
    .boolean()
    .describe("true when an earlier submit of this draft had already saved the order; nothing new was written."),
});
