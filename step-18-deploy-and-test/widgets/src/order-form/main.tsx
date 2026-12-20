// OrderForm: the screen for open_order_form. The user picks a customer and
// products, sees the total at list prices, and presses "Create order".
//
// How the widget calls a tool back through the host
// --------------------------------------------------
// The widget can't reach the server itself: it lives in a sandboxed iframe
// that may talk only to the host, by postMessage. So "Create order" runs
//
//     app.callServerTool({ name: "create_order", arguments: { ... } })
//
// which the MCP Apps runtime sends to the host as a tools/call request. The
// host forwards it to this server over the user's own connection, with the
// user's own token, so create_order runs exactly as when the model calls it:
// the company comes from the token (tenantOf), the schema checks the
// arguments, and the transaction checks that the customer and products are
// the company's. The widget never sends a company or a user, and couldn't
// change which one it acts for if it tried. The result comes back the same
// way, and the widget shows it.
//
// Then the widget tells the model what happened (app.updateModelContext), so
// "what did I just order?" works in the chat.
//
// A host that can't call tools for a widget (no serverTools capability)
// still gets a working form: "Send to chat" hands the order to the model as
// a message (app.sendMessage), and the model calls create_order itself.

import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { type CreatedOrderResult, createdOrderSchema, type OrderForm, orderFormOutputSchema } from "../../../src/schemas/sales";
import { formatMoney } from "../shared/format";
import "../shared/theme.css";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import "./styles.css";

type Line = { key: number; productId: string; quantity: string };

// Matches create_order's own limits, so most mistakes show before sending.
// The server still checks everything: this is help for the user, not the guard.
const MAX_LINES = 20;
const MAX_QUANTITY = 1000;

const todayUtc = () => new Date().toISOString().slice(0, 10);
let nextKey = 1;
const newLine = (productId = "", quantity = "1"): Line => ({ key: nextKey++, productId, quantity });

type Status =
  | { kind: "editing" }
  | { kind: "saving" }
  | { kind: "created"; order: CreatedOrderResult }
  | { kind: "refused"; message: string } // the server said no; nothing was saved
  | { kind: "unknown"; message: string } // no answer; the order may or may not exist
  | { kind: "sent" }; // handed to the chat (no serverTools)

function OrderFormWidget() {
  const tool = useToolApp("stockroom-order-form");
  const { result } = tool;
  const [form, setForm] = useState<OrderForm | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result) || "open_order_form could not load the customers and products.");
      return;
    }
    const parsed = orderFormOutputSchema.safeParse(result.structuredContent);
    if (!parsed.success) {
      setProblem("The form's choices arrived in a shape this form doesn't know. You can still order in the chat.");
      return;
    }
    setProblem(null);
    setForm(parsed.data);
  }, [result]);

  if (tool.error) return <Message kind="error">Couldn't connect to the chat: {tool.error.message}</Message>;
  if (tool.cancelled) return <Message>The request was cancelled, so there is no form to show.</Message>;
  if (problem) return <Message kind="error">{problem}</Message>;
  if (!form) return <Message>Loading customers and products…</Message>;
  if (form.customers.length === 0 || form.products.length === 0) {
    return <Message>The company needs at least one customer and one product before it can take an order.</Message>;
  }
  return <Editor tool={tool} form={form} />;
}

function Editor({ tool, form }: { tool: ToolApp; form: OrderForm }) {
  const start = () => ({
    customerId: form.prefill.customer_id === null ? "" : String(form.prefill.customer_id),
    lines: form.prefill.items.length
      ? form.prefill.items.map((item) => newLine(String(item.product_id), String(item.quantity)))
      : [newLine()],
  });
  const [customerId, setCustomerId] = useState(start().customerId);
  const [lines, setLines] = useState<Line[]>(start().lines);
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "editing" });

  const products = useMemo(() => new Map(form.products.map((product) => [String(product.id), product])), [form.products]);
  const customer = form.customers.find((c) => String(c.id) === customerId);

  const capabilities = tool.app?.getHostCapabilities();
  const canCall = Boolean(capabilities?.serverTools);
  const canMessage = Boolean(capabilities?.message);

  // What's wrong, if anything, in plain words; null when the form can be sent.
  const issue = useMemo(() => {
    if (!customer) return "Choose a customer.";
    const chosen = lines.filter((line) => line.productId);
    if (chosen.length === 0) return "Choose at least one product.";
    for (const line of chosen) {
      const quantity = Number(line.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
        return `Each quantity must be a whole number from 1 to ${MAX_QUANTITY}.`;
      }
    }
    if (orderDate && orderDate > todayUtc()) return "The order date can't be in the future.";
    return null;
  }, [customer, lines, orderDate]);

  const chosenLines = lines.filter((line) => line.productId && products.has(line.productId));
  const total = chosenLines.reduce((sum, line) => sum + (products.get(line.productId)?.list_price ?? 0) * (Number(line.quantity) || 0), 0);
  const items = chosenLines.map((line) => ({ product_id: Number(line.productId), quantity: Number(line.quantity) }));

  const updateLine = (key: number, change: Partial<Line>) =>
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));

  // ---- the call back through the host ----
  const createOrder = async () => {
    const app = tool.app;
    if (!app || issue || !customer) return;
    setStatus({ kind: "saving" });
    let response;
    try {
      response = await app.callServerTool({
        name: "create_order",
        arguments: { customer_id: customer.id, items, ...(orderDate && { order_date: orderDate }) },
      });
    } catch {
      // The request or its answer was lost. The order may exist, so don't
      // offer a plain retry, which could create it twice.
      setStatus({
        kind: "unknown",
        message: "No answer came back, so the order may or may not have been saved. Ask in the chat to check the latest orders before trying again.",
      });
      return;
    }

    if (response.isError) {
      // create_order explains what to fix (an unknown product, a bad date),
      // or, if it couldn't tell whether the order was saved, says to check first.
      const message = resultText(response) || "The order was not created.";
      setStatus(/check list_orders|first call list_orders/i.test(message) ? { kind: "unknown", message } : { kind: "refused", message });
      return;
    }
    const parsed = createdOrderSchema.safeParse(response.structuredContent);
    if (!parsed.success) {
      setStatus({ kind: "unknown", message: "The order was sent, but the answer was not in the expected shape. Ask in the chat to check the latest orders." });
      return;
    }
    setStatus({ kind: "created", order: parsed.data });

    // Tell the model, silently, so the conversation knows about the order.
    // Step 16: numbers and ids only. Customer and product names are company
    // data that someone typed; they stay out of what the widget says to the
    // model, so a name can't slip an instruction in. The model can read them
    // with list_orders, where the server marks them as data.
    const order = parsed.data;
    const note =
      `The user created order ${order.order_no} (order ${order.order_id}) in the order form, ` +
      `dated ${order.order_date}, total ${formatMoney(order.total)}, with ${order.lines.length} line(s). ` +
      "It is already saved; don't create it again.";
    if (app.getHostCapabilities()?.updateModelContext) {
      await app.updateModelContext({ content: [{ type: "text", text: note }] }).catch(() => undefined);
    }
  };

  // ---- the fallback for hosts that can't call tools from a widget ----
  const sendToChat = async () => {
    const app = tool.app;
    if (!app || issue || !customer) return;
    // Step 16: this message is sent as the USER, so it carries ids and
    // numbers only. A customer or product name is company data that someone
    // typed; put in the user's own words, an instruction hidden in a name
    // would read as the user asking for it.
    const text =
      `Please create this order with create_order: customer_id ${customer.id}, items ` +
      chosenLines.map((line) => `product_id ${line.productId} x ${line.quantity}`).join(", ") +
      (orderDate ? `, order_date ${orderDate}` : "") +
      ".";
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    setStatus({ kind: "sent" });
  };

  if (status.kind === "created") {
    const order = status.order;
    return (
      <section className="w-card form" aria-label="Order created">
        <p className="ok" role="status">
          <strong>Created {order.order_no}</strong> for {order.customer}, {order.order_date}.
        </p>
        <table className="lines">
          <tbody>
            {order.lines.map((line) => (
              <tr key={line.product_id}>
                <td>{line.product}</td>
                <td className="num">
                  {line.quantity} × {formatMoney(line.unit_price)}
                </td>
                <td className="num">{formatMoney(line.line_total)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                Total
              </th>
              <td className="num">{formatMoney(order.total)}</td>
            </tr>
          </tfoot>
        </table>
        <button
          type="button"
          onClick={() => {
            setCustomerId("");
            setLines([newLine()]);
            setOrderDate("");
            setStatus({ kind: "editing" });
          }}
        >
          New order
        </button>
      </section>
    );
  }

  const busy = status.kind === "saving";
  const locked = status.kind === "unknown" || status.kind === "sent";
  return (
    <form
      className="w-card form"
      aria-label="New order"
      onSubmit={(event) => {
        event.preventDefault();
        void (canCall ? createOrder() : sendToChat());
      }}
    >
      <label className="field">
        <span>Customer</span>
        <select value={customerId} onChange={(event) => setCustomerId(event.target.value)} disabled={busy || locked} required>
          <option value="">Choose a customer…</option>
          {form.customers.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.city})
            </option>
          ))}
        </select>
      </label>
      {form.more_customers && <p className="w-muted hint">Only the first customers are listed. For another, ask in the chat.</p>}

      <fieldset className="field" disabled={busy || locked}>
        <legend>Products</legend>
        {lines.map((line, index) => {
          const product = products.get(line.productId);
          const takenElsewhere = new Set(lines.filter((other) => other.key !== line.key).map((other) => other.productId));
          return (
            <div className="line" key={line.key}>
              <select
                aria-label={`Product ${index + 1}`}
                value={line.productId}
                onChange={(event) => updateLine(line.key, { productId: event.target.value })}
              >
                <option value="">Choose a product…</option>
                {form.products.map((p) => (
                  // A product can be on one line only; create_order would refuse a repeat.
                  <option key={p.id} value={p.id} disabled={takenElsewhere.has(String(p.id))}>
                    {p.name} · {formatMoney(p.list_price)}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Quantity ${index + 1}`}
                type="number"
                min={1}
                max={MAX_QUANTITY}
                step={1}
                inputMode="numeric"
                value={line.quantity}
                onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
              />
              <span className="num line-total">{product ? formatMoney(product.list_price * (Number(line.quantity) || 0)) : ""}</span>
              <button
                type="button"
                className="remove"
                aria-label={`Remove product ${index + 1}`}
                onClick={() => setLines((current) => (current.length === 1 ? [newLine()] : current.filter((l) => l.key !== line.key)))}
              >
                ×
              </button>
            </div>
          );
        })}
        {lines.length < MAX_LINES && (
          <button type="button" className="add" onClick={() => setLines((current) => [...current, newLine()])}>
            + Add product
          </button>
        )}
      </fieldset>
      {form.more_products && <p className="w-muted hint">Only the first products are listed. For another, ask in the chat.</p>}

      <label className="field">
        <span>Order date</span>
        <input type="date" value={orderDate} max={todayUtc()} onChange={(event) => setOrderDate(event.target.value)} disabled={busy || locked} />
        <span className="w-muted hint">Leave empty for today.</span>
      </label>

      <div className="form-foot">
        <span>
          Total at list prices: <strong>{formatMoney(total)}</strong>
        </span>
        {canCall ? (
          <button type="submit" className="primary" disabled={Boolean(issue) || busy || locked}>
            {busy ? "Creating…" : "Create order"}
          </button>
        ) : canMessage ? (
          <button type="submit" className="primary" disabled={Boolean(issue) || locked}>
            Send to chat
          </button>
        ) : null}
      </div>

      {issue && status.kind === "editing" && <p className="w-muted hint">{issue}</p>}
      {!canCall && !canMessage && <p className="w-muted hint">This chat can't create orders from the form. Tell the assistant the order instead.</p>}
      {status.kind === "refused" && (
        <p className="w-error" role="alert">
          {status.message}
        </p>
      )}
      {status.kind === "unknown" && (
        <p className="w-error" role="alert">
          {status.message}
        </p>
      )}
      {status.kind === "sent" && (
        <p className="w-muted" role="status">
          Sent to the chat. The assistant will confirm and create the order.
        </p>
      )}
    </form>
  );
}

function Message({ kind, children }: { kind?: "error"; children: React.ReactNode }) {
  return (
    <p className={`w-card ${kind === "error" ? "w-error" : "w-muted"}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html needs a #root element.");
createRoot(root).render(
  <StrictMode>
    <OrderFormWidget />
  </StrictMode>,
);
