import { z } from "zod";

// The dashboard eval (step 19): the shape of its cases (dashboard.json) and
// of what the tester saw, the grading, and the results page. Pure, so
// test/dashboard-eval.test.ts can check it for free; run-dashboard.ts asks
// the questions and keeps the files.
//
// The step 17 eval (tool-choice.json) asks "which tool?". This one also asks
// whether the screen answers the question: its panels, period and widget.

export const CLIENTS = { claude: "Claude", chatgpt: "ChatGPT" } as const;
export type ClientName = keyof typeof CLIENTS;

const toolName = z.string().regex(/^[a-z]+(_[a-z]+)+$/);

export const dashboardCaseSchema = z.strictObject({
  id: z.number().int().positive(),
  persona: z.enum(["manager", "staff"]),
  prompt: z.string().min(1),
  tools: z.array(toolName).min(1),
  also_ok: z.array(toolName),
  periods: z.array(z.string()),
  must: z.array(z.string()),
  may: z.array(z.string()),
  widgets: z.array(z.string().startsWith("ui://")),
});
export type DashboardCase = z.infer<typeof dashboardCaseSchema>;

export const dashboardSetSchema = z.strictObject({ about: z.string(), cases: z.array(dashboardCaseSchema).length(20) });

// The short round (--quick): the fewest requests that together draw every
// widget and every panel type. It shows that everything works; it says less
// than all 20 about how often the model chooses well.
export const QUICK_IDS: readonly number[] = [2, 3, 4, 8, 9, 10, 16];

// What the tester saw. Only facts: the grade is always worked out from them.
export const seenSchema = z.strictObject({
  date: z.string(),
  tools: z.array(z.string()),
  panels: z.array(z.string()),
  period: z.string().nullable(),
  /** Every screen the answer should have was drawn (or, when none is expected, one was). */
  drew: z.boolean(),
  note: z.string(),
});
export type Seen = z.infer<typeof seenSchema>;

// client -> case id -> tries, oldest first.
export const resultsSchema = z.partialRecord(z.enum(["claude", "chatgpt"]), z.record(z.string(), z.array(seenSchema)));
export type Results = z.infer<typeof resultsSchema>;

export type Grade = { verdict: "pass" | "close" | "fail"; why: string };

// pass   the right tools, panels, period and widget
// close  the user got their answer, but from a second-best tool, or with
//        tools or panels nobody asked for
// fail   a wrong or missing tool, panel or period, or no widget
export function grade(c: DashboardCase, seen: Seen): Grade {
  const missing = c.tools.filter((name) => !seen.tools.includes(name));
  if (missing.length > 0) {
    const second = seen.tools.find((name) => c.also_ok.includes(name));
    if (second) return { verdict: "close", why: `used ${second}, not ${missing.join(", ")}` };
    return { verdict: "fail", why: `did not call ${missing.join(", ")}${seen.tools.length > 0 ? `; called ${seen.tools.join(", ")}` : ""}` };
  }
  const lacking = c.must.filter((panel) => !seen.panels.includes(panel));
  if (lacking.length > 0) return { verdict: "fail", why: `missing panels: ${lacking.join(", ")}` };
  if (c.periods.length > 0 && !c.periods.includes(seen.period ?? "")) {
    return { verdict: "fail", why: `period ${seen.period ?? "unknown"}, expected ${c.periods.join(" or ")}` };
  }
  if (c.widgets.length > 0 && !seen.drew) return { verdict: "fail", why: "right call, but a widget was not drawn" };

  const extra = [
    ...seen.tools.filter((name) => !c.tools.includes(name)).map((name) => `also called ${name}`),
    ...seen.panels.filter((panel) => !c.must.includes(panel) && !c.may.includes(panel)).map((panel) => `extra panel ${panel}`),
    ...(c.widgets.length === 0 && seen.drew ? ["drew a screen nobody asked for"] : []),
  ];
  return extra.length > 0 ? { verdict: "close", why: extra.join("; ") } : { verdict: "pass", why: "" };
}

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const page = (uri: string) => uri.replace(/^.*\/|\.html$/g, "");

export function resultsPage(cases: DashboardCase[], results: Results): string {
  const clients = Object.keys(CLIENTS) as ClientName[];
  const tries = (client: ClientName, c: DashboardCase) => results[client]?.[String(c.id)] ?? [];
  const verdict = (c: DashboardCase, seen: Seen | undefined) => (seen ? grade(c, seen).verdict : "");

  const total = (client: ClientName, pick: (all: Seen[]) => Seen | undefined) => {
    const verdicts = cases.map((c) => verdict(c, pick(tries(client, c)))).filter((v) => v !== "");
    const count = (v: string) => verdicts.filter((x) => x === v).length;
    return verdicts.length === 0 ? "not run" : `${count("pass")} pass, ${count("close")} close, ${count("fail")} fail (${verdicts.length} of ${cases.length} run)`;
  };
  const misses = clients.flatMap((client) =>
    cases.flatMap((c) =>
      tries(client, c).flatMap((seen, i) => {
        const g = grade(c, seen);
        return g.verdict === "pass" ? [] : [`| ${c.id} | ${CLIENTS[client]} | ${i + 1} | ${seen.date} | ${g.verdict} | ${cell(g.why)} | ${cell(seen.note)} |`];
      }),
    ),
  );

  return [
    "# Dashboard eval: results",
    "",
    "Written by `npm run evals:dashboard` from [dashboard-results.json](dashboard-results.json). Don't edit this page: record a try, and it is written again. The requests and what each should show are in [dashboard.json](dashboard.json).",
    "",
    "Each request is typed in a new chat. **pass**: the right tools, panels, period and widget. **close**: the answer is there, but from a second-best tool, or with extra tools or panels. **fail**: a wrong or missing tool, panel or period, or no widget.",
    "",
    "| Client | First try | Latest try |",
    "| --- | --- | --- |",
    ...clients.map((client) => `| ${CLIENTS[client]} | ${total(client, (all) => all[0])} | ${total(client, (all) => all.at(-1))} |`),
    "",
    "## Every request",
    "",
    `| # | Who | Request | Tools | Panels needed | Widget | ${clients.map((client) => `${CLIENTS[client]}: first | ${CLIENTS[client]}: latest`).join(" | ")} |`,
    `| --- | --- | --- | --- | --- | --- | ${clients.map(() => "--- | ---").join(" | ")} |`,
    ...cases.map((c) => {
      const outcome = clients.map((client) => `${verdict(c, tries(client, c)[0])} | ${verdict(c, tries(client, c).at(-1))}`).join(" | ");
      return `| ${c.id} | ${c.persona} | ${cell(c.prompt)} | ${c.tools.join(", ")} | ${c.must.join(", ") || "-"} | ${c.widgets.map(page).join(", ") || "none"} | ${outcome} |`;
    }),
    "",
    "## Every try that wasn't a pass",
    "",
    "| # | Client | Try | Date | Result | Why | Note |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...misses,
    "",
  ].join("\n");
}
