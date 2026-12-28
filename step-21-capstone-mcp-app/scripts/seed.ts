// npm run db:seed -- <org id> <company-a|company-b>          dev branch (step-21-dev)
// npm run db:seed -- <org id> <company-a|company-b> --staging   staging (step-21-staging)
// npm run db:seed -- <org id> <company-a|company-b> --prod   production (step-21)
// npm run db:seed -- <org id> <company-a|company-b> --test   test embedder, no network
//
// Gives one company a sample set (db/sample-data.ts): suppliers, products,
// opening stock, purchase orders in each status and return rules, with the
// catalog and the rules embedded (bge-m3 through Workers AI, or the test
// embedder with --test). For a demo or a client walkthrough: sign up, create
// your company, copy its id (list_my_companies shows the company; the id is
// in Better Auth's organization table), then run this.
//
// Secrets: this runs on your machine, not in the Worker.
//   .env.migrate  the owner connection strings (as for db:migrate)
//   .env.ai       the Workers AI account id and token (not needed with --test)
// Both git-ignored. Output names the branch's host, never the password.
//
// Safe to run again: a company that already has suppliers is left alone.
import { Client } from "pg";
import { isSampleSet, SAMPLE_SETS } from "../db/sample-data.ts";
import { seedCompany } from "../db/seed.ts";
import { describe, ownerUrl } from "./owner-url.ts";
import { embedder } from "./workers-ai.ts";

const args = process.argv.slice(2);
const [orgId = "", set = ""] = args.filter((arg) => !arg.startsWith("--"));
if (orgId === "" || !isSampleSet(set)) {
  console.error(`Usage: npm run db:seed -- <org id> <${SAMPLE_SETS.join("|")}> [--staging|--prod] [--test]`);
  process.exit(1);
}

const target = ownerUrl(args);
const using = embedder(args.includes("--test"));
console.log(`Seeding ${orgId} with ${set} on ${describe(target)}, embeddings from ${using.model}`);

const client = new Client({ connectionString: target.connectionString });
client.on("error", (error) => console.error(`Connection error: ${error.message}`));
await client.connect();
try {
  const report = await seedCompany(client, orgId, set, using);
  console.log(
    report.seeded
      ? `Done: ${report.suppliers} suppliers, ${report.products} products, ${report.orders} purchase orders, ${report.rules} return rules.`
      : "This company already has suppliers, so nothing was added.",
  );
} finally {
  await client.end();
}
