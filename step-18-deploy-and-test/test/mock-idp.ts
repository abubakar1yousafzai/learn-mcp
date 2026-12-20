import { vi } from "vitest";

// A pretend company identity provider (an OIDC IdP like Okta or Entra ID) at
// https://idp.example.com, an origin the tests approve in SSO_IDP_ORIGINS.
// Nothing leaves the test: fetch is intercepted for that origin only, so the
// server's real SSO code runs end to end (token request, ID token signature
// check against the JWKS) against keys made here.

export const IDP = "https://idp.example.com";
export const IDP_CLIENT_ID = "stockroom-test";

export type IdpPerson = { sub: string; email: string; name: string; email_verified?: boolean };

const keys = crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
) as Promise<CryptoKeyPair>;

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const json64 = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function idToken(person: IdpPerson): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = json64({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const payload = json64({
    iss: IDP,
    aud: IDP_CLIENT_ID,
    iat: now,
    exp: now + 300,
    email_verified: true,
    ...person,
  });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (await keys).privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}

// Makes the IdP answer for this person until the test's mocks are restored:
// the token endpoint returns an ID token for them, and the JWKS endpoint the
// key it is signed with.
export function idpSignsIn(person: IdpPerson): void {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== IDP) return realFetch(input, init);
    if (url.pathname === "/jwks") {
      const jwk = await crypto.subtle.exportKey("jwk", (await keys).publicKey);
      return Response.json({ keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
    }
    if (url.pathname === "/token") {
      return Response.json({ access_token: "idp-access-token", token_type: "Bearer", expires_in: 300, id_token: await idToken(person) });
    }
    return new Response("not found", { status: 404 });
  });
}

// The registration body for a company's provider at this IdP.
export function oidcProvider(providerId: string, domain: string, organizationId: string) {
  return {
    providerId,
    issuer: IDP,
    domain,
    organizationId,
    oidcConfig: {
      clientId: IDP_CLIENT_ID,
      clientSecret: "test-only-client-secret",
      skipDiscovery: true,
      authorizationEndpoint: `${IDP}/authorize`,
      tokenEndpoint: `${IDP}/token`,
      jwksEndpoint: `${IDP}/jwks`,
    },
  };
}
