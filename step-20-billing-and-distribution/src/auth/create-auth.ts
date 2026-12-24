import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { ALL_SCOPES } from "./scopes";
import { isPlainLine, NAME_MAX_CHARS } from "../schemas/plain-text";

// Step 16: display names and company names are typed by anyone who signs up,
// and later reach the model (list_company_members, list_my_companies) and
// other people's screens. So each is one line of plain text, 1 to
// NAME_MAX_CHARS characters: no line breaks that could fake a new block of
// text, no invisible characters that could hide some of it from a person
// while the model reads it. The text itself may still say anything: the
// tools mark it as data (src/tools/untrusted.ts).
const NAME_PATHS: Record<string, (body: Record<string, unknown>) => unknown> = {
  "/sign-up/email": (body) => body.name,
  "/update-user": (body) => body.name,
  "/organization/create": (body) => body.name,
  "/organization/update": (body) => (body.data as Record<string, unknown> | undefined)?.name,
};

export function nameProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.trim() === "" || value.length > NAME_MAX_CHARS || !isPlainLine(value)) {
    return `A name must be 1 to ${NAME_MAX_CHARS} characters on one line, with no line breaks, tabs or invisible characters.`;
  }
  return null;
}

// A name from a company's identity provider (SSO) isn't refused, so staff
// can always sign in: it is cleaned to one plain line instead.
const cleanName = (name: string) =>
  name.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX_CHARS) || "Staff member";

// What createAuth needs from the outside world. Passed in (rather than read
// from cloudflare:workers here) so Better Auth's CLI can load this file in
// Node to generate the schema, where no Worker bindings exist.
export type AuthConfig = {
  // The D1 database Better Auth keeps everything in. The CLI passes an empty
  // in-memory SQLite database instead (D1 is SQLite too), so the schema it
  // generates is the full set of tables.
  database: BetterAuthOptions["database"];
  // This Worker's public origin, e.g. https://learn-mcp-step-20.<you>.workers.dev
  // or http://localhost:8787 in local dev.
  baseURL: string;
  // Signs sessions, cookies and the OAuth query passed between pages.
  secret: string;
  // Origins of company identity providers Stockroom has approved for SSO,
  // e.g. https://login.microsoftonline.com or https://acme.okta.com. Better
  // Auth fetches an IdP's discovery document only from a trusted origin, so
  // a company admin can't point our server at an arbitrary URL. Empty means
  // no company can register an IdP yet.
  ssoIdpOrigins: string[];
};

// Every URL in an IdP registration that our server will contact or send
// people to. Each must be on an approved origin.
const IDP_URL_FIELDS = {
  oidcConfig: ["discoveryEndpoint", "authorizationEndpoint", "tokenEndpoint", "userInfoEndpoint", "jwksEndpoint"],
  samlConfig: ["entryPoint"],
} as const;

function idpUrlsIn(body: Record<string, unknown>): string[] {
  const urls: string[] = [];
  for (const [section, fields] of Object.entries(IDP_URL_FIELDS)) {
    const config = body[section];
    if (typeof config !== "object" || config === null) continue;
    for (const field of fields) {
      const value = (config as Record<string, unknown>)[field];
      if (typeof value === "string") urls.push(value);
    }
  }
  return urls;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// SSO sign-ins arrive at these Better Auth routes (OIDC callback, SAML ACS),
// e.g. /sso/callback/:providerId. A hook's ctx.path is the route pattern;
// the provider's id is in ctx.params.
function isSsoSignIn(path: string | undefined): boolean {
  return path?.startsWith("/sso/callback") === true || path?.startsWith("/sso/saml2/sp/acs") === true;
}

type HookContext = { path?: string; params?: Record<string, unknown> } | null | undefined;

function ssoProviderIdIn(ctx: HookContext): string | undefined {
  const id = ctx?.params?.providerId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

// True when the email's domain is one of the provider's domains (a
// comma-separated list) or a subdomain of one, the same rule the SSO plugin
// uses to send someone to that provider in the first place.
export function emailInDomains(email: string, domains: string): boolean {
  const emailDomain = email.split("@")[1]?.trim().toLowerCase();
  if (!emailDomain) return false;
  return domains
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
    .some((d) => emailDomain === d || emailDomain.endsWith(`.${d}`));
}

type SsoProviderRow = { providerId: string; domain: string; organizationId: string | null };

const OUTSIDE_DOMAIN = (email: string) =>
  new APIError("FORBIDDEN", {
    code: "SSO_EMAIL_OUTSIDE_COMPANY_DOMAIN",
    message: `Your company's sign-in vouched for ${email}, which isn't on the company's verified email domain, so Stockroom refused it.`,
  });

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

  // The company identity provider an SSO sign-in is coming through, from
  // the callback route's providerId. undefined if the path names none we know.
  async function ssoProviderFor(hookCtx: HookContext): Promise<SsoProviderRow | undefined> {
    const providerId = ssoProviderIdIn(hookCtx);
    if (!providerId) return undefined;
    const ctx = await auth.$context;
    const row = await ctx.adapter.findOne<SsoProviderRow>({
      model: "ssoProvider",
      where: [{ field: "providerId", value: providerId }],
    });
    return row ?? undefined;
  }

  // A company's IdP speaks only for its own staff: the email it signs in
  // must be on the domain the company proved it owns (DNS). We trust the
  // IdP's email_verified claim (trustEmailVerified below), so without this
  // an IdP could vouch for, say, someone@gmail.com and that account could
  // then accept invitations meant for that address.
  async function assertSsoEmailInDomain(hookCtx: HookContext, email: string): Promise<SsoProviderRow> {
    const provider = await ssoProviderFor(hookCtx);
    if (!provider || !emailInDomains(email, provider.domain)) throw OUTSIDE_DOMAIN(email);
    return provider;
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

    // Step 16 (SECURITY.md, R3): limit the public auth endpoints per client
    // IP. Better Auth switches its limiter on only when NODE_ENV is
    // "production", which a Worker doesn't set, and by default counts in
    // memory, which on Workers is per instance. So: on, counted in D1
    // (migrations/0003_rate_limit.sql), keyed by Cloudflare's
    // cf-connecting-ip header, which Cloudflare sets itself and a client
    // can't choose. Its built-in rules then apply: sign-in and sign-up 3 per
    // 10 seconds per IP, everything else 100 per 10 seconds; registering an
    // OAuth client (DCR, which writes a D1 row) 5 per minute.
    //
    // A request with no cf-connecting-ip (local `cf dev`, the tests) is not
    // limited, rather than all such requests sharing one bucket: on
    // Cloudflare the header is always there.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/**": (request: Request, current: { window: number; max: number }) => {
          if (!request.headers.get("cf-connecting-ip")) return false;
          if (new URL(request.url).pathname.endsWith("/oauth2/register")) return { window: 60, max: 5 };
          return current;
        },
      },
    },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    // The jwt() plugin's own /token endpoint hands out a JWT for a browser
    // session. We switch it off: access tokens for /mcp come only from the
    // OAuth flow (/oauth2/token), never from a session cookie.
    disabledPaths: ["/token"],

    // Origins allowed besides our own: only the approved company IdPs (for
    // SSO discovery and their SAML posts). Never filled from a provider row
    // or a request, so it is the operator's decision, not a tenant's.
    trustedOrigins: config.ssoIdpOrigins,

    hooks: {
      // A company's IdP must belong to a company. The SSO plugin then checks
      // the caller is an admin of that company (403 otherwise). Without this
      // rule any signed-in user could register an IdP owned by nobody.
      before: createAuthMiddleware(async (ctx) => {
        const nameOf = NAME_PATHS[ctx.path];
        if (nameOf) {
          const problem = nameProblem(nameOf((ctx.body ?? {}) as Record<string, unknown>));
          if (problem) throw new APIError("BAD_REQUEST", { message: problem });
          return;
        }
        if (ctx.path !== "/sso/register" && ctx.path !== "/sso/update-provider") return;
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        if (ctx.path === "/sso/register" && (typeof body.organizationId !== "string" || body.organizationId === "")) {
          throw new APIError("BAD_REQUEST", {
            message: "An identity provider must be linked to your company: pass organizationId (you must be its admin).",
          });
        }
        // The plugin checks trustedOrigins only when it fetches a discovery
        // document. With skipDiscovery a registration could name any token
        // or JWKS endpoint, which our Worker would then call. So every
        // endpoint must be on an origin Stockroom approved.
        for (const url of idpUrlsIn(body)) {
          const origin = originOf(url);
          if (!origin || !config.ssoIdpOrigins.includes(origin)) {
            throw new APIError("BAD_REQUEST", {
              message: `${origin ?? url} is not an approved identity provider. Ask Stockroom to approve it first.`,
            });
          }
        }
      }),
    },

    databaseHooks: {
      user: {
        create: {
          // A first SSO sign-in creates the user: only for an email on the
          // IdP company's verified domain (see assertSsoEmailInDomain).
          before: async (user, ctx) => {
            if (isSsoSignIn(ctx?.path)) {
              await assertSsoEmailInDomain(ctx, user.email);
              return { data: { ...user, name: cleanName(user.name ?? "") } };
            }
          },
          // Every user belongs to a company. On first sign-up we create a
          // personal one and make them its admin (creatorRole below). Staff
          // signing in through their company's SSO for the first time are
          // the exception: the SSO plugin adds them to that company as
          // members, so they get no personal company.
          after: async (user, ctx) => {
            if (isSsoSignIn(ctx?.path)) return;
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
          // A new session starts with a company selected:
          // - signed in through a company's IdP (SSO): that company. Staff
          //   land in the company whose IdP they used. The SSO plugin adds
          //   them as member right after this, so on a first sign-in the
          //   membership doesn't exist yet; chosenCompany() checks it later.
          // - otherwise: the user's first company, so someone in only one
          //   company is never asked to choose.
          // Someone in several companies is still asked (postLogin below),
          // with this one ticked.
          before: async (session, ctx) => {
            if (isSsoSignIn(ctx?.path)) {
              const ownerCtx = await auth.$context;
              const user = await ownerCtx.internalAdapter.findUserById(session.userId);
              const provider = await assertSsoEmailInDomain(ctx, user?.email ?? "");
              return { data: { ...session, activeOrganizationId: provider.organizationId } };
            }
            const [first] = await companiesOf(session.userId);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    plugins: [
      // Companies (tenants), members and roles. Whoever creates a company is
      // its "admin"; people added later default to "member".
      //
      // Invitations: the server sends no email, so the only proof that the
      // person accepting owns the invited address is a VERIFIED email on
      // their account. requireEmailVerificationOnInvitation makes Better
      // Auth refuse to show, accept or reject an invitation for a signed-in
      // user whose email isn't verified, on top of its own check that the
      // email matches. Email-and-password accounts aren't verified in this
      // step (no email service), so only accounts whose email a company's
      // identity provider vouched for can accept (TENANCY.md, section 7).
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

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
        // again every hour. stockroom:read, :write and :admin say which
        // tools the token may call (src/auth/scopes.ts, step 16). A client
        // registered without a scope list may request all of them; one that
        // asks for fewer gets fewer, and each tool checks its own.
        scopes: [...ALL_SCOPES],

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

      // Sign in with your company (SSO). A company admin registers their
      // company's OIDC or SAML identity provider (Okta, Entra ID, Google
      // Workspace...) for their email domain; their staff then type their
      // work email on /sign-in and are sent to that IdP to sign in.
      //
      // SSO only proves who the person is. What they may do is still ours:
      // they join the company as "member", the role lives in our member
      // table and is read on every /mcp call, and the access token is still
      // ours, issued by mcp() for /mcp. The IdP's own tokens never reach the
      // MCP server.
      sso({
        // Believe the IdP's email_verified claim. Safe only together with
        // the domain check above: a provider is linked to one company,
        // approved by Stockroom (SSO_IDP_ORIGINS), its domain proven by DNS,
        // and it may only sign in emails on that domain. This is what lets
        // SSO staff accept an invitation to another company (TENANCY.md,
        // section 8), since the server sends no verification email.
        trustEmailVerified: true,
        organizationProvisioning: {
          // Never "admin", and no getRole mapping IdP groups to admin: that
          // would let whoever controls an IdP group manage this company and
          // its identity provider. An existing admin promotes people.
          defaultRole: "member",
        },
        // A company proves it owns the email domain with a DNS TXT record
        // before its IdP can sign anyone in. Without this, an admin could
        // register an IdP for someone else's domain (say gmail.com) and
        // capture their staff's sign-ins.
        domainVerification: { enabled: true },
        // Only a company admin may register (enforced by the hook above and
        // the plugin's own admin check); a few IdPs per admin is plenty.
        providersLimit: 3,
        // SAML: answers must match a request we sent (the default), and
        // unsolicited IdP-initiated logins stay off (the default), since an
        // attacker could use one to sign a victim into the attacker's account.
        saml: { enableInResponseToValidation: true, allowIdpInitiated: false },
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
