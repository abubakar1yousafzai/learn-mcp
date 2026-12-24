// npm run evals                 both parts
// npm run evals -- --choice     part 1 only (choice-only, nothing runs)
// npm run evals -- --connector  part 2 only (read-only tools really run)
//
// The tool-choice eval (step 17). Asks a real Claude model which tool it
// would call for each request in evals/tool-choice.json, and writes the
// results to evals/api-results.md.
//
//   Part 1, choice only. Reads the tool definitions from the deployed
//   server's tools/list, sends each request to the Claude API with those
//   definitions, and checks the tool and arguments the model chooses. The
//   tools are never run: the API only returns the model's tool_use block.
//
//   Part 2, a short connector run. The read-only cases (connector: true) go
//   to the Claude API with the deployed server attached through the MCP
//   connector, which really calls the tools. Write tools are switched off in
//   the toolset, so nothing is changed. The connector returns no widgets:
//   widgets are checked in the manual pass (evals/results.md).
//
// Needs, in .dev.vars (git-ignored; never commit them):
//   ANTHROPIC_API_KEY  an Anthropic API key. Each run costs a little
//                      (about 41 requests; see docs/costs-and-cleanup.md).
//   EVAL_MCP_URL       the deployed server's /mcp URL
//   EVAL_MCP_TOKEN     an access token for a test user of a test company on
//                      the server (sign in with the MCP Inspector and copy it)
//   EVAL_MODEL         optional, default claude-sonnet-5-5
//
// Without ANTHROPIC_API_KEY it stops before any request and costs nothing
// (exit code 2). The free check of the eval set itself is
// test/eval-set.test.ts (in CI).
//
// Step 18, the release gate: `npm run evals -- --gate` also compares each
// part with evals/tool-choice-baseline.json (cases that must pass, per
// model) and exits 1 if a part dropped below it, which blocks the production
// deploy in CI. Every run writes evals/api-summary.json. The first baseline
// (choice 25, connector 11) is step 17's first-try manual pass in claude.ai;
// replace it with the numbers of the first real API run you accept.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EvalCase,
  evalSetSchema,
  judge,
  type PartScore,
  partScore,
  toolChoiceBaselineSchema,
  toolChoiceRegressions,
  type Verdict,
} from "./tool-choice.ts";

const API = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const CONNECTOR_BETA = "mcp-client-2025-11-20";
const MCP_PROTOCOL = "2026-07-28";
const here = import.meta.dirname;

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } };
type Row = { c: EvalCase; verdict: Verdict; detail: string; called: string };

function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(
      `${name} is not set in .dev.vars, so the eval stops here and nothing was sent or spent.\n` +
        "No API credits? The step accepts a complete manual pass instead: all 32 requests in\n" +
        "claude.ai (or Claude Desktop) and ChatGPT, recorded in evals/results.md (see\n" +
        "docs/quratulain-zero-cost-ai-workflow.md). test/eval-set.test.ts still checks the set for free.",
    );
    process.exit(2);
  }
  return value;
}

// tools/list from the deployed server, as an MCP client would ask for it.
async function listTools(url: string, token: string): Promise<Tool[]> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`tools/list answered ${response.status}: is EVAL_MCP_TOKEN still valid?`);
  const text = await response.text();
  const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(data).result.tools as Tool[];
}

async function claude(body: Record<string, unknown>, beta?: string): Promise<{ content: Array<Record<string, unknown>> }> {
  const response = await fetch(API, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": need("ANTHROPIC_API_KEY"),
      "anthropic-version": API_VERSION,
      ...(beta ? { "anthropic-beta": beta } : {}),
    },
    body: JSON.stringify(body),
  });
  // The error text names the problem (model, beta, rate limit); it never holds the key.
  if (!response.ok) throw new Error(`Claude API answered ${response.status}: ${await response.text()}`);
  return response.json() as Promise<{ content: Array<Record<string, unknown>> }>;
}

const system = (today: string) =>
  `You are the assistant in Stockroom, back-office software for a small distributor. ` +
  `You help its sales manager and sales staff with their orders, sales and team. Today is ${today}.`;

// Part 1: which tool would the model call? Nothing runs.
async function choiceOnly(cases: EvalCase[], tools: Tool[], model: string, today: string): Promise<Row[]> {
  const definitions = tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  const rows: Row[] = [];
  for (const c of cases) {
    const answer = await claude({ model, max_tokens: 1024, system: system(today), tools: definitions, messages: [{ role: "user", content: c.prompt }] });
    const use = answer.content.find((b) => b.type === "tool_use") as { name: string; input: Record<string, unknown> } | undefined;
    const { verdict, detail } = judge(c, use ? { name: use.name, input: use.input } : null);
    rows.push({ c, verdict, detail, called: use?.name ?? "(none)" });
    console.log(`part 1  case ${c.id}  ${verdict}${detail ? `  ${detail}` : ""}`);
  }
  return rows;
}

// Part 2: the read-only cases with the server attached; the tools really run.
async function connectorRun(cases: EvalCase[], tools: Tool[], model: string, today: string, url: string, token: string): Promise<Row[]> {
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const toolset = {
    type: "mcp_toolset",
    mcp_server_name: "stockroom",
    // Off by default, then only the read-only tools on: no write can run.
    default_config: { enabled: false },
    configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
  };
  const rows: Row[] = [];
  for (const c of cases.filter((x) => x.connector)) {
    const answer = await claude(
      {
        model,
        max_tokens: 2048,
        system: system(today),
        messages: [{ role: "user", content: c.prompt }],
        mcp_servers: [{ type: "url", url, name: "stockroom", authorization_token: token }],
        tools: [toolset],
      },
      CONNECTOR_BETA,
    );
    const uses = answer.content.filter((b) => b.type === "mcp_tool_use") as Array<{ name: string; input: Record<string, unknown> }>;
    // The first call is the model's choice; later calls are follow-ups.
    const first = uses[0];
    const { verdict, detail } = judge(c, first ? { name: first.name, input: first.input } : null);
    rows.push({ c, verdict, detail, called: uses.map((u) => u.name).join(" > ") || "(none)" });
    console.log(`part 2  case ${c.id}  ${verdict}${detail ? `  ${detail}` : ""}`);
  }
  return rows;
}

function table(title: string, rows: Row[]): string {
  const passed = rows.filter((r) => r.verdict === "pass").length;
  const second = rows.filter((r) => r.verdict === "also_ok").length;
  const lines = [
    `## ${title}`,
    "",
    `${passed} of ${rows.length} passed, ${second} more chose an also_ok tool, ${rows.length - passed - second} failed.`,
    "",
    "| # | Request | Expected | Called | Result | Detail |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.c.id} | ${r.c.prompt.replaceAll("|", "\\|")} | ${r.c.tool} | ${r.called} | ${r.verdict} | ${r.detail.replaceAll("|", "\\|")} |`),
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const set = evalSetSchema.parse(JSON.parse(await readFile(join(here, "tool-choice.json"), "utf8")));
  need("ANTHROPIC_API_KEY"); // first, so a missing key stops before anything else
  const url = need("EVAL_MCP_URL");
  const token = need("EVAL_MCP_TOKEN");
  const model = process.env.EVAL_MODEL || "claude-sonnet-5-5";
  const onlyChoice = process.argv.includes("--choice");
  const onlyConnector = process.argv.includes("--connector");

  const tools = await listTools(url, token);
  const parts: string[] = [
    "# Tool-choice eval: Claude API run",
    "",
    `Written by npm run evals on ${new Date().toISOString()}, model ${model}, ${tools.length} tools from the server's tools/list.`,
    "",
  ];
  const choiceRows = onlyConnector ? [] : await choiceOnly(set.cases, tools, model, set.today);
  const connectorRows = onlyChoice ? [] : await connectorRun(set.cases, tools, model, set.today, url, token);
  if (!onlyConnector) parts.push(table("Part 1: choice only (nothing ran)", choiceRows));
  if (!onlyChoice) parts.push(table("Part 2: connector run (read-only tools ran on the server; no widgets)", connectorRows));
  await writeFile(join(here, "api-results.md"), parts.join("\n"));
  console.log("Results written to evals/api-results.md");

  // Step 18: the numbers the release gate reads, also kept as a CI artifact.
  const result: { choice: PartScore; connector: PartScore } = {
    choice: partScore(choiceRows.map((r) => r.verdict)),
    connector: partScore(connectorRows.map((r) => r.verdict)),
  };
  await writeFile(join(here, "api-summary.json"), `${JSON.stringify({ model, tools: tools.length, ...result }, null, 2)}\n`);
  console.log(`choice ${result.choice.passed}/${result.choice.total}, connector ${result.connector.passed}/${result.connector.total}`);

  if (process.argv.includes("--gate")) {
    const baselines = toolChoiceBaselineSchema.parse(JSON.parse(await readFile(join(here, "tool-choice-baseline.json"), "utf8")));
    const baseline = baselines[model];
    if (!baseline) {
      // No baseline for this model: nothing to compare with, so no release.
      console.error(`No baseline for ${model} in evals/tool-choice-baseline.json: the release is blocked.`);
      process.exit(1);
    }
    const dropped = toolChoiceRegressions(result, baseline);
    if (dropped.length > 0) {
      console.error(`The pass rate dropped, so the release is blocked:\n  ${dropped.join("\n  ")}`);
      process.exit(1);
    }
    console.log("Gate passed: no part dropped below its baseline.");
  }
}

await main();
