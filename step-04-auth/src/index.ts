import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth } from "./auth/auth";
import { resolveCaller, toAuthInfo } from "./auth/caller";
import { authPage } from "./auth/pages";
import { handler } from "./handler";

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

// /mcp behind a token. requireMcpAuth checks the bearer token's signature
// (against our own JWKS, read in-process), issuer, expiry and audience: the
// token must have been issued for exactly this server's /mcp URL. With no
// token, or a bad one, it answers 401 with a WWW-Authenticate header that
// points at /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find where to sign the user in.
//
// Once the token is good, we look up who is calling (resolveCaller) and pass
// that to the MCP server as the request's authInfo, where every tool,
// resource and prompt can read it with callerOf(ctx).
function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= (() => {
    const resource = `${getAuth().options.baseURL}/mcp`;
    return requireMcpAuth(
      getAuth(),
      async (request, claims) => {
        const caller = await resolveCaller(claims);
        if (!caller) {
          // A valid token, but the user is no longer in the company it names
          // (removed since they connected). Signing in again won't help with
          // this company, so this is 403, not 401.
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
        return handler.fetch(request, { authInfo: toAuthInfo(token, claims, resource, caller) });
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
} satisfies ExportedHandler<Env>;
