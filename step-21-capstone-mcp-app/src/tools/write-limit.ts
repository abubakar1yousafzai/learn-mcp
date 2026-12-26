import type { ServerContext } from "@modelcontextprotocol/server";
import type { WriteCheck } from "../state/user-state";
import { userStateFor } from "../state/user-state-client";
import { stateError, toolError } from "./errors";

type ToolError = ReturnType<typeof toolError>;

// The first line of every write tool:
//
//   const limited = await checkWriteLimit(ctx, "update_company_settings");
//   if (limited) return limited;
//
// Counts the call in the user's UserState object (at most 20 writes per user
// per minute, across every chat and client) and returns a tool error when
// the limit is reached, or null to go on. Read-only tools never call it.
//
// Per user, not per company: one busy or looping assistant slows only its
// own user. The limit is checked before the role, so even a refused manager
// call counts: it is still a write attempt.
export async function checkWriteLimit(ctx: ServerContext, tool: string): Promise<ToolError | null> {
  const { stub, owner } = userStateFor(ctx);
  let check: WriteCheck;
  try {
    check = await stub.hitWrite(owner);
  } catch (error) {
    // Fail closed: if the limit can't be checked, the write doesn't run.
    // Nothing was changed, so the same call later is safe.
    return stateError(tool, error);
  }
  if (check.allowed) return null;

  console.log(JSON.stringify({ event: "write_rate_limited", tool, orgId: owner.orgId, userId: owner.userId, retryAfterSeconds: check.retry_after_seconds }));
  const s = check.retry_after_seconds;
  return toolError(
    `429 Too Many Requests: this user has made ${check.limit} changes in the last minute, the most allowed. ` +
      `Nothing was changed. Wait ${s} second${s === 1 ? "" : "s"}, then try the same call again. ` +
      "Reading tools still work meanwhile. If the user is making many changes, tell them about the pause.",
  );
}
