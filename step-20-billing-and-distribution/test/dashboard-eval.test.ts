import { describe, expect, it } from "vitest";
import { type DashboardCase, dashboardSetSchema, grade, QUICK_IDS, resultsPage, type Seen } from "../evals/dashboard";
import { PANELS, PERIOD_NAMES } from "../evals/dashboard-names";
import setText from "../evals/dashboard.json?raw";
import { CHART_GROUPS, DASHBOARD_LIMITS, dashboardInputSchema, PANEL_TYPES, PERIODS, TABLE_VIEWS } from "../src/schemas/dashboard";

// Step 19: keeps the dashboard eval (evals/dashboard.json) honest, for free.
// Pure: no database and no model. That its tools and pages are the server's:
// test/eval-set.test.ts.

const { cases } = dashboardSetSchema.parse(JSON.parse(setText));

// "chart month" -> what the model sends.
const request = (panel: string) => {
  const [type, detail] = panel.split(" ");
  return type === "chart" ? { type, group_by: detail } : type === "table" ? { type, view: detail } : { type };
};

describe("the 20 requests", () => {
  it("are different, and none names its own tool", () => {
    expect(cases.map((c) => c.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(new Set(cases.map((c) => c.prompt)).size).toBe(20);
    for (const c of cases) for (const name of c.tools) expect(c.prompt).not.toContain(name);
  });

  it("expect only screens show_dashboard can make", () => {
    for (const c of cases) {
      expect(c.must.length > 0, `case ${c.id}`).toBe(c.tools.includes("show_dashboard"));
      expect(c.must.length).toBeLessThanOrEqual(DASHBOARD_LIMITS.panels);
      for (const period of c.periods.length > 0 ? c.periods : ["this_month"]) {
        for (const panel of [...c.must, ...c.may]) {
          expect(dashboardInputSchema.safeParse({ title: "Test", period, panels: [request(panel)] }).success, `case ${c.id}: ${period}, ${panel}`).toBe(true);
        }
      }
    }
  });

  it("use every panel type at least once", () => {
    expect(new Set(cases.flatMap((c) => c.must.map((panel) => panel.split(" ")[0])))).toEqual(new Set(PANEL_TYPES));
  });

  it("the short round draws every widget and every panel type", () => {
    const quick = cases.filter((c) => QUICK_IDS.includes(c.id));
    expect(quick).toHaveLength(QUICK_IDS.length);
    expect(new Set(quick.flatMap((c) => c.widgets))).toEqual(new Set(cases.flatMap((c) => c.widgets)));
    expect(new Set(quick.flatMap((c) => c.must.map((panel) => panel.split(" ")[0])))).toEqual(new Set(PANEL_TYPES));
  });

  it("the names the tester types are the tool's", () => {
    const all = PANEL_TYPES.flatMap((type) =>
      type === "chart" ? CHART_GROUPS.map((g) => `chart ${g}`) : type === "table" ? TABLE_VIEWS.map((v) => `table ${v}`) : [type as string],
    );
    expect([...PANELS].sort()).toEqual(all.sort());
    expect([...PERIOD_NAMES].sort()).toEqual([...PERIODS].sort());
  });
});

describe("grade", () => {
  const quarter = cases[0]!;
  const noScreen = cases.find((c) => c.widgets.length === 0 && c.also_ok.length > 0)!;
  const seen = (over: Partial<Seen> = {}): Seen => ({
    date: "2026-12-23",
    tools: ["show_dashboard"],
    panels: ["kpis", "chart month", "chart product"],
    period: "last_quarter",
    drew: true,
    note: "",
    ...over,
  });

  it.each<[string, DashboardCase, Partial<Seen>, string]>([
    ["the right screen", quarter, {}, "pass"],
    ["a panel that is fine to add", quarter, { panels: ["kpis", "chart month", "chart product", "chart customer"] }, "pass"],
    ["a panel nobody asked for", quarter, { panels: ["kpis", "chart month", "chart product", "draft"] }, "close"],
    ["a tool nobody asked for", quarter, { tools: ["show_dashboard", "list_orders"] }, "close"],
    ["a missing panel", quarter, { panels: ["kpis"] }, "fail"],
    ["the wrong period", quarter, { period: "last_month" }, "fail"],
    ["no widget", quarter, { drew: false }, "fail"],
    ["the wrong tool", quarter, { tools: ["get_sales_summary"], panels: [], period: null }, "fail"],
    ["no tool", quarter, { tools: [], panels: [], period: null, drew: false }, "fail"],
    ["text when text was asked for", noScreen, { tools: [...noScreen.tools], panels: [], period: null, drew: false }, "pass"],
    ["a second-best tool", noScreen, { tools: [...noScreen.also_ok] }, "close"],
  ])("%s", (_, c, over, verdict) => {
    expect(grade(c, seen(over)).verdict).toBe(verdict);
  });

  it("the page keeps the first try beside the latest, and says why one missed", () => {
    const page = resultsPage(cases, { claude: { "1": [seen({ panels: ["kpis"], note: "a | b" }), seen()] } });
    expect(page).toContain("| Claude | 0 pass, 0 close, 1 fail (1 of 20 run) | 1 pass, 0 close, 0 fail (1 of 20 run) |");
    expect(page).toContain("| ChatGPT | not run | not run |");
    expect(page).toContain("missing panels: chart month, chart product | a \\| b |");
  });
});
