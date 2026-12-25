import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../db/seed";
import worker from "../src/index";
import type { ImportMessage } from "../src/schemas/imports";
import type { ReportOutcome, ReportParams } from "../src/schemas/reports";
import type { CompanyUsage } from "../src/state/company-usage";
import { workflowInstanceId } from "../src/tenant/names";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// Step 20, prompt 5: the usage limit under load, and what a cancellation does
// to work that is already queued. (The webhook and upgrade_plan attacks are in
// test/stripe-webhook.test.ts.) No test calls Stripe.

const QUEUE = "learn-mcp-step-20-order-imports";
const HEADER = "customer_id,product_id,quantity,order_date";
let nextMessageId = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

// The company's usage counter, as src/state/company-usage-client.ts names it.
const usageOf = (orgId: string) => (env.COMPANY_USAGE as DurableObjectNamespace<CompanyUsage>).getByName(`org:${orgId}`);

// Puts the company on a plan, as Stripe's webhook would leave it, and clears
// the plan the counter has cached so the next tool call reads it again.
async function setPlan(orgId: string, plan: "free" | "team" | "business", status: string): Promise<void> {
  await withOwnerDb((db) =>
    db.query(
      `insert into company_plans (org_id, plan_code, status) values ($1, $2, $3)
       on conflict (org_id) do update set plan_code = excluded.plan_code, status = excluded.status, updated_at = now()`,
      [orgId, plan, status],
    ),
  );
  await usageOf(orgId).forgetPlan({ orgId });
}

const orderCount = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId])).rows[0]!.n);

describe("the monthly usage limit", () => {
  it("twenty tool calls at once can't go past it: the Durable Object counts them one at a time", async () => {
    const boss = await signUpAndGetToken("Cora Concurrent");
    const before = (await callTool(boss, "get_my_plan", {})).structuredContent;
    expect(before.plan).toBe("free");

    // Fill the month to 10 credits short of the limit.
    await usageOf(boss.orgId).consume({ orgId: boss.orgId }, before.period, before.credits_limit - 10, before.credits_limit);

    // Twenty 1-credit calls, all sent at once, none waiting for another.
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(boss, "get_company_settings", {})));
    const passed = results.filter((r) => r.isError !== true);
    const refused = results.filter((r) => r.isError === true);
    expect(passed).toHaveLength(10);
    expect(refused).toHaveLength(10);
    for (const result of refused) {
      const text: string = result.content[0].text;
      expect(text).toMatch(/^402 Plan limit reached/);
      expect(text).toMatch(/Nothing was done/);
      // An admin gets a link that opens outside the chat, not a checkout in it.
      expect(text).toMatch(/\/billing\/upgrade\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
    }

    // Exactly at the limit, never over it, and a call that costs nothing still works.
    const after = await callTool(boss, "get_my_plan", {});
    expect(after.isError).not.toBe(true);
    expect(after.structuredContent).toMatchObject({ credits_used: before.credits_limit, credits_left: 0 });
  });
});

describe("a cancellation while work is queued", () => {
  it("stops a queued import at its next run-time check, without writing an order", async () => {
    const boss = await signUpAndGetToken("Ida Import-Cancelled");
    const { customerId, productId } = await withOwnerDb(async (db) => {
      await seedCompany(db, boss.orgId);
      return {
        customerId: (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [boss.orgId])).rows[0].customer_id,
        productId: (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [boss.orgId])).rows[0].product_id,
      };
    });
    await setPlan(boss.orgId, "team", "active");

    // Start the import on Team, and keep the messages it would queue.
    const messages: ImportMessage[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const { body } of batch) messages.push(body);
      return {} as QueueSendBatchResponse;
    });
    const started = await callTool(boss, "bulk_import_orders", { csv: [HEADER, `${customerId},${productId},1,`].join("\n") });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    expect(messages[0]?.plan).toBe("team");
    const importId: string = started.structuredContent.import_id;
    const ordersBefore = await orderCount(boss.orgId);

    // Stripe says the subscription ended while the rows waited in the queue.
    await setPlan(boss.orgId, "team", "canceled");

    const batch = createMessageBatch(
      QUEUE,
      messages.map((body) => ({ id: `msg-${nextMessageId++}`, timestamp: new Date(), attempts: 1, body })),
    );
    await worker.queue!(batch as MessageBatch<unknown>);
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);

    expect(await orderCount(boss.orgId)).toBe(ordersBefore);
    const row = await withOwnerDb(
      async (db) => (await db.query("select status, reason from imports where org_id = $1 and import_id = $2", [boss.orgId, importId])).rows[0],
    );
    expect(row).toMatchObject({ status: "refused", reason: expect.stringMatching(/team plan, which has ended/) });
  });

  it("stops a queued report at its next run-time check, without saving it", async () => {
    const boss = await signUpAndGetToken("Rhea Report-Cancelled");
    await withOwnerDb((db) => seedCompany(db, boss.orgId));
    await setPlan(boss.orgId, "team", "active");

    // A run started on Team, built the way generate_sales_report builds it,
    // and the subscription cancelled before Workflows gets to it.
    const params: ReportParams = {
      tenant: { orgId: boss.orgId, userId: boss.userId, requestId: `test-${crypto.randomUUID()}` },
      reportId: crypto.randomUUID(),
      periodStart: "2025-12-01",
      periodEnd: "2026-12-01",
      plan: "team",
    };
    await setPlan(boss.orgId, "team", "canceled");

    const run = await (env.SALES_REPORT as Workflow<ReportParams>).create({ id: workflowInstanceId(boss.orgId, params.reportId), params });
    let status = await run.status();
    for (let i = 0; i < 80 && status.status !== "complete"; i++) {
      if (status.status === "errored" || status.status === "terminated") throw new Error(`The run ${status.status}: ${JSON.stringify(status.error)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      status = await run.status();
    }
    expect(status.status).toBe("complete");
    expect(status.output as ReportOutcome).toMatchObject({ status: "refused", reason: expect.stringMatching(/team plan, which has ended/) });

    const row = await withOwnerDb(
      async (db) =>
        (await db.query("select status, reason, totals from sales_reports where org_id = $1 and report_id = $2", [boss.orgId, params.reportId])).rows[0],
    );
    expect(row).toMatchObject({ status: "refused", totals: null, reason: expect.stringMatching(/Nothing was saved/) });
  });

  it("lets queued work finish when the plan is still the one it started on", async () => {
    const boss = await signUpAndGetToken("Tara Team-Still");
    const { customerId, productId } = await withOwnerDb(async (db) => {
      await seedCompany(db, boss.orgId);
      return {
        customerId: (await db.query("select customer_id from customers where org_id = $1 order by customer_id limit 1", [boss.orgId])).rows[0].customer_id,
        productId: (await db.query("select product_id from products where org_id = $1 order by product_id limit 1", [boss.orgId])).rows[0].product_id,
      };
    });
    await setPlan(boss.orgId, "team", "active");
    const messages: ImportMessage[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const { body } of batch) messages.push(body);
      return {} as QueueSendBatchResponse;
    });
    const started = await callTool(boss, "bulk_import_orders", { csv: [HEADER, `${customerId},${productId},1,`].join("\n") });
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const ordersBefore = await orderCount(boss.orgId);

    const batch = createMessageBatch(
      QUEUE,
      messages.map((body) => ({ id: `msg-${nextMessageId++}`, timestamp: new Date(), attempts: 1, body })),
    );
    await worker.queue!(batch as MessageBatch<unknown>);
    expect(await orderCount(boss.orgId)).toBe(ordersBefore + 1);
  });
});
