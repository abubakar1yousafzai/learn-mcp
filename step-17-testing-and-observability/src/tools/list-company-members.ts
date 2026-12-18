import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { errorForLog } from "../db/log-error";
import { getAuth } from "../auth/auth";
import { tenantOf, toRole } from "../tenant/context";
import { forbidden, toolError } from "./errors";

// At most this many members in one answer, so a big company can't flood the
// model's context. The answer says when there were more.
const MAX_MEMBERS = 100;

// No input at all: the company is the one the caller connected with, never
// an argument, so an admin of one company can't ask about another.
const inputSchema = z.object({});

const memberSchema = z.object({
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's sign-in email."),
  role: z.enum(["admin", "member"]).describe("What they may do in this company."),
  joinedAt: z.string().describe("When they joined the company, ISO 8601 in UTC."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe("People in the company, earliest to join first."),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_MEMBERS} members and only the first ${MAX_MEMBERS} are listed.`),
});

type MemberRow = { userId: string; role: string; createdAt: Date };
type UserRow = { id: string; name: string; email: string };

export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role (admin or member) " +
        "and join date. Only company admins may use this; for anyone else it returns a permission error, so do not " +
        "retry it. Use it when an admin asks who is in their team or company.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const tenant = tenantOf(ctx);

      // The role was read from the member table for this very request, so a
      // demoted admin loses access on their next call.
      if (tenant.role !== "admin") return forbidden("list company members");

      let members: z.infer<typeof memberSchema>[];
      let truncated: boolean;
      try {
        const db = (await getAuth().$context).adapter;
        const rows = await db.findMany<MemberRow>({
          model: "member",
          where: [{ field: "organizationId", value: tenant.orgId }],
          sortBy: { field: "createdAt", direction: "asc" },
          limit: MAX_MEMBERS + 1,
        });
        truncated = rows.length > MAX_MEMBERS;
        const page = rows.slice(0, MAX_MEMBERS);

        const users = await db.findMany<UserRow>({
          model: "user",
          where: [{ field: "id", operator: "in", value: page.map((row) => row.userId) }],
        });
        const byId = new Map(users.map((user) => [user.id, user]));

        members = page.map((row) => {
          const user = byId.get(row.userId);
          return {
            name: user?.name ?? "(unknown)",
            email: user?.email ?? "(unknown)",
            role: toRole(row.role),
            joinedAt: new Date(row.createdAt).toISOString(),
          };
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_storage_error", tool: "list_company_members", error: errorForLog(error) }));
        return toolError("The member list could not be read just now. Try once more; if it fails again, tell the user.");
      }

      const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt.slice(0, 10)}`);
      const more = truncated ? `\n(Only the first ${MAX_MEMBERS} members are shown.)` : "";
      return {
        content: [{ type: "text", text: `${members.length} member(s):\n${lines.join("\n")}${more}` }],
        structuredContent: { members, truncated },
      };
    },
  );
}
