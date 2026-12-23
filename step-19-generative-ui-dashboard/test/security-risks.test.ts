import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../src/db/tenant";
import { signUpAndGetToken, type TestUser } from "./auth-helpers";
import { callTool, EVENTS_CAPABILITIES, mcpHttp } from "./mcp-call";

// Step 16, prompt 7: tests for the SECURITY.md risks that no other file
// covers. Each describe names its risk. (The map of every risk to its tests
// is in SECURITY.md, section 5.)

const BASE = "http://localhost:8787";

// One request to the auth endpoints from one client IP, as Cloudflare sends
// it (cf-connecting-ip is set by Cloudflare, never by the client).
const fromIp = (ip: string, path: string, body: unknown) =>
  exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, host: "localhost:8787", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });

const someIp = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}`;

describe("R3: the public auth endpoints are limited per client IP", () => {
  it("refuses the 4th sign-in from one IP within 10 seconds with 429, and leaves other IPs alone", async () => {
    const ip = someIp();
    const tries = [];
    for (let i = 0; i < 4; i++) tries.push((await fromIp(ip, "/api/auth/sign-in/email", { email: "nobody@example.com", password: "wrong-password-1" })).status);
    expect(tries.slice(0, 3)).not.toContain(429);
    expect(tries[3]).toBe(429);

    const other = await fromIp(`198.51.100.${Math.floor(Math.random() * 250) + 1}`, "/api/auth/sign-in/email", { email: "nobody@example.com", password: "wrong-password-1" });
    expect(other.status).not.toBe(429);
  });

  it("refuses the 6th OAuth client registration from one IP within a minute", async () => {
    const ip = someIp();
    const client = { client_name: "flood", redirect_uris: ["https://example.com/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] };
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await fromIp(ip, "/api/auth/oauth2/register", client)).status);
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses[5]).toBe(429);
  });

  it("counts in D1, so every Worker instance sees the same count", async () => {
    const ip = someIp();
    await fromIp(ip, "/api/auth/sign-in/email", { email: "nobody@example.com", password: "wrong-password-1" });
    const row = await env.AUTH_DB.prepare('SELECT "count" FROM "rateLimit" WHERE "key" LIKE ?').bind(`%${ip}%`).first<{ count: number }>();
    expect(row?.count).toBeGreaterThanOrEqual(1);
  });
});

describe("R7: webhook subscriptions are limited like writes", () => {
  it("refuses events/subscribe with 429 once the user's write minute is full", async () => {
    const user = await signUpAndGetToken("Wahid Webhook");
    await callTool(user, "view_draft", {}); // the user's object gets its owner
    const limit = Number(env.WRITE_LIMIT_PER_MINUTE);
    await runInDurableObject(env.USER_STATE.getByName(`org:${user.orgId}:user:${user.userId}`), (_i, s) =>
      s.storage.kv.put("writes", Array.from({ length: limit }, () => Date.now() - 1000)),
    );
    const response = await mcpHttp(
      user.token,
      "events/subscribe",
      { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/in", secret: "whsec_dGVzdC1zZWNyZXQtMjQtYnl0ZXMtbG9uZyE=" } },
      EVENTS_CAPABILITIES,
    );
    expect(response.status).toBe(429);
  });
});

describe("R9: the audit log stays inside its company", () => {
  let a: TestUser;
  let b: TestUser;
  beforeAll(async () => {
    a = await signUpAndGetToken("Anum Audit-A");
    b = await signUpAndGetToken("Basit Audit-B");
    await callTool(a, "get_company_settings", {});
    await callTool(b, "get_company_settings", {});
  });

  it("a company's connection sees only its own audit rows, even when it asks for another's", async () => {
    const seen = await withTenant(b.orgId, async (db) => (await db.query<{ org_id: string }>("select org_id from audit_log")).rows);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((r) => r.org_id))).toEqual(new Set([b.orgId]));
    const asked = await withTenant(b.orgId, async (db) => (await db.query("select 1 from audit_log where org_id = $1", [a.orgId])).rows);
    expect(asked).toEqual([]);
  });

  it("a company can't write an audit row for another", async () => {
    await expect(
      withTenant(b.orgId, (db) =>
        db.query("insert into audit_log (org_id, user_id, client_id, tool, outcome, duration_ms, request_id) values ($1, 'x', '', 'list_orders', 'ok', 0, 'r')", [a.orgId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});
