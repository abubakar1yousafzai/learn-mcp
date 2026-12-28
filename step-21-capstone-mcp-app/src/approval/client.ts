import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { inSpan } from "../observability/span";
import { tenantOf } from "../tenant/context";
import { tenantEnvelope, tenantWorkflowId } from "../tenant/names";
import { type ApprovalParams, approvalRunId, ORDER_CHANGED } from "./params";

// The only way a tool reaches the approval Workflow (PO_APPROVAL).
//
// The instance id is built from the verified company (tenantWorkflowId), so
// a tool can only ever start or nudge a run of the caller's own company, and
// the order number only picks which of that company's runs.
//
// Both calls are best effort and never fail the tool: the order change is
// already committed in Neon, which is the source of truth. Without a run an
// order is still listed as late once its date passes (the LATE rule in
// src/inventory/purchase-orders.ts); it is only not marked sent or overdue.
// A failure is logged, so it is visible.

// cf's generated types leave a bindings.workflow() binding untyped; this
// names its params.
const workflow = () => env.PO_APPROVAL as Workflow<ApprovalParams>;

const log = (event: string, ctx: ServerContext, poNumber: number, error: unknown) => {
  const { orgId, userId, requestId } = tenantOf(ctx);
  console.error(JSON.stringify({ event, orgId, userId, requestId, po_number: poNumber, error: errorForLog(error) }));
};

// Each call is a span ("workflow start" / "workflow nudge"), with the run id
// and no company data, so a slow or failed Workflow call shows in the trace.
const span = <T>(op: "start" | "nudge", poNumber: number, work: () => Promise<T>) =>
  inSpan(`workflow ${op}`, { "workflow.op": op, "stockroom.run_id": approvalRunId(poNumber) }, work);

// Starts the order's run. Starting it again (a retry) finds the first one.
export async function startApproval(ctx: ServerContext, poNumber: number): Promise<void> {
  try {
    await span("start", poNumber, () =>
      workflow().create({ id: tenantWorkflowId(ctx, approvalRunId(poNumber)), params: { tenant: tenantEnvelope(ctx), po_number: poNumber } }),
    );
  } catch (error) {
    if (!/already exists/i.test(String(error))) log("po_approval_start_failed", ctx, poNumber, error);
  }
}

// Tells the order's run to look at the order again. With `startIfMissing`
// (an approval), an order with no live run (one made before this Workflow
// existed, or whose run ended after 7 days) gets a new run first, so the
// approval still leads to the order being sent. An event sent before the run
// reaches its wait is kept for it.
export async function nudgeApproval(ctx: ServerContext, poNumber: number, options: { startIfMissing?: boolean } = {}): Promise<void> {
  await span("nudge", poNumber, () => nudge(ctx, poNumber, options));
}

async function nudge(ctx: ServerContext, poNumber: number, { startIfMissing = false }: { startIfMissing?: boolean }): Promise<void> {
  const id = tenantWorkflowId(ctx, approvalRunId(poNumber));
  const event = { type: ORDER_CHANGED, payload: { requestId: tenantOf(ctx).requestId } };
  try {
    const instance = await workflow().get(id);
    const { status } = await instance.status();
    if (status === "complete" || status === "errored" || status === "terminated") {
      // The run is over. Its id can be used again only after a restart,
      // which keeps the same params (the company and order don't change).
      if (!startIfMissing) return;
      await instance.restart();
    }
    await instance.sendEvent(event);
  } catch (error) {
    if (!startIfMissing) {
      log("po_approval_event_failed", ctx, poNumber, error);
      return;
    }
    // No run with this id yet: start one, then send the event.
    try {
      const instance = await workflow().create({ id, params: { tenant: tenantEnvelope(ctx), po_number: poNumber } });
      await instance.sendEvent(event);
    } catch (second) {
      log("po_approval_event_failed", ctx, poNumber, second);
    }
  }
}
