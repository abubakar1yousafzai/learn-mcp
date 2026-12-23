// Replaces one policy document of a company, with its passages, in the
// transaction forTenant opened (company set, row-level security on).
//
// Delete, then insert, inside one transaction: the old version's passages go
// with it (on delete cascade), and either the whole new version is in place
// at commit or, on any error, the old one is still there untouched. A search
// running at the same time sees the old version or the new one, never half.
import type { Client } from "pg";
import { toPgVector } from "../ai/vectors.ts";
import type { Passage } from "./split.ts";

export type NewDocument = {
  documentId: string;
  title: string;
  file: string;
  passages: Passage[];
  vectors: number[][]; // one per passage, same order
  model: string;
  updatedBy: string; // the admin's user id
};

// Returns whether an earlier version was replaced.
export async function replaceDocument(db: Client, orgId: string, document: NewDocument): Promise<{ replaced: boolean }> {
  if (document.vectors.length !== document.passages.length) {
    throw new Error("replaceDocument needs exactly one vector per passage.");
  }
  const removed = await db.query("delete from policy_documents where org_id = $1 and document_id = $2", [orgId, document.documentId]);
  await db.query(
    "insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, $2, $3, $4, $5)",
    [orgId, document.documentId, document.title, document.file, document.updatedBy],
  );
  await db.query(
    `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     select $1, $2, rule.line, rule.content, rule.embedding::vector, $3
       from unnest($4::int[], $5::text[], $6::text[]) as rule (line, content, embedding)`,
    [
      orgId,
      document.documentId,
      document.model,
      document.passages.map((passage) => passage.line),
      document.passages.map((passage) => passage.content),
      document.vectors.map(toPgVector),
    ],
  );
  return { replaced: (removed.rowCount ?? 0) > 0 };
}
