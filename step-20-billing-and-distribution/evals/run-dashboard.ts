// npm run evals:dashboard -- claude            the requests not run yet, in Claude
// npm run evals:dashboard -- claude --quick    only 7 of them, which cover every widget and panel
// npm run evals:dashboard -- chatgpt           the same in ChatGPT
// npm run evals:dashboard -- claude --retry    again, those whose latest try wasn't a pass
// npm run evals:dashboard -- claude --case 4   one request again
// npm run evals:dashboard -- --report          only write the results page again
//
// Records the dashboard eval (step 19) by hand: it shows a request, you type
// it in a new chat, and it asks what you saw. It grades that itself, and
// shows what was expected only afterwards, so the answer isn't steered. Every
// answer is saved at once: stop with q and carry on later.
//
// It calls no API and costs nothing. It needs the server connected in the
// client, as a test user of a company with sample data.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CLIENTS, type ClientName, type DashboardCase, dashboardSetSchema, grade, QUICK_IDS, type Results, resultsPage, resultsSchema, type Seen } from "./dashboard.ts";
import { PANELS, PERIOD_NAMES } from "./dashboard-names.ts";

const here = import.meta.dirname;
const RESULTS = join(here, "dashboard-results.json");
const PAGE = join(here, "dashboard-results.md");

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
class Stop extends Error {}
class Skip extends Error {}

async function ask(question: string): Promise<string> {
  process.stdout.write(question);
  const { value, done } = await lines.next();
  const text = done ? "q" : String(value).trim();
  if (text === "q") throw new Stop();
  if (text === "s") throw new Skip();
  return text;
}

// Asks again until every item is one of `known`, so a typo isn't graded.
async function askList(question: string, known: readonly string[]): Promise<string[]> {
  for (;;) {
    const text = (await ask(question)).toLowerCase();
    const items = text === "none" ? [] : text.split(",").map((item) => item.trim().replace(/\s+/g, " ")).filter(Boolean);
    const unknown = items.filter((item) => !known.includes(item));
    if (text !== "" && unknown.length === 0) return [...new Set(items)];
    console.log(text === "" ? "  Type a name, or none." : `  Not known: ${unknown.join(", ")}. Choose from: ${known.join(", ")}`);
  }
}

async function askYesNo(question: string): Promise<boolean> {
  for (;;) {
    const text = (await ask(question)).toLowerCase();
    if (text === "y" || text === "n") return text === "y";
    console.log("  Type y or n.");
  }
}

async function record(c: DashboardCase, client: ClientName, toolNames: string[]): Promise<Seen> {
  console.log(`\n--- ${c.id} of 20, as ${c.persona} ---\nOpen a NEW chat in ${CLIENTS[client]} and type:\n\n  ${c.prompt}\n`);
  const tools = await askList("Stockroom tools it called (comma between, or none): ", toolNames);
  let panels: string[] = [];
  let period: string | null = null;
  if (tools.includes("show_dashboard")) {
    panels = await askList("Panels asked for, for example kpis, chart month: ", PANELS);
    for (period = ""; !PERIOD_NAMES.includes(period); ) period = (await askList("Period asked for, for example last_quarter: ", PERIOD_NAMES))[0] ?? "";
  }
  const drew = await askYesNo("Did it draw a screen for every tool that has one? (y, or n for none or some missing): ");
  const note = await ask("Note, for example a wrong figure (Enter for none): ");
  return { date: new Date().toISOString().slice(0, 10), tools, panels, period, drew, note };
}

async function readResults(): Promise<Results> {
  try {
    return resultsSchema.parse(JSON.parse(await readFile(RESULTS, "utf8")));
  } catch (error) {
    // No file yet: the first run. A damaged one stops here, never overwritten.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function main() {
  const { cases } = dashboardSetSchema.parse(JSON.parse(await readFile(join(here, "dashboard.json"), "utf8")));
  const results = await readResults();
  const save = async () => {
    await writeFile(RESULTS, `${JSON.stringify(results, null, 2)}\n`);
    await writeFile(PAGE, resultsPage(cases, results));
  };
  const args = process.argv.slice(2);
  if (args.includes("--report")) {
    await save();
    console.log("Written: evals/dashboard-results.md");
    return;
  }
  const client = args.find((arg): arg is ClientName => arg in CLIENTS);
  if (!client) {
    console.error("Say which client: npm run evals:dashboard -- claude   (or chatgpt)");
    process.exitCode = 2;
    return;
  }
  const mine = (results[client] ??= {});
  const only = args.includes("--case") ? Number(args[args.indexOf("--case") + 1]) : null;
  const todo = cases.filter((c) => {
    if (only !== null) return c.id === only;
    if (args.includes("--quick") && !QUICK_IDS.includes(c.id)) return false;
    const latest = mine[String(c.id)]?.at(-1);
    return args.includes("--retry") ? latest && grade(c, latest).verdict !== "pass" : !latest;
  });
  if (todo.length === 0) {
    console.log("Nothing to run. Use --retry for those that didn't pass, or --case <number>.");
    return;
  }
  // One file per tool, named after it.
  const toolNames = (await readdir(join(here, "../src/tools"))).map((file) => file.replace(/\.ts$/, "").replaceAll("-", "_"));

  console.log(`${todo.length} request${todo.length === 1 ? "" : "s"} in ${CLIENTS[client]}. s skips one, q stops; every answer is saved.`);
  console.log("Open the tool call in the chat to see its name, panels and period.");
  console.log(`Panels: ${PANELS.join(", ")}\nPeriods: ${PERIOD_NAMES.join(", ")}`);
  for (const c of todo) {
    try {
      const seen = await record(c, client, toolNames);
      (mine[String(c.id)] ??= []).push(seen);
      await save();
      const { verdict, why } = grade(c, seen);
      console.log(`=> ${verdict.toUpperCase()}${why ? `: ${why}` : ""}`);
      if (verdict !== "pass") console.log(`   Expected: ${c.tools.join(", ")}${c.must.length > 0 ? ` with ${c.must.join(", ")}` : ""}`);
    } catch (error) {
      if (error instanceof Stop) break;
      if (!(error instanceof Skip)) throw error;
    }
  }
  console.log("\nResults: evals/dashboard-results.md");
}

await main();
process.exit(); // stdin would keep the process open
