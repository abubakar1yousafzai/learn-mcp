// npm run embed -- <org id> <company-a|company-b>          dev branches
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
// Both files are git-ignored. The token is sent only in the Authorization
// header to api.cloudflare.com and is never printed.
//
// Like db:seed, it writes to the company's own database: it reads the
// company's tenants row first, so an enterprise company's passages go to its
// dedicated database. Seed the company first (npm run db:seed), so it has
// products to describe. Safe to run again: every run replaces what it loaded.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { isDatabaseBinding, SHARED_DATABASE } from "../db/databases.ts";
import { TEST_MODEL, testEmbedAll } from "../src/ai/test-embedder.ts";
import {
  checkVectors,
  EMBED_BATCH_SIZE,
  EmbeddingError,
  toPgVector,
  vectorsFromBgeM3,
  WORKERS_AI_MODEL,
} from "../src/ai/vectors.ts";
import { splitRules, type Passage } from "../src/policies/split.ts";
import { describe, isProd, type OwnerTarget, ownerUrlFor } from "./owner-url.ts";

const SETS = ["company-a", "company-b"] as const;
type PolicySet = (typeof SETS)[number];

const manifestSchema = z.object({
  documents: z
    .array(
      z.object({
        document_id: z.string().regex(/^[a-z0-9-]{1,40}$/),
        file: z.string().regex(/^[a-z0-9-]+\.md$/),
        counts: z.boolean(),
        reason: z.string().optional(),
      }),
    )
    .min(1),
});

type LoadedDocument = { documentId: string; title: string; file: string; passages: Passage[] };

// ---------------------------------------------------------------- arguments

const args = process.argv.slice(2);
const [orgId = "", set = ""] = args.filter((arg) => !arg.startsWith("--"));
if (orgId === "" || !SETS.includes(set as PolicySet)) {
  console.error(`Usage: npm run embed -- <org id> <${SETS.join("|")}> [--prod] [--test]`);
  process.exit(1);
}
const prod = isProd(args);
const useTestEmbedder = args.includes("--test");
const model = useTestEmbedder ? TEST_MODEL : WORKERS_AI_MODEL;

// ---------------------------------------------------------------- policies

async function readPolicies(policySet: string) {
  const folder = join(import.meta.dirname, "..", "policies", policySet);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(join(folder, "documents.json"), "utf8")));
  const loaded: LoadedDocument[] = [];
  const skipped: { documentId: string; reason: string }[] = [];
  for (const entry of manifest.documents) {
    if (!entry.counts) {
      skipped.push({ documentId: entry.document_id, reason: entry.reason ?? "marked as not counting" });
      continue;
    }
    const { title, passages } = splitRules(await readFile(join(folder, entry.file), "utf8"));
    if (title === null) throw new Error(`${entry.file} has no "# Title" line.`);
    if (passages.length === 0) throw new Error(`${entry.file} has no numbered rules.`);
    loaded.push({ documentId: entry.document_id, title, file: entry.file, passages });
  }
  return { loaded, skipped };
}

// ---------------------------------------------------------------- embeddings

// Workers AI over its REST API: the same model the Worker reaches through its
// AI binding, so passages embedded here and questions embedded there are
// comparable.
async function embedWithWorkersAi(texts: string[]): Promise<number[][]> {
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID ?? "";
  const token = process.env.WORKERS_AI_API_TOKEN ?? "";
  if (!/^[0-9a-f]{32}$/.test(accountId) || token === "") {
    console.error(
      "WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN must be set in .env.ai (see .env.example), or pass --test for the test embedder.",
    );
    process.exit(1);
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_AI_MODEL}`;
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch, truncate_inputs: false }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: unknown;
      errors?: { message?: string }[];
    } | null;
    if (!response.ok || body?.success !== true) {
      const reasons = body?.errors?.map((error) => error.message).join("; ") || "no details";
      throw new EmbeddingError(`Workers AI answered ${response.status}: ${reasons}`);
    }
    vectors.push(...checkVectors(vectorsFromBgeM3(body.result), batch.length, WORKERS_AI_MODEL));
  }
  return vectors;
}

async function embedAll(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (useTestEmbedder) return checkVectors(testEmbedAll(texts), texts.length, TEST_MODEL);
  return embedWithWorkersAi(texts);
}

// ---------------------------------------------------------------- database

async function withClient<T>(target: OwnerTarget, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: target.connectionString });
  client.on("error", (error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// The company's own database, from its tenants row (as db:seed does).
async function companyTarget(): Promise<OwnerTarget> {
  const shared = ownerUrlFor(SHARED_DATABASE, prod);
  const binding = await withClient(shared, async (client) => {
    const { rows } = await client.query<{ database_binding: string | null }>(
      "select database_binding from tenants where org_id = $1",
      [orgId],
    );
    return rows[0]?.database_binding ?? SHARED_DATABASE;
  });
  if (!isDatabaseBinding(binding)) throw new Error(`The tenants row names ${binding}, which db/databases.ts doesn't list.`);
  return binding === SHARED_DATABASE ? shared : ownerUrlFor(binding, prod);
}

// The owner may bypass row-level security on Neon, so every statement also
// names the company, and the company is set for the transaction as well, so
// the policies' WITH CHECK still guards each insert if it doesn't.
async function load(
  client: Client,
  documents: LoadedDocument[],
  passageVectors: number[][],
  skipped: string[],
  products: { product_id: number }[],
  productVectors: number[][],
) {
  await client.query("begin");
  try {
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    let next = 0;
    for (const document of documents) {
      // Replacing a document deletes its old passages too (on delete cascade).
      await client.query("delete from policy_documents where org_id = $1 and document_id = $2", [orgId, document.documentId]);
      await client.query(
        `insert into policy_documents (org_id, document_id, title, file, updated_by)
         values ($1, $2, $3, $4, 'embed-script')`,
        [orgId, document.documentId, document.title, document.file],
      );
      const vectors = passageVectors.slice(next, next + document.passages.length);
      next += document.passages.length;
      await client.query(
        `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         select $1, $2, rule.line, rule.content, rule.embedding::vector, $3
           from unnest($4::int[], $5::text[], $6::text[]) as rule (line, content, embedding)`,
        [
          orgId,
          document.documentId,
          model,
          document.passages.map((passage) => passage.line),
          document.passages.map((passage) => passage.content),
          vectors.map(toPgVector),
        ],
      );
    }
    if (skipped.length > 0) {
      await client.query("delete from policy_documents where org_id = $1 and document_id = any($2::text[])", [orgId, skipped]);
    }
    await client.query(
      `update products p
          set description_embedding = d.embedding::vector, description_model = $2
         from unnest($3::int[], $4::text[]) as d (product_id, embedding)
        where p.org_id = $1 and p.product_id = d.product_id`,
      [orgId, model, products.map((product) => product.product_id), productVectors.map(toPgVector)],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------- main

try {
  const { loaded, skipped } = await readPolicies(set);
  const target = await companyTarget();
  console.log(`Embedding policies "${set}" for company ${orgId} with ${model}, in ${describe(target)}`);

  await withClient(target, async (client) => {
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      "select product_id, description from products where org_id = $1 and description is not null order by product_id",
      [orgId],
    );
    if (products.length === 0) console.warn("  This company has no products with a description yet: run npm run db:seed first.");

    const passages = loaded.flatMap((document) => document.passages.map((passage) => passage.content));
    const passageVectors = await embedAll(passages);
    const productVectors = await embedAll(products.map((product) => product.description));

    await load(client, loaded, passageVectors, skipped.map((entry) => entry.documentId), products, productVectors);

    for (const document of loaded) {
      console.log(`  loaded       ${document.file.padEnd(18)} ${document.passages.length} passage(s), lines ${document.passages.map((p) => p.line).join(", ")}`);
    }
    for (const entry of skipped) console.log(`  not loaded   ${entry.documentId} (${entry.reason})`);
    console.log(`  products     ${products.length} description(s) embedded`);
    console.log(`  every vector checked: ${passageVectors.length + productVectors.length} x 1,024 numbers`);
  });
  console.log("Done.");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
