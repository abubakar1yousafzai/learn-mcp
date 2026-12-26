import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseOrigins } from "../src/auth/auth";
import { Browser } from "./auth-helpers";

let counter = 0;

// A signed-in browser for a brand-new user, plus their personal company
// (where they are admin). No OAuth here: SSO set-up happens in the browser.
async function signedInAdmin() {
  const browser = new Browser();
  const email = `sso-admin-${Date.now()}-${counter++}@example.com`;
  const res = await browser.postJson("/api/auth/sign-up/email", { name: "Admin", email, password: "password1234" });
  expect(res.status).toBe(200);
  const { user } = (await res.json()) as { user: { id: string } };
  const row = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?").bind(user.id).first<{ organizationId: string }>();
  return { browser, userId: user.id, orgId: row?.organizationId ?? "" };
}

// An OIDC provider at our test IdP, with its endpoints given so nothing is fetched.
function oidcProvider(providerId: string, domain: string, organizationId?: string) {
  return {
    providerId,
    issuer: "https://idp.example.com",
    domain,
    ...(organizationId === undefined ? {} : { organizationId }),
    oidcConfig: {
      clientId: "stockroom-test",
      clientSecret: "test-only-client-secret",
      skipDiscovery: true,
      authorizationEndpoint: "https://idp.example.com/authorize",
      tokenEndpoint: "https://idp.example.com/token",
      jwksEndpoint: "https://idp.example.com/jwks",
    },
  };
}

describe("registering a company identity provider", () => {
  it("refuses a provider that isn't linked to a company", async () => {
    const { browser } = await signedInAdmin();
    const res = await browser.postJson("/api/auth/sso/register", oidcProvider(`p-${counter++}`, "acme-a.example"));
    expect(res.status).toBe(400);
  });

  it("refuses a member: only the company's admin may register its IdP", async () => {
    const { browser, userId, orgId } = await signedInAdmin();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(userId).run();
    const res = await browser.postJson("/api/auth/sso/register", oidcProvider(`p-${counter++}`, "acme-b.example", orgId));
    expect(res.status).toBe(403);
  });

  it("refuses an IdP whose origin Stockroom hasn't approved", async () => {
    const { browser, orgId } = await signedInAdmin();
    const body = oidcProvider(`p-${counter++}`, "acme-c.example", orgId);
    body.issuer = "https://evil.example";
    body.oidcConfig.authorizationEndpoint = "https://evil.example/authorize";
    body.oidcConfig.tokenEndpoint = "https://evil.example/token";
    body.oidcConfig.jwksEndpoint = "https://evil.example/jwks";
    const res = await browser.postJson("/api/auth/sso/register", body);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await env.AUTH_DB.prepare("SELECT id FROM ssoProvider WHERE providerId = ?").bind(body.providerId).first()).toBeNull();
  });
});

describe("signing in with your company", () => {
  it("sends staff to their company's IdP, but only once the domain is verified", async () => {
    const { browser, orgId } = await signedInAdmin();
    const providerId = `acme-${counter++}`;
    const domain = `${providerId}.example`;
    const reg = await browser.postJson("/api/auth/sso/register", oidcProvider(providerId, domain, orgId));
    expect(reg.status).toBe(200);
    const registered = (await reg.json()) as { domainVerificationToken?: string };
    // The company proves it owns the domain with this value in a DNS TXT record.
    expect(registered.domainVerificationToken).toBeTruthy();

    const staff = new Browser();
    const signIn = () =>
      staff.postJson("/api/auth/sign-in/sso", { email: `ali@${domain}`, callbackURL: "/sign-in" });

    // Not verified yet: no one can sign in through it.
    expect((await signIn()).status).toBe(401);

    // Verified (as POST /sso/verify-domain would record after the DNS check).
    await env.AUTH_DB.prepare("UPDATE ssoProvider SET domainVerified = 1 WHERE providerId = ?").bind(providerId).run();
    const res = await signIn();
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const next = new URL(url);
    expect(next.origin).toBe("https://idp.example.com");
    expect(next.searchParams.get("redirect_uri")).toBe(`http://localhost:8787/api/auth/sso/callback/${providerId}`);
    expect(next.searchParams.get("code_challenge")).toBeTruthy(); // PKCE stays on
  });

  it("finds no IdP for an email domain no company has registered", async () => {
    const res = await new Browser().postJson("/api/auth/sign-in/sso", {
      email: "someone@nobody-registered.example",
      callbackURL: "/sign-in",
    });
    expect(res.status).toBe(404);
  });

  it("only accepts https origins in SSO_IDP_ORIGINS", () => {
    expect(parseOrigins(undefined)).toEqual([]);
    expect(parseOrigins(" https://acme.okta.com , https://login.microsoftonline.com")).toEqual([
      "https://acme.okta.com",
      "https://login.microsoftonline.com",
    ]);
    expect(() => parseOrigins("http://acme.okta.com")).toThrow(/https origins/);
    expect(() => parseOrigins("https://acme.okta.com/path")).toThrow(/https origins/);
  });
});
