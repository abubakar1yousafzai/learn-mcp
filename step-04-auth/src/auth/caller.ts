import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAuth } from "./auth";

// The verified access-token claims requireMcpAuth hands us.
type Claims = Record<string, unknown>;

// Who is making this MCP request. Built once per request in src/index.ts,
// from the verified access token plus a fresh membership lookup, and handed
// to every tool, resource and prompt through the MCP request context. Tools
// never take a user or company ID as an argument.
export const callerSchema = z.object({
  // The signed-in user (the token's `sub`).
  userId: z.string().min(1),
  // The company chosen when they connected (the token's `org_id`).
  orgId: z.string().min(1),
  // Their role in that company right now, read from the member table.
  role: z.enum(["admin", "member"]),
});
export type Caller = z.infer<typeof callerSchema>;

// Better Auth stores a member's role as text, and allows several roles
// separated by commas. Its built-in "owner" role counts as admin here.
export function toRole(stored: string): Caller["role"] {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// Turns verified token claims into a Caller, or null if the token names no
// company or the user is no longer a member of it. The membership is read
// from D1 on every request (never cached, never taken from the token), so
// removing someone or changing their role takes effect on their next call.
export async function resolveCaller(claims: Claims): Promise<Caller | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || userId === "") return null;
  if (typeof orgId !== "string" || orgId === "") return null;

  const ctx = await getAuth().$context;
  const member = await ctx.adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });
  if (!member) return null;

  return { userId, orgId, role: toRole(member.role) };
}

// The AuthInfo the MCP SDK passes to every handler as ctx.http.authInfo.
// The caller rides in `extra`, the SDK's place for application data.
export function toAuthInfo(token: string, claims: Claims, resource: string, caller: Caller): AuthInfo {
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { caller },
  };
}

// Reads the caller inside a tool, resource or prompt handler:
//   async (args, ctx) => { const { userId, orgId, role } = callerOf(ctx); ... }
// It can only be missing if /mcp were reached without src/index.ts checking
// the token, which is a bug, so it throws rather than guessing.
export function callerOf(ctx: ServerContext): Caller {
  const parsed = callerSchema.safeParse(ctx.http?.authInfo?.extra?.caller);
  if (!parsed.success) {
    throw new Error("No verified caller on this request. /mcp must be reached through requireMcpAuth.");
  }
  return parsed.data;
}
