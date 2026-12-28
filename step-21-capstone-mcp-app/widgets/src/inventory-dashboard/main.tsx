// InventoryDashboard: the screen for show_inventory_dashboard. Headline
// numbers as KPI cards, then the few rows that need someone: low stock, late
// deliveries and orders waiting for approval. Every figure comes from one
// snapshot on the server, so they agree with each other.
//
// "Refresh" reads the dashboard again through the host (app.callServerTool).
// A row's button asks the chat for the right screen (app.sendMessage, with a
// SKU or an order number only), because only the model can open another one.

import { useState } from "react";
import { dashboardOutputSchema, type InventoryDashboardResult, type PoSummary, type StockLevel } from "../../../src/schemas/inventory";
import { canCallTools, readTool } from "../shared/call-tool";
import { type Column, InlineError, KpiCard, Table } from "../shared/components";
import { formatCents, formatCount } from "../shared/format";
import { type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";
import "./styles.css";

function Dashboard() {
  const tool = useToolApp("stockroom-inventory-dashboard");
  const { data, setData, problem } = useToolData(tool, dashboardOutputSchema, {
    failed: "show_inventory_dashboard could not read the figures.",
    unknownShape: "The figures arrived in a shape this dashboard doesn't know. The chat's text answer has them.",
  });
  const waiting = waitingMessage(tool, problem, data !== null, {
    loading: "Loading the dashboard…",
    cancelled: "The request was cancelled, so there is no dashboard to show.",
  });
  if (waiting || !data) return waiting;
  return <Loaded tool={tool} data={data} setData={(next) => setData(next)} />;
}

function Loaded({ tool, data, setData }: { tool: ToolApp; data: InventoryDashboardResult; setData: (next: InventoryDashboardResult) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const app = tool.app;
  const canMessage = Boolean(app?.getHostCapabilities()?.message);
  const money = (cents: number) => formatCents(cents, data.currency);

  const refresh = async () => {
    if (!app) return;
    setLoading(true);
    setError(null);
    const answer = await readTool(app, "show_inventory_dashboard", {}, dashboardOutputSchema, "The dashboard could not be refreshed.");
    setLoading(false);
    if ("error" in answer) setError(answer.error);
    else setData(answer.data);
  };
  const ask = (text: string) => app && void app.sendMessage({ role: "user", content: [{ type: "text", text }] });

  const lowColumns: Column<StockLevel>[] = [
    { key: "sku", label: "SKU", value: (l) => l.sku },
    { key: "name", label: "Product", wrap: true, value: (l) => l.name },
    { key: "on_hand", label: "On hand", numeric: true, value: (l) => l.on_hand, format: (l) => `${formatCount(l.on_hand)} / ${formatCount(l.reorder_point)}` },
  ];
  const orderColumns = (when: "expected" | "made"): Column<PoSummary>[] => [
    { key: "po", label: "Order", value: (o) => o.po_number, format: (o) => `PO-${o.po_number}` },
    { key: "supplier", label: "Supplier", wrap: true, value: (o) => o.supplier },
    when === "expected"
      ? { key: "expected", label: "Expected", value: (o) => o.expected_date }
      : { key: "made", label: "Made", value: (o) => o.created_at.slice(0, 10) },
    { key: "total", label: "Total", numeric: true, value: (o) => o.total_cents, format: (o) => money(o.total_cents) },
  ];

  return (
    <div className="dash">
      <KpiCard
        title="Stockroom today"
        subtitle={data.currency ? `Money in ${data.currency}` : "No currency saved yet: money is shown as plain numbers"}
        aside={
          app && canCallTools(app) ? (
            <button type="button" className="w-button" disabled={loading} onClick={() => void refresh()}>
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          ) : undefined
        }
        items={[
          { label: "Stock value", value: money(data.stock_value_cents) },
          { label: "Products", value: formatCount(data.products) },
          { label: "Low stock", value: formatCount(data.low_count) },
          { label: "Open orders", value: `${formatCount(data.orders.open)} · ${money(data.orders.open_value_cents)}` },
          { label: "Waiting for approval", value: formatCount(data.orders.waiting) },
          { label: "Late deliveries", value: formatCount(data.orders.late) },
        ]}
        note={error ? <InlineError>{error}</InlineError> : undefined}
      />
      <div className="w-columns dash-lists">
        <Table
          title="Running low"
          subtitle={data.low_count > data.low.length ? `First ${data.low.length} of ${formatCount(data.low_count)}` : undefined}
          columns={lowColumns}
          rows={data.low}
          rowKey={(l) => l.sku}
          empty="Nothing is low."
          footer={
            canMessage && data.low.length > 0 ? (
              <div className="w-controls w-note">
                <button type="button" className="w-button" onClick={() => ask("Open the reorder form for what's low.")}>
                  Reorder
                </button>
              </div>
            ) : undefined
          }
        />
        <Table
          title="Late deliveries"
          subtitle={data.orders.late > data.late.length ? `First ${data.late.length} of ${formatCount(data.orders.late)}` : undefined}
          columns={orderColumns("expected")}
          rows={data.late}
          rowKey={(o) => o.po_number}
          empty="Nothing is late."
          footer={<OpenButtons orders={data.late} canMessage={canMessage} ask={ask} />}
        />
        <Table
          title="Waiting for approval"
          subtitle={data.orders.waiting > data.waiting.length ? `First ${data.waiting.length} of ${formatCount(data.orders.waiting)}` : undefined}
          columns={orderColumns("made")}
          rows={data.waiting}
          rowKey={(o) => o.po_number}
          empty="No order is waiting."
          footer={<OpenButtons orders={data.waiting} canMessage={canMessage} ask={ask} />}
        />
      </div>
    </div>
  );
}

// One button per order, to open its purchase-order card through the chat.
function OpenButtons({ orders, canMessage, ask }: { orders: PoSummary[]; canMessage: boolean; ask: (text: string) => void }) {
  if (!canMessage || orders.length === 0) return null;
  return (
    <div className="w-controls w-note">
      {orders.map((o) => (
        <button key={o.po_number} type="button" className="w-button" onClick={() => ask(`Show me PO-${o.po_number}.`)}>
          Open PO-{o.po_number}
        </button>
      ))}
    </div>
  );
}

mountWidget(Dashboard);
