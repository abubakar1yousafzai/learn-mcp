import type { PlanCode } from "../billing/plans";
import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { inSpan } from "../observability/span";
import { tenantEnvelope } from "../tenant/names";
import { IMPORT_LIMITS, type ImportMessage, type ImportRow } from "../schemas/imports";

// The only code that sends to the ORDER_IMPORTS queue (test/architecture.test.ts).
//
// Splits an import's rows into messages of 50 and sends them all in one
// sendBatch call. Every message carries the tenant envelope from the verified
// token (company, user, request), never anything from tool input, so the
// consumer knows whose import it is and re-checks that user before writing.

export function importMessages(ctx: ServerContext, importId: string, rows: ImportRow[], plan?: PlanCode): ImportMessage[] {
  const tenant = tenantEnvelope(ctx);
  const messages: ImportMessage[] = [];
  for (let start = 0; start < rows.length; start += IMPORT_LIMITS.rowsPerMessage) {
    messages.push({ tenant, importId, rows: rows.slice(start, start + IMPORT_LIMITS.rowsPerMessage), ...(plan ? { plan } : {}) });
  }
  return messages;
}

// Resolves once Queues has stored every message. Either all are queued or
// the call throws: sendBatch is one request.
export async function sendImportMessages(messages: ImportMessage[]): Promise<void> {
  // Step 17: a span per send, with the message count (never the rows).
  await inSpan("queue send ORDER_IMPORTS", { "messaging.destination": "ORDER_IMPORTS", "messaging.batch.message_count": messages.length }, () =>
    env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body }))),
  );
}
