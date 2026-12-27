// PurchaseOrderCard: the screen for get_purchase_order. One order: supplier,
// status, lines, total and expected date, and the next step.
//
// - "Record delivery" (approved, sent or overdue orders) calls
//   receive_purchase_order through the host (app.callServerTool), then reads
//   the order again so the card shows what the server now holds. Receiving
//   twice records nothing, so a retry is safe.
// - Approve, reject and cancel are a manager's decisions, and each asks the
//   user to type the order's label first (src/tools/confirm.ts). The card
//   doesn't call them: "Ask to approve" and the rest send the request to the
//   chat (app.sendMessage), and the model calls the tool, so the
//   confirmation and the role check happen exactly as when the user asks.
// - The note and the names were typed by people: React shows them as text,
//   and messages the card sends carry the order number only.

import { useState } from "react";
import { getPurchaseOrderOutputSchema, type PurchaseOrderResult } from "../../../src/schemas/inventory";
import { z } from "zod";
import { canCallTools, readTool, tellModel } from "../shared/call-tool";
import { type Column, InlineError, Pill, Table } from "../shared/components";
import { formatCents, formatCount } from "../shared/format";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";

type Line = PurchaseOrderResult["order"]["lines"][number];

const STATUS_WORDS: Record<PurchaseOrderResult["order"]["status"], string> = {
  submitted: "Waiting for approval",
  approved: "Approved",
  sent: "Sent to supplier",
  overdue: "Overdue",
  received: "Received",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

const receivedSchema = z.object({ po_number: z.number().int(), units_received: z.number().int(), already_received: z.boolean() });

function Card() {
  const tool = useToolApp("stockroom-purchase-order-card");
  const { data, setData, problem } = useToolData(tool, getPurchaseOrderOutputSchema, {
    failed: "get_purchase_order could not find the order.",
    unknownShape: "The order arrived in a shape this card doesn't know. The chat's text answer has it.",
  });
  const waiting = waitingMessage(tool, problem, data !== null, {
    loading: "Loading the order…",
    cancelled: "The request was cancelled, so there is no order to show.",
  });
  if (waiting || !data) return waiting;
  return <Loaded tool={tool} data={data} setData={(next) => setData(next)} />;
}

function Loaded({ tool, data, setData }: { tool: ToolApp; data: PurchaseOrderResult; setData: (next: PurchaseOrderResult) => void }) {
  const { order, currency } = data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const app = tool.app;
  const label = `PO-${order.po_number}`;

  const columns: Column<Line>[] = [
    { key: "sku", label: "SKU", value: (l) => l.sku },
    { key: "name", label: "Product", wrap: true, value: (l) => l.name },
    { key: "quantity", label: "Quantity", numeric: true, value: (l) => l.quantity, format: (l) => `${formatCount(l.quantity)} × ${formatCents(l.unit_cost_cents, currency)}` },
    { key: "total", label: "Total", numeric: true, value: (l) => l.line_total_cents, format: (l) => formatCents(l.line_total_cents, currency) },
  ];

  const receivable = ["approved", "sent", "overdue"].includes(order.status);
  const decidable = order.status === "submitted";
  const cancellable = ["submitted", "approved", "sent", "overdue"].includes(order.status);
  const canCall = Boolean(app && canCallTools(app));
  const canMessage = Boolean(app?.getHostCapabilities()?.message);

  const receive = async () => {
    if (!app) return;
    setBusy(true);
    setError(null);
    let response;
    try {
      response = await app.callServerTool({ name: "receive_purchase_order", arguments: { po_number: order.po_number } });
    } catch {
      setBusy(false);
      // Receiving twice records nothing, so trying again is safe.
      setError("No answer came back. Receiving twice records nothing, so you can try again.");
      return;
    }
    if (response.isError) {
      setBusy(false);
      setError(resultText(response) || "The delivery was not recorded.");
      return;
    }
    const received = receivedSchema.safeParse(response.structuredContent);
    const fresh = await readTool(app, "get_purchase_order", { po_number: order.po_number }, getPurchaseOrderOutputSchema, "The order could not be read again.");
    setBusy(false);
    if ("data" in fresh) setData(fresh.data);
    const units = received.success ? received.data.units_received : null;
    setDone(received.success && received.data.already_received ? `${label} was already received.` : `Delivery recorded${units === null ? "" : `: ${formatCount(units)} units added to stock`}.`);
    await tellModel(app, `The user recorded the delivery of ${label} in the purchase-order card${units === null ? "" : ` (${units} units)`}. It is received; don't receive it again.`);
  };

  const ask = async (what: "approve" | "reject" | "cancel") => {
    if (!app) return;
    const text = { approve: `Approve ${label}.`, reject: `Reject ${label}. I'll give the reason.`, cancel: `Cancel ${label}.` }[what];
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    setDone("Sent to the chat. The assistant will ask you to confirm.");
  };

  const tone = order.status === "received" ? "good" : order.late || order.status === "rejected" ? "bad" : undefined;
  return (
    <Table
      title={`${label} · ${order.supplier}`}
      subtitle={
        <>
          {order.expected_date ? `Expected ${order.expected_date}` : "No expected date"}
          {order.received_at ? ` · received ${order.received_at.slice(0, 10)}` : ""}
          {order.created_by_you ? " · you made this order" : ""}
        </>
      }
      aside={<Pill tone={tone}>{order.late && order.status !== "overdue" ? `${STATUS_WORDS[order.status]}, late` : STATUS_WORDS[order.status]}</Pill>}
      columns={columns}
      rows={order.lines}
      rowKey={(l) => l.sku}
      total={{ label: "Total", value: formatCents(order.total_cents, currency) }}
      empty="No lines."
      footer={
        <>
          {order.note && (
            <p className="w-note">
              <span className="w-muted">Note: </span>
              {order.note}
            </p>
          )}
          {order.decision_reason && (
            <p className="w-note">
              <span className="w-muted">{order.status === "rejected" ? "Rejected because: " : "Reason: "}</span>
              {order.decision_reason}
            </p>
          )}
          <div className="w-controls w-note">
            {receivable && canCall && (
              <button type="button" className="w-button is-primary" disabled={busy} onClick={() => void receive()}>
                {busy ? "Recording…" : "Record delivery"}
              </button>
            )}
            {decidable && canMessage && (
              <>
                <button type="button" className="w-button" onClick={() => void ask("approve")}>
                  Ask to approve
                </button>
                <button type="button" className="w-button" onClick={() => void ask("reject")}>
                  Ask to reject
                </button>
              </>
            )}
            {cancellable && canMessage && (
              <button type="button" className="w-button" onClick={() => void ask("cancel")}>
                Ask to cancel
              </button>
            )}
          </div>
          {decidable && <p className="w-muted w-hint">Approving, rejecting and cancelling are for managers, and you'll be asked to confirm.</p>}
          {receivable && !canCall && <p className="w-muted w-hint">When the delivery arrives, tell the assistant to receive {label}.</p>}
          {done && (
            <p className="w-muted w-note" role="status">
              {done}
            </p>
          )}
          {error && <InlineError>{error}</InlineError>}
        </>
      }
    />
  );
}

mountWidget(Card);
