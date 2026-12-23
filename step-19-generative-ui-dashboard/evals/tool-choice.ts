import { z } from "zod";

// The shape of evals/tool-choice.json, shared by test/eval-set.test.ts
// (checks the set against tools/list, free, in CI) and evals/run-evals.ts
// (asks a model, needs an Anthropic API key). One schema, so both read the
// cases the same way.

export const evalCaseSchema = z.strictObject({
  id: z.number().int().positive(),
  persona: z.enum(["manager", "staff"]),
  prompt: z.string().min(1),
  // The tool the model should call.
  tool: z.string().regex(/^[a-z_]+$/),
  // Only the arguments the request fixes; any others are the model's choice.
  args: z.record(z.string(), z.unknown()),
  // Acceptable second-best tools: a pass, but counted, so overlaps show up.
  also_ok: z.array(z.string()).optional(),
  // The ui:// page the expected tool shows, or null for text only.
  widget: z.string().startsWith("ui://").nullable(),
  // Run on the deployed server through the MCP connector (read-only tools only).
  connector: z.boolean(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

export const evalSetSchema = z.strictObject({
  about: z.string(),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cases: z.array(evalCaseSchema).min(1),
});
export type EvalSet = z.infer<typeof evalSetSchema>;

export type Verdict = "pass" | "also_ok" | "wrong_tool" | "wrong_args" | "no_tool";

// One model answer against one case: the tool it chose and its arguments.
// Arguments compare by value; a case's free arguments are not checked.
export function judge(c: EvalCase, chosen: { name: string; input: Record<string, unknown> } | null): { verdict: Verdict; detail: string } {
  if (!chosen) return { verdict: "no_tool", detail: "answered in text, called no tool" };
  if (chosen.name !== c.tool) {
    return c.also_ok?.includes(chosen.name)
      ? { verdict: "also_ok", detail: `chose ${chosen.name}` }
      : { verdict: "wrong_tool", detail: `chose ${chosen.name}` };
  }
  const wrong = Object.entries(c.args).filter(([key, value]) => JSON.stringify(chosen.input[key]) !== JSON.stringify(value));
  if (wrong.length > 0) {
    return { verdict: "wrong_args", detail: wrong.map(([key, value]) => `${key}: wanted ${JSON.stringify(value)}, got ${JSON.stringify(chosen.input[key])}`).join("; ") };
  }
  return { verdict: "pass", detail: "" };
}

// ---- The release gate (step 18) ---------------------------------------------
// evals/tool-choice-baseline.json holds, per model, how many cases must pass
// in each part (pass or also_ok both count, as the eval set says). In step 18 CI ran
// `npm run evals -- --gate` against the deployed server,
// and a part below its baseline blocked the release. Step 19 has no staging, so
// run it by hand before a release.
export const toolChoiceBaselineSchema = z.record(
  z.string(),
  z.strictObject({
    choice: z.number().int().min(0),
    connector: z.number().int().min(0),
  }),
);
export type ToolChoiceBaseline = z.infer<typeof toolChoiceBaselineSchema>[string];

export type PartScore = { passed: number; total: number };

// Cases that count as passed: the right tool, or an accepted second-best one.
export function partScore(verdicts: Verdict[]): PartScore {
  return { passed: verdicts.filter((v) => v === "pass" || v === "also_ok").length, total: verdicts.length };
}

// The parts that dropped below the baseline, in words; empty means release.
// A part that did not run (total 0) is not judged.
export function toolChoiceRegressions(result: { choice: PartScore; connector: PartScore }, baseline: ToolChoiceBaseline): string[] {
  const out: string[] = [];
  for (const part of ["choice", "connector"] as const) {
    const { passed, total } = result[part];
    if (total > 0 && passed < baseline[part]) out.push(`${part}: ${passed} of ${total} passed, the baseline is ${baseline[part]}`);
  }
  return out;
}
