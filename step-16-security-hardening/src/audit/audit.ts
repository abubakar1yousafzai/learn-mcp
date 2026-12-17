import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { errorForLog } from "../db/log-error";
import { forTenant } from "../db/tenant";
import { clientIdOf, tenantOf } from "../tenant/context";

// Step 16: the audit log of tool calls (db/migrations/0018_audit_log.sql).
//
// Every tool call writes one row to audit_log in the company's own database,
// through forTenant, so row-level security keeps it to that company:
//   user_id, client_id   ids from the verified token, never a name or email
//   tool, at, duration   which tool, when, how long it took
//   outcome              one word: ok, error, refused, rate_limited,
//                        confirmation_asked
//   request_id           the same id as the request's log line (mcp_request)
// Never the arguments or the result: they hold company data and personal
// details, and arguments can hold a confirmation token. The outcome is read
// from the result's shape and its first few characters, nothing more.
//
// It wraps registerTool before any tool is registered (src/server.ts), so
// no tool can be added without being audited. A failed audit write never
// fails the call (the user's work is done by then): it is logged as
// audit_write_failed, so a gap in the log is visible.

export type Outcome = "ok" | "error" | "refused" | "rate_limited" | "confirmation_asked";

type Result = {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

export function outcomeOf(result: unknown): Outcome {
  const r = (result ?? {}) as Result;
  if (r.resultType === "input_required") return "confirmation_asked";
  if (r.isError !== true) return "ok";
  if (r.structuredContent?.confirmation_required === true) return "confirmation_asked";
  const text = r.content?.find((block) => block.type === "text")?.text ?? "";
  if (text.startsWith("429 ")) return "rate_limited";
  if (text.startsWith("403 ") || text.startsWith("Refused: ")) return "refused";
  return "error";
}

async function record(ctx: ServerContext, tool: string, outcome: Outcome, durationMs: number): Promise<void> {
  const { orgId, userId, requestId } = tenantOf(ctx);
  try {
    await forTenant(ctx, (db) =>
      db.query(
        `insert into audit_log (org_id, user_id, client_id, tool, outcome, duration_ms, request_id)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, userId, clientIdOf(ctx).slice(0, 200), tool, outcome, Math.max(0, Math.round(durationMs)), requestId],
      ),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "audit_write_failed", tool, outcome, orgId, userId, requestId, error: errorForLog(error) }));
  }
}

export function auditToolCalls(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // any: registerTool has several overloads; arguments pass through unchanged.
  const wrapped = (name: string, config: any, callback: (...args: any[]) => unknown) =>
    register(name, config, (async (...args: any[]) => {
      // The context is the last argument (tools with no input get only it).
      const ctx = args.at(-1) as ServerContext;
      const started = Date.now();
      let result: unknown;
      try {
        result = await callback(...args);
      } catch (error) {
        await record(ctx, name, "error", Date.now() - started);
        throw error;
      }
      await record(ctx, name, outcomeOf(result), Date.now() - started);
      return result;
    }) as never);
  server.registerTool = wrapped as typeof server.registerTool;
}
