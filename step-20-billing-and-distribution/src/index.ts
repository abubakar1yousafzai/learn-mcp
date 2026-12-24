import { requireMcpAuth } from "@better-auth/mcp";
import { bearerAuthChallengeResponse, getOAuthProtectedResourceMetadataUrl, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { getAuth } from "./auth/auth";
import { ALL_SCOPES, METHOD_SCOPES, SCOPES, scopesIn } from "./auth/scopes";
import { authPage } from "./auth/pages";
import { billingPage } from "./billing/pages";
import { handleUpgradeLink, UPGRADE_PATH } from "./billing/upgrade-link";
import { handleStripeWebhook } from "./billing/webhook";
import { errorForLog } from "./db/log-error";
import { handler } from "./handler";
import { inSpan, traceIdNow } from "./observability/span";
import { consumeDeadLetterBatch, consumeImportBatch, isDeadLetterQueue } from "./imports/consume";
import { consumeEventBatch, consumeEventDeadLetters, isEventsQueue } from "./events/consume";
import { publishEvents } from "./events/publish";
import { sweepOutbox } from "./events/sweep";
import { resolveTenant, type Tenant, toAuthInfo } from "./tenant/context";
import { memberStateFor } from "./state/user-state-client";

// The Durable Object class must be exported from the Worker's main module,
// so Cloudflare can create its objects for the USER_STATE binding.
export { UserState } from "./state/user-state";
export { CompanyUsage } from "./state/company-usage";

// The same for the Workflow class: Cloudflare runs generate_sales_report
// from this export, for the SALES_REPORT binding (step 13).
export { SalesReportWorkflow } from "./reports/workflow";

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

// The JSON-RPC method this POST asks for, read from the body itself (not the
// Mcp-Method header, which the client writes; the MCP handler refuses a
// request whose header and body disagree, but this check runs before it).
// undefined for anything that isn't a single JSON-RPC request: the MCP
// handler answers those with its own error.
async function jsonRpcMethodOf(request: Request): Promise<string | undefined> {
  if (request.method !== "POST") return undefined;
  try {
    const body: unknown = await request.clone().json();
    if (typeof body === "object" && body !== null && "method" in body && typeof body.method === "string") return body.method;
  } catch {
    // Not JSON: left to the MCP handler.
  }
  return undefined;
}

// 403 with an RFC 6750 insufficient_scope challenge naming the one scope the
// method needs, the same response the SDK gives for a tool's requireScopes.
// The client may sign the user in again asking for that scope (step-up).
function insufficientScope(resource: string, method: string, scope: string): Response {
  return bearerAuthChallengeResponse(
    new OAuthError(OAuthErrorCode.InsufficientScope, `${method} needs the ${scope} scope, which this token was not granted.`),
    { requiredScopes: [scope], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(resource)) },
  );
}

// /mcp behind a token. requireMcpAuth checks the bearer token's signature
// (against our own JWKS, read in-process), issuer (<baseURL>/api/auth, the
// only issuer we trust), expiry, and audience: the token must have been
// issued for exactly this server's /mcp URL, so a token minted for any other
// server, even by our own authorization server, is refused. It also requires
// the azp (client) claim. With no token, or a bad one, it answers 401 with a
// WWW-Authenticate header that points at /.well-known/oauth-protected-resource
// and names the scopes to request (challengeScopes), which is how Claude and
// ChatGPT find where to sign the user in and what to ask for.
//
// No user token is ever passed on: the bearer token goes into authInfo only
// because the SDK's AuthInfo requires it, and nothing reads it back. Neon,
// Workers AI and webhooks are reached with the server's own credentials
// (test/architecture.test.ts keeps it that way).
//
// Scopes, step 16 (src/auth/scopes.ts): each tool checks its own with the
// SDK's requireScopes; the other methods that reach company data (resources,
// skills, events, tasks) are checked below, before the tenant is resolved.
//
// Once the token is good, we resolve the tenant context once for this
// request (resolveTenant: company from the token, membership and role from
// the database, tier) and pass it to the MCP server as the request's
// authInfo, where every tool, resource and prompt reads it with tenantOf(ctx).
// Step 16: the per-user limit for every /mcp request that isn't a tool call
// (tool calls count inside the tool: src/tools/read-limit.ts and
// write-limit.ts). Subscribing to events and changing tasks count as writes;
// everything else (tools/list, resources, skills, polls, tasks/get) as
// reads. A refused request gets 429 with Retry-After, and nothing runs.
async function methodLimited(method: string, tenant: Tenant, requestId: string): Promise<Response | null> {
  const bucket = METHOD_SCOPES[method] === SCOPES.write ? "write" : "read";
  const { stub, owner } = memberStateFor(tenant);
  let check: Awaited<ReturnType<typeof stub.hitLimit>>;
  try {
    check = await stub.hitLimit(owner, bucket);
  } catch (error) {
    console.error(JSON.stringify({ event: "method_limit_unavailable", requestId, method, error: errorForLog(error) }));
    // Writes fail closed, reads fail open (as in the tools).
    if (bucket === "read") return null;
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32002, message: "This can't be checked just now. Try again in a minute." } },
      { status: 503, headers: { "retry-after": "30" } },
    );
  }
  if (check.allowed) return null;
  console.log(JSON.stringify({ event: "method_rate_limited", requestId, method, orgId: tenant.orgId, userId: tenant.userId, retryAfterSeconds: check.retry_after_seconds }));
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32003, message: `Too many requests: at most ${check.limit} per minute. Try again in ${check.retry_after_seconds} seconds.` },
    },
    { status: 429, headers: { "retry-after": String(check.retry_after_seconds) } },
  );
}

function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= (() => {
    const resource = `${getAuth().options.baseURL}/mcp`;
    return requireMcpAuth(
      getAuth(),
      async (request, claims) => {
        const requestId = crypto.randomUUID();

        // The scope check for methods outside tools/call. Before the tenant,
        // so a token without the scope costs no database read.
        const method = await jsonRpcMethodOf(request);
        const needed = method === undefined ? undefined : METHOD_SCOPES[method];
        if (method !== undefined && needed !== undefined && !scopesIn(claims.scope).includes(needed)) {
          console.log(JSON.stringify({ event: "mcp_refused", requestId, reason: "insufficient_scope", method, scope: needed, orgId: claims.org_id, userId: claims.sub }));
          return insufficientScope(resource, method, needed);
        }

        let tenant: Awaited<ReturnType<typeof resolveTenant>>;
        try {
          tenant = await resolveTenant(claims, requestId);
        } catch (error) {
          // The company's database couldn't be looked up or isn't one we
          // have. Fail closed: no tool runs without knowing where the
          // company's data lives. Retryable, and nothing about the cause
          // (hosts, rows) goes back to the client; it goes to the log.
          console.error(JSON.stringify({ event: "tenant_resolve_error", requestId, error: errorForLog(error) }));
          return Response.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32002, message: "Your company's data can't be reached just now. Try again in a minute." },
            },
            { status: 503, headers: { "retry-after": "30" } },
          );
        }
        if (!tenant) {
          // A valid token, but the user is no longer in the company it names
          // (removed since they connected). Signing in again won't help with
          // this company, so this is 403, not 401.
          console.log(JSON.stringify({ event: "mcp_refused", requestId, reason: "not_a_member", orgId: claims.org_id, userId: claims.sub }));
          return Response.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32001, message: "You are no longer a member of the company this connection is for." },
            },
            { status: 403 },
          );
        }
        if (method !== undefined && method !== "tools/call") {
          const limited = await methodLimited(method, tenant, requestId);
          if (limited) return limited;
        }

        // requireMcpAuth has already read and verified the bearer token.
        const token = request.headers.get("authorization")?.replace(/^\w+\s+/, "") ?? "";
        const started = Date.now();
        const response = await handler.fetch(request, { authInfo: toAuthInfo(token, claims, resource, tenant) });
        // One line per call (book lesson 18.12, rule 6): who, which company,
        // and which database its queries were sent to. Ids only, never
        // arguments or results. Read it with `npx cf observability tail --worker learn-mcp-step-20` or in the
        // dashboard's Workers Logs, filtered on event = mcp_request.
        console.log(
          JSON.stringify({
            event: "mcp_request",
            requestId,
            // Step 17: the id of this request's trace, to jump from a log line to it.
            traceId: traceIdNow() ?? null,
            orgId: tenant.orgId,
            userId: tenant.userId,
            role: tenant.role,
            tier: tenant.tier,
            database: tenant.database,
            method: request.headers.get("mcp-method")?.slice(0, 64) ?? null,
            tool: request.headers.get("mcp-name")?.slice(0, 64) ?? null,
            status: response.status,
            ms: Date.now() - started,
          }),
        );
        return response;
      },
      // challengeScopes: the scope list in the 401's WWW-Authenticate. MCP
      // clients request exactly these at sign-in (else they would fall back
      // to scopes_supported, which leaves out offline_access, and lose the
      // refresh token).
      { resource, challengeScopes: ALL_SCOPES },
    );
  })();
  return protectedMcp;
}

// One Worker, two roles:
// - the OAuth authorization server (Better Auth): /api/auth/*, the sign-in
//   pages, and the /.well-known discovery documents;
// - the MCP server: /mcp, which needs a token.
// Step 20 adds Stripe's webhook (/stripe/webhook), the two pages Stripe
// Checkout sends the browser back to (/billing/done, /billing/cancelled), and
// the signed upgrade link's page (/billing/upgrade).
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth's endpoints, plus every discovery document clients look
    // for. Its plugins answer these well-known paths themselves:
    //   /.well-known/oauth-protected-resource[/mcp]        (RFC 9728, from mcp())
    //   /.well-known/oauth-authorization-server/api/auth   (RFC 8414)
    //   /api/auth/.well-known/openid-configuration         (OpenID Connect)
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }

    // GET and HEAD only: these pages are read, never posted to.
    const page = request.method === "GET" || request.method === "HEAD" ? (authPage(pathname) ?? billingPage(pathname)) : undefined;
    if (page) return page;

    // Step 20: Stripe's webhook. No sign-in: Stripe has no user token. It is
    // trusted only through Stripe's signature, and the company comes from the
    // server's own record of the Checkout session (src/billing/webhook.ts).
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request);

    // The upgrade link from a "monthly limit reached" message: a page, then a
    // POST that redirects to Stripe's Checkout (src/billing/upgrade-link.ts).
    if (pathname === UPGRADE_PATH) return handleUpgradeLink(request);

    if (pathname === "/mcp") {
      // A browser's CORS preflight carries no token and reaches no data, so
      // it goes straight to the MCP handler, which answers it.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return getProtectedMcp()(request);
    }

    return new Response("Not found", { status: 404 });
  },

  // Background bulk imports (step 12). Cloudflare calls this with batches
  // from the order-imports queue and from its dead-letter queue (both
  // triggers are in cloudflare.config.ts). Each message is acked or retried
  // on its own inside src/imports/consume.ts, so this never throws a whole
  // batch back.
  //
  // From step 15 the same handler also serves the events queue and its
  // dead-letter queue (src/events/consume.ts), told apart by name.
  //
  // Step 17: each batch runs in a span ("queue consume <queue>") with its
  // size, so its database spans nest under it in the trace.
  async queue(batch) {
    await inSpan(`queue consume ${batch.queue}`, { "messaging.destination": batch.queue, "messaging.batch.message_count": batch.messages.length }, async () => {
      if (isEventsQueue(batch.queue)) {
        if (isDeadLetterQueue(batch.queue)) await consumeEventDeadLetters(batch);
        else await consumeEventBatch(batch, publishEvents);
        return;
      }
      if (isDeadLetterQueue(batch.queue)) await consumeDeadLetterBatch(batch);
      else await consumeImportBatch(batch);
    });
  },

  // The outbox sweeper (step 15), every 30 minutes (the cron trigger in
  // cloudflare.config.ts): re-sends for events whose queue message was lost.
  async scheduled(controller, _env, ctx) {
    ctx.waitUntil(sweepOutbox(`cron-${controller.scheduledTime}`));
  },
} satisfies ExportedHandler<Env>;
