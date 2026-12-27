import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ApprovalOutcome, type ApprovalParams, APPROVAL_SERVICE_USER, approvalRunId, ORDER_CHANGED } from "../src/approval/params";
import { withTenant } from "../src/db/tenant";
import { createPurchaseOrder, decide, receive } from "../src/inventory/purchase-orders";
import { workflowInstanceId } from "../src/tenant/names";
import { removeFromCompany, setRole, type TestUser } from "./auth-helpers";
import { withOwnerDb } from "./owner-db";
import { addMember, type Pair, supplierIdOf, tool, twoCompanies } from "./tenancy/fixtures";

// The purchase-order approval Workflow (the Workflows extra), run for real
// in the Workers runtime against this run's Neon branch.
//
// Most tests make an order straight in Neon (no run yet), decide it as the
// decision tools would, then start the run themselves through
// introspectWorkflowInstance, which lets a test skip a wait (forceEventTimeout)
// instead of waiting days. The last tests go through the tools end to end.

const workflow = () => env.PO_APPROVAL as Workflow<ApprovalParams>;
type Modify = Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0];

let p: Pair;
let approver: TestUser; // a second manager of company A, who gets demoted or removed

beforeAll(async () => {
  p = await twoCompanies();
  approver = await addMember("Ayla A-Approver", p.a.manager);
  await setRole(approver, "admin");
});

const envelope = (user: TestUser) => ({ orgId: user.orgId, userId: user.userId, requestId: `test-${crypto.randomUUID()}` });

// A new submitted order in a company, made as `by`, with no run.
async function newOrder(by: TestUser, expectedDate: string): Promise<number> {
  const inA = by.orgId === p.a.manager.orgId;
  const supplierId = await supplierIdOf(inA ? p.a : p.b);
  const sku = inA ? "CUP-12" : "MOP-MF";
  const result = await withTenant(by.orgId, (db) =>
    createPurchaseOrder(db, by.orgId, by.userId, { supplierId, lines: [{ sku, quantity: 5 }], note: null, expectedDate }),
  );
  if (result.status !== "created") throw new Error(`Order not created: ${result.status}`);
  return result.po_number;
}

const decideAs = (manager: TestUser, po: number, decision: "approve" | "reject", reason: string | null = null) =>
  withTenant(manager.orgId, (db) => decide(db, manager.orgId, manager.userId, po, decision, reason));

const orderRow = (orgId: string, po: number) =>
  withOwnerDb(async (db) =>
    (
      await db.query<{ status: string; decided_by: string | null; decision_reason: string | null; workflow_id: string | null }>(
        "select status, decided_by, decision_reason, workflow_id from purchase_orders where org_id = $1 and po_number = $2",
        [orgId, po],
      )
    ).rows[0],
  );

const auditRows = (orgId: string, tool: string) =>
  withOwnerDb(async (db) =>
    (await db.query<{ user_id: string; outcome: string; client_id: string }>("select user_id, outcome, client_id from audit_log where org_id = $1 and tool = $2", [orgId, tool])).rows,
  );

// Starts the order's run with `prepare` applied, runs `during` while it
// goes (to change the order and send the tools' event, as they would), and
// waits for the run to end.
async function runApproval(
  starter: TestUser,
  po: number,
  prepare: Modify,
  { orgId = starter.orgId, during }: { orgId?: string; during?: () => Promise<void> } = {},
): Promise<ApprovalOutcome> {
  const id = workflowInstanceId(orgId, approvalRunId(po));
  await using instance = await introspectWorkflowInstance(workflow(), id);
  await instance.modify(prepare);
  await workflow().create({ id, params: { tenant: { ...envelope(starter), orgId }, po_number: po } });
  await during?.();
  await instance.waitForStatus("complete");
  return (await instance.getOutput()) as ApprovalOutcome;
}

const nothing: Modify = async () => {};

// What a tool does after changing an order: tell its run.
const sendChanged = async (orgId: string, po: number) =>
  (await workflow().get(workflowInstanceId(orgId, approvalRunId(po)))).sendEvent({ type: ORDER_CHANGED, payload: { requestId: "test" } });

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

describe("the approval Workflow", () => {
  it("marks an approved order sent, as the manager who approved it, and ends when it is received", async () => {
    const orgId = p.a.manager.orgId;
    const po = await newOrder(p.a.staff, "2099-01-01");
    await decideAs(p.a.manager, po, "approve");
    const outcome = await runApproval(p.a.staff, po, nothing, {
      during: async () => {
        await until(async () => (await orderRow(orgId, po))?.status === "sent", "the order to be sent");
        expect(await orderRow(orgId, po)).toMatchObject({ decided_by: p.a.manager.userId, workflow_id: workflowInstanceId(orgId, approvalRunId(po)) });
        await withTenant(orgId, (db) => receive(db, orgId, p.a.staff.userId, po));
        await sendChanged(orgId, po);
      },
    });
    expect(outcome).toEqual({ status: "sent", po_number: po, ended: "received" });
    expect(await auditRows(p.a.manager.orgId, "po_mark_sent")).toContainEqual({ user_id: p.a.manager.userId, outcome: "ok", client_id: "workflow:po-approval" });
  });

  it("marks a sent order past its date overdue, under its service identity, and ends when it is cancelled", async () => {
    const orgId = p.a.manager.orgId;
    const po = await newOrder(p.a.staff, "2026-01-05");
    await decideAs(p.a.manager, po, "approve");
    const outcome = await runApproval(p.a.staff, po, nothing, {
      during: async () => {
        await until(async () => (await orderRow(orgId, po))?.status === "overdue", "the order to be overdue");
        await withTenant(orgId, (db) => decide(db, orgId, p.a.manager.userId, po, "cancel", "Supplier never delivered."));
        await sendChanged(orgId, po);
      },
    });
    expect(outcome).toEqual({ status: "sent", po_number: po, ended: "cancelled" });
    const rows = await auditRows(p.a.manager.orgId, "po_mark_overdue");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.user_id).toBe(APPROVAL_SERVICE_USER);
  });

  it("withdraws an approval when the approver was demoted before the order was sent", async () => {
    const po = await newOrder(p.a.staff, "2099-01-01");
    await decideAs(approver, po, "approve"); // a manager at this moment
    await setRole(approver, "member"); // demoted before the run acts
    try {
      const outcome = await runApproval(p.a.staff, po, (m) => m.forceEventTimeout({ name: "wait-for-decision-2" }));
      expect(outcome.status).toBe("ended");
      const row = await orderRow(p.a.manager.orgId, po);
      expect(row).toMatchObject({ status: "submitted", decided_by: null });
      expect(row?.decision_reason).toMatch(/no longer a manager/);
      expect(await auditRows(p.a.manager.orgId, "po_approval_withdrawn")).toContainEqual({ user_id: approver.userId, outcome: "refused", client_id: "workflow:po-approval" });
    } finally {
      await setRole(approver, "admin");
    }
  });

  it("withdraws an approval when the approver was removed from the company", async () => {
    const leaver = await addMember("Lee A-Leaver", p.a.manager);
    await setRole(leaver, "admin");
    const po = await newOrder(p.a.staff, "2099-01-01");
    await decideAs(leaver, po, "approve");
    await removeFromCompany(leaver);
    await runApproval(p.a.staff, po, (m) => m.forceEventTimeout({ name: "wait-for-decision-2" }));
    const row = await orderRow(p.a.manager.orgId, po);
    expect(row).toMatchObject({ status: "submitted", decided_by: null });
    expect(row?.decision_reason).toMatch(/no longer a member/);
  });

  it("ends when the order is rejected, whatever the event says", async () => {
    const po = await newOrder(p.a.staff, "2099-01-01");
    // A manager rejected it, and the tool sent the event. The run reads the
    // status from Neon, so it ends whether it sees the order before or after
    // its wait.
    await decideAs(p.a.manager, po, "reject", "Not needed.");
    const outcome = await runApproval(p.a.staff, po, (m) => m.mockEvent({ type: ORDER_CHANGED, payload: { requestId: "test" } }));
    expect(outcome).toEqual({ status: "ended", po_number: po, reason: "The order was rejected." });
  });

  it("ends without changing the order when no manager decides in time", async () => {
    const po = await newOrder(p.a.staff, "2099-01-01");
    const outcome = await runApproval(p.a.staff, po, (m) => m.forceEventTimeout({ name: "wait-for-decision-1" }));
    expect(outcome.status).toBe("ended");
    expect(outcome).toMatchObject({ reason: expect.stringMatching(/No manager decided within 7 days/) });
    expect((await orderRow(p.a.manager.orgId, po))?.status).toBe("submitted");
  });
});

describe("the approval Workflow keeps to the company in its envelope", () => {
  it("a run in company B's name never touches company A's order of the same number", async () => {
    const po = await newOrder(p.a.staff, "2099-01-01");
    await decideAs(p.a.manager, po, "approve");
    // B has no order with this number (B's sample set has two).
    const outcome = await runApproval(p.b.manager, po, nothing);
    expect(outcome).toEqual({ status: "ended", po_number: po, reason: "The order no longer exists." });
    expect((await orderRow(p.a.manager.orgId, po))?.status).toBe("approved");
  });
});

describe("through the tools", () => {
  it("create starts the run; approve has it sent; receive ends it", async () => {
    const supplier = await supplierIdOf(p.a);
    const created = await tool(p.a.staff, "create_purchase_order", { supplier_id: supplier, lines: [{ sku: "NAP-01", quantity: 3 }] });
    const po: number = created.structuredContent.po_number;
    await until(async () => (await orderRow(p.a.manager.orgId, po))?.workflow_id !== null, "the run to record itself");

    const approved = await tool(p.a.manager, "approve_purchase_order", { po_number: po });
    expect(approved.structuredContent).toEqual({ po_number: po, status: "approved" });
    await until(async () => (await orderRow(p.a.manager.orgId, po))?.status === "sent", "the order to be sent");

    const received = await tool(p.a.staff, "receive_purchase_order", { po_number: po });
    expect(received.structuredContent.already_received).toBe(false);
    const id = workflowInstanceId(p.a.manager.orgId, approvalRunId(po));
    await until(async () => (await (await workflow().get(id)).status()).status === "complete", "the run to end");
  });

  it("approving an order made before its run existed starts one, and B's order is sent in B only", async () => {
    // B's sample PO-2 is submitted and has no run.
    const before = await orderRow(p.a.manager.orgId, 2);
    await tool(p.b.manager, "approve_purchase_order", { po_number: 2 });
    await until(async () => (await orderRow(p.b.manager.orgId, 2))?.status === "sent", "B's PO-2 to be sent");
    expect(await orderRow(p.a.manager.orgId, 2)).toEqual(before);
  });
});
