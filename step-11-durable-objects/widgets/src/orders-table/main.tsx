// OrdersTable: the screen for list_orders. The host renders this page in a
// sandboxed iframe and sends it the tool's result; the table draws the
// orders from the result's structured content.
//
// - Sorting happens here, on the rows already loaded: no tool call.
// - "Load more" asks the host to call list_orders again with the same
//   filters and the page's next_cursor (app.callServerTool). The call goes
//   through the host with the user's own connection, so the server checks
//   the company from the token exactly as for the model's call, and the
//   cursor only works for the user and company it was made for.
// - Untrusted text (customer names) is rendered by React as text, never as
//   HTML, so a name like <img onerror=...> shows as those characters.

import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { listOrdersOutputSchema, type Order } from "../../../src/schemas/orders";
import { formatCount, formatMoney } from "../shared/format";
import "../shared/theme.css";
import { resultText, type ToolApp, useToolApp } from "../shared/use-tool-app";
import "./styles.css";

type Column = {
  key: keyof Order;
  label: string;
  numeric?: boolean;
  format?: (order: Order) => string;
};

const COLUMNS: Column[] = [
  { key: "order_no", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "items", label: "Lines", numeric: true },
  { key: "units", label: "Units", numeric: true, format: (o) => formatCount(o.units) },
  { key: "total", label: "Total", numeric: true, format: (o) => formatMoney(o.total) },
];

type Sort = { key: keyof Order; direction: "ascending" | "descending" } | null;

// The filters list_orders was called with. The next page must use the same
// ones, or the server refuses the cursor.
const FILTER_KEYS = ["from", "to", "customer_id", "product_id", "limit"] as const;

function pickFilters(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FILTER_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
}

function describeFilters(input: Record<string, unknown> | null): string {
  if (!input) return "";
  const parts: string[] = [];
  if (input.from || input.to) parts.push(`${input.from ?? "first order"} to ${input.to ?? "latest"}`);
  if (input.customer_id !== undefined) parts.push(`customer ${String(input.customer_id)}`);
  if (input.product_id !== undefined) parts.push(`product ${String(input.product_id)}`);
  return parts.join(" · ");
}

function compare(a: Order, b: Order, key: keyof Order): number {
  const x = a[key];
  const y = b[key];
  return typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
}

function OrdersTable() {
  const tool = useToolApp("stockroom-orders-table");
  const { result } = tool;

  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>(null);

  // A new result from the model's call replaces whatever was shown.
  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result) || "list_orders could not list the orders.");
      return;
    }
    const parsed = listOrdersOutputSchema.safeParse(result.structuredContent);
    if (!parsed.success) {
      setProblem("The orders arrived in a shape this table doesn't know. The chat's text answer has them.");
      return;
    }
    setProblem(null);
    setOrders(parsed.data.orders);
    setNextCursor(parsed.data.next_cursor);
  }, [result]);

  const sorted = useMemo(() => {
    if (!sort) return orders; // as the server sent them: newest first
    const rows = [...orders].sort((a, b) => compare(a, b, sort.key));
    return sort.direction === "ascending" ? rows : rows.reverse();
  }, [orders, sort]);

  const toggleSort = (key: keyof Order) =>
    setSort((current) =>
      current?.key !== key
        ? { key, direction: "ascending" }
        : current.direction === "ascending"
          ? { key, direction: "descending" }
          : null, // a third click goes back to the server's order
    );

  if (tool.error) return <Message kind="error">Couldn't connect to the chat: {tool.error.message}</Message>;
  if (tool.cancelled) return <Message>The request was cancelled, so there are no orders to show.</Message>;
  if (problem) return <Message kind="error">{problem}</Message>;
  if (!result) return <Message>Loading orders…</Message>;

  const filters = describeFilters(tool.input);
  if (orders.length === 0) {
    return <Message>No orders match{filters ? ` (${filters})` : ""}.</Message>;
  }

  const total = orders.reduce((sum, order) => sum + order.total, 0);
  return (
    <section className="w-card orders" aria-label="Orders">
      <header className="orders-head">
        <strong>
          {formatCount(orders.length)} order{orders.length === 1 ? "" : "s"} · {formatMoney(total)}
        </strong>
        {filters && <span className="w-muted">{filters}</span>}
      </header>

      <div className="orders-scroll">
        <table>
          <thead>
            <tr>
              {COLUMNS.map((column) => (
                <th
                  key={column.key}
                  scope="col"
                  className={column.numeric ? "num" : undefined}
                  aria-sort={sort?.key === column.key ? sort.direction : "none"}
                >
                  <button type="button" onClick={() => toggleSort(column.key)}>
                    {column.label}
                    <span aria-hidden="true">{sort?.key === column.key ? (sort.direction === "ascending" ? " ▲" : " ▼") : ""}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((order) => (
              <tr key={order.order_id}>
                {COLUMNS.map((column) => (
                  <td key={column.key} className={column.numeric ? "num" : undefined}>
                    {column.format ? column.format(order) : String(order[column.key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <LoadMore
        tool={tool}
        nextCursor={nextCursor}
        onPage={(page, cursor) => {
          setOrders((shown) => [...shown, ...page]);
          setNextCursor(cursor);
        }}
        shownCount={orders.length}
      />
    </section>
  );
}

function LoadMore({
  tool,
  nextCursor,
  onPage,
  shownCount,
}: {
  tool: ToolApp;
  nextCursor: string | null;
  onPage: (orders: Order[], nextCursor: string | null) => void;
  shownCount: number;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!nextCursor) return <p className="w-muted orders-foot">That's all the orders.</p>;

  // Some hosts can't call tools for a widget, and without the original
  // filters the cursor would be refused. Then the chat can still page.
  const canCall = Boolean(tool.app?.getHostCapabilities()?.serverTools) && tool.input !== null;
  if (!canCall) return <p className="w-muted orders-foot">There are more orders. Ask in the chat to see the next page.</p>;

  const loadMore = async () => {
    const app = tool.app;
    if (!app || !tool.input) return;
    setLoading(true);
    setError(null);
    try {
      const response = await app.callServerTool({
        name: "list_orders",
        arguments: { ...pickFilters(tool.input), cursor: nextCursor },
      });
      if (response.isError) {
        setError(resultText(response) || "The next page could not be loaded.");
        return;
      }
      const parsed = listOrdersOutputSchema.safeParse(response.structuredContent);
      if (!parsed.success) {
        setError("The next page arrived in a shape this table doesn't know.");
        return;
      }
      onPage(parsed.data.orders, parsed.data.next_cursor);

      // Tell the model what the user now sees, without a message in the
      // chat, so a follow-up question about these orders makes sense. Only
      // if the host accepts it; the table works either way.
      if (app.getHostCapabilities()?.updateModelContext) {
        const count = shownCount + parsed.data.orders.length;
        const last = parsed.data.orders.at(-1);
        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text:
                  `The user loaded more orders in the orders table: it now shows ${count} orders` +
                  (last ? `, down to ${last.order_no} (${last.order_date})` : "") +
                  (parsed.data.next_cursor ? ", and there are more." : ", which is all of them."),
              },
            ],
          })
          .catch(() => undefined); // context is a nice-to-have; the table already updated
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The next page could not be loaded.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="orders-foot">
      <button type="button" className="load-more" onClick={loadMore} disabled={loading}>
        {loading ? "Loading…" : "Load more"}
      </button>
      {error && (
        <span className="w-error" role="alert">
          {error}
        </span>
      )}
    </div>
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
    <OrdersTable />
  </StrictMode>,
);
