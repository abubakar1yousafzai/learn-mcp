import type { Draft } from "../schemas/draft";

// The short text every draft tool puts beside its structured result.
export function draftText(draft: Draft | null): string {
  if (!draft || draft.items.length === 0) return "The draft order is empty.";
  const customer = draft.customer ? `for ${draft.customer} (customer ${draft.customer_id})` : "with no customer chosen yet";
  const lines = draft.items.map((l) => `- ${l.quantity} x ${l.product} (product ${l.product_id})`).join("\n");
  const status = draft.status === "submitting" ? "\nA submit is in progress: call submit_draft again to finish it." : "";
  return `Draft order ${customer}, ${draft.items.length} product${draft.items.length === 1 ? "" : "s"}:\n${lines}${status}`;
}
