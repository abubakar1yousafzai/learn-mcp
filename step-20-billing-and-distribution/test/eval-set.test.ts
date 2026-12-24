import { beforeAll, describe, expect, it } from "vitest";
import { type EvalCase, evalSetSchema, judge } from "../evals/tool-choice";
import evalSetText from "../evals/tool-choice.json?raw";
import { dashboardSetSchema } from "../evals/dashboard";
import dashboardSetText from "../evals/dashboard.json?raw";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { mcpRequest } from "./mcp-call";

// Step 17: keeps the tool-choice eval set (evals/tool-choice.json) honest,
// for free. No model is called: this checks the eval set against the
// server's real tools/list, so a renamed tool, a changed input schema or a
// moved widget breaks the eval set here, in CI, instead of silently making
// every later eval run (by API or by hand) measure the wrong thing.
//
// It does NOT check that a model picks these tools: that is the eval itself
// (npm run evals with an API key, or the manual pass in claude.ai and
// ChatGPT, results in evals/results.md).

type JsonSchema = { type?: string; enum?: unknown[]; properties?: Record<string, JsonSchema>; required?: string[] };
type ListedTool = {
  name: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
};
// Parsed with the same schema evals/run-evals.ts uses: a malformed case fails here.
const cases: EvalCase[] = evalSetSchema.parse(JSON.parse(evalSetText)).cases;
let tools: Map<string, ListedTool>;

beforeAll(async () => {
  const user: TestUser = await signUpAndGetToken("Eval Set Checker");
  const answer = await mcpRequest(user, "tools/list", {});
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  tools = new Map((answer.result.tools as ListedTool[]).map((t) => [t.name, t]));
});

// Does one expected value fit the property's JSON Schema? Only what the
// eval set uses: type, and enum when the property has one.
function fits(schema: JsonSchema, value: unknown): boolean {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    default:
      return true; // a type the eval set never fixes (objects, arrays)
  }
}

describe("the eval set itself", () => {
  it("has 33 cases with unique ids, from both a manager and staff", () => {
    expect(cases).toHaveLength(33);
    expect(new Set(cases.map((c) => c.id)).size).toBe(33);
    expect(new Set(cases.map((c) => c.persona))).toEqual(new Set(["manager", "staff"]));
  });

  it("every prompt is a real request, not a tool name in disguise", () => {
    for (const c of cases) {
      expect(c.prompt.length, `case ${c.id}`).toBeGreaterThan(15);
      expect(c.prompt, `case ${c.id} names its own tool`).not.toContain(c.tool);
    }
  });
});

describe("judge, the scorer npm run evals uses", () => {
  const c = cases.find((x) => x.id === 3)!; // get_sales_summary, group_by product, from 2026-01-01
  const whatsNew = cases.find((x) => x.id === 17)!; // list_recent_events, also_ok list_orders

  it("passes the right tool with the fixed arguments, whatever the free ones", () => {
    expect(judge(c, { name: "get_sales_summary", input: { group_by: "product", from: "2026-01-01", limit: 5 } }).verdict).toBe("pass");
  });

  it("tells a second-best tool, a wrong tool, wrong arguments and no tool apart", () => {
    expect(judge(whatsNew, { name: "list_orders", input: {} }).verdict).toBe("also_ok");
    expect(judge(c, { name: "list_orders", input: {} }).verdict).toBe("wrong_tool");
    const args = judge(c, { name: "get_sales_summary", input: { group_by: "month", from: "2026-01-01" } });
    expect(args).toEqual({ verdict: "wrong_args", detail: 'group_by: wanted "product", got "month"' });
    expect(judge(c, null).verdict).toBe("no_tool");
  });
});

describe("the eval set against the server's tools/list", () => {
  it("every expected tool, and every also_ok tool, exists", () => {
    for (const c of cases) {
      for (const name of [c.tool, ...(c.also_ok ?? [])]) expect(tools.has(name), `case ${c.id}: no tool ${name}`).toBe(true);
    }
  });

  it("every expected argument is a real input of that tool, with a value its schema accepts", () => {
    for (const c of cases) {
      const schema = tools.get(c.tool)!.inputSchema;
      for (const [key, value] of Object.entries(c.args)) {
        const property = schema.properties?.[key];
        expect(property, `case ${c.id}: ${c.tool} has no input ${key}`).toBeDefined();
        expect(fits(property!, value), `case ${c.id}: ${key}=${JSON.stringify(value)} does not fit ${JSON.stringify(property)}`).toBe(true);
      }
    }
  });

  it("every expected widget is the page that tool really shows, and a tool with a page always expects it", () => {
    for (const c of cases) {
      const page = tools.get(c.tool)!._meta?.ui?.resourceUri ?? null;
      expect(c.widget, `case ${c.id}: ${c.tool}`).toBe(page);
    }
  });

  it("the dashboard eval (step 19) expects real tools and the pages they really show", () => {
    for (const c of dashboardSetSchema.parse(JSON.parse(dashboardSetText)).cases) {
      for (const name of [...c.tools, ...c.also_ok]) expect(tools.has(name), `dashboard case ${c.id}: no tool ${name}`).toBe(true);
      const pages = c.tools.flatMap((name) => tools.get(name)!._meta?.ui?.resourceUri ?? []);
      expect(c.widgets, `dashboard case ${c.id}`).toEqual(pages);
    }
  });

  it("the connector run (which really runs tools on staging) holds only read-only tools", () => {
    const run = cases.filter((c) => c.connector);
    expect(run.length).toBeGreaterThan(0);
    for (const c of run) expect(tools.get(c.tool)!.annotations?.readOnlyHint, `case ${c.id}: ${c.tool}`).toBe(true);
  });

  it("lists the tools the eval set does not cover, so a new tool can't be forgotten", () => {
    const covered = new Set(cases.flatMap((c) => [c.tool, ...(c.also_ok ?? [])]));
    const missing = [...tools.keys()].filter((name) => !covered.has(name)).sort();
    // Admin-only bulk work, left to the manual pass. Add a case when a tool is added.
    // Step 20: upgrade_plan too. Each call makes a real Stripe Checkout session,
    // so it is tested by hand in each client, not in an eval run.
    expect(missing).toEqual(["add_policy_document", "bulk_import_orders", "upgrade_plan"]);
  });
});
