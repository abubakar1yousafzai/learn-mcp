import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { WriteCheck } from "../state/user-state";
import { userStateFor } from "../state/user-state-client";
import { errorForLog } from "../db/log-error";
import { toolError } from "./errors";

// Step 16: a per-user limit on read tools, like the write limit (step 11).
// At most READ_LIMIT_PER_MINUTE (60) read-tool calls per user per minute,
// counted in the user's UserState object across every chat and client.
// Reads were unlimited, and some cost money or database time: find_products
// and search_sales_policy call Workers AI, answer_business_question and the
// report tools read many rows.
//
// Every tool marked readOnlyHint: true gets it, by wrapping registerTool
// before the tools are registered (src/server.ts), so a new read tool can't
// be added without it. Write tools keep their own first line,
// checkWriteLimit (src/tools/write-limit.ts).

type ToolError = ReturnType<typeof toolError>;

export async function checkReadLimit(ctx: ServerContext, tool: string): Promise<ToolError | null> {
  const { stub, owner } = userStateFor(ctx);
  let check: WriteCheck;
  try {
    check = await stub.hitLimit(owner, "read");
  } catch (error) {
    // Fail open for reads: they change nothing, and a user shouldn't lose
    // every read because the counter can't be reached. Logged, so a long
    // outage of the counter is seen. (Writes fail closed.)
    console.error(JSON.stringify({ event: "read_limit_unavailable", tool, error: errorForLog(error) }));
    return null;
  }
  if (check.allowed) return null;
  console.log(JSON.stringify({ event: "read_rate_limited", tool, orgId: owner.orgId, userId: owner.userId, retryAfterSeconds: check.retry_after_seconds }));
  const s = check.retry_after_seconds;
  return toolError(
    `429 Too Many Requests: this user has made ${check.limit} reads in the last minute, the most allowed. ` +
      `Wait ${s} second${s === 1 ? "" : "s"}, then try the same call again. Use the results you already have meanwhile.`,
  );
}

export function limitReadTools(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // any: registerTool has several overloads; arguments pass through unchanged.
  const wrapped = (name: string, config: any, callback: (...args: any[]) => unknown) => {
    if (config?.annotations?.readOnlyHint !== true) return register(name, config, callback as never);
    return register(name, config, (async (...args: any[]) => {
      // The context is the last argument (tools with no input get only it).
      const ctx = args.at(-1) as ServerContext;
      const limited = await checkReadLimit(ctx, name);
      return limited ?? callback(...args);
    }) as never);
  };
  server.registerTool = wrapped as typeof server.registerTool;
}
