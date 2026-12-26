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
// as one story. Instruction 4 adds the inventory chapter (stock, purchase
// orders) and instruction 6 the user's own PO draft.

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
