// Scores the retrieval question set (book lesson 19.16). Pure TypeScript,
// shared by `npm run eval:retrieval` (Node, real model) and
// test/retrieval-eval.test.ts (Workers runtime, test embedder), so both
// count the same way.
//
// Two numbers:
//   found     answerable questions whose expected passage is among the top
//             three the tool returns (after the threshold), out of 10
//   abstained off-topic questions where the tool abstained, out of 2
// A question can't pass by luck the other way round: an answerable question
// that abstains is not found, and an off-topic one that returns anything has
// not abstained.
import { z } from "zod";

export const questionSetSchema = z.object({
  about: z.string(),
  questions: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9]+$/),
        company: z.enum(["company-a", "company-b"]),
        question: z.string().min(3).max(500),
        expect: z.union([z.literal("abstain"), z.object({ document: z.string(), line: z.number().int().positive() })]),
      }),
    )
    .min(1),
});
export type QuestionSet = z.infer<typeof questionSetSchema>;
export type Question = QuestionSet["questions"][number];

// What the search returned for one question: the passages it would offer
// (already past the threshold, at most three), closest first.
export type Answer = { abstained: boolean; passages: { document_id: string; line: number; similarity: number }[] };

export type Scored = Question & { answer: Answer; pass: boolean; rank: number | null };

export type Score = {
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
  results: Scored[];
};

export function score(questions: Question[], answers: Map<string, Answer>): Score {
  const results = questions.map((question): Scored => {
    const answer = answers.get(question.id);
    if (!answer) throw new Error(`No answer for question ${question.id}.`);
    if (question.expect === "abstain") return { ...question, answer, pass: answer.abstained, rank: null };
    const expected = question.expect;
    const index = answer.passages
      .slice(0, 3)
      .findIndex((passage) => passage.document_id === expected.document && passage.line === expected.line);
    return { ...question, answer, pass: index >= 0, rank: index >= 0 ? index + 1 : null };
  });
  const answerable = results.filter((result) => result.expect !== "abstain");
  const offTopic = results.filter((result) => result.expect === "abstain");
  return {
    found: answerable.filter((result) => result.pass).length,
    answerable: answerable.length,
    abstained: offTopic.filter((result) => result.pass).length,
    offTopic: offTopic.length,
    results,
  };
}

// The baseline a run must not fall below, per model (evals/retrieval-baseline.json).
export const baselineSchema = z.record(z.string(), z.object({ found: z.number().int(), abstained: z.number().int() }));

export function regressions(result: Score, baseline: { found: number; abstained: number }): string[] {
  const problems: string[] = [];
  if (result.found < baseline.found) {
    problems.push(`found in the top three dropped: ${result.found}/${result.answerable}, baseline ${baseline.found}`);
  }
  if (result.abstained < baseline.abstained) {
    problems.push(`correct abstentions dropped: ${result.abstained}/${result.offTopic}, baseline ${baseline.abstained}`);
  }
  return problems;
}
