import { describe, expect, it, beforeAll } from "vitest";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withOwnerDb } from "./owner-db";

// get_company_settings and update_company_settings: one row per company in
// Neon's company_settings table, under row-level security. Stockroom
// Inventory keeps no KV cache, so every read comes from the database.

const FULL = { currency: "PKR", default_lead_time_days: 10, po_reminder_days: 4 };

const rowOf = (user: TestUser) =>
  withOwnerDb(async (db) => (await db.query("select * from company_settings where org_id = $1", [user.orgId])).rows);

describe("a company with no settings yet", () => {
  it("says so plainly, with no made-up defaults", async () => {
    const manager = await signUpAndGetToken("New Manager");
    const result = await callTool(manager, "get_company_settings", {});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ configured: false, settings: null });
    expect(result.content[0].text).toMatch(/no settings yet/);
  });

  it("needs the currency for the first save", async () => {
    const manager = await signUpAndGetToken("First Save");
    const result = await callTool(manager, "update_company_settings", { po_reminder_days: 5 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/first save needs the currency/);
    expect(await rowOf(manager)).toEqual([]);
  });

  it("fills the day counts with their defaults when only the currency is sent", async () => {
    const manager = await signUpAndGetToken("Defaults Only");
    const saved = await callTool(manager, "update_company_settings", { currency: "USD" });
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
    expect(saved.structuredContent.settings).toMatchObject({ currency: "USD", default_lead_time_days: 7, po_reminder_days: 3 });
  });
});

describe("saving and reading", () => {
  let manager: TestUser;
  beforeAll(async () => {
    manager = await signUpAndGetToken("Ada Manager");
  });

  it("saves, then reads back from the database, recording who saved", async () => {
    const saved = await callTool(manager, "update_company_settings", FULL);
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
    expect(saved.structuredContent.settings).toMatchObject(FULL);

    const read = await callTool(manager, "get_company_settings", {});
    expect(read.structuredContent).toMatchObject({ configured: true, settings: FULL });
    expect(await rowOf(manager)).toEqual([expect.objectContaining({ org_id: manager.orgId, updated_by: manager.userId, ...FULL })]);
  });

  it("an update changes only the fields sent", async () => {
    const updated = await callTool(manager, "update_company_settings", { po_reminder_days: 9 });
    expect(updated.structuredContent.settings).toMatchObject({ ...FULL, po_reminder_days: 9 });
    expect((await callTool(manager, "get_company_settings", {})).structuredContent.settings.po_reminder_days).toBe(9);
  });

  it("refuses bad values with a message the model can act on", async () => {
    for (const [args, message] of [
      [{ currency: "usd" }, /3-letter ISO 4217 code in capitals/],
      [{ currency: "USX" }, /not an ISO 4217 code/],
      [{ default_lead_time_days: -1 }, /default_lead_time_days must be at least 0/],
      [{ default_lead_time_days: 366 }, /default_lead_time_days can be at most 365/],
      [{ po_reminder_days: 0 }, /po_reminder_days must be at least 1/],
      [{ po_reminder_days: 2.5 }, /whole number of days/],
      [{}, /at least one of/],
    ] as const) {
      const result = await callTool(manager, "update_company_settings", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.content[0].text).toMatch(message);
    }
  });
});

describe("only managers change settings", () => {
  it("staff read them but get 403 on update, and nothing changes", async () => {
    const user = await signUpAndGetToken("Mo Staff");
    await callTool(user, "update_company_settings", FULL);
    await setRole(user, "member");

    const read = await callTool(user, "get_company_settings", {});
    expect(read.structuredContent.configured).toBe(true);

    const refused = await callTool(user, "update_company_settings", { currency: "USD" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/^403 Forbidden: only managers can change company settings/);
    expect((await callTool(user, "get_company_settings", {})).structuredContent.settings.currency).toBe("PKR");
  });
});

describe("each company's own settings", () => {
  it("one company's settings never show for another", async () => {
    const a = await signUpAndGetToken("Company A");
    const b = await signUpAndGetToken("Company B");
    await callTool(a, "update_company_settings", FULL);

    expect((await callTool(b, "get_company_settings", {})).structuredContent).toEqual({ configured: false, settings: null });
    expect(await rowOf(b)).toEqual([]);
  });
});
