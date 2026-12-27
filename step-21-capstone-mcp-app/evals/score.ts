import { z } from "zod";

// Scores the retrieval question set (evals/retrieval.json). Pure, so the CI
// test (test embedder, through the Worker's tools) and any later run with the
// real model score the same way.
//
//   found       answerable questions whose expected rule or SKU came back in
//               the top three
//   abstained   off-topic questions the tool abstained on (said nothing
//               matched instead of offering the nearest rule or product)
// A drop in either, against evals/retrieval-baseline.json for the model,
// fails the build.

const expectSchema = z.union([
  z.literal("abstain"),
  z.object({ document: z.string(), first_line: z.number().int().positive() }),
  z.object({ sku: z.string() }),
]);

export const questionSchema = z.object({
  id: z.string(),
  company: z.enum(["company-a", "company-b"]),
  kind: z.enum(["rules", "products"]),
  question: z.string().min(1),
  expect: expectSchema,
});
export type Question = z.infer<typeof questionSchema>;

export const questionSetSchema = z.object({ about: z.string(), questions: z.array(questionSchema).min(1) });

export const baselineSchema = z.record(z.string(), z.object({ found: z.number().int(), abstained: z.number().int() }));

// What a tool answered: rules cite document and first line, products a SKU.
export type Answer = { abstained: boolean; hits: string[] };

export const hitOfRule = (p: { document_id: string; first_line: number }): string => `${p.document_id}:${p.first_line}`;

const wanted = (q: Question): string | null =>
  q.expect === "abstain" ? null : "sku" in q.expect ? q.expect.sku : `${q.expect.document}:${q.expect.first_line}`;

export type Score = {
  answerable: number;
  found: number;
  offTopic: number;
  abstained: number;
  results: { id: string; pass: boolean; wanted: string; got: string[] }[];
};

export function score(questions: Question[], answers: Map<string, Answer>): Score {
  const results = questions.map((q) => {
    const answer = answers.get(q.id) ?? { abstained: false, hits: [] };
    const want = wanted(q);
    const pass = want === null ? answer.abstained : !answer.abstained && answer.hits.slice(0, 3).includes(want);
    return { id: q.id, pass, wanted: want ?? "abstain", got: answer.abstained ? ["(abstained)"] : answer.hits };
  });
  const answerable = questions.filter((q) => q.expect !== "abstain");
  const offTopic = questions.filter((q) => q.expect === "abstain");
  const passed = (list: Question[]) => list.filter((q) => results.find((r) => r.id === q.id)!.pass).length;
  return { answerable: answerable.length, found: passed(answerable), offTopic: offTopic.length, abstained: passed(offTopic), results };
}

export function regressions(result: Score, baseline: { found: number; abstained: number }): string[] {
  return [
    ...(result.found < baseline.found ? [`found ${result.found}, below the baseline of ${baseline.found}`] : []),
    ...(result.abstained < baseline.abstained ? [`abstained ${result.abstained}, below the baseline of ${baseline.abstained}`] : []),
  ];
}
