import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { getAuth } from "../auth/auth";
import { errorForLog } from "../db/log-error";
import { tenantOf, toRole } from "../tenant/context";
import { toolError } from "./errors";

// The companies the signed-in user belongs to, and which one this connection
// is for. It changes nothing: a token speaks for the one company the user
// picked when they connected, for its whole life, and no tool switches it.
// To work in another company the user reconnects and picks it (book 18.10).
const inputSchema = z.object({});

const companySchema = z.object({
  name: z.string().describe("The company's name."),
  role: z.enum(["manager", "staff"]).describe("The user's role in that company."),
  current: z.boolean().describe("True for the company this connection is for."),
});

const outputSchema = z.object({
  companies: z.array(companySchema).describe("Every company the user belongs to, earliest joined first."),
  how_to_switch: z.string().describe("What the user does to work in another company."),
});

const HOW_TO_SWITCH =
  "To work in another company, disconnect Stockroom in Claude or ChatGPT and connect again, choosing that company " +
  "when asked. No tool can change the company a connection is for.";

type MemberRow = { organizationId: string; role: string; createdAt: Date };
type OrganizationRow = { id: string; name: string };

export function registerListMyCompanies(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, their role in each, and which one this connection is for. " +
        "Use it when the user asks which company they are working in, or wants to work in another one. It can't " +
        "switch companies: tell the user to reconnect and choose the other company.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const { userId, orgId } = tenantOf(ctx);

      let companies: z.infer<typeof companySchema>[];
      try {
        // Only this user's own memberships, from the member table.
        const db = (await getAuth().$context).adapter;
        const members = await db.findMany<MemberRow>({
          model: "member",
          where: [{ field: "userId", value: userId }],
          sortBy: { field: "createdAt", direction: "asc" },
        });
        const organizations = await db.findMany<OrganizationRow>({
          model: "organization",
          where: [{ field: "id", operator: "in", value: members.map((m) => m.organizationId) }],
        });
        const names = new Map(organizations.map((o) => [o.id, o.name]));
        companies = members.map((m) => ({
          name: names.get(m.organizationId) ?? "(unnamed company)",
          role: toRole(m.role),
          current: m.organizationId === orgId,
        }));
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_storage_error", tool: "list_my_companies", error: errorForLog(error) }));
        return toolError("The company list could not be read just now. Try once more; if it fails again, tell the user.");
      }

      const current = companies.find((c) => c.current);
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
      return {
        content: [
          {
            type: "text",
            text:
              `This connection is for ${current?.name ?? "your company"}. You belong to ${companies.length} ` +
              `company(ies):\n${lines.join("\n")}\n${companies.length > 1 ? HOW_TO_SWITCH : ""}`.trimEnd(),
          },
        ],
        structuredContent: { companies, how_to_switch: HOW_TO_SWITCH },
      };
    },
  );
}
