import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { type ReorderChoices, reorderChoices } from "../inventory/dashboard";
import { type ReorderForm, reorderFormOutputSchema as outputSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { REORDER_FORM_URI } from "../widgets/resources";
import { storageError } from "./errors";
import { sku, supplierId, units } from "./inventory-inputs";

// Opens the reorder form: the company's suppliers and active products (low
// ones first), and the starting values the model already knows from the chat.
// It writes nothing. The order is submitted only when the user presses
// "Submit order" in the form, which calls create_purchase_order through the
// host (app.callServerTool), so the user's click is the confirmation.

const inputSchema = z.object({
  supplier_id: supplierId.optional().describe("Start with this supplier chosen, if the user named one. From list_suppliers."),
  lines: z
    .array(z.object({ sku: sku(), quantity: units("quantity") }), { error: "lines must be a list of { sku, quantity }." })
    .max(50, { error: "lines can have at most 50 products." })
    .optional()
    .describe(
      "Start with these products and quantities, if the user named them. Leave it out to start with the low products " +
        "of the chosen supplier at their reorder quantities. The user can change everything.",
    ),
});

// The starting values: what the model passed, or else the low products (of
// the chosen supplier, or of the supplier most low products come from) at
// their reorder quantities.
export function prefillFor(choices: ReorderChoices, supplier_id: number | undefined, lines: { sku: string; quantity: number }[] | undefined): ReorderForm["prefill"] {
  const known = new Set(choices.products.map((p) => p.sku));
  const supplierKnown = supplier_id !== undefined && choices.suppliers.some((s) => s.supplier_id === supplier_id);
  if (lines?.length) return { supplier_id: supplierKnown ? supplier_id! : null, lines: lines.filter((l) => known.has(l.sku)) };

  const low = choices.products.filter((p) => p.low && p.supplier_id !== null);
  let supplier = supplierKnown ? supplier_id! : null;
  if (supplier === null && low.length > 0) {
    const counts = new Map<number, number>();
    for (const p of low) counts.set(p.supplier_id!, (counts.get(p.supplier_id!) ?? 0) + 1);
    supplier = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0]![0];
  }
  return {
    supplier_id: supplier,
    lines: low.filter((p) => p.supplier_id === supplier).map((p) => ({ sku: p.sku, quantity: p.reorder_quantity })),
  };
}

// The text answer, for a chat that shows no widget: the same choices, so the
// model can still help and call create_purchase_order itself.
function summary(form: ReorderForm): string {
  const suppliers = form.suppliers.map((s) => `- supplier ${s.supplier_id}: ${s.name}`).join("\n");
  const low = form.products.filter((p) => p.low).map((p) => `- ${p.sku} ${p.name}: ${p.on_hand} on hand, reorder ${p.reorder_quantity}`).join("\n");
  const start = form.prefill.lines.map((l) => `${l.sku} x ${l.quantity}`).join(", ");
  return (
    "Reorder form opened. Nothing is ordered until the user presses Submit order in the form. If no form is shown, " +
    "confirm the supplier, products and quantities with the user, then call create_purchase_order.\n" +
    `Starts with: ${form.prefill.supplier_id === null ? "no supplier" : `supplier ${form.prefill.supplier_id}`}` +
    `${start ? `, ${start}` : ", no lines"}.\nSuppliers:\n${suppliers || "- none"}\nLow stock:\n${low || "- nothing is low"}`
  );
}

export function registerOpenReorderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Show the REORDER FORM, where the user picks one of their company's suppliers, checks the products to order (low " +
        "stock first, at its reorder quantity), and submits a purchase order with a button. Use it whenever the user wants " +
        "to order or restock: \"reorder what's low\", \"order more gloves from our usual supplier\", \"we need to restock\". Pass " +
        "supplier_id and lines for anything the user already named, so the form starts filled in. This tool saves " +
        "nothing; the form's button calls create_purchase_order, which waits for a manager's approval. Not for looking " +
        "at stock (use list_stock_levels) or at an existing order (use get_purchase_order).",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async ({ supplier_id, lines }, ctx) => {
      const { orgId } = tenantOf(ctx);
      let choices: ReorderChoices;
      try {
        choices = await forTenant(ctx, (db) => reorderChoices(db, orgId), { snapshot: true });
      } catch (error) {
        return storageError("open_reorder_form", error);
      }
      const form: ReorderForm = { ...choices, prefill: prefillFor(choices, supplier_id, lines) };
      return { content: [{ type: "text", text: summary(form) }], structuredContent: form };
    },
  ).update({
    // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
    // Set through update(): registerAppTool's config type doesn't list it yet.
    scopeChallenge: requireScopes(SCOPES.read),
  });
}
