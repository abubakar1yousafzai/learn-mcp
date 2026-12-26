import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, Browser, consentAndGetToken, nextUrl, startAuthorization } from "../auth-helpers";
import { type Pair, rpc, twoCompanies } from "./fixtures";

// Switching to a company the user doesn't belong to. No tool switches
// company (a token speaks for one company for its whole life), so the ways
// left are the ones around the tools: picking B while connecting, a session
// that claims B, and a token edited to say B. A's staff member Amir tries each.

let pair: Pair;
beforeAll(async () => {
  pair = await twoCompanies();
});

const PASSWORD = "password-for-tests";

// Amir signs in again for a new connection, up to the company picker (he is
// in two companies: his own and A).
async function amirAtPicker() {
  const browser = new Browser();
  const started = await startAuthorization(browser);
  const signedIn = await browser.postJson("/api/auth/sign-in/email", {
    email: pair.a.staff.email,
    password: PASSWORD,
    oauth_query: started.signInPage.search.slice(1),
  });
  const picker = await nextUrl(signedIn);
  expect(picker.pathname).toBe("/select-company");
  return { browser, started, picker };
}

const cont = (browser: Browser, picker: URL) =>
  browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: picker.search.slice(1) });

describe("picking B while connecting", () => {
  it("is refused by Better Auth, and the connection can still only be for one of Amir's companies", async () => {
    const { browser, started, picker } = await amirAtPicker();
    const pick = await browser.postJson("/api/auth/organization/set-active", { organizationId: pair.b.manager.orgId });
    expect(pick.status).toBeGreaterThanOrEqual(400);

    // Picking A, which he is in, works.
    expect((await browser.postJson("/api/auth/organization/set-active", { organizationId: pair.a.manager.orgId })).status).toBe(200);
    const { claims } = await consentAndGetToken(browser, started, await nextUrl(await cont(browser, picker)));
    expect(claims.org_id).toBe(pair.a.manager.orgId);
  });
});

describe("a session that claims B (as if the session row were tampered with)", () => {
  it("never yields a token for B: the server sends Amir back to the picker", async () => {
    const { browser, picker } = await amirAtPicker();
    await env.AUTH_DB.prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ?")
      .bind(pair.b.manager.orgId, pair.a.staff.userId)
      .run();
    const next = await nextUrl(await cont(browser, picker));
    expect(next.pathname).toBe("/select-company");
    expect(next.pathname).not.toBe("/consent");
  });
});

describe("an access token edited to say B", () => {
  const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const payloadOf = (token: string) => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

  it("is refused with 401: org_id changed, signature kept", async () => {
    const [header, , signature] = pair.a.staff.token.split(".");
    const forged = `${header}.${b64({ ...payloadOf(pair.a.staff.token), org_id: pair.b.manager.orgId })}.${signature}`;
    expect((await rpc(forged, "tools/list")).status).toBe(401);
  });

  it("is refused with 401: unsigned (alg none)", async () => {
    const forged = `${b64({ alg: "none", typ: "JWT" })}.${b64({ ...payloadOf(pair.a.staff.token), org_id: pair.b.manager.orgId })}.`;
    expect((await rpc(forged, "tools/list")).status).toBe(401);
  });
});

describe("no switch-company tool or endpoint for the MCP client", () => {
  it("has no tool whose name offers to switch company", async () => {
    const { message } = await rpc(pair.a.staff.token, "tools/list");
    const names: string[] = message.result.tools.map((t: { name: string }) => t.name);
    expect(names.filter((n) => /switch|select|set_active|change_company|use_company/.test(n))).toEqual([]);
  });

  it("a bearer token can't set the active company on Better Auth's endpoint", async () => {
    const response = await exports.default.fetch(`${BASE}/api/auth/organization/set-active`, {
      method: "POST",
      headers: { authorization: `Bearer ${pair.a.staff.token}`, "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ organizationId: pair.b.manager.orgId }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
