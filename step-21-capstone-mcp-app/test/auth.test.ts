import type { ServerContext } from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkSecret } from "../src/auth/auth";
import { handler } from "../src/handler";
import { type Tenant, tenantOf, tenantSchema } from "../src/tenant/context";
import { BASE, MCP_URL, removeFromCompany, setRole, signUpAndGetToken } from "./auth-helpers";

const PROTOCOL_VERSION = "2026-07-28";

// One tools/list request to /mcp, with or without a bearer token.
function listTools(token?: string): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

// Calls /mcp with the token and returns the tenant context the MCP server was given.
async function tenantSeenByServer(token: string): Promise<Tenant> {
  const spy = vi.spyOn(handler, "fetch");
  const response = await listTools(token);
  expect(response.status).toBe(200);
  await response.text();
  const options = spy.mock.calls.at(-1)?.[1];
  spy.mockRestore();
  return tenantSchema.parse(options?.authInfo?.extra?.tenant);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("discovery", () => {
  it("publishes protected-resource metadata for /mcp that points at our auth server", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const metadata: { resource: string; authorization_servers: string[] } = await response.json();
    expect(metadata.resource).toBe(MCP_URL);
    expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("advertises Client ID Metadata Documents, with DCR still available as the fallback", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
    const metadata: { client_id_metadata_document_supported?: boolean; registration_endpoint?: string } =
      await response.json();
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
  });
});

describe("/mcp requires a valid token", () => {
  it("answers 401 with a WWW-Authenticate header that leads to discovery when there is no token", async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("answers 401 for a token that is not one of ours", async () => {
    const response = await listTools("not-a-real-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("answers 401 for a real token whose signature was tampered with", async () => {
    const { token } = await signUpAndGetToken();
    const [header, payload, signature = ""] = token.split(".");
    const tampered = `${header}.${payload}.${signature.slice(0, -4)}AAAA`;
    const response = await listTools(tampered);
    expect(response.status).toBe(401);
  });
});

describe("the tenant context, inside the MCP server", () => {
  it("gives the server the user, the company from the token, their role, the tier and a request id", async () => {
    const user = await signUpAndGetToken();
    const tenant = await tenantSeenByServer(user.token);
    // A new user is admin of the personal company created at sign-up, and
    // every company starts on the shared tier.
    expect(tenant).toEqual({ userId: user.userId, orgId: user.orgId, role: "manager", tier: "shared", database: "HYPERDRIVE", requestId: expect.any(String) });
  });

  it("makes a new request id for every request", async () => {
    const user = await signUpAndGetToken();
    const first = await tenantSeenByServer(user.token);
    const second = await tenantSeenByServer(user.token);
    expect(first.requestId).not.toBe(second.requestId);
  });

  it("reads the role from the database on every request, so a demotion counts at once", async () => {
    const user = await signUpAndGetToken();
    expect((await tenantSeenByServer(user.token)).role).toBe("manager");

    await setRole(user, "member");
    // Same token, next call: the new role, not the one at sign-in.
    expect((await tenantSeenByServer(user.token)).role).toBe("staff");
  });

  it("refuses a valid token with 403 once the user is removed from the company", async () => {
    const user = await signUpAndGetToken();
    await removeFromCompany(user);
    const response = await listTools(user.token);
    expect(response.status).toBe(403);
  });

  it("tenantOf reads the tenant a handler was given, and refuses when there is none", () => {
    const tenant: Tenant = { userId: "u1", orgId: "o1", role: "staff", tier: "shared", database: "HYPERDRIVE", requestId: "r1" };
    const withTenant = { http: { authInfo: { extra: { tenant } } } } as unknown as ServerContext;
    expect(tenantOf(withTenant)).toEqual(tenant);

    const withoutTenant = {} as unknown as ServerContext;
    expect(() => tenantOf(withoutTenant)).toThrow(/No verified tenant/);
  });
});

describe("secret handling", () => {
  it("refuses to start Better Auth without a long enough BETTER_AUTH_SECRET", () => {
    expect(() => checkSecret(undefined)).toThrow(/BETTER_AUTH_SECRET is missing/);
    expect(() => checkSecret("")).toThrow(/BETTER_AUTH_SECRET is missing/);
    expect(() => checkSecret("too-short-secret")).toThrow(/shorter than 32/);
    expect(checkSecret("x".repeat(32))).toBe("x".repeat(32));
  });
});
