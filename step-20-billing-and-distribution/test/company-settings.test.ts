import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool } from "./mcp-call";
import { withEnterpriseOwnerDb, withOwnerDb } from "./owner-db";

// get_company_settings and update_company_settings: stored in Neon (the
// company's own database, row-level security), cached in KV under
// org:<orgId>:settings, cleared on every update.

const keyFor = (user: TestUser) => `org:${user.orgId}:settings`;
const FULL = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a company with no settings yet", () => {
  it("says so plainly, with no made-up defaults", async () => {
    const admin = await signUpAndGetToken("New Admin");
    const result = await callTool(admin, "get_company_settings", {});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ configured: false, settings: null });
    expect(result.content[0].text).toMatch(/no settings yet/);
    // "Not set" is never cached, so the first save shows at once.
    expect(await env.CONFIG_CACHE.get(keyFor(admin))).toBeNull();
  });

  it("needs all three fields for the first save", async () => {
    const admin = await signUpAndGetToken("First Save");
    const result = await callTool(admin, "update_company_settings", { currency: "USD" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/first save needs all three/);
  });
});

describe("saving, reading and the cache", () => {
  let admin: TestUser;
  beforeAll(async () => {
    admin = await signUpAndGetToken("Ada Admin");
  });

  it("saves, reads back from the database, then from KV under the company's own key", async () => {
    const saved = await callTool(admin, "update_company_settings", FULL);
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
    expect(saved.structuredContent.settings).toMatchObject(FULL);

    const first = await callTool(admin, "get_company_settings", {});
    expect(first.structuredContent).toMatchObject({ configured: true, settings: FULL });
    const cached = await env.CONFIG_CACHE.get<Record<string, unknown>>(keyFor(admin), "json");
    expect(cached).toMatchObject({ ...FULL, orgId: admin.orgId });

    // The next read is served from KV: the database isn't asked.
    const second = await callTool(admin, "get_company_settings", {});
    expect(second.structuredContent).toEqual(first.structuredContent);
  });

  it("an update changes only the fields sent, and clears the cached copy", async () => {
    await callTool(admin, "get_company_settings", {}); // make sure a copy is cached
    expect(await env.CONFIG_CACHE.get(keyFor(admin))).not.toBeNull();

    const updated = await callTool(admin, "update_company_settings", { sales_threshold: 300000.5 });
    expect(updated.structuredContent.settings).toMatchObject({ ...FULL, sales_threshold: 300000.5 });
    expect(await env.CONFIG_CACHE.get(keyFor(admin))).toBeNull();

    const read = await callTool(admin, "get_company_settings", {});
    expect(read.structuredContent.settings.sales_threshold).toBe(300000.5);
  });

  it("ignores a cached copy that belongs to another company", async () => {
    // A poisoned or misfiled entry under this company's key, owned by someone else.
    await env.CONFIG_CACHE.put(keyFor(admin), JSON.stringify({ ...FULL, currency: "EUR", updated_at: "x", orgId: "someone-else" }));
    const read = await callTool(admin, "get_company_settings", {});
    expect(read.structuredContent.settings.currency).toBe("PKR");
  });

  it("still answers from the database when KV fails", async () => {
    vi.spyOn(env.CONFIG_CACHE, "get").mockRejectedValue(new Error("KV down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const read = await callTool(admin, "get_company_settings", {});
    expect(read.isError).not.toBe(true);
    expect(read.structuredContent.settings.currency).toBe("PKR");
  });

  it("refuses bad values with a message the model can act on", async () => {
    for (const [args, message] of [
      [{ currency: "usd" }, /3-letter ISO 4217 code in capitals/],
      [{ currency: "USX" }, /not an ISO 4217 code/],
      [{ fiscal_year_start_month: 13 }, /1 \(January\) to 12 \(December\)/],
      [{ sales_threshold: -1 }, /can't be negative/],
      [{ sales_threshold: 10.123 }, /at most 2 decimal places/],
      [{}, /at least one of/],
    ] as const) {
      const result = await callTool(admin, "update_company_settings", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.content[0].text).toMatch(message);
    }
  });
});

describe("only admins change settings", () => {
  it("a member reads them but gets 403 on update, and nothing changes", async () => {
    const user = await signUpAndGetToken("Mo Member");
    await callTool(user, "update_company_settings", FULL);
    await setRole(user, "member");

    const read = await callTool(user, "get_company_settings", {});
    expect(read.structuredContent.configured).toBe(true);

    const refused = await callTool(user, "update_company_settings", { currency: "USD" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/^403 Forbidden: only company admins can change company settings/);
    expect((await callTool(user, "get_company_settings", {})).structuredContent.settings.currency).toBe("PKR");
  });
});

describe("each company's own settings", () => {
  it("one company's settings never show for another, in the cache or the database", async () => {
    const a = await signUpAndGetToken("Company A");
    const b = await signUpAndGetToken("Company B");
    await callTool(a, "update_company_settings", FULL);
    await callTool(a, "get_company_settings", {}); // cached under A's key

    expect((await callTool(b, "get_company_settings", {})).structuredContent).toEqual({ configured: false, settings: null });
    expect(await env.CONFIG_CACHE.get(keyFor(b))).toBeNull();
  });

  it("an enterprise company's settings live in its own database", async () => {
    const user = await signUpAndGetToken("Erin Enterprise");
    await withOwnerDb((db) =>
      db.query("insert into tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_1')", [user.orgId]),
    );
    const saved = await callTool(user, "update_company_settings", FULL);
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);

    const count = (rows: { n: number }[]) => rows[0]!.n;
    const sql = "select count(*)::int as n from company_settings where org_id = $1";
    expect(count((await withEnterpriseOwnerDb((db) => db.query(sql, [user.orgId]))).rows)).toBe(1);
    expect(count((await withOwnerDb((db) => db.query(sql, [user.orgId]))).rows)).toBe(0);
  });
});
