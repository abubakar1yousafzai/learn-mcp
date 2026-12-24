import type { Outcome } from "../audit/audit";
import { errorTypeOf } from "../tools/errors";
import { traceIdNow } from "./span";

// Step 17: one structured JSON line per tool call, event "tool_call".
//
// Written by the audit wrapper (src/audit/audit.ts), which wraps every tool
// before any is registered, so no tool can skip it. Read it in Workers Logs
// (filter event = tool_call) or with `npx cf observability tail`.
//
// What it holds, and only this:
//   tool, requestId, traceId   which call, and the ids that lead to its
//                              mcp_request line and its trace
//   orgId, userId, role, tier  who, as ids and one-word labels from the
//                              verified token: never a name or email
//   durationMs                 how long the tool's own work took
//   result                     the audit outcome: ok, error, refused,
//                              rate_limited, confirmation_asked
//   errorType                  for a failed call: storage, state, embedding,
//                              forbidden, rate_limited, refused, tool_error,
//                              or the thrown error's class name
// Never the arguments, the result's text or data, a token or a connection
// string: arguments hold company data and personal details, and can hold a
// confirmation token (test/observability.test.ts checks).
//
// A call that fails the input schema never reaches the tool, so it has no
// tool_call line. Its mcp_request line (src/index.ts) still records it.

export type ToolCallFields = {
  tool: string;
  requestId: string;
  orgId: string;
  userId: string;
  role: string;
  tier: string;
  durationMs: number;
  outcome: Outcome;
  result?: unknown;
  thrown?: unknown;
};

export function errorTypeFor(outcome: Outcome, result: unknown, thrown: unknown): string | null {
  if (thrown !== undefined) return thrown instanceof Error ? thrown.name : typeof thrown;
  if (outcome === "ok" || outcome === "confirmation_asked") return null;
  if (outcome === "rate_limited") return "rate_limited";
  return errorTypeOf(result) ?? (outcome === "refused" ? "refused" : "tool_error");
}

export function logToolCall(fields: ToolCallFields): void {
  const line = {
    event: "tool_call",
    tool: fields.tool,
    requestId: fields.requestId,
    traceId: traceIdNow() ?? null,
    orgId: fields.orgId,
    userId: fields.userId,
    role: fields.role,
    tier: fields.tier,
    durationMs: Math.max(0, Math.round(fields.durationMs)),
    result: fields.outcome,
    errorType: errorTypeFor(fields.outcome, fields.result, fields.thrown),
  };
  // A failed call goes to the error stream, so Workers Logs can filter on
  // level = error without parsing the line.
  if (line.errorType) console.error(JSON.stringify(line));
  else console.log(JSON.stringify(line));
}
