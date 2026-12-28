import { beforeAll, describe, expect, it } from "vitest";
import { expectNoTraceOf, type Pair, settingsRow, tool, twoCompanies } from "./tenancy/fixtures";

// Integration tests over MCP, as test users signed in through the real OAuth
// flow. Every call goes through /mcp: token check, scopes, Zod validation,
// the tenant module and row-level security, as a client's would.
//
// Three people, so both kinds of "my data" are covered:
//   Ana   (A's manager)  does the work
//   Amir  (A's staff)    same company, other user: sees company data (the
//                        settings, the people), but can't change them
//   Bilal (B's manager)  other company: sees nothing of A
//
// test/tenancy/ proves the same per tool, for every tool; this file tells it
// as one story, then the inventory chapter: Amir records stock and orders,
// Ana decides, Amir receives, and Bilal sees none of it. Instruction 6 adds
// the user's own PO draft.

let p: Pair;

beforeAll(async () => {
  p = await twoCompanies();
  // Ana changes A's settings (company data).
  const saved = await tool(p.a.manager, "update_company_settings", { default_lead_time_days: 14 });
  expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
}, 120_000);

describe("Ana sees her own work", () => {
  it("the settings she saved, and her company's people", async () => {
    const settings = await tool(p.a.manager, "get_company_settings", {});
    expect(settings.structuredContent.settings).toMatchObject({ currency: p.a.settings.currency, default_lead_time_days: 14 });
    const people = await tool(p.a.manager, "list_company_members", {});
    expect(people.structuredContent.members.map((m: { email: string }) => m.email).sort()).toEqual([p.a.manager.email, p.a.staff.email].sort());
  });
});

describe("Amir, same company, sees company data but can't change it", () => {
  it("reads the company's settings, Ana's change included", async () => {
    const settings = await tool(p.a.staff, "get_company_settings", {});
    expect(settings.structuredContent.settings.default_lead_time_days).toBe(14);
  });

  it("is refused the manager tools, and nothing changes", async () => {
    for (const [name, args] of [
      ["update_company_settings", { po_reminder_days: 20 }],
      ["list_company_members", {}],
      ["invite_member", { email: "someone-new@example.com" }],
      ["remove_member", { email: p.a.manager.email }],
    ] as const) {
      const result = await tool(p.a.staff, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).toMatch(/^403 Forbidden: only managers/);
    }
    expect((await settingsRow(p.a))?.po_reminder_days).toBe(p.a.settings.po_reminder_days);
  });
});

describe("Bilal, another company, sees nothing of A", () => {
  it("his own settings and people only", async () => {
    const settings = await tool(p.b.manager, "get_company_settings", {});
    expect(settings.structuredContent.settings.currency).toBe(p.b.settings.currency);
    expectNoTraceOf(p.a, settings, "Bilal's settings");

    const people = await tool(p.b.manager, "list_company_members", {});
    expectNoTraceOf(p.a, people, "Bilal's people");
    const companies = await tool(p.b.manager, "list_my_companies", {});
    expectNoTraceOf(p.a, companies, "Bilal's companies");
  });
});

// Company A's sample set (db/sample-data.ts): CUP-12 starts at 25 plus a
// received 20; LID-12, BOX-M and ICE-PK start at or below their reorder
// point; PO-1 received, PO-2 approved and late, PO-3 submitted.
describe("the inventory chapter", () => {
  const key = crypto.randomUUID();

  it("Amir sees what is running low", async () => {
    const low = await tool(p.a.staff, "list_stock_levels", { low_only: true });
    expect(low.structuredContent.levels.map((l: { sku: string }) => l.sku)).toEqual(["BOX-M", "ICE-PK", "LID-12"]);
  });

  it("Amir takes 5 cups out, and a retry with the same key counts once", async () => {
    const args = { sku: "CUP-12", kind: "issue", quantity: 5, reason: "order for a cafe", idempotency_key: key };
    const first = await tool(p.a.staff, "record_stock_movement", args);
    expect(first.structuredContent).toMatchObject({ recorded: true, change: -5, on_hand_before: 45, on_hand: 40, replayed: false });
    const retry = await tool(p.a.staff, "record_stock_movement", args);
    expect(retry.structuredContent).toMatchObject({ change: -5, on_hand: 40, replayed: true });
  });

  it("stock can't go below zero", async () => {
    const result = await tool(p.a.staff, "record_stock_movement", {
      sku: "CUP-12", kind: "issue", quantity: 41, reason: "too many", idempotency_key: crypto.randomUUID(),
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Only 40 of CUP-12 on hand/);
  });

  let po: number;
  it("Amir orders lids; he can't approve his own order", async () => {
    const suppliers = await tool(p.a.staff, "list_suppliers", {});
    const bluewave = suppliers.structuredContent.suppliers.find((s: { name: string }) => s.name === "Bluewave Packaging");
    const created = await tool(p.a.staff, "create_purchase_order", { supplier_id: bluewave.supplier_id, lines: [{ sku: "LID-12", quantity: 20 }] });
    expect(created.structuredContent).toEqual({ po_number: 4, status: "submitted" });
    po = created.structuredContent.po_number;
    const refused = await tool(p.a.staff, "approve_purchase_order", { po_number: po });
    expect(refused.content[0].text).toMatch(/^403 Forbidden: only managers/);
  });

  it("Ana approves it, Amir receives it, and receiving twice adds nothing", async () => {
    const approved = await tool(p.a.manager, "approve_purchase_order", { po_number: po });
    expect(approved.structuredContent).toEqual({ po_number: po, status: "approved" });
    const received = await tool(p.a.staff, "receive_purchase_order", { po_number: po });
    expect(received.structuredContent).toEqual({ po_number: po, units_received: 20, already_received: false });
    const again = await tool(p.a.staff, "receive_purchase_order", { po_number: po });
    expect(again.structuredContent.already_received).toBe(true);
    const lids = await tool(p.a.staff, "find_products", { looking_for: "LID-12" });
    expect(lids.structuredContent.products[0]).toMatchObject({ sku: "LID-12", on_hand: 28 });
    // A received order can't be cancelled.
    const cancel = await tool(p.a.manager, "cancel_purchase_order", { po_number: po });
    expect(cancel.content[0].text).toMatch(/is received, so it can't be cancelled/);
  });

  it("Ana rejects PO-3 with a reason Amir can read, and sees PO-2 is late", async () => {
    await tool(p.a.manager, "reject_purchase_order", { po_number: 3, reason: "Lids are covered by PO-4." });
    const order = await tool(p.a.staff, "get_purchase_order", { po_number: 3 });
    expect(order.structuredContent.order).toMatchObject({ status: "rejected", decision_reason: "Lids are covered by PO-4." });
    const late = await tool(p.a.manager, "list_purchase_orders", { show: "late" });
    expect(late.structuredContent.orders.map((o: { po_number: number }) => o.po_number)).toEqual([2]);
    expect(late.content[0].text).toContain(`Amounts are in ${p.a.settings.currency}.`);
  });

  it("the dashboard agrees with all of it, in A's currency", async () => {
    const shown = await tool(p.a.manager, "show_inventory_dashboard", {});
    const d = shown.structuredContent;
    expect(d.currency).toBe(p.a.settings.currency);
    // The text carries the figures and the currency on its own (M3, M4).
    expect(shown.content[0].text).toContain(`Amounts are in ${p.a.settings.currency}.`);
    expect(shown.content[0].text).toMatch(/Give the user these figures in your reply too/);
    // LID-12 was restocked by PO-4; BOX-M and ICE-PK are still low.
    expect(d.low.map((l: { sku: string }) => l.sku)).toEqual(["BOX-M", "ICE-PK"]);
    expect(d.orders).toMatchObject({ waiting: 0, late: 1, open: 1 });
    expect(d.late.map((o: { po_number: number }) => o.po_number)).toEqual([2]);
    // The reorder form starts with the low products of one supplier at their
    // reorder quantity: BOX-M (Bluewave) and ICE-PK (ColdChain) tie, and the
    // first supplier added wins the tie.
    const form = (await tool(p.a.staff, "open_reorder_form", {})).structuredContent;
    expect(form.prefill.lines).toEqual([{ sku: "BOX-M", quantity: 200 }]);
    expect(form.products.slice(0, 2).map((x: { sku: string }) => x.sku)).toEqual(["BOX-M", "ICE-PK"]);
  });

  it("Amir finds products by meaning and return rules with a citation", async () => {
    const cold = await tool(p.a.staff, "find_products", { looking_for: "something to keep food cold" });
    expect(cold.structuredContent.products.map((x: { sku: string }) => x.sku)).toContain("ICE-PK");
    const rules = await tool(p.a.staff, "search_return_rules", { question: "A parcel arrived crushed. How long do we have to tell them?" });
    expect(rules.structuredContent.abstained).toBe(false);
    expect(rules.structuredContent.passages[0]).toMatchObject({ title: "Customer returns", first_line: 6 });
  });

  it("Bilal sees none of it", async () => {
    for (const [name, args] of [
      ["list_stock_levels", { limit: 50 }],
      ["list_purchase_orders", { show: "all" }],
      ["get_purchase_order", { po_number: 4 }],
      ["find_products", { looking_for: "12oz cup lid" }],
      ["search_return_rules", { question: "A parcel arrived crushed. How long do we have to tell them?" }],
    ] as const) {
      expectNoTraceOf(p.a, await tool(p.b.manager, name, args), `Bilal's ${name}`);
    }
  });
});
