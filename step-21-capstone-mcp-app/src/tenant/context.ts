import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DATABASES, type DatabaseBinding } from "../../db/databases";
import { getAuth } from "../auth/auth";
import { placementOf } from "../db/router";
import type { TenantEnvelope } from "./names";

// The verified access-token claims requireMcpAuth hands us.
type Claims = Record<string, unknown>;

// The tenant context: who is calling, for which company, with which rights,
// on which tier. Built once per request in src/index.ts and handed to every
// tool, resource and prompt through the MCP request context. Nothing in it
// ever comes from tool input.
//
//   orgId      the company, from the verified token's `org_id`. The user
//              picked it when they connected; a token speaks for that one
//              company for its whole life (no tool switches it).
//   userId     the signed-in user, from the token's `sub`.
//   role       their role in that company right now, read from the member
//              table on this request, never from the token: "manager"
//              (Better Auth's owner or admin) or "staff" (member).
//              NOTES.md, "Tenants and roles", says what each may do.
//   tier       where the company's data lives: "shared" (shared tables with
//              row-level security) or "enterprise" (its own Neon database).
//              Stockroom Inventory has only the shared tier today.
//   database   the Hyperdrive binding of that database (db/databases.ts).
//              Only the database layer reads it; tools never do.
//   requestId  made fresh for this request, so logs and later background
//              work (TenantEnvelope) can be traced back to it.
//
// Membership decides which company's data a call may touch; the role decides
// what the call may do there.
export const tenantSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(["manager", "staff"]),
  tier: z.enum(["shared", "enterprise"]),
  database: z.enum(Object.keys(DATABASES) as [DatabaseBinding, ...DatabaseBinding[]]),
  requestId: z.string().min(1),
});
export type Tenant = z.infer<typeof tenantSchema>;
export type Role = Tenant["role"];
export type Tier = Tenant["tier"];

// Better Auth stores a member's role as text ("owner", "admin" or "member"),
// and allows several separated by commas. The one place they become
// Stockroom Inventory's roles: owner or admin is a manager, anything else is
// staff. An unknown role gets the fewer rights, never the more.
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "manager" : "staff";
}

// The other way: the Better Auth role stored for a Stockroom role, for the
// tools that add or change a member (invite_member).
export function storedRoleFor(role: Role): "admin" | "member" {
  return role === "manager" ? "admin" : "member";
}

// Turns verified token claims into a tenant context, or null if the token
// names no company or the user is no longer a member of it. Throws if the
// company's database can't be found or reached (src/index.ts answers 503).
//
// The membership is read from D1 on every request (never cached, never taken
// from the token), so a removed member is refused and a demoted manager loses
// manager rights on their very next call, even though their token still has
// minutes to run.
export async function resolveTenant(claims: Claims, requestId: string): Promise<Tenant | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || userId === "") return null;
  if (typeof orgId !== "string" || orgId === "") return null;

  const ctx = await getAuth().$context;
  // Membership (D1) and where the company's data lives (the tenants table,
  // src/db/router.ts) are independent, so both are read at once. The
  // placement of a company the user isn't in is thrown away unused: it only
  // says which database, never anything from inside it.
  const [member, placement] = await Promise.all([
    ctx.adapter.findOne<{ role: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: orgId },
        { field: "userId", value: userId },
      ],
    }),
    placementOf(orgId),
  ]);
  if (!member) return null;

  return { orgId, userId, role: toRole(member.role), tier: placement.tier, database: placement.database, requestId };
}

// The same check for background work: a Workflow run carries only the envelope (company, user, request) from the request that started
// it, never a role. Right before the work writes anything, this reads the
// user's membership and role again, exactly as a new /mcp request would, so a
// user removed or demoted since then is caught (the purchase-order Workflow
// does this before it marks an order approved). Null if they are no longer a
// member; throws (retry later) if D1 or the tenants table can't be read.
export async function resolveEnvelope(envelope: TenantEnvelope): Promise<Tenant | null> {
  return resolveTenant({ sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
}

// The AuthInfo the MCP SDK passes to every handler as ctx.http.authInfo.
// The tenant rides in `extra`, the SDK's place for application data.
export function toAuthInfo(token: string, claims: Claims, resource: string, tenant: Tenant): AuthInfo {
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { tenant },
  };
}

// Reads the tenant inside a tool, resource or prompt handler:
//   async (args, ctx) => { const { orgId, role } = tenantOf(ctx); ... }
// It can only be missing if /mcp were reached without src/index.ts checking
// the token, which is a bug, so it throws rather than guessing.
// The OAuth client the verified token was issued to (its azp), for code that
// binds something to the app as well as the user (src/tools/confirm.ts).
// Empty if the token named none. Read here so that only the tenant module
// touches authInfo (ARCHITECTURE rules in test/architecture.test.ts).
export function clientIdOf(ctx: ServerContext): string {
  return ctx.http?.authInfo?.clientId ?? "";
}

export function tenantOf(ctx: ServerContext): Tenant {
  const parsed = tenantSchema.safeParse(ctx.http?.authInfo?.extra?.tenant);
  if (!parsed.success) {
    throw new Error("No verified tenant on this request. /mcp must be reached through requireMcpAuth.");
  }
  return parsed.data;
}
