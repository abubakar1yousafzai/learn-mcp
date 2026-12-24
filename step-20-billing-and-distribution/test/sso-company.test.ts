import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { emailInDomains } from "../src/auth/create-auth";
import {
  Browser,
  consentAndGetToken,
  markEmailVerified,
  MCP_URL,
  nextUrl,
  signedInBrowser,
  signUpAndGetToken,
  startAuthorization,
  type Started,
  type TestUser,
} from "./auth-helpers";
import { callTool } from "./mcp-call";
import { idpSignsIn, type IdpPerson, oidcProvider } from "./mock-idp";

// Step 7's SSO: a company links its own OIDC identity provider to its
// organization, and staff who sign in through it land in that company as
// members, with a token for /mcp that speaks for that company only.
//
// The IdP is the pretend one in mock-idp.ts; everything on Stockroom's side
// (sign-in, callback, ID token check, provisioning, consent, token, /mcp)
// is the real code.

afterEach(() => {
  vi.restoreAllMocks();
});

let counter = 0;

// Acme: a company (an admin's company) with its IdP registered for its own
// email domain, and the domain verified.
type Company = { admin: TestUser; providerId: string; domain: string };

async function companyWithIdp(name: string): Promise<Company> {
  const admin = await signUpAndGetToken(name);
  const providerId = `idp-${Date.now()}-${counter++}`;
  const domain = `${providerId}.example`;
  const registered = await (await signedInBrowser(admin)).postJson(
    "/api/auth/sso/register",
    oidcProvider(providerId, domain, admin.orgId),
  );
  expect(registered.status, await registered.clone().text()).toBe(200);
  // As POST /sso/verify-domain records after it finds the DNS TXT record.
  await env.AUTH_DB.prepare("UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = ?").bind(providerId).run();
  return { admin, providerId, domain };
}

type Connecting = { browser: Browser; started: Started; next: URL };

// What Claude or ChatGPT does when the person chooses "Sign in with your
// company": start the OAuth flow, type the work email on /sign-in, go to the
// IdP, and come back to our callback. `signsInAs` is who the IdP says it is.
async function connectThroughIdp(company: Company, typedEmail: string, signsInAs: IdpPerson): Promise<Connecting> {
  const browser = new Browser();
  const started = await startAuthorization(browser);
  const toIdp = await nextUrl(
    await browser.postJson("/api/auth/sign-in/sso", {
      email: typedEmail,
      callbackURL: "/sign-in",
      errorCallbackURL: "/sign-in",
      oauth_query: started.signInPage.search.slice(1),
    }),
  );
  expect(toIdp.origin).toBe("https://idp.example.com");

  idpSignsIn(signsInAs);
  const state = encodeURIComponent(toIdp.searchParams.get("state")!);
  const back = await browser.fetch(`/api/auth/sso/callback/${company.providerId}?code=test-code&state=${state}`, {
    headers: { accept: "text/html" },
  });
  return { browser, started, next: await nextUrl(back) };
}

async function finish(c: Connecting, email: string): Promise<TestUser> {
  const { token, claims } = await consentAndGetToken(c.browser, c.started, c.next);
  return { token, userId: claims.sub, orgId: claims.org_id, email };
}

// The status of one tools/list call: 200 while the user may use this company.
async function mcpStatus(user: TestUser): Promise<number> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${user.token}`,
      host: "localhost:8787",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "sso-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  await response.text();
  return response.status;
}

const memberships = (userId: string) =>
  env.AUTH_DB.prepare("SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt")
    .bind(userId)
    .all<{ organizationId: string; role: string }>()
    .then((r) => r.results);

describe("staff signing in through their company's identity provider", () => {
  let acme: Company;
  let ali: TestUser;
  beforeAll(async () => {
    acme = await companyWithIdp("Acme Admin");
  });

  it("land in that company as members, with no personal company, straight to consent", async () => {
    const email = `ali@${acme.domain}`;
    const connecting = await connectThroughIdp(acme, email, { sub: "ali-001", email, name: "Ali Staff" });
    // One company, so no picker.
    expect(connecting.next.pathname).toBe("/consent");

    ali = await finish(connecting, email);
    expect(ali.orgId).toBe(acme.admin.orgId);
    expect(await memberships(ali.userId)).toEqual([{ organizationId: acme.admin.orgId, role: "member" }]);

    const companies = await callTool(ali, "list_my_companies", {});
    expect(companies.structuredContent.companies).toEqual([{ name: "Acme Admin's company", role: "member", current: true }]);
    // A member: the admin tools refuse them.
    const members = await callTool(ali, "list_company_members", {});
    expect(members.content[0].text).toMatch(/^403 Forbidden/);
  });

  it("have the email the IdP vouched for marked verified", async () => {
    const row = await env.AUTH_DB.prepare('SELECT emailVerified FROM "user" WHERE id = ?').bind(ali.userId).first<{ emailVerified: number }>();
    expect(row?.emailVerified).toBe(1);
  });

  it("a second sign-in reuses the same account and company", async () => {
    const email = `ali@${acme.domain}`;
    const again = await finish(await connectThroughIdp(acme, email, { sub: "ali-001", email, name: "Ali Staff" }), email);
    expect(again.userId).toBe(ali.userId);
    expect(again.orgId).toBe(acme.admin.orgId);
  });
});

describe("an IdP speaks only for its company's own email domain", () => {
  it("refuses an email outside the verified domain, and creates no account", async () => {
    const acme = await companyWithIdp("Acme Two");
    const outsider = `victim-${counter++}@elsewhere.example`;
    const connecting = await connectThroughIdp(acme, `eve@${acme.domain}`, { sub: "eve-001", email: outsider, name: "Eve" });
    expect(connecting.next.pathname).toBe("/sign-in");
    expect(connecting.next.searchParams.get("error")).toBe("SSO_EMAIL_OUTSIDE_COMPANY_DOMAIN");
    expect(await env.AUTH_DB.prepare('SELECT id FROM "user" WHERE email = ?').bind(outsider).first()).toBeNull();
  });

  it("matches the domain, its subdomains and every domain in a list, nothing else", () => {
    expect(emailInDomains("a@acme.com", "acme.com")).toBe(true);
    expect(emailInDomains("a@eu.acme.com", "acme.com")).toBe(true);
    expect(emailInDomains("a@ACME.com", "other.com, acme.com")).toBe(true);
    expect(emailInDomains("a@notacme.com", "acme.com")).toBe(false);
    expect(emailInDomains("a@acme.com.evil.example", "acme.com")).toBe(false);
    expect(emailInDomains("no-at-sign", "acme.com")).toBe(false);
  });
});

describe("someone in two companies", () => {
  let acme: Company;
  let beta: TestUser; // another company's admin, no SSO
  let sara: TestUser; // Acme staff, signed in through Acme's IdP
  const person = (): IdpPerson => ({ sub: "sara-001", email: sara.email, name: "Sara Staff" });

  beforeAll(async () => {
    acme = await companyWithIdp("Acme Three");
    beta = await signUpAndGetToken("Beta Admin");
    const email = `sara@${acme.domain}`;
    const first = await connectThroughIdp(acme, email, { sub: "sara-001", email, name: "Sara Staff" });
    sara = await finish(first, email);
    vi.restoreAllMocks();

    // Beta invites her. Her email is verified (her IdP vouched for it), so
    // she can accept, in the browser she signed in with.
    const invited = await callTool(beta, "invite_member", { email: sara.email });
    const invitationId = new URL(invited.structuredContent.invitation_url).searchParams.get("id");
    const accepted = await first.browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  });

  it("is asked which company, with the IdP's company ticked", async () => {
    const connecting = await connectThroughIdp(acme, sara.email, person());
    expect(connecting.next.pathname).toBe("/select-company");
    const session = await (await connecting.browser.fetch("/api/auth/get-session", { headers: { accept: "application/json" } })).json<any>(); // any: Better Auth session JSON
    expect(session.session.activeOrganizationId).toBe(acme.admin.orgId);

    // Continue with the ticked one: the connection is for Acme.
    const cont = await connecting.browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: connecting.next.search.slice(1) });
    const atAcme = await finish({ ...connecting, next: await nextUrl(cont) }, sara.email);
    expect(atAcme.orgId).toBe(acme.admin.orgId);
  });

  it("can choose the other company, and each token speaks for one company only", async () => {
    const connecting = await connectThroughIdp(acme, sara.email, person());
    const picked = await connecting.browser.postJson("/api/auth/organization/set-active", { organizationId: beta.orgId });
    expect(picked.status).toBe(200);
    const cont = await connecting.browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: connecting.next.search.slice(1) });
    const atBeta = await finish({ ...connecting, next: await nextUrl(cont) }, sara.email);
    expect(atBeta.orgId).toBe(beta.orgId);

    const companies = await callTool(atBeta, "list_my_companies", {});
    expect(companies.structuredContent.companies).toEqual([
      { name: "Acme Three's company", role: "member", current: false },
      { name: "Beta Admin's company", role: "member", current: true },
    ]);
  });
});

describe("an account that existed before the company turned on SSO", () => {
  it("is refused while its own email is unverified, so an IdP can't take over a password account", async () => {
    const acme = await companyWithIdp("Acme Five");
    const email = `nadia@${acme.domain}`;
    await signUpAndGetToken("Nadia", email);
    const connecting = await connectThroughIdp(acme, email, { sub: "nadia-001", email, name: "Nadia" });
    expect(connecting.next.pathname).toBe("/sign-in");
    expect(connecting.next.searchParams.get("error")).toMatch(/account not linked/);
  });

  it("once verified, is linked, joins as member, and the picker ticks the IdP's company, not their first", async () => {
    const acme = await companyWithIdp("Acme Six");
    const email = `zain@${acme.domain}`;
    const zain = await signUpAndGetToken("Zain", email); // his own company comes first
    await markEmailVerified(zain);

    const connecting = await connectThroughIdp(acme, email, { sub: "zain-001", email, name: "Zain" });
    expect(connecting.next.pathname).toBe("/select-company");
    expect(await memberships(zain.userId)).toEqual([
      { organizationId: zain.orgId, role: "admin" },
      { organizationId: acme.admin.orgId, role: "member" },
    ]);
    const session = await (await connecting.browser.fetch("/api/auth/get-session", { headers: { accept: "application/json" } })).json<any>(); // any: Better Auth session JSON
    expect(session.session.activeOrganizationId).toBe(acme.admin.orgId);

    const cont = await connecting.browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: connecting.next.search.slice(1) });
    const atAcme = await finish({ ...connecting, next: await nextUrl(cont) }, email);
    expect(atAcme.userId).toBe(zain.userId);
    expect(atAcme.orgId).toBe(acme.admin.orgId);
  });
});

describe("removing an SSO member", () => {
  it("ends their access at once, warns the admin, and their next IdP sign-in adds them back as member", async () => {
    const acme = await companyWithIdp("Acme Four");
    const email = `omar@${acme.domain}`;
    const omar = await finish(await connectThroughIdp(acme, email, { sub: "omar-001", email, name: "Omar" }), email);
    vi.restoreAllMocks();
    expect(await mcpStatus(omar)).toBe(200);

    const removed = await callTool(acme.admin, "remove_member", { email });
    expect(removed.structuredContent).toEqual({ email, removed: true, rejoins_through_sso: true });
    expect(removed.content[0].text).toMatch(/remove them in the identity provider/);
    expect(await mcpStatus(omar)).toBe(403);

    // The IdP still signs him in, so the SSO plugin makes him a member again.
    const back = await finish(await connectThroughIdp(acme, email, { sub: "omar-001", email, name: "Omar" }), email);
    expect(back.orgId).toBe(acme.admin.orgId);
    expect(await memberships(omar.userId)).toEqual([{ organizationId: acme.admin.orgId, role: "member" }]);
  });
});
