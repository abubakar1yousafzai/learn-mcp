import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { ALL_SCOPES, SCOPES } from "../src/auth/scopes";
import { setRole, signUpAndGetToken, type TestUser } from "./auth-helpers";
import { mcpHttp } from "./mcp-call";

// Step 16, prompt 3: every /mcp token is checked for issuer, audience and
// expiry (401 otherwise), and for the scope the method needs (403 with an
// insufficient_scope challenge otherwise). The role check in the database is
// a separate guard: a member with every scope is still refused admin tools.
// SECURITY.md, R4 and R10.

type Claims = Record<string, unknown>;

const decode = (token: string): Claims => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

// Signs these claims with OUR authorization server's own key, so the only
// thing wrong with a token below is the one claim a test changed.
async function resign(claims: Claims): Promise<string> {
  const { token } = await getAuth().api.signJWT({ body: { payload: claims } });
  return token;
}

// A call that only needs stockroom:read and reads D1 only (no Neon).
const readCall = (token: string | null) => mcpHttp(token, "tools/call", { name: "list_my_companies", arguments: {} });

const challengeOf = (response: Response) => response.headers.get("www-authenticate") ?? "";

let admin: TestUser; // all scopes, admin of their personal company
let claims: Claims; // admin's real access-token claims

beforeAll(async () => {
  admin = await signUpAndGetToken("Tia Token");
  claims = decode(admin.token);
});

describe("401: the token itself", () => {
  it("is refused with no token, and the challenge names every scope to request", async () => {
    const response = await readCall(null);
    expect(response.status).toBe(401);
    const challenge = challengeOf(response);
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain(`scope="${ALL_SCOPES.join(" ")}"`);
  });

  it("accepts the real token, and the same claims re-signed (the control for the tests below)", async () => {
    expect(claims.scope).toBe(ALL_SCOPES.join(" "));
    expect((await readCall(admin.token)).status).toBe(200);
    expect((await readCall(await resign(claims))).status).toBe(200);
  });

  it("refuses a token issued for another server (audience)", async () => {
    const response = await readCall(await resign({ ...claims, aud: "https://other-server.example/mcp" }));
    expect(response.status).toBe(401);
    expect(challengeOf(response)).toContain('error="invalid_token"');
  });

  it("refuses a token from another issuer", async () => {
    const response = await readCall(await resign({ ...claims, iss: "https://evil.example/api/auth" }));
    expect(response.status).toBe(401);
    expect(challengeOf(response)).toContain('error="invalid_token"');
  });

  it("refuses an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const response = await readCall(await resign({ ...claims, iat: now - 7200, exp: now - 60 }));
    expect(response.status).toBe(401);
    expect(challengeOf(response)).toContain('error="invalid_token"');
  });

  it("refuses a token with a forged signature", async () => {
    const [header, payload] = admin.token.split(".");
    const response = await readCall(`${header}.${payload}.${"A".repeat(86)}`);
    expect(response.status).toBe(401);
  });
});

describe("403: the scope each method needs", () => {
  let reader: TestUser; // stockroom:read only, but admin of their company

  beforeAll(async () => {
    reader = await signUpAndGetToken("Rea Reader", undefined, `openid offline_access ${SCOPES.read}`);
  });

  // The 403 the SDK's requireScopes (tools) and our method gate (the rest)
  // give: an RFC 6750 insufficient_scope challenge naming the scope needed.
  async function expectInsufficientScope(response: Response, scope: string) {
    expect(response.status).toBe(403);
    const challenge = challengeOf(response);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${scope}"`);
    expect(challenge).toContain("resource_metadata=");
    expect(((await response.json()) as { error?: string }).error).toBe("insufficient_scope");
  }

  it("lets a read-only token call read tools", async () => {
    expect(decode(reader.token).scope).toBe(`openid offline_access ${SCOPES.read}`);
    const response = await readCall(reader.token);
    expect(response.status).toBe(200);
  });

  it("lets a read-only token read a widget", async () => {
    const response = await mcpHttp(reader.token, "resources/read", { uri: "ui://stockroom/stock-table.html" });
    expect(response.status).toBe(200);
  });

  const movement = { sku: "NONE-1", kind: "issue", quantity: 1, reason: "scope probe", idempotency_key: "scope-probe-1" };

  it("refuses a write tool to a read-only token", async () => {
    const response = await mcpHttp(reader.token, "tools/call", { name: "record_stock_movement", arguments: movement });
    await expectInsufficientScope(response, SCOPES.write);
  });

  it("lets a read and write token reach a write tool", async () => {
    const writer = await signUpAndGetToken("Wen Writer", undefined, `openid offline_access ${SCOPES.read} ${SCOPES.write}`);
    const response = await mcpHttp(writer.token, "tools/call", { name: "record_stock_movement", arguments: movement });
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5));
    // Past the scope check, the tool itself answers: this company has no such product.
    expect(body.result.content[0].text).toMatch(/There is no product NONE-1/);
  });

  it("refuses an admin tool to a read-only token, even though the person is an admin", async () => {
    const response = await mcpHttp(reader.token, "tools/call", { name: "remove_member", arguments: { email: "someone@example.com" } });
    await expectInsufficientScope(response, SCOPES.admin);
  });

  it("refuses an admin tool to a read and write token", async () => {
    const writer = await signUpAndGetToken("Wes Writer", undefined, `openid offline_access ${SCOPES.read} ${SCOPES.write}`);
    const response = await mcpHttp(writer.token, "tools/call", { name: "update_company_settings", arguments: { currency: "USD" } });
    await expectInsufficientScope(response, SCOPES.admin);
  });
});

describe("the role check stays ours", () => {
  it("refuses an admin tool to a member whose token has every scope", async () => {
    const member = await signUpAndGetToken("Mo Member");
    await setRole(member, "member");
    const response = await mcpHttp(member.token, "tools/call", { name: "invite_member", arguments: { email: "new@example.com" } });
    // The scope lets the call reach the tool; the tool reads the role from the
    // member table and refuses, as a tool error the model can explain.
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5));
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/^403 Forbidden: only managers/);
  });
});
