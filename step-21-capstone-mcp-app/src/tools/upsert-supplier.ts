import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { upsertSupplier, type UpsertSupplierResult } from "../inventory/suppliers";
import { supplierSchema } from "../schemas/inventory";
import { tenantOf } from "../tenant/context";
import { forbidden, storageError, toolError } from "./errors";
import { line, note, supplierId } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Managers add a supplier, or change one. Not destructive (a supplier is
// never deleted, old orders still point at it), so no confirmation.

const inputSchema = z.object({
  supplier_id: supplierId.optional().describe("To change a supplier: its id from list_suppliers. Leave it out to add a new one."),
  name: line("name", 120).describe("The supplier's name."),
  contact_email: z
    .email({ error: "contact_email must be an email address." })
    .max(254, { error: "contact_email is too long." })
    .optional()
    .describe("Where orders go. Optional."),
  contact_phone: z
    .string({ error: "contact_phone must be text." })
    .max(40, { error: "contact_phone can be at most 40 characters." })
    .regex(/^[0-9+() -]{3,40}$/, { error: "contact_phone may hold only digits, spaces, +, - and brackets." })
    .optional(),
  lead_time_days: z
    .number({ error: "lead_time_days must be a whole number of days." })
    .int({ error: "lead_time_days must be a whole number of days." })
    .min(0, { error: "lead_time_days can't be negative." })
    .max(365, { error: "lead_time_days can be at most 365." })
    .optional()
    .describe("Days the supplier usually takes to deliver. Leave it out to use the company's default."),
  note: note("note").optional().describe("Anything worth keeping about the supplier. Optional."),
});

const outputSchema = z.object({ created: z.boolean(), supplier: supplierSchema });

export function registerUpsertSupplier(server: McpServer): void {
  server.registerTool(
    "upsert_supplier",
    {
      title: "Add or change a supplier",
      description:
        "Add a supplier to the signed-in user's company, or change one (give its supplier_id). A change replaces every " +
        "field, so send the ones to keep too (read them with list_suppliers). Managers only: for staff it returns a " +
        "permission error, so do not retry it.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.admin),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) => {
      const limited = await checkWriteLimit(ctx, "upsert_supplier");
      if (limited) return limited;
      const { orgId, userId, role } = tenantOf(ctx);
      if (role !== "manager") return forbidden("add or change suppliers");
      let result: UpsertSupplierResult;
      try {
        result = await forTenant(ctx, (db) => upsertSupplier(db, orgId, userId, input));
      } catch (error) {
        return storageError("upsert_supplier", error);
      }
      switch (result.status) {
        case "not_found":
          return toolError(`There is no supplier ${input.supplier_id} in this company. Leave supplier_id out to add a new one.`);
        case "name_taken":
          return toolError(`Supplier ${result.supplier_id} already has the name ${input.name}. To change it, send supplier_id ${result.supplier_id}.`);
        default:
          return {
            content: [{ type: "text", text: `${result.status === "created" ? "Added" : "Updated"} supplier ${result.supplier.name} (supplier ${result.supplier.supplier_id}).` }],
            structuredContent: { created: result.status === "created", supplier: result.supplier },
          };
      }
    },
  );
}
