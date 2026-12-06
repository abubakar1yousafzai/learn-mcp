import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next. Business
// data lives in Neon Postgres (see src/db/tenant.ts) and sign-in data in D1,
// never in this server's memory.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  // Sales data in Neon: fixed SQL, scoped to the caller's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerCreateOrder(server);

  // Company admin.
  registerListCompanyMembers(server);

  return server;
}
