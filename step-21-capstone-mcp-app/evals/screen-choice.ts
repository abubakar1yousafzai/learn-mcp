import { z } from "zod";

// The shape of evals/screen-choice.json: 25 realistic requests from a
// stockroom worker (staff) and a manager, each with the tool the model should
// call, the arguments the request fixes, and the screen that tool shows.
//
// test/eval-set.test.ts checks the set against the server's real tools/list,
// for free, in CI: a renamed tool, a changed input or a moved screen breaks
// it there. The eval itself is a manual pass in claude.ai, Claude Desktop and
// ChatGPT against staging, recorded in NOTES.md ("Evaluation results").

export const evalCaseSchema = z.strictObject({
  id: z.number().int().positive(),
  persona: z.enum(["staff", "manager"]),
  prompt: z.string().min(1),
  // The tool the model should call first.
  tool: z.string().regex(/^[a-z_]+$/),
  // Only the arguments the request fixes; any others are the model's choice.
  args: z.record(z.string(), z.unknown()),
  // Acceptable second-best tools: a pass, but counted, so overlaps show up.
  also_ok: z.array(z.string()).optional(),
  // The ui:// page the expected tool shows, or null for a text answer.
  screen: z.string().startsWith("ui://").nullable(),
  // What a good answer does beyond the tool call (for the person scoring).
  expect: z.string().min(1),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

export const evalSetSchema = z.strictObject({
  about: z.string(),
  data: z.string(),
  cases: z.array(evalCaseSchema).length(25),
});
