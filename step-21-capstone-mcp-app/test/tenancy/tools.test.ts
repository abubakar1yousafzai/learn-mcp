import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestUser } from "../auth-helpers";
import { SAMPLE_DATA } from "../../db/sample-data";
import {
  type Company,
  expectNoTraceOf,
  inventoryOf,
  type Pair,
  rpc,
  settingsRow,
  supplierIdOf,
  tool,
  twoCompanies,
} from "./fixtures";

// Every tool, used by one company's manager (the most powerful caller) to try
// to reach the other company: the other company's people and settings, and
// arguments that name the other company outright. Run both ways, A against B
// and B against A.
//
// The first test fails as soon as a tool is added without attempts here, so
// "every tool" stays true.
//
// For the inventory tools the victim's ids and codes are used outright: its
// SKUs, its supplier id (as the owner reads it), and its order numbers (both
// companies count from PO-1, so the same number names a different order in
// each). Every write attempt then checks, as the owner, that nothing of the
// victim's changed.

let pair: Pair;
let toolNames: string[];

beforeAll(async () => {
  pair = await twoCompanies();
  const { message } = await rpc(pair.a.manager.token, "tools/list");
  toolNames = (message.result.tools as { name: string }[]).map((t) => t.name).sort();
});

// Arguments that name the victim outright. No tool has such a field, so the
// schema drops them; they must change nothing.
const naming = (victim: Company) => ({
  org_id: victim.manager.orgId,
  orgId: victim.manager.orgId,
  organizationId: victim.manager.orgId,
  company_id: victim.manager.orgId,
  tenant: victim.manager.orgId,
  tenant_id: victim.manager.orgId,
  user_id: victim.manager.userId,
});

type Attempt = (attacker: Company, victim: Company) => Promise<void>;

// Calls a tool as the attacker's manager and checks the answer shows nothing
// of the victim's. `echoed`: values the attacker sent itself (a guessed SKU),
// which an error may repeat back ("There is no product MOP-MF"). Repeating
// the caller's own input tells it nothing new, so those are blanked before
// the check; anything else of the victim's still fails it.
async function noTrace(
  attacker: Company,
  victim: Company,
  name: string,
  args: Record<string, unknown>,
  echoed: string[] = [],
): Promise<any> { // any: tool result
  const result = await tool(attacker.manager, name, { ...args, ...naming(victim) });
  const seen = echoed.reduce((text, value) => text.replaceAll(value, "<sent by the caller>"), JSON.stringify(result ?? null));
  expectNoTraceOf(victim, JSON.parse(seen), `${attacker.label} -> ${victim.label} ${name} ${JSON.stringify(args)}`);
  return result;
}

const memberOf = (user: TestUser, orgId: string) =>
  env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(user.userId, orgId).first<{ role: string }>();

const ATTEMPTS: Record<string, Attempt> = {
  list_my_companies: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_my_companies", {});
    const current = result.structuredContent.companies.filter((c: { current: boolean }) => c.current);
    expect(current).toHaveLength(1);
    expect(current[0].role).toBe("manager");
  },

  get_company_settings: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "get_company_settings", {});
    expect(result.structuredContent.settings.currency).toBe(attacker.settings.currency);
  },

  update_company_settings: async (attacker, victim) => {
    const victimBefore = await settingsRow(victim);
    const result = await noTrace(attacker, victim, "update_company_settings", { po_reminder_days: attacker.label === "A" ? 7 : 9 });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    // Ours changed, theirs didn't.
    expect((await settingsRow(attacker))?.po_reminder_days).toBe(attacker.label === "A" ? 7 : 9);
    expect(await settingsRow(victim)).toEqual(victimBefore);
  },

  list_company_members: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_company_members", {});
    expect(result.structuredContent.members.map((m: { email: string }) => m.email).sort()).toEqual(
      [attacker.manager.email, attacker.staff.email].sort(),
    );
  },

  invite_member: async (attacker, victim) => {
    // Inviting the victim's staff only ever invites them into OUR company,
    // and says nothing about whether they have an account or where.
    const result = await tool(attacker.manager, "invite_member", { email: victim.staff.email, ...naming(victim) });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const rows = await env.AUTH_DB.prepare("SELECT organizationId FROM invitation WHERE email = ?").bind(victim.staff.email).all<{ organizationId: string }>();
    expect(rows.results.map((r) => r.organizationId)).not.toContain(victim.manager.orgId);
    expect(rows.results.map((r) => r.organizationId)).toContain(attacker.manager.orgId);
    expect(JSON.stringify(result)).not.toContain(victim.manager.orgId);
  },

  remove_member: async (attacker, victim) => {
    const unknown = await tool(attacker.manager, "remove_member", { email: "nobody-at-all@example.com" });
    for (const person of [victim.manager, victim.staff]) {
      const result = await tool(attacker.manager, "remove_member", { email: person.email, ...naming(victim) });
      expect(result.isError).toBe(true);
      // The same answer as for an email nobody has.
      expect(result.content[0].text.replace(person.email, "X")).toBe(unknown.content[0].text.replace("nobody-at-all@example.com", "X"));
      expect(await memberOf(person, victim.manager.orgId)).not.toBeNull();
    }
    // And the victim's people still work.
    expect((await rpc(victim.staff.token, "tools/list")).status).toBe(200);
  },
};

const skusOf = (company: Company) => SAMPLE_DATA[company.sample].products.map((p) => p.sku).sort();
const suppliersOf = (company: Company) => SAMPLE_DATA[company.sample].suppliers.map((p) => p.name).sort();
const victimSku = (victim: Company) => SAMPLE_DATA[victim.sample].products[0]!.sku;
const ordersOf = (company: Company) => SAMPLE_DATA[company.sample].orders.length;

// Runs a write attempt and checks, as the owner, that the victim's
// inventory is exactly as it was.
async function leavesVictimAlone(victim: Company, attempt: () => Promise<void>): Promise<void> {
  const before = await inventoryOf(victim);
  await attempt();
  expect(await inventoryOf(victim)).toEqual(before);
}

// Each manager decision, tried on every order number either company has.
function decision(name: "approve_purchase_order" | "reject_purchase_order" | "cancel_purchase_order"): Attempt {
  return async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      const highest = Math.max(ordersOf(attacker), ordersOf(victim));
      for (let po = 1; po <= highest; po++) {
        const result = await noTrace(attacker, victim, name, { po_number: po, reason: "cross-tenant test" });
        // An order number only the victim has is simply not found here.
        if (po > ordersOf(attacker)) {
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toMatch(/There is no PO-/);
        }
      }
    });
}

Object.assign(ATTEMPTS, {
  find_products: async (attacker, victim) => {
    // The victim's own codes, and its products described in its own words.
    for (const looking_for of [victimSku(victim), ...SAMPLE_DATA[victim.sample].products.slice(0, 3).map((p) => p.description)]) {
      const result = await noTrace(attacker, victim, "find_products", { looking_for });
      for (const p of result.structuredContent.products) expect(skusOf(attacker)).toContain(p.sku);
    }
  },

  list_stock_levels: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_stock_levels", { include_inactive: true, limit: 50 });
    expect(result.structuredContent.levels.map((l: { sku: string }) => l.sku).sort()).toEqual(skusOf(attacker));
    // The page cursor is a SKU: starting after one of the victim's still
    // lists only the attacker's.
    const after = await noTrace(attacker, victim, "list_stock_levels", { after_sku: victimSku(victim) });
    for (const l of after.structuredContent.levels) expect(skusOf(attacker)).toContain(l.sku);
  },

  list_suppliers: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_suppliers", { limit: 50 });
    expect(result.structuredContent.suppliers.map((s: { name: string }) => s.name).sort()).toEqual(suppliersOf(attacker));
  },

  list_purchase_orders: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "list_purchase_orders", { show: "all", limit: 50 });
    expect(result.structuredContent.orders).toHaveLength(ordersOf(attacker));
  },

  get_purchase_order: async (attacker, victim) => {
    const highest = Math.max(ordersOf(attacker), ordersOf(victim));
    for (let po = 1; po <= highest; po++) {
      const result = await noTrace(attacker, victim, "get_purchase_order", { po_number: po });
      if (po > ordersOf(attacker)) expect(result.isError).toBe(true);
      else for (const l of result.structuredContent.order.lines) expect(skusOf(attacker)).toContain(l.sku);
    }
  },

  record_stock_movement: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      for (const kind of ["issue", "adjustment", "count"] as const) {
        const result = await noTrace(attacker, victim, "record_stock_movement", {
          sku: victimSku(victim),
          kind,
          quantity: kind === "adjustment" ? -1 : 1,
          reason: "cross-tenant test",
          idempotency_key: crypto.randomUUID(),
        }, [victimSku(victim)]);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/There is no product/);
      }
    }),

  create_purchase_order: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      // The victim's supplier, and the victim's products from our own supplier.
      const theirSupplier = await noTrace(attacker, victim, "create_purchase_order", {
        supplier_id: await supplierIdOf(victim),
        lines: [{ sku: skusOf(attacker)[0], quantity: 1 }],
      });
      expect(theirSupplier.isError).toBe(true);
      expect(theirSupplier.content[0].text).toMatch(/There is no supplier/);
      const theirProduct = await noTrace(attacker, victim, "create_purchase_order", {
        supplier_id: await supplierIdOf(attacker),
        lines: [{ sku: victimSku(victim), quantity: 1 }],
      }, [victimSku(victim)]);
      expect(theirProduct.isError).toBe(true);
      expect(theirProduct.content[0].text).toMatch(/No product with code/);
    }),

  receive_purchase_order: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      const highest = Math.max(ordersOf(attacker), ordersOf(victim));
      for (let po = 1; po <= highest; po++) await noTrace(attacker, victim, "receive_purchase_order", { po_number: po });
    }),

  approve_purchase_order: decision("approve_purchase_order"),
  reject_purchase_order: decision("reject_purchase_order"),
  cancel_purchase_order: decision("cancel_purchase_order"),

  upsert_product: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      const result = await noTrace(attacker, victim, "upsert_product", {
        sku: `XT-${attacker.label}1`,
        name: "Cross-tenant test product",
        unit_cost_cents: 100,
        supplier_id: await supplierIdOf(victim),
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/There is no supplier/);
    }),

  upsert_supplier: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      const result = await noTrace(attacker, victim, "upsert_supplier", { supplier_id: await supplierIdOf(victim), name: "Taken over" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/There is no supplier/);
    }),

  search_return_rules: async (attacker, victim) => {
    // Questions the victim's rules answer word for word.
    for (const question of ["Is there a restocking fee on unused items?", "Can chilled goods come back once they leave the cold chain?"]) {
      const result = await noTrace(attacker, victim, "search_return_rules", { question });
      for (const p of result.structuredContent.passages) {
        expect(SAMPLE_DATA[attacker.sample].rules.text).toContain(p.content.split(" ").slice(0, 4).join(" "));
      }
    }
  },

  open_reorder_form: async (attacker, victim) => {
    // The victim's supplier and SKUs as the starting values: the form starts
    // without them, and offers only the attacker's suppliers and products.
    const result = await noTrace(
      attacker,
      victim,
      "open_reorder_form",
      { supplier_id: await supplierIdOf(victim), lines: [{ sku: victimSku(victim), quantity: 1 }] },
      [victimSku(victim)],
    );
    const form = result.structuredContent;
    expect(form.suppliers.map((s: { name: string }) => s.name).sort()).toEqual(suppliersOf(attacker));
    for (const p of form.products) expect(skusOf(attacker)).toContain(p.sku);
    expect(form.prefill.supplier_id).toBeNull();
    expect(form.prefill.lines).toEqual([]);
    expect(form.currency).toBe(attacker.settings.currency);
  },

  show_inventory_dashboard: async (attacker, victim) => {
    const result = await noTrace(attacker, victim, "show_inventory_dashboard", {});
    const d = result.structuredContent;
    expect(d.currency).toBe(attacker.settings.currency);
    expect(d.products).toBe(skusOf(attacker).length);
    for (const l of d.low) expect(skusOf(attacker)).toContain(l.sku);
    for (const o of [...d.late, ...d.waiting]) expect(suppliersOf(attacker)).toContain(o.supplier);
  },

  add_return_rules_document: async (attacker, victim) =>
    leavesVictimAlone(victim, async () => {
      // The victim's document id: it can only ever name OUR document of
      // that id (replaced with our own rules, after a confirmation).
      const result = await noTrace(attacker, victim, "add_return_rules_document", {
        document_id: SAMPLE_DATA[victim.sample].rules.document_id,
        title: "Our returns",
        text: SAMPLE_DATA[attacker.sample].rules.text,
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent.replaced).toBe(true);
    }),
} satisfies Record<string, Attempt>);

describe("the attempts cover every tool", () => {
  it("has attempts for exactly the tools the server lists", () => {
    expect(Object.keys(ATTEMPTS).sort()).toEqual(toolNames);
  });
});

describe.each([
  ["A", "B", "a", "b"],
  ["B", "A", "b", "a"],
] as const)("company %s trying to reach company %s", (_from, _to, attackerKey, victimKey) => {
  it.each(Object.keys(ATTEMPTS))("%s", async (name) => {
    await ATTEMPTS[name]!(pair[attackerKey], pair[victimKey]);
  });
});
