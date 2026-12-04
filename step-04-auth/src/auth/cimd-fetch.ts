import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// How long we wait for a client's metadata document before giving up, so a
// slow or hostile host can't hold a sign-in open.
const FETCH_TIMEOUT_MS = 5_000;

// The transport the CIMD plugin uses to fetch a Client ID Metadata Document
// (for example https://chatgpt.com/oauth/client.json) and any jwks_uri it
// names. Better Auth ships one only for Node (@better-auth/cimd/node), so
// on Workers we supply our own.
//
// What it guarantees:
// - HTTPS only. A client_id URL must be https (the plugin checks too).
// - Redirects are never followed (redirect: "manual"). A 3xx comes back to
//   the plugin as-is, and the plugin treats it as a failed fetch, so a client
//   can't bounce us to another host. 304 Not Modified also comes back as-is,
//   which the plugin needs when it revalidates a cached document.
// - A time limit on every fetch.
//
// What Cloudflare guarantees for us: a Worker's fetch() leaves from
// Cloudflare's network and can't reach private or loopback addresses, which
// is the DNS-pinning protection the Node transport has to build by hand. The
// plugin also rejects client_id URLs whose host is a private or special-use
// name or IP before it calls this function.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`Client metadata must be fetched over HTTPS: ${url.origin}`);
  }

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  return fetch(input, { ...init, redirect: "manual", signal });
};
