import { describe, expect, it } from "vitest";
import { signUpAndGetToken } from "./auth-helpers";
import { mcpRequest } from "./mcp-call";

// Step 16: every tool input is bounded, as the client sees it in tools/list.
// Each field must say how big it can get, so no call can send an unbounded
// string, number or list:
//   string   maxLength, or an enum, or a uuid, or a fixed-shape pattern
//   number   minimum and maximum
//   array    maxItems, and items that follow the same rules
//   object   every property follows the same rules
// The server checks more than the schema shows (refines: real dates, plain
// text), and those checks are tested with each tool.

type Schema = Record<string, any>; // any: a JSON Schema from the wire

// A pattern is fixed-shape when it has no unbounded repeat (+, * or {n,}).
const fixedShape = (pattern: string) => !/[+*]|\{\d+,\}/.test(pattern.replace(/\\./g, ""));

function problems(schema: Schema, path: string): string[] {
  if (schema.anyOf || schema.oneOf) return (schema.anyOf ?? schema.oneOf).flatMap((s: Schema) => problems(s, path));
  switch (schema.type) {
    case "string":
      if (schema.maxLength !== undefined || schema.enum || schema.const !== undefined || schema.format === "uuid") return [];
      if (typeof schema.pattern === "string" && fixedShape(schema.pattern)) return [];
      return [`${path}: a string with no maxLength, enum or fixed-shape pattern`];
    case "number":
    case "integer":
      return schema.maximum === undefined || (schema.minimum === undefined && schema.exclusiveMinimum === undefined)
        ? [`${path}: a number without both a minimum and a maximum`]
        : [];
    case "array":
      return [
        ...(schema.maxItems === undefined ? [`${path}: a list with no maxItems`] : []),
        ...problems(schema.items ?? {}, `${path}[]`),
      ];
    case "object":
      return Object.entries(schema.properties ?? {}).flatMap(([key, value]) => problems(value as Schema, `${path}.${key}`));
    case "boolean":
    case "null":
      return [];
    default:
      return Array.isArray(schema.type) ? [] : [`${path}: no type`];
  }
}

describe("tool inputs", () => {
  it("every field of every tool has a limit the client can see", async () => {
    const user = await signUpAndGetToken("Ines Inputs");
    const { result } = await mcpRequest(user, "tools/list", {});
    const tools: { name: string; inputSchema: Schema }[] = result.tools;
    expect(tools).toHaveLength(6);
    const found = tools.flatMap((tool) => problems(tool.inputSchema, tool.name));
    expect(found).toEqual([]);
  });

  // The plain-text and cursor checks come back with the first tools that take
  // free text or a cursor (find_products, list_purchase_orders), in
  // instruction 4. src/schemas/plain-text.ts is kept for them.
});
