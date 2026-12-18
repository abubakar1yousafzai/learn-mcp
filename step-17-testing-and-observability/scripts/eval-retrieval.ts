// npm run eval:retrieval                      the real model (bge-m3), on the dev branches
// npm run eval:retrieval -- --test            the test embedder, no network
// npm run eval:retrieval -- --threshold 0.55  try another threshold (for tuning)
//
// Measures retrieval with the fixed question set in evals/retrieval.json
// (book lesson 19.16):
//   1. Sets up two eval companies on the DEV branches, never production:
//        eval_company_a  shared tier,     policies/company-a
//        eval_company_b  enterprise tier, policies/company-b, in its own database
//      seeded with the sample catalogue and loaded exactly as `npm run embed`
//      loads a real company (scripts/policy-loader.ts). Safe to run again.
//   2. Asks each question as its company, with the same search and threshold
//      the search_sales_policy tool uses (src/policies/search.ts).
//   3. Reports found-in-the-top-three and correct abstentions, the
//      similarities that matter for choosing a threshold, and fails (exit 1)
//      if either number is below this model's baseline in
//      evals/retrieval-baseline.json.
//
// CI runs the same question set with the test embedder through the real tool
// (test/retrieval-eval.test.ts); this script is for the real model.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SHARED_DATABASE } from "../db/databases.ts";
import { seedCompany } from "../db/seed.ts";
import { type Answer, baselineSchema, questionSetSchema, regressions, score } from "../evals/score.ts";
import { aboveThreshold, type PassageHit, searchPolicies, thresholdFor } from "../src/policies/search.ts";
import { companyTarget, embedder, loadCompany, type PolicySet, readPolicies, SETS, withClient } from "./policy-loader.ts";
import { ownerUrlFor } from "./owner-url.ts";

const EVAL_COMPANIES: Record<PolicySet, { orgId: string; enterprise: boolean }> = {
  "company-a": { orgId: "eval_company_a", enterprise: false },
  "company-b": { orgId: "eval_company_b", enterprise: true },
};

const args = process.argv.slice(2);
if (args.includes("--prod")) {
  console.error("eval:retrieval runs on the dev branches only.");
  process.exit(1);
}
const using = embedder(args.includes("--test"));
const thresholdArg = args.indexOf("--threshold");
const threshold = thresholdArg === -1 ? thresholdFor(using.model) : Number(args[thresholdArg + 1]);
if (!(threshold > 0 && threshold < 1)) {
  console.error("--threshold must be a number between 0 and 1.");
  process.exit(1);
}

const evalsDir = join(import.meta.dirname, "..", "evals");
const set = questionSetSchema.parse(JSON.parse(await readFile(join(evalsDir, "retrieval.json"), "utf8")));
const baselines = baselineSchema.parse(JSON.parse(await readFile(join(evalsDir, "retrieval-baseline.json"), "utf8")));

try {
  // 1. The eval companies.
  await withClient(ownerUrlFor(SHARED_DATABASE, false), async (client) => {
    for (const company of Object.values(EVAL_COMPANIES)) {
      if (!company.enterprise) continue;
      await client.query(
        `insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')
         on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding, updated_at = now()`,
        [company.orgId],
      );
    }
  });
  for (const policySet of SETS) {
    const { orgId } = EVAL_COMPANIES[policySet];
    const target = await companyTarget(orgId, false);
    const policies = await readPolicies(policySet);
    await withClient(target, async (client) => {
      await seedCompany(client, orgId);
      await loadCompany(client, orgId, policies, using);
    });
    console.log(`Loaded ${policySet} as ${orgId} in ${target.label}`);
  }

  // 2. Every question, as its company. Raw hits (before the threshold) are
  //    kept to show how close each one came.
  const questionVectors = await using.embed(set.questions.map((question) => question.question));
  const raw = new Map<string, PassageHit[]>();
  for (const policySet of SETS) {
    const { orgId } = EVAL_COMPANIES[policySet];
    await withClient(await companyTarget(orgId, false), async (client) => {
      for (const [index, question] of set.questions.entries()) {
        if (question.company !== policySet) continue;
        await client.query("begin");
        try {
          await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
          const found = await searchPolicies(client, orgId, questionVectors[index]!, using.model);
          if (found.status !== "found") throw new Error(`${orgId}: search returned ${found.status}`);
          raw.set(question.id, found.hits);
        } finally {
          await client.query("rollback");
        }
      }
    });
  }
  const answers = new Map<string, Answer>(
    [...raw].map(([id, hits]) => {
      const passages = aboveThreshold(hits, threshold);
      return [id, { abstained: passages.length === 0, passages }];
    }),
  );
  const result = score(set.questions, answers);

  // 3. The report.
  const cite = (hit: PassageHit) => `${hit.document_id}:${hit.line} ${hit.similarity.toFixed(3)}`;
  console.log(`\nModel ${using.model}, threshold ${threshold}\n`);
  for (const row of result.results) {
    const expected = row.expect === "abstain" ? "abstain" : `${row.expect.document}:${row.expect.line}`;
    const top = (raw.get(row.id) ?? []).map(cite).join(" | ");
    console.log(`${row.pass ? "PASS" : "FAIL"}  ${row.id}  expect ${expected.padEnd(15)} top 3: ${top}`);
    console.log(`            ${row.question}`);
  }
  console.log(`\nFound in the top three: ${result.found}/${result.answerable}`);
  console.log(`Abstained when it should: ${result.abstained}/${result.offTopic}`);

  // For choosing a threshold: the off-topic questions' best similarity must
  // be below it, and every expected passage's similarity at or above it.
  const expectedSimilarity = result.results
    .filter((row) => row.expect !== "abstain")
    .map((row) => {
      const expect = row.expect as { document: string; line: number };
      return raw.get(row.id)?.find((hit) => hit.document_id === expect.document && hit.line === expect.line)?.similarity ?? null;
    });
  const offTopicBest = result.results
    .filter((row) => row.expect === "abstain")
    .map((row) => raw.get(row.id)?.[0]?.similarity ?? 0);
  const lowestExpected = expectedSimilarity.every((s) => s !== null) ? Math.min(...(expectedSimilarity as number[])) : null;
  const highestOffTopic = Math.max(...offTopicBest);
  console.log(`Highest off-topic similarity: ${highestOffTopic.toFixed(3)}`);
  console.log(
    lowestExpected === null
      ? "Some expected passages are not in the top three at any threshold (a retrieval miss, not a threshold problem)."
      : `Lowest expected-passage similarity: ${lowestExpected.toFixed(3)}` +
          (highestOffTopic < lowestExpected
            ? ` -> any threshold above ${highestOffTopic.toFixed(3)} and at most ${lowestExpected.toFixed(3)} scores full marks.`
            : " -> no threshold separates them; the question set needs better retrieval, not a different threshold."),
  );

  const baseline = baselines[using.model];
  if (!baseline) {
    console.log(`\nNo baseline for ${using.model} in evals/retrieval-baseline.json yet.`);
  } else if (thresholdArg === -1) {
    const problems = regressions(result, baseline);
    console.log(`\nBaseline for ${using.model}: found ${baseline.found}, abstained ${baseline.abstained}`);
    if (problems.length > 0) {
      for (const problem of problems) console.error(`FAILED: ${problem}`);
      process.exitCode = 1;
    } else {
      console.log("OK: no drop against the baseline.");
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
