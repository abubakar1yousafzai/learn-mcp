import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCOPES } from "../auth/scopes";
import { forTenant } from "../db/tenant";
import { type MovementResult, recordMovement } from "../inventory/stock";
import { tenantOf } from "../tenant/context";
import { storageError, toolError } from "./errors";
import { idempotencyKey, line, note, sku, units } from "./inventory-inputs";
import { checkWriteLimit } from "./write-limit";

// Staff record what happens on the shelf: units taken out, a correction, or
// a stock count. Deliveries are not recorded here: receive_purchase_order
// records them, so every receipt is tied to its order.
//
// No confirmation: a movement is small, common and corrected by another
// movement (history is never changed), and asking each time would slow the
// stockroom down. The idempotency key makes a retried call safe.

const inputSchema = z.object({
  sku: sku().describe("The product's code, e.g. GLV-100. From find_products or list_stock_levels."),
  kind: z
    .enum(["issue", "adjustment", "count"], { error: "kind must be issue, adjustment or count." })
    .describe(
      "issue: units taken out (quantity = how many). adjustment: a correction, + for found and - for lost or " +
        "damaged (quantity signed). count: a stock count, quantity = what is on the shelf now; the difference is recorded.",
    ),
  quantity: z
    .number({ error: "quantity must be a whole number." })
    .int({ error: "quantity must be a whole number." })
    .min(-1_000_000, { error: "quantity must be at least -1,000,000." })
    .max(1_000_000, { error: "quantity can be at most 1,000,000." })
    .describe("issue: units taken out (positive). adjustment: signed change. count: units counted on the shelf (0 or more)."),
  reason: line("reason", 200).describe("Why, in a few words: \"order for Café Rio\", \"water damage\", \"weekly count\"."),
  note: note("note").optional().describe("Anything else worth keeping. Optional."),
  idempotency_key: idempotencyKey,
});

const outputSchema = z.object({
  recorded: z.boolean().describe("False when a count matched the shelf, so there was nothing to record."),
  sku: z.string(),
  change: z.number().int().describe("Units added (+) or taken out (-)."),
  on_hand_before: z.number().int(),
  on_hand: z.number().int(),
  replayed: z.boolean().describe("True when this idempotency_key was already used: the first result is returned, nothing new recorded."),
});

// Checks the shape of quantity for the kind before touching the database.
export function quantityProblem(kind: "issue" | "adjustment" | "count", quantity: number): string | null {
  if (kind === "issue" && quantity < 1) return "For an issue, quantity is how many were taken out: a whole number of at least 1.";
  if (kind === "adjustment" && quantity === 0) return "An adjustment of 0 changes nothing. Use + for found units and - for lost or damaged ones.";
  if (kind === "count" && quantity < 0) return "For a count, quantity is what is on the shelf now: 0 or more.";
  return null;
}

export function registerRecordStockMovement(server: McpServer): void {
  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record a change of stock in the signed-in user's company: units taken out (issue), a correction (adjustment) " +
        "or a stock count (count). Deliveries are recorded with receive_purchase_order, not here. Send a new " +
        "idempotency_key for each new movement, and the same key when retrying, so nothing is counted twice. Stock " +
        "can't go below zero: if there aren't enough units, nothing is recorded and the current number is returned.",
      inputSchema,
      outputSchema,
      scopeChallenge: requireScopes(SCOPES.write),
      // Adds a movement, never removes one; the same key twice records once.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sku: code, kind, quantity, reason, note: text, idempotency_key }, ctx) => {
      const limited = await checkWriteLimit(ctx, "record_stock_movement");
      if (limited) return limited;
      const problem = quantityProblem(kind, quantity);
      if (problem) return toolError(problem);

      const { orgId, userId } = tenantOf(ctx);
      const request = kind === "count" ? { kind, counted: quantity } : { kind, quantity };
      let result: MovementResult;
      try {
        result = await forTenant(ctx, (db) =>
          recordMovement(db, orgId, userId, { ...request, sku: code, reason, note: text ?? null, idempotencyKey: idempotency_key }),
        );
      } catch (error) {
        return storageError("record_stock_movement", error, "Try once more with the SAME idempotency_key, so it can't be counted twice.");
      }

      switch (result.status) {
        case "unknown_sku":
          return toolError(`There is no product ${code} in this company. Find the right code with find_products.`);
        case "inactive":
          return toolError(`${code} is no longer stocked (inactive). A manager can make it active again with upsert_product.`);
        case "key_reused":
          return toolError("That idempotency_key was already used for a different movement. Use a new key for a new movement.");
        case "not_enough":
          return toolError(
            `Only ${result.on_hand} of ${code} on hand, so ${result.asked} can't be taken out. Nothing was recorded. ` +
              "If the shelf has more, record a count first.",
          );
        case "no_change":
          return {
            content: [{ type: "text", text: `The count matches: ${result.on_hand} of ${code} on hand. Nothing to record.` }],
            structuredContent: { recorded: false, sku: code, change: 0, on_hand_before: result.on_hand, on_hand: result.on_hand, replayed: false },
          };
        case "recorded": {
          const sign = result.quantity > 0 ? "+" : "";
          return {
            content: [
              {
                type: "text",
                text:
                  `${result.replayed ? "Already recorded" : "Recorded"} ${kind} of ${sign}${result.quantity} for ${code}: ` +
                  `${result.on_hand_before} -> ${result.on_hand} on hand.`,
              },
            ],
            structuredContent: {
              recorded: true,
              sku: code,
              change: result.quantity,
              on_hand_before: result.on_hand_before,
              on_hand: result.on_hand,
              replayed: result.replayed,
            },
          };
        }
      }
    },
  );
}
