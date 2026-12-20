import { env, exports } from "cloudflare:workers";
import { ALL_SCOPES } from "../src/auth/scopes";

// Test helpers that sign a user in the way Claude or ChatGPT would: register
// a client, send the browser through /oauth2/authorize, sign up, consent,
// then swap the code for an access token. Everything runs through the
// Worker's real fetch handler, so the tests exercise the real auth server.

export const BASE = "http://localhost:8787";
export const MCP_URL = `${BASE}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:33418/callback";

export type TestUser = {
  token: string;
  userId: string;
  orgId: string;
  email: string;
  // From the sign-in that produced this token, to try the refresh grant.
  refreshToken?: string;
  clientId?: string;
};

// A tiny cookie jar, standing in for the browser.
export class Browser {
  private cookies = new Map<string, string>();

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE); // Better Auth refuses cross-site POSTs.
    if (this.cookies.size > 0) {
      headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await exports.default.fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const eq = pair.indexOf("=");
      this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }

  postJson(path: string, body: unknown): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  }
}

// Where Better Auth sent us next: a 3xx Location, or { url } when it answers
// a fetch with JSON instead of a redirect.
export async function nextUrl(res: Response): Promise<URL> {
  const location = res.headers.get("location");
  if (location) return new URL(location, BASE);
  const body: { url?: string } = await res.json();
  if (!body.url) throw new Error(`Expected a redirect, got ${res.status}: ${JSON.stringify(body)}`);
  return new URL(body.url, BASE);
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

let counter = 0;
const PASSWORD = "password-for-tests";

export type Started = { clientId: string; verifier: string; signInPage: URL };

// 1-2. A client registers (DCR, our fallback path) and sends the browser to
// /oauth2/authorize with PKCE, for our /mcp resource. Better Auth answers
// with our /sign-in page and the signed OAuth query. The scopes default to
// what our 401 challenge tells a real client to ask for (src/auth/scopes.ts);
// a test passes fewer to get a narrower token.
export async function startAuthorization(browser: Browser, scope: string = ALL_SCOPES.join(" ")): Promise<Started> {
  const registered = await browser.postJson("/api/auth/oauth2/register", {
    client_name: "vitest",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  const { client_id: clientId }: { client_id: string } = await registered.json();

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  });
  const signInPage = await nextUrl(await browser.fetch(`/api/auth/oauth2/authorize?${query}`));
  return { clientId, verifier, signInPage };
}

// 4-5. Allow on /consent, then swap the code for tokens, as the client's
// back end does.
export async function consentAndGetToken(browser: Browser, started: Started, consentPage: URL): Promise<{ token: string; refreshToken: string; claims: any }> { // any: decoded JWT payload
  const consented = await browser.postJson("/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: consentPage.search.slice(1),
  });
  const code = (await nextUrl(consented)).searchParams.get("code");
  if (!code) throw new Error("No authorization code after consent");

  const tokenRes = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: started.clientId,
      code_verifier: started.verifier,
      resource: MCP_URL,
    }),
  });
  const { access_token: token, refresh_token: refreshToken }: { access_token: string; refresh_token: string } = await tokenRes.json();
  const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  return { token, refreshToken, claims };
}

// Signs up a brand-new user (who gets a personal company, as admin) and
// returns an access token for /mcp, with all scopes unless `scope` says less.
export async function signUpAndGetToken(
  name = "Test User",
  email = `user${Date.now()}${counter++}@example.com`,
  scope?: string,
): Promise<TestUser> {
  const browser = new Browser();
  const started = await startAuthorization(browser, scope);

  // 3. Sign up on our /sign-in page, passing the signed query back.
  const signedUp = await browser.postJson("/api/auth/sign-up/email", {
    name,
    email,
    password: PASSWORD,
    oauth_query: started.signInPage.search.slice(1),
  });
  const { token, claims } = await consentAndGetToken(browser, started, await nextUrl(signedUp));
  return { token, userId: claims.sub, orgId: claims.org_id, email };
}

// Signs an existing user in again and connects for one chosen company, the
// way a person in several companies does: sign in, pick the company on
// /select-company, consent. Returns a token for that company.
export async function signInAndGetToken(user: TestUser, orgId: string): Promise<TestUser> {
  const browser = new Browser();
  const started = await startAuthorization(browser);
  const signedIn = await browser.postJson("/api/auth/sign-in/email", {
    email: user.email,
    password: PASSWORD,
    oauth_query: started.signInPage.search.slice(1),
  });
  let next = await nextUrl(signedIn);
  if (next.pathname === "/select-company") {
    const picked = await browser.postJson("/api/auth/organization/set-active", { organizationId: orgId });
    if (!picked.ok) throw new Error(`Could not pick company ${orgId}: ${picked.status} ${await picked.text()}`);
    next = await nextUrl(await browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) }));
  }
  const { token, refreshToken, claims } = await consentAndGetToken(browser, started, next);
  if (claims.org_id !== orgId) throw new Error(`Connected for ${claims.org_id}, not ${orgId}`);
  return { token, userId: claims.sub, orgId: claims.org_id, email: user.email, refreshToken, clientId: started.clientId };
}

// A browser signed in as this user with a session cookie, outside any OAuth
// flow, as on /accept-invitation.
export async function signedInBrowser(user: TestUser): Promise<Browser> {
  const browser = new Browser();
  const response = await browser.postJson("/api/auth/sign-in/email", { email: user.email, password: PASSWORD });
  if (!response.ok) throw new Error(`Sign-in failed: ${response.status} ${await response.text()}`);
  return browser;
}

// Marks the user's email as verified in D1, as an identity provider's
// sign-in would. The server sends no email, so there is no other way here.
export async function markEmailVerified(user: TestUser): Promise<void> {
  await env.AUTH_DB.prepare('UPDATE "user" SET emailVerified = 1 WHERE id = ?').bind(user.userId).run();
}

// Changes a user's role in a company directly in D1, as an admin tool would.
export async function setRole(user: TestUser, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?")
    .bind(role, user.userId, user.orgId)
    .run();
}

// Removes a user from their company directly in D1.
export async function removeFromCompany(user: TestUser): Promise<void> {
  await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
    .bind(user.userId, user.orgId)
    .run();
}
