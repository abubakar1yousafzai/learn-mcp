import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

// What createAuth needs from the outside world. Passed in (rather than read
// from cloudflare:workers here) so Better Auth's CLI can load this file in
// Node to generate the schema, where no Worker bindings exist.
export type AuthConfig = {
  // The D1 database Better Auth keeps everything in. The CLI passes an empty
  // in-memory SQLite database instead (D1 is SQLite too), so the schema it
  // generates is the full set of tables.
  database: BetterAuthOptions["database"];
  // This Worker's public origin, e.g. https://learn-mcp-step-04.<you>.workers.dev
  // or http://localhost:8787 in local dev.
  baseURL: string;
  // Signs sessions, cookies and the OAuth query passed between pages.
  secret: string;
};

// Builds the one Better Auth instance this Worker uses. It is both:
// - the OAuth authorization server Claude and ChatGPT sign users in with, and
// - the source of the discovery metadata that tells them where it is.
export function createAuth(config: AuthConfig) {
  // The MCP endpoint is the protected resource. Access tokens are issued for
  // exactly this URL (their `aud` claim), so a token minted for some other
  // server can't be replayed here, and ours can't be replayed elsewhere.
  const mcpResource = `${config.baseURL}/mcp`;

  // The company IDs a user belongs to, oldest membership first. Read straight
  // from the member table, so a removal takes effect at once.
  async function companiesOf(userId: string): Promise<string[]> {
    const ctx = await auth.$context;
    const rows = await ctx.adapter.findMany<{ organizationId: string; createdAt: Date }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
    });
    return rows.map((row) => row.organizationId);
  }

  // The company this sign-in is for: the one the user picked (the session's
  // active organization), but only if they are still a member of it. With no
  // valid pick, a user in exactly one company gets that one; a user in
  // several must choose, so we return undefined.
  async function chosenCompany(
    userId: string,
    session: Record<string, unknown>,
  ): Promise<string | undefined> {
    const companies = await companiesOf(userId);
    const active = session.activeOrganizationId;
    if (typeof active === "string" && companies.includes(active)) return active;
    return companies.length === 1 ? companies[0] : undefined;
  }

  const auth = betterAuth({
    database: config.database,
    baseURL: config.baseURL,
    // Every Better Auth endpoint lives under /api/auth. This is also the
    // issuer path: the issuer is <baseURL>/api/auth.
    basePath: "/api/auth",
    secret: config.secret,

    // Users sign in with email and password on our /sign-in page. No email
    // service is needed for this step, so no email verification yet.
    emailAndPassword: { enabled: true },

    // The jwt() plugin's own /token endpoint hands out a JWT for a browser
    // session. We switch it off: access tokens for /mcp come only from the
    // OAuth flow (/oauth2/token), never from a session cookie.
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On first sign-up we create a
          // personal one and make them its admin (creatorRole below).
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // A new session starts with the user's first company selected, so
          // someone in only one company is never asked to choose.
          before: async (session) => {
            const [first] = await companiesOf(session.userId);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    plugins: [
      // Companies (tenants), members and roles. Whoever creates a company is
      // its "admin"; people added later default to "member".
      organization({ creatorRole: "admin" }),

      // Signs the OAuth access tokens as JWTs and publishes the public keys
      // at /api/auth/jwks. disableSettingJwtHeader stops it adding a
      // `set-auth-jwt` header to normal session responses, so a session JWT
      // never leaks out where it could be mistaken for an access token.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server, set up for MCP. It is the OAuth
      // provider itself, so we don't add oauthProvider() as well.
      mcp({
        resource: mcpResource,

        // Where /oauth2/authorize sends the browser. Our own small pages.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // openid/profile/email identify the user; offline_access lets the
        // client get a refresh token so the user isn't asked to sign in
        // again every hour.
        scopes: ["openid", "profile", "email", "offline_access"],

        // Only the grants a person signing in needs: the authorization code
        // (with PKCE) and refresh. No client_credentials, so no app can get a
        // token for /mcp without a person behind it.
        grantTypes: ["authorization_code", "refresh_token"],

        // After sign-in and before consent: choose which company this
        // connection is for. Asked only when the user has more than one.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            if (isContinuation) {
              // The page says a company was chosen. Don't trust that: check
              // the session really has one the user belongs to.
              return (await chosenCompany(user.id, session)) === undefined;
            }
            return (await companiesOf(user.id)).length > 1;
          },
          // Consent is stored per company, so agreeing for company A doesn't
          // grant a client access to company B. The same value reaches
          // customAccessTokenClaims as referenceId.
          consentReferenceId: async ({ user, session }) => {
            const orgId = await chosenCompany(user.id, session);
            if (!orgId) throw new Error("No company selected for this sign-in");
            return orgId;
          },
        },

        // Puts the chosen company into the access token as `org_id`, so the
        // MCP server knows which company every call is for. The role is not
        // put in the token: the server looks it up on every request, so a
        // demotion takes effect at once.
        customAccessTokenClaims: ({ referenceId }) =>
          referenceId ? { org_id: referenceId } : {},

        // Dynamic Client Registration, kept only as the fallback the
        // 2026-07-28 spec still allows for clients without CIMD. Clients
        // register without signing in first (that's how DCR works), and
        // "infer" lets native clients with loopback callbacks register.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),

      // Client ID Metadata Documents, the preferred way: the client_id is an
      // HTTPS URL to the client's own description, which we fetch and check.
      cimd({
        fetchClientMetadataResource,
        // Apply the rules the 2026-07-28 MCP spec adds on top of the CIMD
        // draft (client_name and redirect_uris are required).
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
