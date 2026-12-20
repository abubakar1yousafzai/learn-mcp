// Loading a company's policies and product embeddings, as the owner, from
// your machine. Shared by `npm run embed` (scripts/embed.ts) and
// `npm run eval:retrieval` (scripts/eval-retrieval.ts), so the question set
// measures exactly what embed loads.
//
// Secrets: the owner connection strings come from .env.migrate and the
// Workers AI token from .env.ai (both git-ignored). The token is sent only in
// the Authorization header to api.cloudflare.com and is never printed.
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
import { type OwnerTarget, ownerUrlFor, type Target } from "./owner-url.ts";

export const SETS = ["company-a", "company-b"] as const;
export type PolicySet = (typeof SETS)[number];
export const isPolicySet = (value: string): value is PolicySet => (SETS as readonly string[]).includes(value);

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

export type LoadedDocument = { documentId: string; title: string; file: string; passages: Passage[] };
export type Policies = { loaded: LoadedDocument[]; skipped: { documentId: string; reason: string }[] };

// ---------------------------------------------------------------- policies

export async function readPolicies(set: PolicySet): Promise<Policies> {
  const folder = join(import.meta.dirname, "..", "policies", set);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(join(folder, "documents.json"), "utf8")));
  const loaded: LoadedDocument[] = [];
  const skipped: Policies["skipped"] = [];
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

export type Embedder = { model: string; embed: (texts: string[]) => Promise<number[][]> };

// Workers AI over its REST API: the same model the Worker reaches through
// its AI binding, so passages embedded here and questions embedded there are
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

export function embedder(useTestEmbedder: boolean): Embedder {
  if (useTestEmbedder) {
    return { model: TEST_MODEL, embed: async (texts) => checkVectors(testEmbedAll(texts), texts.length, TEST_MODEL) };
  }
  return { model: WORKERS_AI_MODEL, embed: async (texts) => (texts.length === 0 ? [] : embedWithWorkersAi(texts)) };
}

// ---------------------------------------------------------------- database

export async function withClient<T>(target: OwnerTarget, work: (client: Client) => Promise<T>): Promise<T> {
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
export async function companyTarget(orgId: string, target: Target): Promise<OwnerTarget> {
  const shared = ownerUrlFor(SHARED_DATABASE, target);
  const binding = await withClient(shared, async (client) => {
    const { rows } = await client.query<{ database_binding: string | null }>(
      "select database_binding from tenants where org_id = $1",
      [orgId],
    );
    return rows[0]?.database_binding ?? SHARED_DATABASE;
  });
  if (!isDatabaseBinding(binding)) throw new Error(`The tenants row names ${binding}, which db/databases.ts doesn't list.`);
  return binding === SHARED_DATABASE ? shared : ownerUrlFor(binding, target);
}

export type LoadReport = { passages: number; products: number };

// Embeds a company's policies and product descriptions, then stores them in
// ONE transaction: each document replaced, documents that don't count
// deleted, product embeddings written. All of it or none of it.
//
// The owner may bypass row-level security on Neon, so every statement also
// names the company, and the company is set for the transaction as well, so
// the policies' WITH CHECK still guards each insert if it doesn't.
export async function loadCompany(client: Client, orgId: string, policies: Policies, using: Embedder): Promise<LoadReport> {
  const { rows: products } = await client.query<{ product_id: number; description: string }>(
    "select product_id, description from products where org_id = $1 and description is not null order by product_id",
    [orgId],
  );
  const passageVectors = await using.embed(policies.loaded.flatMap((document) => document.passages.map((passage) => passage.content)));
  const productVectors = await using.embed(products.map((product) => product.description));

  await client.query("begin");
  try {
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    let next = 0;
    for (const document of policies.loaded) {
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
          using.model,
          document.passages.map((passage) => passage.line),
          document.passages.map((passage) => passage.content),
          vectors.map(toPgVector),
        ],
      );
    }
    const skipped = policies.skipped.map((entry) => entry.documentId);
    if (skipped.length > 0) {
      await client.query("delete from policy_documents where org_id = $1 and document_id = any($2::text[])", [orgId, skipped]);
    }
    await client.query(
      `update products p
          set description_embedding = d.embedding::vector, description_model = $2
         from unnest($3::int[], $4::text[]) as d (product_id, embedding)
        where p.org_id = $1 and p.product_id = d.product_id`,
      [orgId, using.model, products.map((product) => product.product_id), productVectors.map(toPgVector)],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
  return { passages: passageVectors.length, products: productVectors.length };
}
