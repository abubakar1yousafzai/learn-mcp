import { McpServer } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAddToDraft } from "./tools/add-to-draft";
import { registerClearDraft } from "./tools/clear-draft";
import { registerShowDashboard } from "./tools/show-dashboard";
import { registerSubmitDraft } from "./tools/submit-draft";
import { registerViewDraft } from "./tools/view-draft";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerApproveReport } from "./tools/approve-report";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerTasks } from "./tasks/extension";
import { registerEvents } from "./events/extension";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpgradePlan } from "./tools/upgrade-plan";
import { registerGetMyPlan } from "./tools/get-my-plan";
import { enforcePlan } from "./billing/plan-check";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerSkills } from "./skills/extension";
import { registerWidgetResources } from "./widgets/resources";
import { markUntrustedOutput } from "./tools/untrusted";
import { limitReadTools } from "./tools/read-limit";
import { auditToolCalls } from "./audit/audit";

// Builds a brand-new MCP server. createMcpHandler calls this once per request,
// so nothing from one request (or one user) can leak into the next. Business
// data lives in Neon Postgres (see src/db/tenant.ts) and sign-in data in D1,
// never in this server's memory.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-20",
    version: "1.0.0",
  });

  // Step 16: three wrappers around every tool, installed before any tool is
  // registered so none can be missed. The first installed runs outermost:
  //   1. auditToolCalls: one audit_log row per call (src/audit/audit.ts);
  //   2. markUntrustedOutput: marks text people typed as data, and stops
  //      the server here if a tool isn't classified (src/tools/untrusted.ts);
  //   3. limitReadTools: the per-user read limit for read-only tools
  //      (src/tools/read-limit.ts). Write tools check their own limit.
  //   4. enforcePlan (step 20): the company's plan and monthly credits, at
  //      the start of every tool call, and stops the server here if a tool
  //      has no credit weight (src/billing/plan-check.ts).
  auditToolCalls(server);
  markUntrustedOutput(server);
  limitReadTools(server);
  enforcePlan(server);

  // Sales data in Neon: fixed SQL, scoped to the caller's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerShowDashboard(server); // several panels on one screen, chosen by the model (step 19)
  registerCreateOrder(server);
  registerOpenOrderForm(server); // shows the order form; its button calls create_order

  // The user's draft order, kept in their UserState Durable Object (step 11)
  // so it lasts between messages, chats and clients; submit_draft saves it
  // with create_order's logic.
  registerAddToDraft(server);
  registerViewDraft(server);
  registerClearDraft(server);
  registerSubmitDraft(server);

  // Bulk imports (step 12): the tool queues the rows and answers at once;
  // this Worker's queue consumer writes the orders in the background.
  registerBulkImportOrders(server); // admins only
  registerGetImportStatus(server); // the caller's own imports

  // Step 17: start_sales_report was removed; generate_sales_report (below, with
  // the tasks) starts every report, and gives a run_id to clients without Tasks.
  registerGetReportStatus(server); // the caller's own reports
  registerApproveReport(server); // admins only, never their own report

  // The same report as an MCP task (step 14): a task handle for clients that
  // declared the Tasks extension, then tasks/get; the plain run_id answer for
  // the rest. registerTasks declares the extension and answers tasks/get.
  registerGenerateSalesReport(server);
  registerTasks(server);

  // The Events extension (step 15): order.created and
  // sales.threshold_reached (src/schemas/events.ts), by poll and webhook.
  // list_recent_events reads the same events as a plain tool, for clients
  // without the extension.
  registerEvents(server);
  registerListRecentEvents(server);

  // Search by meaning (pgvector): the company's policies and catalogue,
  // cited, or an honest "not covered".
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  registerAddPolicyDocument(server); // admins only

  // The company: which ones the user is in, its settings, and its people.
  // The admin-only ones check the role themselves.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerUpdateCompanyPlaybook(server); // served as the company-playbook skill
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);

  // Step 20: billing. The plan changes only through Stripe's signed webhook
  // (POST /stripe/webhook in src/index.ts); this tool only gives a link to
  // Stripe's Checkout page.
  registerGetMyPlan(server); // any member; costs no credits
  registerUpgradePlan(server); // owners and admins only

  // The widgets (MCP Apps): pages the host shows with some tools' results.
  registerWidgetResources(server);

  // Skills over MCP: playbooks that teach the model how to use these tools
  // for a job, such as the monthly sales review (src/skills/).
  registerSkills(server);

  return server;
}
