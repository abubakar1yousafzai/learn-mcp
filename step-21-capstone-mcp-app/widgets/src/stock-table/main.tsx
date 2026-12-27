// StockTable: the screen for list_stock_levels. The host renders this page in
// a sandboxed iframe and sends it the tool's result; the table draws the rows
// from the result's structured content.
//
// - Sorting happens here, on the rows already loaded: no tool call.
// - "Low stock only" and "Load more" ask the host to call list_stock_levels
//   again (app.callServerTool), with the user's own connection, so the server
//   scopes the call to the user's company exactly as for the model's call.
// - "Reorder what's low" asks the chat (app.sendMessage): ordering is the
//   reorder form's job, and only the model can open another screen.
// - Product and supplier names are company data someone typed. React renders
//   them as text, never as HTML, and they are never put into a message the
//   widget sends: messages carry SKUs and numbers only.

import { useState } from "react";
import { listStockLevelsOutputSchema, type StockLevel, type StockLevelsResult } from "../../../src/schemas/inventory";
import { canCallTools, readTool, tellModel } from "../shared/call-tool";
import { type Column, InlineError, Pill, Table } from "../shared/components";
import { formatCents, formatCount } from "../shared/format";
import { type ToolApp, useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";

const columns = (currency: string | null): Column<StockLevel>[] => [
  { key: "sku", label: "SKU", value: (l) => l.sku },
  { key: "name", label: "Product", wrap: true, value: (l) => l.name },
  { key: "on_hand", label: "On hand", numeric: true, value: (l) => l.on_hand, format: (l) => `${formatCount(l.on_hand)} ${l.unit}` },
  { key: "reorder_point", label: "Reorder at", numeric: true, value: (l) => l.reorder_point, format: (l) => formatCount(l.reorder_point) },
  // Words, not colour alone: "Low" is read out and shown, the empty cell says nothing.
  { key: "low", label: "Status", value: (l) => (l.low ? "Low" : l.active ? "OK" : "Inactive") },
  { key: "unit_cost", label: "Unit cost", numeric: true, value: (l) => l.unit_cost_cents, format: (l) => formatCents(l.unit_cost_cents, currency) },
  { key: "supplier", label: "Supplier", wrap: true, value: (l) => l.supplier },
];

function StockTable() {
  const tool = useToolApp("stockroom-stock-table");
  const { data, setData, problem } = useToolData(tool, listStockLevelsOutputSchema, {
    failed: "list_stock_levels could not list the stock.",
    unknownShape: "The stock arrived in a shape this table doesn't know. The chat's text answer has it.",
  });
  const waiting = waitingMessage(tool, problem, data !== null, {
    loading: "Loading stock…",
    cancelled: "The request was cancelled, so there is no stock to show.",
  });
  if (waiting || !data) return waiting;
  return <Loaded tool={tool} data={data} setData={(next) => setData(next)} />;
}

function Loaded({ tool, data, setData }: { tool: ToolApp; data: StockLevelsResult; setData: (next: StockLevelsResult) => void }) {
  // Starts with the filters the model called the tool with.
  const [lowOnly, setLowOnly] = useState(tool.input?.low_only === true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const includeInactive = tool.input?.include_inactive === true;
  const app = tool.app;
  const canCall = Boolean(app && canCallTools(app));

  const load = async (args: { low_only: boolean; after_sku?: string }, append: boolean) => {
    if (!app) return;
    setLoading(true);
    setError(null);
    const answer = await readTool(
      app,
      "list_stock_levels",
      { ...args, include_inactive: includeInactive, limit: 20 },
      listStockLevelsOutputSchema,
      "The stock could not be loaded.",
    );
    setLoading(false);
    if ("error" in answer) {
      setError(answer.error);
      return;
    }
    const next = append ? { ...answer.data, levels: [...data.levels, ...answer.data.levels] } : answer.data;
    setData(next);
    await tellModel(
      app,
      `The stock table now shows ${next.levels.length} product(s)${args.low_only ? " at or below their reorder point" : ""}` +
        `${next.next_after_sku ? ", and there are more" : ""}. Low SKUs shown: ${next.levels.filter((l) => l.low).map((l) => l.sku).join(", ") || "none"}.`,
    );
  };

  const low = data.levels.filter((l) => l.low);
  const canMessage = Boolean(app?.getHostCapabilities()?.message);
  const askReorder = async () => {
    if (!app) return;
    // SKUs only: names are company data and stay out of a message sent as the user.
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: `Open the reorder form for the low products: ${low.map((l) => l.sku).join(", ")}.` }],
    });
  };

  const empty = lowOnly ? "Nothing is low: every product is above its reorder point." : "No products yet.";
  return (
    <Table
      title={`${formatCount(data.levels.length)} product${data.levels.length === 1 ? "" : "s"}${lowOnly ? " at or below the reorder point" : ""}`}
      subtitle={data.currency ? `Unit costs in ${data.currency}` : "No currency saved yet: costs are shown as plain numbers"}
      aside={low.length > 0 ? <Pill tone="bad">{formatCount(low.length)} low</Pill> : <Pill tone="good">Nothing low</Pill>}
      columns={columns(data.currency)}
      rows={data.levels}
      rowKey={(l) => l.sku}
      sortable
      empty={empty}
      footer={
        <>
          <div className="w-controls w-note">
            {canCall && (
              <label className="w-check">
                <input
                  type="checkbox"
                  checked={lowOnly}
                  disabled={loading}
                  onChange={(event) => {
                    setLowOnly(event.target.checked);
                    void load({ low_only: event.target.checked }, false);
                  }}
                />{" "}
                Low stock only
              </label>
            )}
            {canCall && data.next_after_sku && (
              <button type="button" className="w-button" disabled={loading} onClick={() => void load({ low_only: lowOnly, after_sku: data.next_after_sku! }, true)}>
                {loading ? "Loading…" : "Load more"}
              </button>
            )}
            {canMessage && low.length > 0 && (
              <button type="button" className="w-button is-primary" onClick={() => void askReorder()}>
                Reorder what's low
              </button>
            )}
          </div>
          {!canCall && data.next_after_sku && <p className="w-muted w-note">There are more products. Ask in the chat for the next page.</p>}
          {error && <InlineError>{error}</InlineError>}
        </>
      }
    />
  );
}

mountWidget(StockTable);
