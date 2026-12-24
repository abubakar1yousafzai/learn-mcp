// Step 20: what each tool call costs, in credits. A company's plan gives it a
// number of credits a month (Free 500, Team 10,000, Business 50,000; the
// plans table in db/migrations/0019_billing.sql), and src/billing/plan-check.ts
// takes the cost of every call from it before the tool runs.
//
// Weights follow what a call costs Stockroom to serve (Cloudflare and Neon):
//   0   always allowed, even at the limit: a user must always be able to see
//       their plan, upgrade it, and follow work already paid for
//   1   one small query
//   2   a write (a transaction, an audit row, maybe an event), or a Workers AI
//       embedding plus a vector search
//   3   the dashboard: several queries for one screen
//   5   a policy document: many embeddings
//   per row or per month: the two jobs whose size the caller chooses
//
// Every tool must be listed. enforcePlan stops the server at start-up if a
// tool is registered without a weight, so a new tool can't be free by mistake.

type Cost = number | ((args: Record<string, unknown>) => number);

// A report costs 5 credits for each month it covers (12 by default, so 60:
// 12% of the Free plan's month, which asks the user first).
export const REPORT_CREDITS_PER_MONTH = 5;
// An import costs 1 credit for each 20 rows (at least 1): its 1,000-row
// maximum is 50 credits, a tenth of the Free plan's month.
export const IMPORT_ROWS_PER_CREDIT = 20;

function reportCost(args: Record<string, unknown>): number {
  const months = typeof args.months === "number" && Number.isInteger(args.months) && args.months > 0 ? args.months : 12;
  return months * REPORT_CREDITS_PER_MONTH;
}

function importCost(args: Record<string, unknown>): number {
  // Rows after the header line. The tool checks the CSV itself; this only
  // counts lines, so a bad file costs what its size says.
  const lines = typeof args.csv === "string" ? args.csv.split(/\r?\n/).filter((line) => line.trim() !== "").length : 0;
  return Math.max(1, Math.ceil(Math.max(0, lines - 1) / IMPORT_ROWS_PER_CREDIT));
}

export const CREDITS: Readonly<Record<string, Cost>> = {
  // 0: see and change the plan, and follow work already started.
  get_my_plan: 0,
  upgrade_plan: 0,
  list_my_companies: 0,
  get_report_status: 0,
  get_import_status: 0,
  view_draft: 0,

  // 1: one small read.
  list_orders: 1,
  get_sales_summary: 1,
  describe_schema: 1,
  get_company_settings: 1,
  list_company_members: 1,
  list_recent_events: 1,
  open_order_form: 1,
  compare_designs: 1,

  // 2: writes, the business questions, and the two searches by meaning.
  answer_business_question: 2,
  create_order: 2,
  add_to_draft: 2,
  clear_draft: 2,
  submit_draft: 2,
  update_company_settings: 2,
  update_company_playbook: 2,
  invite_member: 2,
  remove_member: 2,
  approve_report: 2,
  find_products: 2,
  search_sales_policy: 2,

  // 3 and up.
  show_dashboard: 3,
  add_policy_document: 5,
  bulk_import_orders: importCost,
  generate_sales_report: reportCost,
};

export function hasCredits(tool: string): boolean {
  return Object.hasOwn(CREDITS, tool);
}

// The cost of one call, from its validated arguments.
export function creditsFor(tool: string, args: Record<string, unknown>): number {
  const cost = CREDITS[tool];
  if (cost === undefined) throw new Error(`No credit weight for tool ${tool} (src/billing/credits.ts).`);
  return typeof cost === "number" ? cost : cost(args);
}
