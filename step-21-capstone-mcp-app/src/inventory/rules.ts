// Return rules: split a document into passages, replace a document, search.
//
// The splitter is pure (no Worker or database imports), so the seed script
// (Node) and add_return_rules_document (Worker) cut a document the same way.
import type { DbClient } from "../db/tenant";

// A passage is one numbered rule, with any lines right after it that carry
// it on (indented or not), up to the next rule, heading or blank line. It
// keeps its first and last line in the document, counting the title and
// blank lines, so "Returns, lines 6-7" are lines 6 and 7 when a person opens
// it. Anything that isn't part of a numbered rule (the title, an owner line)
// is context for a person, not a passage.
//
//   # Returns                         <- title (line 1)
//   Owner: Stockroom manager          <- not a passage
//   1. Customers may return ...       <- passage, first_line 4
//      ... the receipt.               <- same passage, last_line 5
export type RulePassage = { first_line: number; last_line: number; content: string };
export type SplitRules = { title: string | null; passages: RulePassage[] };

export const MAX_PASSAGE_CHARS = 2000;
export const MAX_PASSAGES = 100;

const RULE = /^\s*\d{1,3}[.)]\s+(\S.*)$/;
const TITLE = /^\s*#{1,6}\s+(\S.*)$/;

export function splitRules(text: string): SplitRules {
  const lines = text.split(/\r?\n/);
  const title = lines.map((line) => TITLE.exec(line)?.[1]?.trim()).find((found) => found !== undefined) ?? null;
  const passages: RulePassage[] = [];
  let open: RulePassage | null = null;
  lines.forEach((line, index) => {
    const rule = RULE.exec(line)?.[1]?.trim();
    if (rule !== undefined) {
      open = { first_line: index + 1, last_line: index + 1, content: rule };
      passages.push(open);
    } else if (open && line.trim() !== "" && !TITLE.test(line)) {
      open.last_line = index + 1;
      open.content = `${open.content} ${line.trim()}`;
    } else {
      open = null;
    }
  });
  const tooLong = passages.find((passage) => passage.content.length > MAX_PASSAGE_CHARS);
  if (tooLong) {
    throw new Error(`The rule on line ${tooLong.first_line} is longer than ${MAX_PASSAGE_CHARS} characters; split it into shorter rules.`);
  }
  if (passages.length > MAX_PASSAGES) throw new Error(`The document has ${passages.length} rules; at most ${MAX_PASSAGES} are allowed.`);
  return { title, passages };
}

export async function ruleDocumentExists(db: DbClient, orgId: string, documentId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from rule_documents where org_id = $1 and document_id = $2", [orgId, documentId]);
  return (rowCount ?? 0) > 0;
}

export type NewRulesDocument = {
  documentId: string;
  title: string;
  passages: RulePassage[];
  vectors: string[]; // one pgvector text per passage, same order
  model: string;
};

// Replaces one document and its passages in one transaction: the old
// passages are deleted and the new ones inserted, so a search running at the
// same time sees the old version or the new one, never half of each.
export async function replaceRulesDocument(
  db: DbClient,
  orgId: string,
  userId: string,
  document: NewRulesDocument,
): Promise<{ version: number; replaced: boolean }> {
  if (document.vectors.length !== document.passages.length) throw new Error("replaceRulesDocument needs one vector per passage.");
  const { rows } = await db.query<{ version: number }>(
    `insert into rule_documents (org_id, document_id, title, updated_by)
     values ($1, $2, $3, $4)
     on conflict (org_id, document_id) do update set
       title = excluded.title, version = rule_documents.version + 1, updated_by = excluded.updated_by, updated_at = now()
     returning version`,
    [orgId, document.documentId, document.title, userId],
  );
  await db.query("delete from rule_passages where org_id = $1 and document_id = $2", [orgId, document.documentId]);
  await db.query(
    `insert into rule_passages (org_id, document_id, first_line, last_line, content, embedding, embedding_model)
     select $1, $2, r.first_line, r.last_line, r.content, r.embedding::vector, $3
       from unnest($4::int[], $5::int[], $6::text[], $7::text[]) as r (first_line, last_line, content, embedding)`,
    [
      orgId,
      document.documentId,
      document.model,
      document.passages.map((p) => p.first_line),
      document.passages.map((p) => p.last_line),
      document.passages.map((p) => p.content),
      document.vectors,
    ],
  );
  const version = rows[0]!.version;
  return { version, replaced: version > 1 };
}

export type RuleHit = {
  document_id: string;
  title: string;
  version: number;
  first_line: number;
  last_line: number;
  content: string;
  similarity: number;
};

export type RuleSearch = { status: "found"; hits: RuleHit[] } | { status: "no_rules" } | { status: "stale"; models: string[] };

export const RULE_SEARCH_LIMIT = 3;

// The nearest passages to an embedded question, from the question's model
// only (vectors from two models can't be compared). The threshold is applied
// by the caller (aboveThreshold, src/inventory/search.ts), so the question
// set measures the same rule the tool uses.
export async function searchRules(db: DbClient, orgId: string, vector: string, model: string): Promise<RuleSearch> {
  await db.query("select set_config('hnsw.iterative_scan', 'strict_order', true)");
  const { rows } = await db.query<RuleHit>(
    `select p.document_id, d.title, d.version, p.first_line, p.last_line, p.content,
            (1 - (p.embedding <=> $2::vector))::float8 as similarity
       from rule_passages p
       join rule_documents d on d.org_id = p.org_id and d.document_id = p.document_id
      where p.org_id = $1 and p.embedding_model = $3
      order by p.embedding <=> $2::vector
      limit $4`,
    [orgId, vector, model, RULE_SEARCH_LIMIT],
  );
  if (rows.length > 0) return { status: "found", hits: rows };
  const other = await db.query<{ embedding_model: string }>(
    "select distinct embedding_model from rule_passages where org_id = $1 order by 1",
    [orgId],
  );
  return other.rows.length === 0 ? { status: "no_rules" } : { status: "stale", models: other.rows.map((row) => row.embedding_model) };
}
