import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestUser } from "../auth-helpers";
import { type Company, expectNoTraceOf, type Pair, rpc, settingsRow, tool, twoCompanies } from "./fixtures";

// Every tool, used by one company's manager (the most powerful caller) to try
// to reach the other company: the other company's people and settings, and
// arguments that name the other company outright. Run both ways, A against B
// and B against A.
//
// The first test fails as soon as a tool is added without attempts here, so
// "every tool" stays true. Instruction 4 adds the inventory tools.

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
// of the victim's.
async function noTrace(attacker: Company, victim: Company, name: string, args: Record<string, unknown>): Promise<any> { // any: tool result
  const result = await tool(attacker.manager, name, { ...args, ...naming(victim) });
  expectNoTraceOf(victim, result, `${attacker.label} -> ${victim.label} ${name} ${JSON.stringify(args)}`);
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
