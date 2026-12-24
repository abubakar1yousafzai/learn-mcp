import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { publishEvents } from "../events/publish";
import { tenantEnvelope } from "../tenant/names";
import { createOrderFromDraft, OrderRefused, type CreatedOrder } from "../sales/create-order";
import { submittedDraftSchema as outputSchema } from "../schemas/draft";
import type { SubmitStart } from "../state/user-state";
import { userStateFor } from "../state/user-state-client";
import { tenantOf } from "../tenant/context";
import { draftText } from "./draft-text";
import { stateError, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";

// Saves the user's draft order as a real order in Neon, with the same logic
// as create_order (src/sales/create-order.ts: the customer and products must
// be the company's, list prices copied, one transaction), then clears the
// draft.
//
// Order of work, so a failure anywhere loses nothing and saves nothing twice:
//   1. the Durable Object hands over the draft and marks it "submitting";
//   2. Neon saves the order with the draft's id (one order per draft id);
//   3. only after Neon has committed, the draft is cleared.
// If the reply is lost after step 2, the draft is still there, and calling
// submit_draft again finds the order step 2 made instead of making another.

const todayUtc = () => new Date().toISOString().slice(0, 10);

export function registerSubmitDraft(server: McpServer): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Save the user's draft order (built with add_to_draft) as a real order, dated today, then clear the draft. " +
        "Each line is charged the product's current list price in dollars. Call it when the user confirms the draft " +
        "is complete; show it with view_draft first if they haven't seen it. Calling it again after a failure is safe: " +
        "a draft is never saved twice.",
      inputSchema: z.object({}),
      outputSchema,
      // The token must carry stockroom:write (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.write),
      // Creates an order and removes the draft it came from, which is the
      // point of submitting (not destructive). Again with the same draft
      // returns the same order (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "submit_draft");
      if (limited) return limited;

      const { orgId } = tenantOf(ctx);
      const { stub, owner } = userStateFor(ctx);

      let start: SubmitStart;
      try {
        start = await stub.startSubmit(owner);
      } catch (error) {
        return stateError("submit_draft", error);
      }
      if (start.kind === "empty") {
        return toolError("The draft order is empty. Add products with add_to_draft first.");
      }
      if (start.kind === "no_customer") {
        return toolError(`${draftText(start.draft)}\nThe draft has no customer. Set one with add_to_draft (customer_id), then submit again.`);
      }
      const { draft } = start;

      let saved: { order: CreatedOrder; already_saved: boolean };
      try {
        saved = await forTenant(ctx, (db) =>
          createOrderFromDraft(
            db,
            orgId,
            {
              customer_id: draft.customer_id,
              order_date: todayUtc(),
              items: draft.items.map(({ product_id, quantity }) => ({ product_id, quantity })),
            },
            draft.draft_id,
            tenantEnvelope(ctx),
          ),
        );
      } catch (error) {
        if (error instanceof OrderRefused) {
          // Nothing was saved: the draft opens again so the user can fix it.
          try {
            await stub.abortSubmit(owner, draft.draft_id);
          } catch (stateFailure) {
            return stateError("submit_draft", stateFailure);
          }
          return toolError(`${error.message} The draft is kept: fix it with clear_draft and add_to_draft.`);
        }
        // Saved or not, we can't tell. The draft stays "submitting" with its
        // id, so the next submit_draft either finds the order or makes it.
        return storageError("submit_draft", error, "Call submit_draft again: it can't save the same draft twice.");
      }

      // A new order's events are in the outbox, committed with it: tell the
      // events queue (step 15). An order that was already saved had its
      // events sent then.
      if (!saved.already_saved) await publishEvents(tenantEnvelope(ctx));

      // The order is in Neon. Now, and only now, the draft goes. If this one
      // call fails the order still stands, and the next submit_draft returns
      // it (already_saved) and clears the draft then.
      try {
        await stub.finishSubmit(owner, draft.draft_id);
      } catch (error) {
        console.error(JSON.stringify({ event: "draft_clear_after_submit_failed", error: error instanceof Error ? error.name : typeof error }));
      }

      const o = saved.order;
      const head = saved.already_saved ? `This draft was already saved as ${o.order_no}; no new order was made.` : `Created ${o.order_no} from the draft.`;
      const text =
        `${head} Order ${o.order_id} for ${o.customer} on ${o.order_date}, total $${o.total.toFixed(2)}:\n` +
        o.lines.map((l) => `- ${l.quantity} x ${l.product} at $${l.unit_price.toFixed(2)} = $${l.line_total.toFixed(2)}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: saved };
    },
  );
}
