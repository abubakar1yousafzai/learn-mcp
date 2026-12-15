import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../../src/auth/auth";
import { BASE, MCP_URL, signInAndGetToken, type TestUser } from "../auth-helpers";
import { type Company, type Pair, rpc, tool, twoCompanies } from "./fixtures";

// Access after removal, on both tiers. Each company's admin removes its
// member with remove_member; from the next call on, the member reaches
// nothing of that company: not with the token they hold, not with their
// refresh token, and not by connecting again.

let pair: Pair;
let toolNames: string[];
beforeAll(async () => {
  pair = await twoCompanies();
  toolNames = (await rpc(pair.a.admin.token, "tools/list")).message.result.tools.map((t: { name: string }) => t.name);
});

async function refresh(user: TestUser): Promise<Response> {
  return exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: user.refreshToken!,
      client_id: user.clientId!,
      resource: MCP_URL,
    }),
  });
}

describe.each([
  ["A (shared tier)", "a"],
  ["B (dedicated database)", "b"],
] as const)("a member removed from %s", (_name, key) => {
  let company: Company;
  let removed: TestUser;

  beforeAll(async () => {
    company = pair[key];
    removed = company.member;
    // Before: their token works, and so would a refresh.
    expect((await rpc(removed.token, "tools/list")).status).toBe(200);
    const result = await tool(company.admin, "remove_member", { email: removed.email });
    expect(result.structuredContent?.removed, JSON.stringify(result)).toBe(true);
  });

  it("is refused with 403 by tools/list, with the token they still hold", async () => {
    expect((await rpc(removed.token, "tools/list")).status).toBe(403);
  });

  it("is refused with 403 by every tool", async () => {
    for (const name of toolNames) {
      const { status } = await rpc(removed.token, "tools/call", { name, arguments: {} }, name);
      expect(status, name).toBe(403);
    }
  });

  it("is refused by resources and prompts too", async () => {
    for (const method of ["resources/list", "prompts/list"]) {
      expect((await rpc(removed.token, method)).status, method).toBe(403);
    }
  });

  it("can't get a new access token with their refresh token", async () => {
    const response = await refresh(removed);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("can't connect for the company again", async () => {
    await expect(signInAndGetToken(removed, company.admin.orgId)).rejects.toThrow();
  });

  it("still works in their own company, and the company's other people are untouched", async () => {
    const own = await signInAndGetToken(removed, (await ownCompanyOf(removed))!);
    expect((await rpc(own.token, "tools/list")).status).toBe(200);
    expect((await rpc(company.admin.token, "tools/list")).status).toBe(200);
  });
});

// The removed person's personal company (made at sign-up).
async function ownCompanyOf(user: TestUser): Promise<string | undefined> {
  const db = (await getAuth().$context).adapter;
  const rows = await db.findMany<{ organizationId: string }>({ model: "member", where: [{ field: "userId", value: user.userId }] });
  return rows[0]?.organizationId;
}
