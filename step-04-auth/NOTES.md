# Step 04 notes: Authorization with Better Auth and D1

Live `/mcp` URL: https://learn-mcp-step-04.fde-bootcamp.workers.dev/mcp

## Deployment

- Worker `learn-mcp-step-04`, deployed 2026-12-04.
- Secret `BETTER_AUTH_SECRET` set with `wrangler secret put` (a fresh value, not the local one).
- `BETTER_AUTH_URL` is a plain var in `wrangler.jsonc`.
- D1 `learn-mcp-step-04-auth` has both migrations applied (`--remote`): `0001_better_auth.sql` and `0002_sso.sql`.
- Latest deploy: version `de5c0474` (security fixes and SSO), with `SSO_IDP_ORIGINS` empty, so no company can register an IdP yet.

## Smoke checks on the live server

- `POST /mcp` with no token: `401` with
  `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
- `/.well-known/oauth-protected-resource/mcp` names `/mcp` as the resource and `/api/auth` as the authorization server.
- `/.well-known/oauth-authorization-server/api/auth` has `client_id_metadata_document_supported: true` and a `registration_endpoint` (DCR fallback).
- `/oauth2/authorize` with ChatGPT's CIMD `client_id` (`https://chatgpt.com/oauth/client.json`) fetched and accepted the document and redirected to `/sign-in`.

## How Claude and ChatGPT registered (from `wrangler tail`, 2026-12-04)

Both used **Client ID Metadata Documents (CIMD)**. Neither called `/api/auth/oauth2/register`, so the DCR fallback was not needed.

| Client | `client_id` (a URL to its own metadata) | What the logs showed |
| --- | --- | --- |
| claude.ai | `https://claude.ai/oauth/mcp-oauth-client-metadata` | `POST /mcp` 401, then discovery, then `/oauth2/authorize` 302 to `/sign-in`, sign-up, `/consent`, `/oauth2/token` 200 (from Claude's back end), then `POST /mcp` 200 (`Claude-User`). Claude's connector dialog offered CIMD or DCR; I picked CIMD. |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | The same flow: 401, discovery (it also read `/api/auth/.well-known/openid-configuration`), authorize, sign-up, consent, `/oauth2/token` 200 (`openai-connectors-oauth`), `/oauth2/userinfo` 200, then `POST /mcp` 200 (`openai-mcp`). I did not have to choose: ChatGPT used CIMD by itself. |

After both sign-ins, production D1 held 2 users, each the admin of their own personal company, and only these two clients. Workers KV held 2 notes, one under each user's own `org:<orgId>:user:<userId>:note:` prefix, and each user's list reads only their own prefix.

## Security review (prompt 8)

Checked the code, Better Auth's defaults and the live server (curl with a foreign `Origin`).

**Already sound**

- **Token validation.** `requireMcpAuth` checks the JWT signature against our own JWKS, the issuer, the expiry, `azp`, and that the audience is exactly `<BETTER_AUTH_URL>/mcp`. ID tokens (audience = client) and session cookies can't open `/mcp`; the jwt plugin's `/token` endpoint is disabled. The role is read from D1 on every call, and a removed member gets 403.
- **Redirect URIs.** Exact match against what the client registered. CIMD clients' URIs come from a document on their own domain. Only `authorization_code` (PKCE required) and `refresh_token` grants.
- **Secrets.** `BETTER_AUTH_SECRET` is a Wrangler secret in production and in git-ignored `.dev.vars` locally; nothing secret is in the git history. Refresh tokens and client secrets are stored hashed (Better Auth defaults).
- **CORS and CSRF.** A foreign origin gets 403 on the `/mcp` preflight, no `Access-Control-Allow-Origin` on Better Auth's cookie endpoints, and `INVALID_ORIGIN` on a cross-site sign-up.

**Fixed**

| Issue | Fix | Test |
| --- | --- | --- |
| The CIMD fetcher returned 3xx responses instead of refusing them, leaving the refusal to the plugin. | `src/auth/cimd-fetch.ts` throws on 301, 302, 303, 307 and 308, and passes 304 Not Modified through for the plugin's `If-None-Match` revalidation. | `test/cimd-fetch.test.ts`: one test per redirect status, 304, 200, `redirect: "manual"`, HTTPS only. |
| A deploy without `BETTER_AUTH_SECRET` would not fail: Better Auth falls back to a default secret printed in its public source, and refuses it only when `NODE_ENV` is `production`, which a Worker doesn't have unless you add it. | `checkSecret` in `src/auth/auth.ts` refuses a missing or shorter-than-32-character secret. | `test/auth.test.ts`, "secret handling". |
| The consent page showed a DCR client's random ID, so a self-registered app could look like anything, and it didn't say where the code would go. | It shows the host of a CIMD `client_id`, flags self-registered (DCR) apps as unverified, and shows the `redirect_uri` host. | `test/pages.test.ts` |
| The pages' CSP only blocked framing. | A per-response nonce CSP: `default-src 'none'`, only the nonce'd script and style run, `connect-src 'self'`, `base-uri 'none'`. HEAD now works too. | `test/pages.test.ts` |

**Left for later steps**

- Better Auth's rate limiter is on only when `NODE_ENV` is `production` and keeps its counts in memory, so on Workers it is off or counts per isolate. Real rate limits come with Durable Objects in step 11 and are hardened in step 16.
- Email addresses aren't verified (no email service yet). That is harmless now, because a sign-up only creates the user's own personal company. It must be fixed before company invitations by email exist.
- Access tokens are JWTs and stay valid until they expire (1 hour), so revoking one doesn't stop it early. Removal from a company still takes effect at once, because membership is checked on every call.

## Sign in with your company (SSO)

Added Better Auth's `@better-auth/sso` plugin (1.7.29) in `src/auth/create-auth.ts`. A company admin registers their company's OIDC or SAML identity provider (Okta, Entra ID, Google Workspace and so on). Their staff then type their work email under "Sign in with your company" on `/sign-in`.

### How SSO and the connector's OAuth sign-in fit together

Two separate OAuth relationships are involved, and our Worker sits in the middle of both:

| | Connector sign-in (MCP OAuth) | Company sign-in (SSO) |
| --- | --- | --- |
| Client | Claude or ChatGPT | Our Worker (Better Auth) |
| Authorization server / IdP | Our Worker (`mcp()`) | The company's IdP |
| Token issued | Our access token, `aud` = `<BETTER_AUTH_URL>/mcp`, with `org_id` | The IdP's ID token, for our Worker only |
| Who uses the token | The MCP server, on every `/mcp` call | Better Auth, once, to learn who the person is |

The flow:

1. Claude or ChatGPT gets a 401 from `/mcp`, discovers our authorization server and opens `/api/auth/oauth2/authorize` (PKCE, CIMD client).
2. Better Auth sends the browser to `/sign-in`. The person types their work email under SSO. The page posts it to `/api/auth/sign-in/sso` with the signed `oauth_query`.
3. Better Auth finds the IdP for that email domain and sends the browser there. The person signs in with their company account, including any MFA.
4. The IdP returns to `/api/auth/sso/callback/<providerId>`. Better Auth checks the ID token, finds or creates the user, adds them to the company as a member, and starts a session.
5. Because `oauth_query` came along, Better Auth carries on with the same connector sign-in: company picker (if needed), consent, then back to Claude or ChatGPT with a code.
6. The client swaps the code for **our** access token. The IdP's token never leaves Better Auth and never reaches `/mcp`. The MCP server sees exactly what it saw before.

**SSO proves who the person is. We still decide what they may do.** SSO staff join as `member` (`organizationProvisioning.defaultRole`). There is no `getRole` that maps IdP groups to admin, because that would let whoever controls an IdP group manage the company and its IdP. The role still lives in our `member` table and is read on every `/mcp` call, so `list_company_members` stays admin-only, and a removal or demotion still works at once.

### Rules we added on top of the plugin

| Rule | Why | Test (`test/sso.test.ts`) |
| --- | --- | --- |
| A provider must name an `organizationId`, and the caller must be that company's admin. | By default any signed-in user may register a provider linked to no company. | 400 with no company, 403 for a member |
| Every IdP URL (discovery, authorize, token, userinfo, JWKS, SAML entry point) must be on an origin listed in `SSO_IDP_ORIGINS` (`wrangler.jsonc`, empty for now). | The plugin checks `trustedOrigins` only when it fetches a discovery document. With `skipDiscovery: true` it accepted `https://evil.example` endpoints, which our Worker would then call. Found by a failing test. | Unapproved origin refused, no row stored |
| Domain verification on (DNS TXT record `_better-auth-token-<providerId>.<domain>`). | Otherwise an admin could register an IdP for someone else's domain and catch their staff's sign-ins. | 401 until verified, then a redirect to the IdP with PKCE |
| SSO users get no personal company. | They belong to their employer's company; a personal one would make them pick a company every time. | Not tested end to end (needs a real IdP) |
| SAML: `InResponseTo` checking on, IdP-initiated sign-in off. | An unsolicited SAML response can sign a victim into an attacker's account. | Plugin defaults, set explicitly |

Schema: `migrations/0002_sso.sql` adds the `ssoProvider` table. `npm run auth:generate` now writes the full schema to `schema/better-auth.sql`, for comparison, instead of overwriting migration 0001.

**Not tested live.** No company IdP is approved yet (`SSO_IDP_ORIGINS` is empty). To try it: add the IdP's origin to `SSO_IDP_ORIGINS`, migrate the remote D1, deploy, register the provider as a company admin, publish the DNS record and call `/api/auth/sso/verify-domain`. Domain verification uses `node:dns`, which Workers provides, but it hasn't been run against real DNS.

## Enterprise-Managed Authorization (ID-JAG)

Source: [MCP Enterprise-Managed Authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization) (extension `io.modelcontextprotocol/enterprise-managed-authorization`).

### How it differs from SSO

| | SSO (built above) | Enterprise-Managed Authorization |
| --- | --- | --- |
| Who decides that this person may use this MCP server | Our server, after the person signs in and clicks Allow | The company's IdP, by policy, before any token is issued |
| Browser sign-in on our server | Yes: `/sign-in`, IdP, picker, consent | No. The client must **not** send the person to our authorize endpoint |
| Consent screen | Yes | No. The IdP's policy is the consent |
| What reaches our authorization server | A browser coming back from the IdP | An ID-JAG, a signed JWT from the IdP, posted by the client to our token endpoint |
| Revoking access | Remove the member here | The IdP stops issuing ID-JAGs (and we can still remove the member) |

The flow: the person signs in to Claude or ChatGPT through their company IdP. The client exchanges that ID token at the IdP (RFC 8693 token exchange, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`, `audience` = our issuer). The IdP checks its policy and returns an ID-JAG. The client posts it to our `/oauth2/token` with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` (RFC 7523) and gets our access token.

### What our authorization server would need to accept an ID-JAG

1. **A new grant on the token endpoint:** `urn:ietf:params:oauth:grant-type:jwt-bearer`, listed in `grant_types_supported`, with the extension declared in our metadata. The client still authenticates (it is a known CIMD client).
2. **A trusted issuer:** the `iss` must be an IdP that a company here has registered and verified, which is the `ssoProvider` table. Any other issuer is refused.
3. **The signature:** checked against that IdP's published keys (its `jwks_uri`, cached and refreshed on an unknown `kid`), with only the algorithms we allow, never `none`, and the `typ` header the spec requires.
4. **Audience:** `aud` must be exactly our issuer, `<BETTER_AUTH_URL>/api/auth`. The `resource`, if present, must be our `/mcp`.
5. **Expiry:** `exp` in the future and `iat` recent, with small clock skew. Plus a `jti` we have not seen before (stored until `exp`), so an ID-JAG can't be replayed.
6. **Client match:** the ID-JAG's `client_id` claim must equal the client that is authenticating at the token endpoint.
7. **Map the person:** look up the user by (IdP, `sub`), the stable identifier. Fall back to `email` only to link an existing account, and only if that email's domain is the IdP's verified domain. Then pick the company: the one the IdP's provider is linked to, and the user must be a member (or be added as `member`, as with SSO).
8. **Issue our own token:** a normal access token with `aud` = our `/mcp` and `org_id`, so the MCP server and every rule above stay exactly the same. The IdP's token is never forwarded.

### Does Better Auth support it?

**No, not yet.** Checked on 2026-12-04:

- The latest Better Auth (`better-auth` and `@better-auth/oauth-provider` 1.7.29, the version installed) supports only the `authorization_code`, `client_credentials`, `refresh_token` and `device_code` grants. There is no `jwt-bearer` grant and no ID-JAG validation. Its only RFC 7523 support is `private_key_jwt` client authentication, which is a different thing.
- The SSO plugin's docs don't mention ID-JAG, token exchange or Enterprise-Managed Authorization.
- A community package, `better-auth-id-jag` (0.9.0, one maintainer, first published 2026-10), claims to add it. It is not from the Better Auth team and not yet 1.0. Adding a new third-party package to our token endpoint is a supply-chain risk that needs a maintainer's decision, so we didn't use it.

So, following the step's instruction, we didn't build it. Revisit when Better Auth ships the grant.

## Reflection

- **What I learned:** I understood how Better Auth works, I learned SSO (signing in with a company account), and I learned how to add auth to a Cloudflare Worker.
- **What was hard and how I got past it:** The OAuth flow, the difference between an admin and a member, and CIMD versus DCR were hard to understand. I got past it by reading the live logs and by testing it myself in Claude and ChatGPT.
- **What I will learn next on my own:** Relational databases on Neon (step 5).
