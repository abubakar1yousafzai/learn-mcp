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

import { useState } from "react";
import { listOrdersOutputSchema, type Order } from "../../../src/schemas/orders";
import { canCallTools, readTool, tellModel } from "../shared/call-tool";
import { type Column, InlineError, Message, Table } from "../shared/components";
import { formatCount, formatMoney } from "../shared/format";
import { type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";

const COLUMNS: Column<Order>[] = [
  { key: "order_no", label: "Order", value: (o) => o.order_no },
  { key: "order_date", label: "Date", value: (o) => o.order_date },
  { key: "customer", label: "Customer", wrap: true, value: (o) => o.customer },
  { key: "items", label: "Lines", numeric: true, value: (o) => o.items },
  { key: "units", label: "Units", numeric: true, value: (o) => o.units, format: (o) => formatCount(o.units) },
  { key: "total", label: "Total", numeric: true, value: (o) => o.total, format: (o) => formatMoney(o.total) },
];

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

function OrdersTable() {
  const tool = useToolApp("stockroom-orders-table");
  const { data, setData, problem } = useToolData(tool, listOrdersOutputSchema, {
    failed: "list_orders could not list the orders.",
    unknownShape: "The orders arrived in a shape this table doesn't know. The chat's text answer has them.",
  });

  const waiting = waitingMessage(tool, problem, data !== null, {
    loading: "Loading orders…",
    cancelled: "The request was cancelled, so there are no orders to show.",
  });
  if (waiting || !data) return waiting;

  const filters = describeFilters(tool.input);
  const { orders } = data;
  if (orders.length === 0) return <Message>No orders match{filters ? ` (${filters})` : ""}.</Message>;

  const total = orders.reduce((sum, order) => sum + order.total, 0);
  return (
    <Table
      title={`${formatCount(orders.length)} order${orders.length === 1 ? "" : "s"} · ${formatMoney(total)}`}
      subtitle={filters}
      columns={COLUMNS}
      rows={orders}
      rowKey={(order) => order.order_id}
      sortable
      empty="No orders."
      footer={
        <LoadMore
          tool={tool}
          nextCursor={data.next_cursor}
          shownCount={orders.length}
          onPage={(page, next_cursor) => setData((shown) => ({ orders: [...(shown?.orders ?? []), ...page], next_cursor }))}
        />
      }
    />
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

  if (!nextCursor) return <p className="w-muted w-note">That's all the orders.</p>;

  // Some hosts can't call tools for a widget, and without the original
  // filters the cursor would be refused. Then the chat can still page.
  const { app, input } = tool;
  if (!app || !canCallTools(app) || !input) {
    return <p className="w-muted w-note">There are more orders. Ask in the chat to see the next page.</p>;
  }

  const loadMore = async () => {
    setLoading(true);
    setError(null);
    const answer = await readTool(
      app,
      "list_orders",
      { ...pickFilters(input), cursor: nextCursor },
      listOrdersOutputSchema,
      "The next page could not be loaded.",
    );
    setLoading(false);
    if ("error" in answer) {
      setError(answer.error);
      return;
    }
    const { orders, next_cursor } = answer.data;
    onPage(orders, next_cursor);
    const last = orders.at(-1);
    await tellModel(
      app,
      `The user loaded more orders in the orders table: it now shows ${shownCount + orders.length} orders` +
        (last ? `, down to ${last.order_no} (${last.order_date})` : "") +
        (next_cursor ? ", and there are more." : ", which is all of them."),
    );
  };

  return (
    <div className="w-controls w-note">
      <button type="button" className="w-button" onClick={loadMore} disabled={loading}>
        {loading ? "Loading…" : "Load more"}
      </button>
      {error && <InlineError>{error}</InlineError>}
    </div>
  );
}

mountWidget(OrdersTable);
