# Step 04 notes: Authorization with Better Auth and D1

Live `/mcp` URL: https://learn-mcp-step-04.fde-bootcamp.workers.dev/mcp

## Deployment

- Worker `learn-mcp-step-04`, deployed 2026-12-04.
- Secret `BETTER_AUTH_SECRET` set with `wrangler secret put` (a fresh value, not the local one).
- `BETTER_AUTH_URL` is a plain var in `wrangler.jsonc`.
- D1 `learn-mcp-step-04-auth` has the Better Auth migration applied (`--remote`).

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
