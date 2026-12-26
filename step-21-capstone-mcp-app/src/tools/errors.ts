// Helpers for errors the model can act on. A tool never throws to the
// client: it returns isError: true with text that says what went wrong
// and what to do next, so the model can fix its call or tell the user.
//
// Bad input never reaches these helpers. The SDK checks every call against
// the tool's Zod schema first and returns the schema's message as a tool
// error, which is why the schemas carry their own clear messages.

import { EmbeddingError } from "../ai/vectors";
import { errorForLog } from "../db/log-error";

export type ToolError = {
  isError: true;
  content: [{ type: "text"; text: string }];
};

// Step 17: what kind of error a result is, for the per-call log line
// (src/observability/tool-log.ts). Kept beside the result in a WeakMap, not
// in it, so the client never sees it and the log never has to guess from
// the wording.
export type ErrorType = "tool_error" | "storage" | "state" | "embedding" | "forbidden";
const errorTypes = new WeakMap<object, ErrorType>();

export function errorTypeOf(result: unknown): ErrorType | undefined {
  return typeof result === "object" && result !== null ? errorTypes.get(result) : undefined;
}

export function toolError(text: string, type: ErrorType = "tool_error"): ToolError {
  const result: ToolError = { isError: true, content: [{ type: "text", text }] };
  errorTypes.set(result, type);
  return result;
}

// For a failure we did not expect (Neon unreachable, a timeout, a dropped
// connection). What went wrong goes to the Worker's logs for us (without
// rows); the model gets a plain message without internals, because tool
// output is shown to users.
// `retry` says what a safe retry looks like for this tool. For the read
// tools, running the same call again is always safe; a write tool passes its
// own advice where a blind retry could do the same thing twice.
export function storageError(tool: string, error: unknown, retry = "Try the same call once more."): ToolError {
  // errorForLog keeps the error's code and names, never a row's values.
  console.error(JSON.stringify({ event: "tool_storage_error", tool, error: errorForLog(error) }));
  return toolError(
    `The Stockroom Inventory database could not be reached just now. ${retry} ` +
      "If it fails again, tell the user the inventory data service is having trouble.",
    "storage",
  );
}

// For a failure to reach the user's UserState Durable Object: the rate limits
// (and, with the purchase-order draft, the draft) live there. Nothing was
// changed when this is returned, so retrying the same call is safe.
export function stateError(tool: string, error: unknown): ToolError {
  console.error(JSON.stringify({ event: "tool_state_error", tool, error: errorForLog(error) }));
  return toolError(
    "Your per-user state could not be reached just now, so nothing was changed. Try the same call once more. " +
      "If it fails again, tell the user the service is having trouble.",
    "state",
  );
}

// For a failure to embed the user's text (Workers AI unreachable, over its
// daily limit, or an answer that failed checkVectors). Only the kind of error
// is logged: a Workers AI error could quote the text, which is the user's.
export function embeddingError(tool: string, error: unknown): ToolError {
  const kind = error instanceof EmbeddingError ? error.message : error instanceof Error ? error.name : typeof error;
  console.error(JSON.stringify({ event: "tool_embedding_error", tool, error: kind }));
  return toolError(
    "The search service could not read the request just now. Try the same call once more. " +
      "If it fails again, tell the user search is having trouble.",
    "embedding",
  );
}

// For staff calling a manager-only tool. The role was read from the member
// table on this very request, so retrying can't help: the model is told not
// to, and to send the user to a manager. Every manager tool uses this one
// wording, starting "403 Forbidden:", so clients and tests can rely on it.
export function forbidden(action: string): ToolError {
  return toolError(
    `403 Forbidden: only managers can ${action}, and you are staff. ` +
      "Do not retry. Tell the user to ask one of their company's managers.",
    "forbidden",
  );
}
