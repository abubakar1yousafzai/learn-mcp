import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth } from "./auth/auth";
import { authPage } from "./auth/pages";
import { errorForLog } from "./db/log-error";
import { handler } from "./handler";
import { consumeDeadLetterBatch, consumeImportBatch, isDeadLetterQueue } from "./imports/consume";
import { consumeEventBatch, consumeEventDeadLetters, isEventsQueue } from "./events/consume";
import { publishEvents } from "./events/publish";
import { sweepOutbox } from "./events/sweep";
import { resolveTenant, toAuthInfo } from "./tenant/context";

// The Durable Object class must be exported from the Worker's main module,
// so Cloudflare can create its objects for the USER_STATE binding.
export { UserState } from "./state/user-state";

// The same for the Workflow class: Cloudflare runs generate_sales_report
// from this export, for the SALES_REPORT binding (step 13).
export { SalesReportWorkflow } from "./reports/workflow";

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

// /mcp behind a token. requireMcpAuth checks the bearer token's signature
// (against our own JWKS, read in-process), issuer, expiry and audience: the
// token must have been issued for exactly this server's /mcp URL. With no
// token, or a bad one, it answers 401 with a WWW-Authenticate header that
// points at /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find where to sign the user in.
//
// Once the token is good, we resolve the tenant context once for this
// request (resolveTenant: company from the token, membership and role from
// the database, tier) and pass it to the MCP server as the request's
// authInfo, where every tool, resource and prompt reads it with tenantOf(ctx).
function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= (() => {
    const resource = `${getAuth().options.baseURL}/mcp`;
    return requireMcpAuth(
      getAuth(),
      async (request, claims) => {
        const requestId = crypto.randomUUID();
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
        // requireMcpAuth has already read and verified the bearer token.
        const token = request.headers.get("authorization")?.replace(/^\w+\s+/, "") ?? "";
        const started = Date.now();
        const response = await handler.fetch(request, { authInfo: toAuthInfo(token, claims, resource, tenant) });
        // One line per call (book lesson 18.12, rule 6): who, which company,
        // and which database its queries were sent to. Ids only, never
        // arguments or results. Read it with `npx cf observability tail --worker learn-mcp-step-15` or in the
        // dashboard's Workers Logs, filtered on event = mcp_request.
        console.log(
          JSON.stringify({
            event: "mcp_request",
            requestId,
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
      { resource },
    );
  })();
  return protectedMcp;
}

// One Worker, two roles:
// - the OAuth authorization server (Better Auth): /api/auth/*, the sign-in
//   pages, and the /.well-known discovery documents;
// - the MCP server: /mcp, which needs a token.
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
    const page = request.method === "GET" || request.method === "HEAD" ? authPage(pathname) : undefined;
    if (page) return page;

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
  async queue(batch) {
    if (isEventsQueue(batch.queue)) {
      if (isDeadLetterQueue(batch.queue)) await consumeEventDeadLetters(batch);
      else await consumeEventBatch(batch, publishEvents);
      return;
    }
    if (isDeadLetterQueue(batch.queue)) await consumeDeadLetterBatch(batch);
    else await consumeImportBatch(batch);
  },

  // The outbox sweeper (step 15), every minute (the cron trigger in
  // cloudflare.config.ts): re-sends for events whose queue message was lost.
  async scheduled(controller, _env, ctx) {
    ctx.waitUntil(sweepOutbox(`cron-${controller.scheduledTime}`));
  },
} satisfies ExportedHandler<Env>;
