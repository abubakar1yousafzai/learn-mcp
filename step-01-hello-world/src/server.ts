import { McpServer } from "@modelcontextprotocol/server";

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  // Tools are registered here in the next part of the step.

  return server;
}
