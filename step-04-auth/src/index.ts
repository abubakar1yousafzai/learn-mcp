import { getAuth } from "./auth/auth";
import { authPage } from "./auth/pages";
import { handler } from "./handler";

// One Worker, two roles:
// - the OAuth authorization server (Better Auth): /api/auth/*, the sign-in
//   pages, and the /.well-known discovery documents;
// - the MCP server: /mcp.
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

    const page = request.method === "GET" ? authPage(pathname) : undefined;
    if (page) return page;

    // Still open in this prompt; the next prompt puts it behind a token.
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
