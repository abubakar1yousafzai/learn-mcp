// ReorderForm: the screen for open_reorder_form. The user picks a supplier,
// ticks the products to order (low ones first, at their reorder quantity),
// sees the total at current unit costs, and presses "Submit order".
//
// "Submit order" runs app.callServerTool({ name: "create_purchase_order" }).
// The host forwards it over the user's own connection, so the server checks
// the token, the company, the supplier and every SKU exactly as for the
// model's call. The widget never sends a company or a user. Submitting
// spends nothing: the order waits for a manager's approval.
//
// A host that can't call tools for a widget still gets a working form:
// "Send to chat" hands the order to the model as a message (SKUs, numbers
// and the supplier id only, never a name someone typed), and the model calls
// create_purchase_order itself.

import { useMemo, useState } from "react";
import { type ReorderForm, reorderFormOutputSchema, type StockLevel } from "../../../src/schemas/inventory";
import { z } from "zod";
import { canCallTools, tellModel } from "../shared/call-tool";
import { Field, FieldGroup, Form, Message, Pill } from "../shared/components";
import { formatCents, formatCount } from "../shared/format";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";
import "./styles.css";

// create_purchase_order's own limits, so most mistakes show before sending.
// The server still checks everything: this is help, not the guard.
const MAX_QUANTITY = 1_000_000;
const NOTE_MAX = 1000;

const createdSchema = z.object({ po_number: z.number().int(), status: z.literal("submitted") });

type Status =
  | { kind: "editing" }
  | { kind: "saving" }
  | { kind: "created"; poNumber: number }
  | { kind: "refused"; message: string } // the server said no; nothing was saved
  | { kind: "unknown"; message: string } // no answer: the order may or may not exist
  | { kind: "sent" }; // handed to the chat

const todayUtc = () => new Date().toISOString().slice(0, 10);

function ReorderFormWidget() {
  const tool = useToolApp("stockroom-reorder-form");
  const { data: form, problem } = useToolData(tool, reorderFormOutputSchema, {
    failed: "open_reorder_form could not load the suppliers and products.",
    unknownShape: "The form's choices arrived in a shape this form doesn't know. You can still order in the chat.",
  });
  const waiting = waitingMessage(tool, problem, form !== null, {
    loading: "Loading suppliers and products…",
    cancelled: "The request was cancelled, so there is no form to show.",
  });
  if (waiting || !form) return waiting;
  if (form.suppliers.length === 0 || form.products.length === 0) {
    return <Message>The company needs at least one supplier and one active product before it can order. A manager can add them in the chat.</Message>;
  }
  return <Editor tool={tool} form={form} />;
}

function Editor({ tool, form }: { tool: ToolApp; form: ReorderForm }) {
  const [supplierId, setSupplierId] = useState(form.prefill.supplier_id === null ? "" : String(form.prefill.supplier_id));
  // Quantity per SKU, as typed; a SKU is on the order when it has an entry.
  const [chosen, setChosen] = useState<Record<string, string>>(() =>
    Object.fromEntries(form.prefill.lines.map((l) => [l.sku, String(l.quantity)])),
  );
  const [expected, setExpected] = useState("");
  const [note, setNote] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: "editing" });

  const supplier = form.suppliers.find((s) => String(s.supplier_id) === supplierId);
  // The chosen supplier's products, plus any product already ticked. "Show
  // all" lists every product, for one bought from a new supplier.
  const listed = useMemo(
    () => form.products.filter((p) => showAll || chosen[p.sku] !== undefined || (supplier && p.supplier_id === supplier.supplier_id)),
    [form.products, showAll, chosen, supplier],
  );
  const lines = Object.entries(chosen).map(([sku, quantity]) => ({ sku, quantity: Number(quantity) }));
  const bySku = useMemo(() => new Map(form.products.map((p) => [p.sku, p])), [form.products]);
  const total = lines.reduce((sum, l) => sum + (bySku.get(l.sku)?.unit_cost_cents ?? 0) * (Number.isFinite(l.quantity) ? l.quantity : 0), 0);

  const issue = useMemo(() => {
    if (!supplier) return "Choose a supplier.";
    if (lines.length === 0) return "Tick at least one product.";
    if (lines.length > 50) return "At most 50 products on one order.";
    if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QUANTITY)) {
      return "Each quantity must be a whole number of at least 1.";
    }
    if (expected && expected < todayUtc()) return "The expected date can't be in the past.";
    if (note.length > NOTE_MAX) return `The note can be at most ${NOTE_MAX} characters.`;
    return null;
  }, [supplier, lines, expected, note]);

  const toggle = (p: StockLevel, on: boolean) =>
    setChosen((current) => {
      const next = { ...current };
      if (on) next[p.sku] = String(p.reorder_quantity);
      else delete next[p.sku];
      return next;
    });

  const canCall = canCallTools(tool.app);
  const canMessage = Boolean(tool.app?.getHostCapabilities()?.message);
  const args = () => ({
    supplier_id: supplier!.supplier_id,
    lines,
    ...(expected && { expected_date: expected }),
    ...(note.trim() && { note: note.trim() }),
  });

  const submit = async () => {
    const app = tool.app;
    if (!app || issue) return;
    setStatus({ kind: "saving" });
    let response;
    try {
      response = await app.callServerTool({ name: "create_purchase_order", arguments: args() });
    } catch {
      // The answer was lost; the order may exist, so no plain retry.
      setStatus({ kind: "unknown", message: "No answer came back, so the order may or may not have been submitted. Ask in the chat to check the waiting orders before trying again." });
      return;
    }
    if (response.isError) {
      const message = resultText(response) || "The order was not submitted.";
      setStatus(/check list_purchase_orders/i.test(message) ? { kind: "unknown", message } : { kind: "refused", message });
      return;
    }
    const parsed = createdSchema.safeParse(response.structuredContent);
    if (!parsed.success) {
      setStatus({ kind: "unknown", message: "The order was sent, but the answer was not in the expected shape. Ask in the chat to check the waiting orders." });
      return;
    }
    setStatus({ kind: "created", poNumber: parsed.data.po_number });
    // Numbers and SKUs only: names someone typed stay out of what the widget tells the model.
    await tellModel(
      app,
      `The user submitted PO-${parsed.data.po_number} in the reorder form to supplier ${supplier!.supplier_id}, with ` +
        `${lines.map((l) => `${l.sku} x ${l.quantity}`).join(", ")}. It is saved and waits for a manager's approval; don't create it again.`,
    );
  };

  const sendToChat = async () => {
    const app = tool.app;
    if (!app || issue) return;
    const a = args();
    const text =
      `Please submit this purchase order with create_purchase_order: supplier_id ${a.supplier_id}, lines ` +
      a.lines.map((l) => `${l.sku} x ${l.quantity}`).join(", ") +
      (a.expected_date ? `, expected_date ${a.expected_date}` : "") +
      ". I'll add any note in the chat.";
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    setStatus({ kind: "sent" });
  };

  if (status.kind === "created") {
    return (
      <Message>
        Submitted PO-{status.poNumber} with {lines.length} product{lines.length === 1 ? "" : "s"}, {formatCents(total, form.currency)}. It waits for a
        manager's approval.
      </Message>
    );
  }

  const busy = status.kind === "saving";
  const locked = status.kind === "unknown" || status.kind === "sent";
  const off = busy || locked;
  return (
    <Form
      title="Reorder stock"
      subtitle={form.currency ? `Costs in ${form.currency}` : undefined}
      onSubmit={() => void (canCall ? submit() : sendToChat())}
      summary={
        <>
          {formatCount(lines.length)} product{lines.length === 1 ? "" : "s"} · <strong>{formatCents(total, form.currency)}</strong>
        </>
      }
      action={
        canCall
          ? { label: busy ? "Submitting…" : "Submit order", disabled: Boolean(issue) || off }
          : canMessage
            ? { label: "Send to chat", disabled: Boolean(issue) || locked }
            : undefined
      }
      messages={
        <>
          {issue && status.kind === "editing" && <p className="w-muted w-hint">{issue}</p>}
          {!canCall && !canMessage && <p className="w-muted w-hint">This chat can't submit orders from the form. Tell the assistant the order instead.</p>}
          {(status.kind === "refused" || status.kind === "unknown") && (
            <p className="w-error" role="alert">
              {status.message}
            </p>
          )}
          {status.kind === "sent" && (
            <p className="w-muted" role="status">
              Sent to the chat. The assistant will check and submit the order.
            </p>
          )}
          <p className="w-muted w-hint">Submitting doesn't spend anything: a manager approves the order first.</p>
        </>
      }
    >
      <Field label="Supplier">
        <select className="w-input" value={supplierId} onChange={(event) => setSupplierId(event.target.value)} disabled={off} required>
          <option value="">Choose a supplier…</option>
          {form.suppliers.map((s) => (
            <option key={s.supplier_id} value={s.supplier_id}>
              {s.name}
              {s.lead_time_days === null ? "" : ` (${s.lead_time_days} days)`}
            </option>
          ))}
        </select>
      </Field>

      <FieldGroup label="Products" disabled={off}>
        {listed.length === 0 && <p className="w-muted w-hint">No products from this supplier. Tick "Show every product" to choose others.</p>}
        {listed.map((p) => {
          const on = chosen[p.sku] !== undefined;
          return (
            <div className="reorder-line" key={p.sku}>
              <label className="w-check">
                <input type="checkbox" checked={on} onChange={(event) => toggle(p, event.target.checked)} />
                <span>
                  <strong>{p.sku}</strong> {p.name}
                </span>
              </label>
              <span className="w-muted reorder-stock">
                {formatCount(p.on_hand)} on hand {p.low && <Pill tone="bad">Low</Pill>}
              </span>
              <input
                className="w-input"
                aria-label={`Quantity of ${p.sku}`}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                disabled={!on}
                value={chosen[p.sku] ?? ""}
                placeholder={String(p.reorder_quantity)}
                onChange={(event) => setChosen((current) => ({ ...current, [p.sku]: event.target.value }))}
              />
            </div>
          );
        })}
        <label className="w-check reorder-all">
          <input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} /> Show every product
        </label>
        {form.more_products && <p className="w-muted w-hint">Only the first products are listed. For another, ask in the chat.</p>}
      </FieldGroup>

      <Field label="Expected delivery" hint="Leave empty to use the supplier's lead time.">
        <input className="w-input" type="date" value={expected} min={todayUtc()} onChange={(event) => setExpected(event.target.value)} disabled={off} />
      </Field>
      <Field label="Note for the manager" hint="Optional.">
        <textarea className="w-input" rows={2} maxLength={NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} disabled={off} />
      </Field>
    </Form>
  );
}

mountWidget(ReorderFormWidget);
