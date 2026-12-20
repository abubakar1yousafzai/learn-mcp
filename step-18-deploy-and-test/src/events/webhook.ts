// Webhook delivery for the Events extension (step 15): checking a callback
// URL, signing a body, and sending it.
//
// We check every URL ourselves, at subscribe time AND again before every
// delivery, rather than trusting the platform to block internal addresses.
// A webhook makes our server send a request to an address someone else chose,
// which is the classic way to reach things that should be unreachable from
// outside (server-side request forgery): cloud metadata services, admin
// panels on a private network, localhost. Cloudflare's network does refuse
// most of these, but a rule we didn't write and can't test is not a control,
// and the code may one day run somewhere else.
//
// The checks:
//   1. https only. No http, no other scheme, no user:password@ in the URL.
//   2. The host is a name, not an IP literal, and not a name that can only
//      mean something local (localhost, *.local, *.internal, *.localhost,
//      a name with no dot).
//   3. Every address the name resolves to (A and AAAA, by DNS-over-HTTPS) is
//      public: not private, loopback, link-local, carrier-grade NAT,
//      documentation, multicast or reserved. One bad address fails it all.
//   4. Redirects are never followed (redirect: "manual"): a 3xx is a failed
//      delivery, so a public URL can't bounce us to a private one.
//
// What this can't fully stop: DNS rebinding, a name that answers our lookup
// with a public address and the fetch a moment later with a private one. A
// Worker's fetch can't be pinned to the address we checked. Checking again at
// each delivery narrows the window; Cloudflare's own blocking is then the
// second guard (NOTES.md).

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

// Looks up a name's addresses. A parameter so the tests can give fixed answers.
export type Resolver = (host: string) => Promise<string[]>;

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".corp", ".intranet"];

// Step 1 and 2: what the URL text alone can tell.
export function checkUrlShape(text: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "The callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "The callback URL must not contain a user name or password." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || host.includes(":")) {
    return { ok: false, reason: "The callback URL must use a host name, not an IP address." };
  }
  if (host === "localhost" || !host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "The callback URL's host is a local name." };
  }
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "The callback URL must use the standard https port (443)." };
  return { ok: true, url };
}

// ---- addresses ----------------------------------------------------------------------------

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    n = n * 256 + Number(part);
  }
  return n;
}

// Every IPv4 range that isn't the public internet (RFC 6890 and friends).
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
];

export function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToNumber(ip);
  if (n === null) return false;
  return !V4_BLOCKED.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4ToNumber(base)!;
    return n >= start && n < start + size;
  });
}

// Expands an IPv6 address to 8 groups of 16 bits. Null if it isn't one.
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  // An IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const n = ipv4ToNumber(v4[1]!);
    if (n === null) return null;
    text = text.slice(0, -v4[1]!.length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

export function isPublicIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  const first = g[0]!;
  if (g.every((x) => x === 0)) return false; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 inside.
  const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  const nat64 = first === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  if (mapped || nat64) return isPublicIpv4(`${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`);
  if (g.slice(0, 6).every((x) => x === 0)) return false; // IPv4-compatible, deprecated
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (first === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
  if (first === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return false; // 100::/64 discard
  return (first & 0xe000) === 0x2000; // only 2000::/3 is global unicast
}

const isPublicAddress = (ip: string) => (ip.includes(":") ? isPublicIpv6(ip) : isPublicIpv4(ip));

// DNS-over-HTTPS (Cloudflare's resolver, JSON API). Only A (1) and AAAA (28)
// answers are kept; CNAMEs on the way are followed by the resolver itself.
export const dohResolver: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
    for (const answer of body.Answer ?? []) {
      if (answer.type === 1 || answer.type === 28) addresses.push(answer.data);
    }
  }
  return addresses;
};

// All four checks but the redirect one (that is in sendWebhook).
export async function checkCallbackUrl(text: string, resolve: Resolver = dohResolver): Promise<UrlCheck> {
  const shape = checkUrlShape(text);
  if (!shape.ok) return shape;
  let addresses: string[];
  try {
    addresses = await resolve(shape.url.hostname);
  } catch {
    return { ok: false, reason: "The callback URL's host could not be looked up just now." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The callback URL's host has no address." };
  if (!addresses.every(isPublicAddress)) return { ok: false, reason: "The callback URL's host resolves to a private or reserved address." };
  return shape;
}

// ---- signing (Standard Webhooks, as the spec asks) --------------------------------------

// whsec_ + base64 of 24 to 64 bytes. Null if the secret isn't one.
export function secretBytes(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  try {
    const raw = atob(secret.slice("whsec_".length));
    if (raw.length < 24 || raw.length > 64) return null;
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

// v1,<base64 HMAC-SHA256 of "<webhook-id>.<timestamp>.<body>">
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("signWebhook: not a webhook secret.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

// The same webhook-id for every retry of one event to one subscription, so
// the receiver can drop a repeat (the spec's rule).
export async function webhookId(subscriptionId: string, eventId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${subscriptionId}\n${eventId}`));
  return `msg_${[...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---- sending -----------------------------------------------------------------------------

export type SendResult =
  | { kind: "delivered"; status: number; body: string }
  // Don't try this subscription again: the receiver said it is gone (410),
  // or the URL now fails the checks.
  | { kind: "gone"; reason: string }
  // Try again later (with the queue's retry).
  | { kind: "failed"; reason: string };

// Bodies are small (a payload is a handful of fields); the spec asks for
// 256 KiB at most, and so does this guard.
const MAX_BODY_BYTES = 256 * 1024;

export async function sendWebhook(
  input: { url: string; secret: string; subscriptionId: string; webhookId: string; body: unknown },
  resolve: Resolver = dohResolver,
): Promise<SendResult> {
  // Checked again now, not only when subscribing: the name may point
  // somewhere else today.
  const check = await checkCallbackUrl(input.url, resolve);
  if (!check.ok) return { kind: "gone", reason: check.reason };

  const body = JSON.stringify(input.body);
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { kind: "gone", reason: "The event body is too large to send." };
  const timestamp = Math.floor(Date.now() / 1000);

  let response: Response;
  try {
    response = await fetch(check.url, {
      method: "POST",
      redirect: "manual", // never follow: a 3xx is a failure (check 4)
      headers: {
        "content-type": "application/json",
        "webhook-id": input.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(input.secret, input.webhookId, timestamp, body),
        "x-mcp-subscription-id": input.subscriptionId,
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { kind: "failed", reason: "The callback URL did not answer in time." };
  }
  // Read a little of the answer (the verification echo needs it), never more.
  const text = (await response.text().catch(() => "")).slice(0, 4096);
  if (response.status >= 200 && response.status < 300) return { kind: "delivered", status: response.status, body: text };
  if (response.status === 410) return { kind: "gone", reason: "The callback URL answered 410 Gone." };
  if (response.status >= 300 && response.status < 400) return { kind: "failed", reason: `The callback URL redirected (${response.status}); redirects are not followed.` };
  return { kind: "failed", reason: `The callback URL answered ${response.status}.` };
}

// The spec's endpoint check before a first delivery: we POST a random
// challenge, signed like any event, and the receiver must echo it back. This
// proves the URL's owner agreed to receive our events, so nobody can point
// a subscription at a stranger's endpoint and flood it.
export async function verifyEndpoint(
  input: { url: string; secret: string; subscriptionId: string },
  resolve: Resolver = dohResolver,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = crypto.randomUUID();
  const result = await sendWebhook(
    { ...input, webhookId: `msg_verify_${challenge.replaceAll("-", "")}`, body: { type: "verification", challenge } },
    resolve,
  );
  if (result.kind !== "delivered") return { ok: false, reason: result.reason };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  return echoed === challenge ? { ok: true } : { ok: false, reason: "The callback URL did not echo the verification challenge." };
}
