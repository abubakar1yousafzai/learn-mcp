// npm run verify:oracle
//
// Level 4 of docs/agentic-app-verification.md: compares the server's answers
// with the business oracle in verification/oracle.md, which the owner worked
// out without this server's code. Calls each case's tool over MCP on staging
// as the case's test user, reads the value at each `path` of the structured
// result, and checks it against `expect`. Writes verification/oracle-results.md
// and exits 1 on any mismatch, so it can gate a release.
//
// It never computes an expected value: a kept case with a null value stops the
// run before any request.
//
// Needs, in .env.verify (git-ignored; never commit it):
//   VERIFY_MCP_URL   the staging /mcp URL
//   VERIFY_TOKEN_A   an access token for Company A's test admin on staging
//   VERIFY_TOKEN_B   the same for Company B's test admin
// (sign in with the MCP Inspector as that user and copy the access token;
// access tokens expire, so refresh them before a release).
//
// Run by Node directly (it strips the TypeScript types), so no build step.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const here = import.meta.dirname;
const MCP_PROTOCOL = "2026-07-28";

const expectSchema = z.union([
  z.strictObject({ path: z.string().min(1), value: z.union([z.number(), z.string(), z.null()]) }),
  z.strictObject({ path: z.string().min(1), excludes: z.union([z.string(), z.null()]) }),
]);
const oracleSchema = z.strictObject({
  cases: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/),
        as: z.enum(["A", "B"]),
        tool: z.string().regex(/^[a-z_]+$/),
        args: z.record(z.string(), z.unknown()),
        expect: z.array(expectSchema).min(1),
      }),
    )
    .min(1),
});
type Expectation = z.infer<typeof expectSchema>;

function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set in .env.verify (see the top of verification/compare.ts). Nothing was sent.`);
    process.exit(2);
  }
  return value;
}

// The JSON block in oracle.md is the one source of the cases.
async function readOracle() {
  const text = await readFile(join(here, "oracle.md"), "utf8");
  const block = text.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  if (!block) throw new Error("verification/oracle.md has no ```json block of cases.");
  return oracleSchema.parse(JSON.parse(block[1])).cases;
}

// One tools/call, as an MCP client sends it. Returns the structured result,
// or the error text when the tool refused.
async function callTool(url: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-oracle", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`${name} answered HTTP ${response.status}: is the token still valid?`);
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const message = JSON.parse(data);
  if (message.error) return { error: String(message.error.message) };
  const result = message.result as { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
  if (result.isError) return { error: result.content?.map((c) => c.text ?? "").join(" ") ?? "tool error" };
  return { value: result.structuredContent };
}

// Reads a path such as totals.revenue, rows[0].group, rows[group=2026-10].revenue,
// orders.length, rows[0].* (the single value of a row) or orders[].order_no
// (that field from every item, as a list).
function read(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (current === undefined || current === null) return undefined;
    const indexed = part.match(/^([a-z_]+)\[(.*)\]$/);
    if (part === "length" && Array.isArray(current)) {
      current = current.length;
    } else if (part === "*" && typeof current === "object") {
      const values = Object.values(current as Record<string, unknown>);
      current = values.length === 1 ? values[0] : undefined;
    } else if (indexed) {
      const list = (current as Record<string, unknown>)[indexed[1]];
      if (!Array.isArray(list)) return undefined;
      const selector = indexed[2];
      if (selector === "") return { each: list, rest: path.slice(path.indexOf("[]") + 3) };
      const where = selector.match(/^([a-z_]+)=(.+)$/);
      current = where ? list.find((item) => String((item as Record<string, unknown>)[where[1]]) === where[2]) : list[Number(selector)];
    } else {
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}

// The match rule: money and other numbers exact to the cent, text exact.
function same(actual: unknown, expected: number | string): boolean {
  if (typeof expected === "number") return typeof actual === "number" && Math.round(actual * 100) === Math.round(expected * 100);
  return String(actual) === expected;
}

function check(result: unknown, e: Expectation): string | null {
  const found = read(result, e.path);
  if ("excludes" in e) {
    const list = found && typeof found === "object" && "each" in found ? (found as { each: unknown[]; rest: string }) : null;
    if (!list) return `${e.path}: not a list`;
    const values = list.each.map((item) => read(item, list.rest));
    return values.some((v) => String(v) === e.excludes) ? `${e.path} contains ${e.excludes}` : null;
  }
  return same(found, e.value as number | string) ? null : `${e.path}: expected ${JSON.stringify(e.value)}, got ${JSON.stringify(found)}`;
}

async function main() {
  const cases = await readOracle();
  const unfilled = cases.filter((c) => c.expect.some((e) => ("value" in e ? e.value === null : e.excludes === null)));
  if (unfilled.length > 0) {
    console.error(`Fill in the oracle first (verification/oracle.md). Cases with a null answer: ${unfilled.map((c) => c.id).join(", ")}`);
    process.exit(2);
  }
  const url = need("VERIFY_MCP_URL");
  const tokens = { A: need("VERIFY_TOKEN_A"), B: need("VERIFY_TOKEN_B") };

  const rows: string[] = [];
  let failed = 0;
  for (const c of cases) {
    const answer = await callTool(url, tokens[c.as], c.tool, c.args);
    const problems = "error" in answer ? [`the tool refused: ${answer.error}`] : c.expect.map((e) => check(answer.value, e)).filter((p) => p !== null);
    if (problems.length > 0) failed += 1;
    rows.push(`| ${c.id} | ${c.as} | ${c.tool} | ${problems.length === 0 ? "match" : "MISMATCH"} | ${problems.join("; ").replaceAll("|", "\\|")} |`);
    console.log(`${c.id}  ${problems.length === 0 ? "match" : `MISMATCH  ${problems.join("; ")}`}`);
  }

  const report = [
    "# Oracle comparison: results",
    "",
    `Written by npm run verify:oracle on ${new Date().toISOString()} against ${url}.`,
    `${cases.length - failed} of ${cases.length} cases match.`,
    "",
    "| Case | As | Tool | Result | Detail |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  await writeFile(join(here, "oracle-results.md"), report);
  console.log(`${cases.length - failed} of ${cases.length} match. Written to verification/oracle-results.md`);
  // A mismatch is reported, never fixed here: the owner decides whether the
  // oracle or the code is wrong.
  if (failed > 0) process.exit(1);
}

await main();
