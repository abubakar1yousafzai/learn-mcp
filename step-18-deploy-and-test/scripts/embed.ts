// npm run embed -- <org id> <company-a|company-b>          dev branches
// npm run embed -- <org id> <company-a|company-b> --staging   staging
// npm run embed -- <org id> <company-a|company-b> --prod   production
// npm run embed -- <org id> <company-a|company-b> --test   test embedder, no network
//
// Loads one company's sales policies and embeds its product descriptions:
//   1. Reads policies/<set>/documents.json, which lists the files and whether
//      each one counts (a person decided that, not the model).
//   2. Splits each file that counts into one passage per numbered rule,
//      keeping each rule's line number (src/policies/split.ts).
//   3. Embeds every passage and every product description with bge-m3, by
//      calling Workers AI over HTTPS, and checks each vector has 1,024 numbers.
//   4. In ONE transaction, in the company's own database: replaces each
//      document and its passages, deletes documents that don't count, and
//      stores the product embeddings. All of it or none of it.
// Steps 1 to 4 live in scripts/policy-loader.ts, shared with eval:retrieval.
//
// The sample sets (policies/):
//   company-a  discounts up to 15% without approval, returns within 30 days,
//              net 30 terms. discounts-2025.md is an old 25% policy that
//              doesn't count: it is never loaded, and removed if it was.
//   company-b  discounts up to 10%, returns within 14 days with a 10%
//              restocking fee, net 15 terms.
//
// Secrets: this script runs on your machine, not in the Worker.
//   .env.migrate  the owner connection strings (as for db:seed)
//   .env.ai       WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN (a token
//                 with Workers AI Read and Edit). Not named CLOUDFLARE_API_TOKEN
//                 on purpose: Wrangler picks up a CLOUDFLARE_API_TOKEN it
//                 finds and would deploy with it too.
// Both files are git-ignored.
//
// Like db:seed, it writes to the company's own database: it reads the
// company's tenants row first, so an enterprise company's passages go to its
// dedicated database. Seed the company first (npm run db:seed), so it has
// products to describe. Safe to run again: every run replaces what it loaded.
import { companyTarget, embedder, isPolicySet, loadCompany, readPolicies, SETS, withClient } from "./policy-loader.ts";
import { describe, targetOf } from "./owner-url.ts";

const args = process.argv.slice(2);
const [orgId = "", set = ""] = args.filter((arg) => !arg.startsWith("--"));
if (orgId === "" || !isPolicySet(set)) {
  console.error(`Usage: npm run embed -- <org id> <${SETS.join("|")}> [--staging | --prod] [--test]`);
  process.exit(1);
}
const env = targetOf(args);
const using = embedder(args.includes("--test"));

try {
  const policies = await readPolicies(set);
  const target = await companyTarget(orgId, env);
  console.log(`Embedding policies "${set}" for company ${orgId} with ${using.model}, in ${describe(target)}`);
  const report = await withClient(target, (client) => loadCompany(client, orgId, policies, using));
  for (const document of policies.loaded) {
    console.log(`  loaded       ${document.file.padEnd(18)} ${document.passages.length} passage(s), lines ${document.passages.map((p) => p.line).join(", ")}`);
  }
  for (const entry of policies.skipped) console.log(`  not loaded   ${entry.documentId} (${entry.reason})`);
  if (report.products === 0) console.warn("  This company has no products with a description yet: run npm run db:seed first.");
  console.log(`  products     ${report.products} description(s) embedded`);
  console.log(`  every vector checked: ${report.passages + report.products} x 1,024 numbers`);
  console.log("Done.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
