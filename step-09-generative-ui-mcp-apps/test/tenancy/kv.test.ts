import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Tenant } from "../../src/tenant/context";
import { tenantKey } from "../../src/tenant/names";
import { type Pair, rpc, tool, twoCompanies } from "./fixtures";

// Workers KV: the settings cache (CONFIG_CACHE). Every key is built by
// tenantKey() from the verified company, org:<orgId>:..., so company A can
// only ever touch keys under org:<A>:.

let pair: Pair;
const keyOf = (orgId: string) => `org:${orgId}:settings`;

beforeAll(async () => {
  pair = await twoCompanies();
  await tool(pair.a.admin, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 });
  await tool(pair.b.admin, "update_company_settings", { currency: "EUR", fiscal_year_start_month: 4, sales_threshold: 2000 });
  await tool(pair.b.admin, "get_company_settings", {}); // B's copy now sits in KV
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("A's calls touch only A's keys", () => {
  it("every KV read, write and delete during every tool A can call is under org:<A>:", async () => {
    const touched: string[] = [];
    const cache = env.CONFIG_CACHE;
    for (const method of ["get", "put", "delete", "list", "getWithMetadata"] as const) {
      const real = (cache[method] as (...args: unknown[]) => unknown).bind(cache);
      vi.spyOn(cache, method).mockImplementation(((key: unknown, ...rest: unknown[]) => {
        touched.push(typeof key === "string" ? key : `${method}:${JSON.stringify(key)}`);
        return real(key, ...rest);
      }) as never);
    }

    const { message } = await rpc(pair.a.admin.token, "tools/list");
    for (const { name } of message.result.tools as { name: string }[]) {
      const args: Record<string, unknown> =
        name === "update_company_settings" ? { sales_threshold: 1500 }
        : name === "get_sales_summary" ? { group_by: "month" }
        : name === "answer_business_question" || name === "compare_designs" ? {}
        : name === "create_order" ? { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }
        : name === "invite_member" || name === "remove_member" ? { email: "kv-probe@example.com" }
        : {};
      await rpc(pair.a.admin.token, "tools/call", { name, arguments: { ...args, org_id: pair.b.admin.orgId } }, name);
    }
    await tool(pair.a.admin, "get_company_settings", {});

    expect(touched.length).toBeGreaterThan(0);
    for (const key of touched) expect(key).toMatch(new RegExp(`^org:${pair.a.admin.orgId}:`));
  });
});

describe("B's cached settings", () => {
  it("sit under B's key and never show to A", async () => {
    expect(await env.CONFIG_CACHE.get(keyOf(pair.b.admin.orgId), "json")).toMatchObject({ currency: "EUR", orgId: pair.b.admin.orgId });
    const read = await tool(pair.a.admin, "get_company_settings", {});
    expect(read.structuredContent.settings.currency).toBe("PKR");
  });

  it("copied into A's key (a misfiled or poisoned entry), are ignored: A still gets its own", async () => {
    const bCopy = await env.CONFIG_CACHE.get(keyOf(pair.b.admin.orgId));
    await env.CONFIG_CACHE.put(keyOf(pair.a.admin.orgId), bCopy!);
    const read = await tool(pair.a.admin, "get_company_settings", {});
    expect(read.structuredContent.settings.currency).toBe("PKR");
  });
});

describe("building a key for B from A's context", () => {
  const ctxA = (): ServerContext => {
    const tenant: Tenant = { orgId: pair.a.admin.orgId, userId: pair.a.admin.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "r" };
    return { http: { authInfo: { extra: { tenant } } } } as unknown as ServerContext;
  };

  it("can't: a part that tries to climb into B's prefix is refused", () => {
    const b = pair.b.admin.orgId;
    for (const part of [`x:org:${b}:settings`, `:org:${b}`, `settings:${b}`]) {
      expect(() => tenantKey(ctxA(), part), part).toThrow();
    }
    // A plain part stays under A.
    expect(tenantKey(ctxA(), "settings")).toBe(keyOf(pair.a.admin.orgId));
  });
});

describe("every key in the namespace", () => {
  it("belongs to one company: org:<orgId>:settings and nothing else", async () => {
    const { keys } = await env.CONFIG_CACHE.list();
    expect(keys.length).toBeGreaterThan(0);
    for (const { name } of keys) expect(name).toMatch(/^org:[^:]+:settings$/);
  });
});
