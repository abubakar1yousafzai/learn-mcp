import { McpServer } from "@modelcontextprotocol/server";
import { registerListCompanyMembers } from "./tools/list-company-members";

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next. Business
// data lives in Neon Postgres (see src/db/client.ts) and sign-in data in D1,
// never in this server's memory.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  registerListCompanyMembers(server);

  return server;
}
