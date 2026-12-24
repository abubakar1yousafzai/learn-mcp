import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// How long we wait for a client's metadata document before giving up, so a
// slow or hostile host can't hold a sign-in open. The CIMD plugin also sets
// its own timeout; whichever fires first wins.
const FETCH_TIMEOUT_MS = 5_000;

// The HTTP statuses that mean "go and fetch it somewhere else".
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// The transport the CIMD plugin uses to fetch a Client ID Metadata Document
// (for example https://chatgpt.com/oauth/client.json) and any jwks_uri it
// names. Better Auth ships one only for Node (@better-auth/cimd/node), so
// on Workers we supply our own.
//
// What it guarantees:
// - HTTPS only. A client_id URL must be https (the plugin checks too).
// - Redirects are refused. A client_id is trusted because the document sits
//   at that exact URL on the client's own domain; following a redirect would
//   let that domain hand us a document from somewhere else. We fetch with
//   redirect: "manual" so nothing is followed, then reject any 301, 302,
//   303, 307 or 308 with an error.
// - 304 Not Modified passes through. The plugin revalidates a cached
//   document with If-None-Match / If-Modified-Since, and a 304 is the
//   answer "your copy is still current", not a redirect.
// - A time limit on every fetch.
//
// What Cloudflare guarantees for us: a Worker's fetch() leaves from
// Cloudflare's network and can't reach private or loopback addresses, which
// is the DNS-pinning protection the Node transport has to build by hand. The
// plugin also rejects client_id URLs whose host is a private or special-use
// name or IP before it calls this function.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`Client metadata must be fetched over HTTPS: ${url.origin}`);
  }

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  const response = await fetch(input, { ...init, redirect: "manual", signal });

  if (REDIRECT_STATUSES.has(response.status)) {
    // Free the connection; we will not read this body.
    await response.body?.cancel();
    throw new Error(
      `Refused a ${response.status} redirect from ${url.origin}: a client metadata document must be served at its client_id URL, not redirected.`,
    );
  }
  return response;
};
