import { describe, expect, it } from "vitest";
import { z } from "zod";
import { dashboardInputSchema, dashboardOutputSchema, PANEL_TYPES, panelRequestSchema } from "../src/schemas/dashboard";

// Step 19: the dashboard's contract, checked directly. The model may only
// combine approved panels; anything else is refused before the server reads
// a row. No database and no network.

const ask = (over: Record<string, unknown> = {}) =>
  dashboardInputSchema.safeParse({ title: "Last quarter", period: "last_quarter", panels: [{ type: "kpis" }], ...over }).success;

describe("what the model may ask the dashboard for", () => {
  it("takes every approved panel", () => {
    const panels = [
      { type: "kpis" },
      { type: "chart", group_by: "city" },
      { type: "table", view: "lapsed_customers", limit: 5 },
      { type: "forecast" },
      { type: "draft" },
      { type: "imports" },
      { type: "reports" },
    ];
    expect(panels.map((panel) => panel.type)).toEqual([...PANEL_TYPES]);
    for (const panel of panels) expect(panelRequestSchema.safeParse(panel).success, panel.type).toBe(true);
  });

  it.each([
    ["an unknown panel", { panels: [{ type: "html" }] }],
    ["an unknown grouping", { panels: [{ type: "chart", group_by: "org" }] }],
    ["a chart without a grouping", { panels: [{ type: "chart" }] }],
    ["a number for the server to show", { panels: [{ type: "kpis", revenue: 1_000_000 }] }],
    ["a company", { org_id: "another-company" }],
    ["a company inside a panel", { panels: [{ type: "draft", org_id: "another-company" }] }],
    ["no panels", { panels: [] }],
    ["7 panels", { panels: Array.from({ length: 7 }, () => ({ type: "kpis" })) }],
    ["11 table rows", { panels: [{ type: "table", view: "orders", limit: 11 }] }],
    ["an empty title", { title: "  " }],
    ["a title over 80 characters", { title: "x".repeat(81) }],
    ["an unknown period", { period: "next_quarter" }],
    ["a day that doesn't exist", { period: "custom", from: "2026-02-30", to: "2026-03-01" }],
  ])("refuses %s", (_, over) => {
    expect(ask()).toBe(true);
    expect(ask(over)).toBe(false);
  });
});

// The model reads the schema as JSON, so that is where the words must be.
describe("the panel descriptions the model chooses from", () => {
  const json = z.toJSONSchema(dashboardInputSchema, { io: "input" }) as unknown as {
    properties: { panels: { items: { oneOf: { description?: string; properties: { type: { const: string } } }[] } } };
  };
  const words = Object.fromEntries(json.properties.panels.items.oneOf.map((panel) => [panel.properties.type.const, panel.description ?? ""]));

  it("describes every panel", () => {
    expect(Object.keys(words)).toEqual([...PANEL_TYPES]);
    for (const [type, text] of Object.entries(words)) expect(text.length, type).toBeGreaterThan(40);
  });

  it.each([
    ["kpis", "chart by month"],
    ["chart", "(table)"],
    ["table", "list_orders"],
    ["draft", "open_order_form"],
    ["reports", "generate_sales_report"],
  ])("%s points to what fits better otherwise", (type, other) => {
    expect(words[type]).toContain(other);
  });
});

describe("what the server answers", () => {
  const answer = (panel: unknown) =>
    dashboardOutputSchema.safeParse({
      title: "Last quarter",
      period: { name: "last_quarter", from: "2026-07-01", to: "2026-09-30", partial: false },
      panels: [panel],
    }).success;

  it("lets one panel fail without the others", () => {
    expect(answer({ type: "error", panel: "imports", message: "Could not be read just now." })).toBe(true);
  });

  it("keeps a table to 10 rows", () => {
    const table = (rows: number) => ({
      type: "table",
      view: "orders",
      columns: [{ label: "Order", format: "text" }],
      rows: Array.from({ length: rows }, (_, i) => [`SO-${i}`]),
      more: true,
    });
    expect(answer(table(10))).toBe(true);
    expect(answer(table(11))).toBe(false);
  });
});
