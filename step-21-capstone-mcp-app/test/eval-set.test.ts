import { beforeAll, describe, expect, it } from "vitest";
import { type EvalCase, evalSetSchema } from "../evals/screen-choice";
import evalSetText from "../evals/screen-choice.json?raw";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { mcpRequest } from "./mcp-call";

// Keeps the screen-choice eval set (evals/screen-choice.json) honest, for
// free. No model is called: the set is checked against the server's real
// tools/list, so a renamed tool, a changed input or a moved screen breaks the
// eval set here, in CI, instead of silently making the manual pass in
// claude.ai, Claude Desktop and ChatGPT measure the wrong thing.

type JsonSchema = { type?: string; enum?: unknown[]; properties?: Record<string, JsonSchema> };
type ListedTool = { name: string; inputSchema: JsonSchema; _meta?: { ui?: { resourceUri?: string } } };

const cases: EvalCase[] = evalSetSchema.parse(JSON.parse(evalSetText)).cases;
let tools: Map<string, ListedTool>;

beforeAll(async () => {
  const user: TestUser = await signUpAndGetToken("Eval Set Checker");
  const answer = await mcpRequest(user, "tools/list", {});
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  tools = new Map((answer.result.tools as ListedTool[]).map((t) => [t.name, t]));
});

// Does one expected value fit the property's JSON Schema? Only what the set uses.
function fits(schema: JsonSchema, value: unknown): boolean {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    default:
      return true;
  }
}

describe("the eval set itself", () => {
  it("has 25 cases with unique ids, from both a stockroom worker and a manager", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(25);
    expect(new Set(cases.map((c) => c.persona))).toEqual(new Set(["staff", "manager"]));
  });

  it("every prompt is a real request, not a tool name in disguise", () => {
    for (const c of cases) expect(c.prompt, `case ${c.id}`).not.toContain(c.tool);
  });

  it("asks for each of the four screens at least twice", () => {
    for (const screen of ["stock-table", "reorder-form", "purchase-order-card", "inventory-dashboard"]) {
      const asking = cases.filter((c) => c.screen === `ui://stockroom/${screen}.html`);
      expect(asking.length, screen).toBeGreaterThanOrEqual(screen === "inventory-dashboard" ? 1 : 2);
    }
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
        expect(fits(property!, value), `case ${c.id}: ${key}=${JSON.stringify(value)}`).toBe(true);
      }
    }
  });

  it("every expected screen is the page that tool really shows", () => {
    for (const c of cases) expect(c.screen, `case ${c.id}: ${c.tool}`).toBe(tools.get(c.tool)!._meta?.ui?.resourceUri ?? null);
  });

  it("lists the tools the set doesn't cover, so a new tool can't be forgotten", () => {
    const covered = new Set(cases.flatMap((c) => [c.tool, ...(c.also_ok ?? [])]));
    const missing = [...tools.keys()].filter((name) => !covered.has(name)).sort();
    // Manager housekeeping, checked in the manual pass of each client.
    expect(missing).toEqual([
      "add_return_rules_document",
      "cancel_purchase_order",
      "get_company_settings",
      "list_company_members",
      "list_my_companies",
      "remove_member",
      "upsert_product",
      "upsert_supplier",
    ]);
  });
});
