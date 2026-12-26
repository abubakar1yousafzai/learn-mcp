import { McpServer } from "@modelcontextprotocol/server";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerWidgetResources } from "./widgets/resources";
import { markUntrustedOutput } from "./tools/untrusted";
import { limitReadTools } from "./tools/read-limit";
import { auditToolCalls } from "./audit/audit";

// Builds a brand-new MCP server for Stockroom Inventory. createMcpHandler
// calls this once per request, so nothing from one request (or one user) can
// leak into the next. Business data lives in Neon Postgres (src/db/tenant.ts)
// and sign-in data in D1, never in this server's memory.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: "1.0.0",
  });

  // Three wrappers around every tool, installed before any tool is
  // registered so none can be missed. The first installed runs outermost:
  //   1. auditToolCalls: one audit_log row per call (src/audit/audit.ts);
  //   2. markUntrustedOutput: marks text people typed as data, and stops
  //      the server here if a tool isn't classified (src/tools/untrusted.ts);
  //   3. limitReadTools: the per-user read limit for read-only tools
  //      (src/tools/read-limit.ts). Write tools check their own limit.
  auditToolCalls(server);
  markUntrustedOutput(server);
  limitReadTools(server);

  // The company: which ones the user is in, its settings, and its people.
  // The manager-only ones check the role themselves. Every one reads the
  // company from the verified token (tenantOf), never from its input.
  // Products, stock, suppliers and purchase orders come in instruction 4.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server); // managers only
  registerListCompanyMembers(server); // managers only
  registerInviteMember(server); // managers only
  registerRemoveMember(server); // managers only

  // The widgets (MCP Apps): none until instruction 5.
  registerWidgetResources(server);

  return server;
}
