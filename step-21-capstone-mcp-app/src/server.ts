import { McpServer } from "@modelcontextprotocol/server";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerFindProducts } from "./tools/find-products";
import { registerListStockLevels } from "./tools/list-stock-levels";
import { registerListSuppliers } from "./tools/list-suppliers";
import { registerListPurchaseOrders } from "./tools/list-purchase-orders";
import { registerGetPurchaseOrder } from "./tools/get-purchase-order";
import { registerRecordStockMovement } from "./tools/record-stock-movement";
import { registerCreatePurchaseOrder } from "./tools/create-purchase-order";
import { registerReceivePurchaseOrder } from "./tools/receive-purchase-order";
import { registerDecidePurchaseOrder } from "./tools/decide-purchase-order";
import { registerUpsertProduct } from "./tools/upsert-product";
import { registerUpsertSupplier } from "./tools/upsert-supplier";
import { registerSearchReturnRules } from "./tools/search-return-rules";
import { registerAddReturnRulesDocument } from "./tools/add-return-rules-document";
import { registerOpenReorderForm } from "./tools/open-reorder-form";
import { registerShowInventoryDashboard } from "./tools/show-inventory-dashboard";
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
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server); // managers only
  registerListCompanyMembers(server); // managers only
  registerInviteMember(server); // managers only
  registerRemoveMember(server); // managers only

  // Stock, products and suppliers. Anyone reads and records movements;
  // managers change the catalog and the supplier list.
  registerFindProducts(server); // search by meaning, cites a SKU or abstains
  registerListStockLevels(server); // stock table widget
  registerListSuppliers(server);
  registerRecordStockMovement(server); // staff and managers
  registerUpsertProduct(server); // managers only
  registerUpsertSupplier(server); // managers only

  // Purchase orders. Anyone submits and receives; managers approve, reject
  // and cancel, each confirmed by the user. Instruction 6 adds the draft and
  // the approval Workflow.
  registerListPurchaseOrders(server);
  registerGetPurchaseOrder(server); // purchase-order card widget
  registerOpenReorderForm(server); // reorder form widget; its button calls create_purchase_order
  registerCreatePurchaseOrder(server);
  registerReceivePurchaseOrder(server);
  registerDecidePurchaseOrder(server); // approve, reject, cancel: managers only

  // Return rules, searchable by meaning (cites document and lines, or abstains).
  registerSearchReturnRules(server);
  registerAddReturnRulesDocument(server); // managers only

  // The overview: KPI dashboard widget.
  registerShowInventoryDashboard(server);

  // The four widget pages (MCP Apps), as ui:// resources (src/widgets/resources.ts).
  registerWidgetResources(server);

  return server;
}
