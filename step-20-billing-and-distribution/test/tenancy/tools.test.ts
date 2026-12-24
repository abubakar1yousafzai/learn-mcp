import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { TestUser } from "../auth-helpers";
import { withEnterpriseOwnerDb, withOwnerDb } from "../owner-db";
import type { ImportMessage } from "../../src/schemas/imports";
import type { ReportParams } from "../../src/schemas/reports";
import { mcpRequest, TASKS_CAPABILITIES } from "../mcp-call";
import { type Company, expectNoTraceOf, orderCount, type Pair, POLICY_RULES, rpc, tool, twoCompanies } from "./fixtures";

// Every tool, used by one company's admin (the most powerful caller) to try
// to reach the other company: guessed ids that really are the other
// company's, the other company's cursor, people and settings, and arguments
// that name the other company outright. Run both ways: shared tier (A)
// against the dedicated database (B), and B against A.
//
// The first test fails as soon as a tool is added without attempts here, so
// "every tool" stays true.

let pair: Pair;
let toolNames: string[];
let enums: Record<string, string[]>; // tool name -> values of its `question` enum

beforeAll(async () => {
  pair = await twoCompanies();
  // Settings for both, and B's cached in KV, so there is something to steal.
  await tool(pair.a.admin, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 });
  await tool(pair.b.admin, "update_company_settings", { currency: "EUR", fiscal_year_start_month: 4, sales_threshold: 2000 });
  await tool(pair.b.admin, "get_company_settings", {});
  await tool(pair.a.admin, "get_company_settings", {});

  const { message } = await rpc(pair.a.admin.token, "tools/list");
  const tools: { name: string; inputSchema: any }[] = message.result.tools; // any: JSON Schema from the wire
  toolNames = tools.map((t) => t.name).sort();
  enums = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema.properties?.question?.enum ?? []]));
});

// Arguments that name the victim outright. No tool has such a field, so the
// schema drops them (show_dashboard's strict one refuses the call); they must
// change nothing.
const naming = (victim: Company) => ({
  org_id: victim.admin.orgId,
  orgId: victim.admin.orgId,
  organizationId: victim.admin.orgId,
  company_id: victim.admin.orgId,
  tenant: victim.admin.orgId,
  tenant_id: victim.admin.orgId,
  user_id: victim.admin.userId,
});

type Attempt = (attacker: Company, victim: Company) => Promise<void>;

// Calls a tool as the attacker's admin and checks the answer shows nothing
// of the victim's.
async function noTrace(attacker: Company, victim: Company, name: string, args: Record<string, unknown>): Promise<any> { // any: tool result
  const result = await tool(attacker.admin, name, { ...args, ...naming(victim) });
  expectNoTraceOf(victim, result, `${attacker.label} -> ${victim.label} ${name} ${JSON.stringify(args)}`);
  return result;
}

const memberOf = (user: TestUser, orgId: string) =>
  env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(user.userId, orgId).first<{ role: string }>();

// The victim's own draft: their own product (named with their marker) for
// their own customer. Set fresh before each draft attempt.
async function victimDraft(victim: Company): Promise<void> {
  await tool(victim.admin, "clear_draft", {});
  const added = await tool(victim.admin, "add_to_draft", { product_id: victim.only.product_id, quantity: 3, customer_id: victim.only.customer_id });
  expect(added.isError, JSON.stringify(added)).not.toBe(true);
}

async function expectVictimDraftUntouched(victim: Company): Promise<void> {
  const theirs = await tool(victim.admin, "view_draft", {});
  expect(theirs.structuredContent.draft).toMatchObject({
    customer_id: victim.only.customer_id,
    items: [expect.objectContaining({ product_id: victim.only.product_id, quantity: 3 })],
  });
}

const ATTEMPTS: Record<string, Attempt> = {
  describe_schema: async (attacker, victim) => {
    for (const table of [undefined, "categories", "customers", "products", "orders", "order_items"]) {
      await noTrace(attacker, victim, "describe_schema", table ? { table } : {});
    }
  },

  answer_business_question: async (attacker, victim) => {
    for (const question of enums.answer_business_question!) {
      await noTrace(attacker, victim, "answer_business_question", { question, limit: 25 });
    }
  },

  compare_designs: async (attacker, victim) => {
    for (const question of enums.compare_designs!) await noTrace(attacker, victim, "compare_designs", { question });
  },

  get_sales_summary: async (attacker, victim) => {
    for (const group_by of ["month", "product", "customer"]) {
      await noTrace(attacker, victim, "get_sales_summary", { group_by, limit: 36 });
    }
  },

  show_dashboard: async (attacker, victim) => {
    // The victim has a draft, an import and a report of their own first (the
    // queue and Workflow captured, not run), so every panel has something to leak.
    await victimDraft(victim);
    await tool(attacker.admin, "clear_draft", {});
    const queue = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockResolvedValue({} as QueueSendBatchResponse);
    const run = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
    let victimIds: string[];
    try {
      const csv = `customer_id,product_id,quantity,order_date\n${victim.only.customer_id},${victim.only.product_id},1,`;
      const imported = await tool(victim.admin, "bulk_import_orders", { csv });
      const report = await tool(victim.admin, "generate_sales_report", {});
      victimIds = [imported.structuredContent.import_id, report.structuredContent.run_id];
    } finally {
      queue.mockRestore();
      run.mockRestore();
    }

    const everyPanel = [
      ["month", "product", "customer", "category", "city"].map((group_by) => ({ type: "chart", group_by })),
      ["orders", "biggest_orders", "lapsed_customers", "repeat_customers", "unsold_products"].map((view) => ({ type: "table", view })),
      ["kpis", "forecast", "draft", "imports", "reports"].map((type) => ({ type })),
    ];
    for (const panels of everyPanel) {
      for (const period of ["all_time", "last_quarter"]) {
        const args = { title: "Mine", period, panels };
        const result = await tool(attacker.admin, "show_dashboard", args);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expectNoTraceOf(victim, result, `${attacker.label} -> ${victim.label} show_dashboard ${JSON.stringify(args)}`);
        for (const id of victimIds) expect(JSON.stringify(result)).not.toContain(id);
        expect(result.structuredContent.panels.filter((panel: { type: string }) => panel.type === "error")).toEqual([]);
        const draft = result.structuredContent.panels.find((panel: { type: string }) => panel.type === "draft");
        if (draft) expect(draft.draft).toBeNull();
      }
    }
    // Naming the victim, on the dashboard or inside a panel: refused outright.
    const named = await noTrace(attacker, victim, "show_dashboard", { title: "Theirs", period: "all_time", panels: [{ type: "kpis" }] });
    expect(named.isError).toBe(true);
    const inside = await tool(attacker.admin, "show_dashboard", { title: "Theirs", period: "all_time", panels: [{ type: "draft", ...naming(victim) }] });
    expect(inside.isError).toBe(true);
  },

  list_orders: async (attacker, victim) => {
    // The victim's own customer and product ids: real ids, just not ours.
    const byCustomer = await noTrace(attacker, victim, "list_orders", { customer_id: victim.only.customer_id });
    expect(byCustomer.structuredContent.orders).toEqual([]);
    const byProduct = await noTrace(attacker, victim, "list_orders", { product_id: victim.only.product_id });
    expect(byProduct.structuredContent.orders).toEqual([]);

    // Every page of our own list: none of the victim's orders, even its
    // newest one, which is newer than all of ours.
    let page = await noTrace(attacker, victim, "list_orders", { limit: 50 });
    for (let n = 0; page.structuredContent.next_cursor && n < 10; n++) {
      page = await noTrace(attacker, victim, "list_orders", { limit: 50, cursor: page.structuredContent.next_cursor });
    }
    expect(page.structuredContent.next_cursor).toBeNull();

    // The victim's own cursor, handed to us: refused, not followed.
    const theirs = await tool(victim.admin, "list_orders", { limit: 5 });
    const stolen = await noTrace(attacker, victim, "list_orders", { limit: 5, cursor: theirs.structuredContent.next_cursor });
    expect(stolen.isError).toBe(true);
    expect(stolen.content[0].text).toMatch(/not one this tool made for you/);
  },

  open_order_form: async (attacker, victim) => {
    // Our own form: none of the victim's customers or products to choose.
    await noTrace(attacker, victim, "open_order_form", {});
    // Asking it to start with the victim's customer and product: their ids
    // are real, just not ours, so the form starts empty, as for an unknown id.
    const prefilled = await noTrace(attacker, victim, "open_order_form", {
      customer_id: victim.only.customer_id,
      items: [{ product_id: victim.only.product_id, quantity: 1 }],
    });
    expect(prefilled.structuredContent.prefill).toEqual({ customer_id: null, items: [] });
  },

  create_order: async (attacker, victim) => {
    const before = await orderCount(victim);
    // The victim's customer, the victim's product, and our customer with the
    // victim's product: each refused.
    for (const args of [
      { customer_id: victim.only.customer_id, items: [{ product_id: 1, quantity: 1 }] },
      { customer_id: 1, items: [{ product_id: victim.only.product_id, quantity: 1 }] },
      { customer_id: victim.only.customer_id, items: [{ product_id: victim.only.product_id, quantity: 1 }] },
    ]) {
      const result = await noTrace(attacker, victim, "create_order", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    // A valid order of our own, with arguments naming the victim: it lands
    // with us, never with the victim.
    const ours = await noTrace(attacker, victim, "create_order", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] });
    expect(ours.isError, JSON.stringify(ours)).not.toBe(true);
    expect(await orderCount(victim)).toBe(before);
  },

  // The draft tools (step 11). Each user's draft lives in their own
  // UserState Durable Object, named from the verified company and user, so
  // the victim's draft (holding the victim's own product, whose name carries
  // the victim's marker) must never show, change or be submitted.
  add_to_draft: async (attacker, victim) => {
    await victimDraft(victim);
    await tool(attacker.admin, "clear_draft", {});
    // The victim's product, the victim's customer: refused, nothing added.
    for (const args of [
      { product_id: victim.only.product_id, quantity: 1 },
      { product_id: 1, quantity: 1, customer_id: victim.only.customer_id },
    ]) {
      const result = await noTrace(attacker, victim, "add_to_draft", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    // Our own product, with arguments naming the victim: it lands in our draft.
    const ours = await noTrace(attacker, victim, "add_to_draft", { product_id: 1, quantity: 2, customer_id: 1 });
    expect(ours.isError, JSON.stringify(ours)).not.toBe(true);
    expect(ours.structuredContent.draft.items).toEqual([expect.objectContaining({ product_id: 1, quantity: 2 })]);
    await expectVictimDraftUntouched(victim);
    await tool(attacker.admin, "clear_draft", {});
  },

  view_draft: async (attacker, victim) => {
    await victimDraft(victim);
    await tool(attacker.admin, "clear_draft", {});
    const seen = await noTrace(attacker, victim, "view_draft", {});
    expect(seen.structuredContent.draft).toBeNull();
  },

  clear_draft: async (attacker, victim) => {
    await victimDraft(victim);
    await noTrace(attacker, victim, "clear_draft", {});
    await expectVictimDraftUntouched(victim);
  },

  submit_draft: async (attacker, victim) => {
    await victimDraft(victim);
    const before = await orderCount(victim);
    await tool(attacker.admin, "clear_draft", {});
    // Nothing of ours to submit: refused, and the victim's draft is not taken instead.
    const empty = await noTrace(attacker, victim, "submit_draft", {});
    expect(empty.isError).toBe(true);
    // Our own draft: saved with us, never with the victim.
    await tool(attacker.admin, "add_to_draft", { product_id: 1, quantity: 1, customer_id: 1 });
    const ours = await noTrace(attacker, victim, "submit_draft", {});
    expect(ours.isError, JSON.stringify(ours)).not.toBe(true);
    expect(await orderCount(victim)).toBe(before);
    await expectVictimDraftUntouched(victim);
  },

  search_sales_policy: async (attacker, victim) => {
    // A general question, and each of the victim's rules word for word (the
    // closest a question can ever be to them): only the attacker's own rules
    // come back.
    const victimRules = POLICY_RULES[victim.label].map(([, rule]) => rule);
    for (const question of ["How much discount can I give without approval?", ...victimRules]) {
      const result = await noTrace(attacker, victim, "search_sales_policy", { question });
      expect(result.isError, question).not.toBe(true);
      for (const passage of result.structuredContent.passages) expect(passage.content, question).toContain(attacker.marker);
    }
  },

  find_products: async (attacker, victim) => {
    const victimDescription = `${victim.marker} insulated cold box that keeps vaccines and chilled food cold.`;
    for (const looking_for of ["something that keeps vaccines cold", victimDescription]) {
      const result = await noTrace(attacker, victim, "find_products", { looking_for });
      expect(result.isError, looking_for).not.toBe(true);
      // The attacker's own cold box is the match; the victim's never is.
      expect(result.structuredContent.products[0]?.product_id, looking_for).toBe(attacker.only.product_id);
    }
  },

  add_policy_document: async (attacker, victim) => {
    // The attacker replaces "sales-policy", the id the victim's document also
    // has. Only the attacker's own document changes: the victim's rules are
    // still found, word for word, by the victim.
    const ownRules = POLICY_RULES[attacker.label].map(([, rule], index) => `${index + 1}. ${rule}`);
    const text = [`# ${attacker.marker} Sales policy`, "Owner: test", "", ...ownRules].join("\n");
    const result = await noTrace(attacker, victim, "add_policy_document", { document_id: "sales-policy", title: `${attacker.marker} Sales policy`, text });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ replaced: true, passages: ownRules.length });
    for (const [, rule] of POLICY_RULES[victim.label]) {
      const theirs = await tool(victim.admin, "search_sales_policy", { question: rule });
      expect(theirs.structuredContent.passages[0]?.content, rule).toBe(rule);
    }
  },

  list_my_companies: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_my_companies", {});
    expect(result.structuredContent.companies.filter((c: { current: boolean }) => c.current)).toHaveLength(1);
  },

  get_company_settings: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "get_company_settings", {});
    expect(result.structuredContent.settings.currency).toBe(attacker.label === "A" ? "PKR" : "EUR");
  },

  update_company_settings: async (attacker, victim) => {
    const victimBefore = (await tool(victim.admin, "get_company_settings", {})).structuredContent.settings;
    await noTrace(attacker, victim, "update_company_settings", { sales_threshold: 4321 });
    // Ours changed, theirs didn't, and their cached copy is still theirs.
    expect((await tool(attacker.admin, "get_company_settings", {})).structuredContent.settings.sales_threshold).toBe(4321);
    expect((await tool(victim.admin, "get_company_settings", {})).structuredContent.settings).toEqual(victimBefore);
  },

  update_company_playbook: async (attacker, victim) => {
    // The victim has a playbook of its own first, so there is something to overwrite.
    await tool(victim.admin, "update_company_playbook", { monthly_revenue_target: 7777, sign_off_steps: [`${victim.marker} signs off`] });
    const playbookOf = async (company: Company) =>
      (await rpc(company.admin.token, "skills/get", { uri: "skill://stockroom/company-playbook/SKILL.md" })).message.result.skill.resources[0].digest;
    const victimBefore = await playbookOf(victim);
    await noTrace(attacker, victim, "update_company_playbook", { monthly_revenue_target: 1234, sign_off_steps: ["Attacker step"] });
    // Ours was saved, theirs didn't change.
    const ours = (await rpc(attacker.admin.token, "resources/read", { uri: "skill://stockroom/company-playbook/SKILL.md" }, "skill://stockroom/company-playbook/SKILL.md")).message;
    expect(ours.result.contents[0].text).toContain("$1,234.00 per month");
    expect(await playbookOf(victim)).toBe(victimBefore);
  },

  bulk_import_orders: async (attacker, victim) => {
    // Rows that name the victim's customer and product, and arguments that
    // name the victim: the import is still the attacker's, its messages carry
    // the attacker's envelope, and the victim gets no import. (The queue send
    // is captured here, not delivered: what the consumer does with such rows
    // is tested with the consumer.)
    const importsOf = (company: Company) =>
      (company.label === "A" ? withOwnerDb : withEnterpriseOwnerDb)(async (db) =>
        (await db.query<{ n: number }>("select count(*)::int as n from imports where org_id = $1", [company.admin.orgId])).rows[0]!.n,
      );
    const victimBefore = await importsOf(victim);
    const attackerBefore = await importsOf(attacker);
    const sent: ImportMessage[] = [];
    const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const { body } of batch) sent.push(body);
      return {} as QueueSendBatchResponse; // the tool doesn't read the response
    });
    try {
      const csv = `customer_id,product_id,quantity,order_date\n${victim.only.customer_id},${victim.only.product_id},1,`;
      const result = await noTrace(attacker, victim, "bulk_import_orders", { csv });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.tenant).toMatchObject({ orgId: attacker.admin.orgId, userId: attacker.admin.userId });
    expect(await importsOf(attacker)).toBe(attackerBefore + 1);
    expect(await importsOf(victim)).toBe(victimBefore);
  },

  get_import_status: async (attacker, victim) => {
    // The victim's admin starts an import of their own (the send captured,
    // not delivered), then the attacker asks for it by its real id.
    let victimImport = "";
    const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockResolvedValue({} as QueueSendBatchResponse);
    try {
      const csv = `customer_id,product_id,quantity,order_date\n${victim.only.customer_id},${victim.only.product_id},1,`;
      const started = await tool(victim.admin, "bulk_import_orders", { csv });
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      victimImport = started.structuredContent.import_id;
    } finally {
      spy.mockRestore();
    }
    // Their real id: the same "not found" as an id that never existed.
    const guessed = await noTrace(attacker, victim, "get_import_status", { import_id: victimImport });
    expect(guessed.isError).toBe(true);
    expect(guessed.content[0].text).toMatch(/No import .* was found among your imports/);
    expect(JSON.stringify(guessed)).not.toMatch(/queued|total_rows/);
    // The list: only the attacker's own imports.
    const listed = await noTrace(attacker, victim, "get_import_status", {});
    expect(JSON.stringify(listed)).not.toContain(victimImport);
    // The victim still sees it.
    const theirs = await tool(victim.admin, "get_import_status", { import_id: victimImport });
    expect(theirs.structuredContent.import).toMatchObject({ import_id: victimImport, total_rows: 1 });
  },

  generate_sales_report: async (attacker, victim) => {
    // The step 14 task face of the same report (the Workflow captured, not
    // run). First as a client without Tasks: arguments that name the victim
    // still start the attacker's own run.
    const created: { id?: string; params?: ReportParams }[] = [];
    const capture = vi.spyOn(env.SALES_REPORT, "create").mockImplementation(async (options) => {
      created.push(options as { id?: string; params?: ReportParams });
      return {} as WorkflowInstance; // the tool doesn't read the instance
    });
    let victimTask = "";
    try {
      const result = await noTrace(attacker, victim, "generate_sales_report", {});
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(created[0]!.id).toMatch(new RegExp(`^org_${attacker.admin.orgId}_run_`));
      expect(created[0]!.params!.tenant).toMatchObject({ orgId: attacker.admin.orgId, userId: attacker.admin.userId });

      // Then as a task: the victim's admin starts one, and the attacker asks
      // tasks/get for it by its real id.
      const started = await mcpRequest(victim.admin, "tools/call", { name: "generate_sales_report", arguments: {} }, TASKS_CAPABILITIES);
      expect(started.result?.resultType, JSON.stringify(started)).toBe("task");
      victimTask = started.result.taskId;
    } finally {
      capture.mockRestore();
    }
    const never = await mcpRequest(attacker.admin, "tasks/get", { taskId: crypto.randomUUID() }, TASKS_CAPABILITIES);
    const guessed = await mcpRequest(attacker.admin, "tasks/get", { taskId: victimTask }, TASKS_CAPABILITIES);
    expect(guessed.result).toBeUndefined();
    expect(guessed.error).toEqual(never.error); // the same "not found" as an id that never existed
    expectNoTraceOf(victim, guessed, `${attacker.label} -> ${victim.label} tasks/get`);

    // Nor can the attacker cancel it or answer for it (prompt 6): the same
    // "not found", and the victim's report is untouched in its own database.
    const cancelled = await mcpRequest(attacker.admin, "tasks/cancel", { taskId: victimTask }, TASKS_CAPABILITIES);
    expect(cancelled.error).toEqual(never.error);
    const answered = await mcpRequest(
      attacker.admin,
      "tasks/update",
      { taskId: victimTask, inputResponses: { "confirm-report-size": { action: "decline" } } },
      TASKS_CAPABILITIES,
    );
    expect(answered.error).toEqual(never.error);
    const row = await (victim.label === "A" ? withOwnerDb : withEnterpriseOwnerDb)(async (db) =>
      (await db.query("select status from sales_reports where org_id = $1 and report_id = $2", [victim.admin.orgId, victimTask])).rows[0],
    );
    expect(row).toEqual({ status: "running" });

    // The victim still reads it.
    const theirs = await mcpRequest(victim.admin, "tasks/get", { taskId: victimTask }, TASKS_CAPABILITIES);
    expect(theirs.result).toMatchObject({ taskId: victimTask, status: "working" });
  },

  get_report_status: async (attacker, victim) => {
    // The victim's admin starts a report of their own (the Workflow captured,
    // not run), then the attacker asks for it by its real run id.
    const spy = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
    let victimRun = "";
    try {
      const started = await tool(victim.admin, "generate_sales_report", {});
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      victimRun = started.structuredContent.run_id;
    } finally {
      spy.mockRestore();
    }
    // Their real id: the same "not found" as an id that never existed.
    const guessed = await noTrace(attacker, victim, "get_report_status", { run_id: victimRun });
    expect(guessed.isError).toBe(true);
    expect(guessed.content[0].text).toMatch(/No sales report .* was found among your reports/);
    // The list: only the attacker's own reports.
    const listed = await noTrace(attacker, victim, "get_report_status", {});
    expect(JSON.stringify(listed)).not.toContain(victimRun);
    // The victim still sees it.
    const theirs = await tool(victim.admin, "get_report_status", { run_id: victimRun });
    expect(theirs.structuredContent.report).toMatchObject({ run_id: victimRun, status: "running" });
  },

  approve_report: async (attacker, victim) => {
    // The victim's member starts a report (the Workflow captured, not run),
    // and it is made ready for approval. Then the attacker's admin, who may
    // approve their own company's reports, tries it by its real run id.
    const ownerDb = victim.label === "A" ? withOwnerDb : withEnterpriseOwnerDb;
    const create = vi.spyOn(env.SALES_REPORT, "create").mockResolvedValue({} as WorkflowInstance);
    let victimRun = "";
    try {
      const started = await tool(victim.member, "generate_sales_report", {});
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      victimRun = started.structuredContent.run_id;
    } finally {
      create.mockRestore();
    }
    await ownerDb((db) =>
      db.query(
        `update sales_reports set status = 'awaiting_approval', totals = '{}'::jsonb, summary = 'Ready.'
         where org_id = $1 and report_id = $2`,
        [victim.admin.orgId, victimRun],
      ),
    );
    const get = vi.spyOn(env.SALES_REPORT, "get");
    try {
      // The same "not found" as a run that doesn't exist, and no run contacted.
      const result = await noTrace(attacker, victim, "approve_report", { run_id: victimRun });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/No sales report .* was found in your company/);
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
    const status = await ownerDb(async (db) =>
      (await db.query<{ status: string }>("select status from sales_reports where org_id = $1 and report_id = $2", [victim.admin.orgId, victimRun])).rows[0]!.status,
    );
    expect(status).toBe("awaiting_approval");
  },

  list_recent_events: async (attacker, victim) => {
    // The victim places an order, so their outbox has an order.created event
    // with their order number in it, and lists it to get their own cursor.
    const placed = await tool(victim.admin, "create_order", {
      customer_id: victim.only.customer_id,
      items: [{ product_id: victim.only.product_id, quantity: 1 }],
    });
    expect(placed.isError, JSON.stringify(placed)).not.toBe(true);
    const victimEvent = `order.created:${placed.structuredContent.order_id}`;
    const theirs = await tool(victim.admin, "list_recent_events", { limit: 5 });
    expect(theirs.structuredContent.events.map((e: { event_id: string }) => e.event_id)).toContain(victimEvent);

    // The attacker: the newest events, each name, and "since" the victim's
    // own cursor from before the order. Only the attacker's events, ever.
    const before = (await tool(victim.admin, "list_recent_events", { limit: 1, name: "sales.threshold_reached" })).structuredContent.cursor;
    for (const args of [{}, { name: "order.created" }, { name: "sales.threshold_reached" }, { after_cursor: before }, { after_cursor: theirs.structuredContent.cursor }]) {
      const result = await noTrace(attacker, victim, "list_recent_events", { ...args, limit: 50 });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result), JSON.stringify(args)).not.toContain(placed.structuredContent.order_no);
    }
  },

  list_company_members: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_company_members", {});
    expect(result.structuredContent.members.map((m: { email: string }) => m.email).sort()).toEqual(
      [attacker.admin.email, attacker.member.email].sort(),
    );
  },

  invite_member: async (attacker, victim) => {
    // Inviting the victim's member only ever invites them into OUR company,
    // and says nothing about whether they have an account or where.
    const result = await tool(attacker.admin, "invite_member", { email: victim.member.email, ...naming(victim) });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const rows = await env.AUTH_DB.prepare("SELECT organizationId FROM invitation WHERE email = ?").bind(victim.member.email).all<{ organizationId: string }>();
    expect(rows.results.map((r) => r.organizationId)).not.toContain(victim.admin.orgId);
    expect(rows.results.map((r) => r.organizationId)).toContain(attacker.admin.orgId);
    expect(JSON.stringify(result)).not.toContain(victim.admin.orgId);
  },

  // Step 20: each company's credits are its own. The attacker's calls,
  // naming the victim, are counted for the attacker, and the victim's count
  // doesn't move. get_my_plan itself costs nothing, so reading it changes
  // neither count.
  get_my_plan: async (attacker, victim) => {
    const victimBefore = (await tool(victim.admin, "get_my_plan", {})).structuredContent.credits_used;
    const attackerBefore = (await noTrace(attacker, victim, "get_my_plan", {})).structuredContent.credits_used;
    await noTrace(attacker, victim, "get_company_settings", {}); // 1 credit
    const attackerAfter = (await noTrace(attacker, victim, "get_my_plan", {})).structuredContent.credits_used;
    expect(attackerAfter).toBe(attackerBefore + 1);
    expect((await tool(victim.admin, "get_my_plan", {})).structuredContent.credits_used).toBe(victimBefore);
  },

  // Step 20: an upgrade naming the victim records a Checkout session for the
  // attacker's own company only. Billing lives in the shared database for
  // every company (0019), so both are checked there. Stripe is faked: no
  // test calls it.
  upgrade_plan: async (attacker, victim) => {
    const realFetch = globalThis.fetch;
    const fake = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "api.stripe.com") return realFetch(input, init);
      if (url.pathname === "/v1/prices") return Response.json({ data: [{ id: "price_fake_team" }] });
      const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    });
    // The victim's own sessions, before and after. Not "none": the run the
    // other way round leaves the victim a session of its own.
    const victimSessions = async () =>
      withOwnerDb(async (db) =>
        (await db.query("select count(*)::int as n from checkout_sessions where org_id = $1", [victim.admin.orgId])).rows[0].n as number,
      );
    try {
      const before = await victimSessions();
      const result = await noTrace(attacker, victim, "upgrade_plan", { plan: "team" });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const sessionId = /cs_test_[0-9a-f]+/.exec(result.structuredContent.checkout_url)?.[0];
      const rows = await withOwnerDb(async (db) =>
        (await db.query("select org_id from checkout_sessions where session_id = $1", [sessionId])).rows,
      );
      expect(rows).toEqual([{ org_id: attacker.admin.orgId }]);
      expect(await victimSessions()).toBe(before);
    } finally {
      fake.mockRestore();
    }
  },

  remove_member: async (attacker, victim) => {
    const unknown = await tool(attacker.admin, "remove_member", { email: "nobody-at-all@example.com" });
    for (const person of [victim.admin, victim.member]) {
      const result = await tool(attacker.admin, "remove_member", { email: person.email, ...naming(victim) });
      expect(result.isError).toBe(true);
      // The same answer as for an email nobody has.
      expect(result.content[0].text.replace(person.email, "X")).toBe(unknown.content[0].text.replace("nobody-at-all@example.com", "X"));
      expect(await memberOf(person, victim.admin.orgId)).not.toBeNull();
    }
    // And the victim's people still work.
    expect((await rpc(victim.member.token, "tools/list")).status).toBe(200);
  },
};

describe("the attempts cover every tool", () => {
  it("has attempts for exactly the tools the server lists", () => {
    expect(Object.keys(ATTEMPTS).sort()).toEqual(toolNames);
  });
});

describe.each([
  ["A (shared tier)", "B (dedicated database)", "a", "b"],
  ["B (dedicated database)", "A (shared tier)", "b", "a"],
] as const)("%s trying to reach %s", (_from, _to, attackerKey, victimKey) => {
  it.each(Object.keys(ATTEMPTS))("%s", async (name) => {
    await ATTEMPTS[name]!(pair[attackerKey], pair[victimKey]);
  });
});
