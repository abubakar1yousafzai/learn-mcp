import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { type Tenant, toRole } from "../src/tenant/context";
import { tenantEnvelope, tenantEnvelopeSchema, tenantKey, tenantObjectName } from "../src/tenant/names";

// Unit tests for the tenant-scoped names. They build a handler context by
// hand, the way the MCP SDK hands one to a tool after src/index.ts has
// resolved the tenant.

function ctxFor(tenant: Partial<Tenant> = {}): ServerContext {
  const full: Tenant = { orgId: "orgA", userId: "userA", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "req-1", ...tenant };
  return { http: { authInfo: { extra: { tenant: full } } } } as unknown as ServerContext;
}

describe("tenantKey", () => {
  it("starts every key with the company from the context", () => {
    expect(tenantKey(ctxFor(), "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctxFor(), "cache", "summary", "2026-12")).toBe("org:orgA:cache:summary:2026-12");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(ctxFor({ orgId: "orgA" }), "settings")).not.toBe(tenantKey(ctxFor({ orgId: "orgB" }), "settings"));
  });

  it("refuses an empty part, a part with ':' and no parts at all", () => {
    expect(() => tenantKey(ctxFor(), "")).toThrow(/non-empty/);
    // A part that tries to read like another company's prefix.
    expect(() => tenantKey(ctxFor(), "x:org:orgB")).toThrow(/contain no ":"/);
    expect(() => tenantKey(ctxFor())).toThrow(/at least one part/);
  });

  it("refuses a key longer than KV allows", () => {
    expect(() => tenantKey(ctxFor(), "a".repeat(600))).toThrow(/512 bytes/);
  });

  it("throws when the request has no verified tenant", () => {
    expect(() => tenantKey({} as unknown as ServerContext, "settings")).toThrow(/No verified tenant/);
  });
});

describe("tenantObjectName", () => {
  it("names this user's object inside their company", () => {
    expect(tenantObjectName(ctxFor())).toBe("org:orgA:user:userA");
  });

  it("names the company's shared object from the company alone", () => {
    expect(tenantObjectName(ctxFor(), "company")).toBe("org:orgA");
  });

  it("gives the same user in two companies two different objects", () => {
    expect(tenantObjectName(ctxFor({ orgId: "orgA" }))).not.toBe(tenantObjectName(ctxFor({ orgId: "orgB" })));
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request id, and nothing else", () => {
    const envelope = tenantEnvelope(ctxFor({ role: "admin", tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE_1" }));
    // No role or tier: the handler reads them again when the work runs.
    expect(envelope).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });

  it("parses a good envelope and refuses a missing field or an extra one", () => {
    const good = { orgId: "orgA", userId: "userA", requestId: "req-1" };
    expect(tenantEnvelopeSchema.parse(good)).toEqual(good);
    expect(tenantEnvelopeSchema.safeParse({ orgId: "orgA", userId: "userA" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...good, orgId: "" }).success).toBe(false);
    // A message that brings its own role must not be trusted for it.
    expect(tenantEnvelopeSchema.safeParse({ ...good, role: "admin" }).success).toBe(false);
  });
});

describe("toRole", () => {
  it("treats owner and admin as admin, anything else as member", () => {
    expect(toRole("owner")).toBe("admin");
    expect(toRole("admin")).toBe("admin");
    expect(toRole("member, admin")).toBe("admin");
    expect(toRole("member")).toBe("member");
    expect(toRole("viewer")).toBe("member");
  });
});
