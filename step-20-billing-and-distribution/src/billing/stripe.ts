import { stripeSecretKey, stripeWebhookSecret } from "../secrets";

// Step 20: the only code that talks to Stripe, in TEST MODE only.
//
// No Stripe SDK: two API calls and one signature check are a few lines of
// fetch and Web Crypto, which the Workers runtime has built in, so the Worker
// gains no dependency (AGENTS.md: keep dependencies minimal).
//
// Card details never pass through this server. It only asks Stripe for a
// Checkout page (a URL the user opens in their browser) and reads the events
// Stripe sends back.

const API = "https://api.stripe.com/v1";

export class StripeError extends Error {}

// The server refuses a live key, so a mistake can never charge a real card.
function testKey(): string {
  const key = stripeSecretKey();
  if (typeof key !== "string" || !key.startsWith("sk_test_")) {
    throw new StripeError("STRIPE_SECRET_KEY is missing or is not a test-mode key (sk_test_...). Stripe runs in test mode only.");
  }
  return key;
}

// One call to Stripe's API. Stripe authenticates with HTTP Basic auth: the
// secret key is the user name and the password is empty (Stripe API
// reference, Authentication). It is the server's own key, never a user's
// token (SECURITY.md, no token passthrough). Bodies are form-encoded.
async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const headers = new Headers();
  headers.set("Authorization", `Basic ${btoa(`${testKey()}:`)}`);
  let url = `${API}${path}`;
  let body: string | undefined;
  if (method === "GET") {
    if (query !== "") url += `?${query}`;
  } else {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    body = query;
  }
  const response = await fetch(url, { method, headers, body });
  const data = (await response.json().catch(() => ({}))) as T & { error?: { type?: string; code?: string; message?: string } };
  if (!response.ok) {
    // Stripe's error message names what was wrong with the request, never the
    // key; the type and code are enough for the logs.
    throw new StripeError(`Stripe ${method} ${path} failed: ${response.status} ${data.error?.type ?? ""} ${data.error?.code ?? ""}`.trim());
  }
  return data;
}

// The price for a plan, found by its lookup key (db/migrations/0019:
// plans.stripe_lookup_key). Price ids differ per Stripe account; lookup keys
// are the same everywhere, so nothing account-specific is written in code.
export async function priceIdFor(lookupKey: string): Promise<string> {
  const { data } = await stripe<{ data: { id: string }[] }>("GET", "/prices", {
    "lookup_keys[]": lookupKey,
    active: "true",
    limit: "1",
  });
  const id = data[0]?.id;
  if (!id) throw new StripeError(`No active Stripe price has the lookup key ${lookupKey}. Run npm run stripe:setup.`);
  return id;
}

export type CheckoutSession = { id: string; url: string };

// A Checkout session for one monthly subscription. The company is NOT put in
// the session's metadata or client_reference_id: the server records the
// session id against the company in Neon, and the webhook finds the company
// there, so nothing in Stripe's copy decides whose plan changes.
export async function createCheckoutSession(options: {
  priceId: string;
  customerId: string | null;
  successUrl: string;
  cancelUrl: string;
}): Promise<CheckoutSession> {
  const params: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": options.priceId,
    "line_items[0][quantity]": "1",
    success_url: options.successUrl,
    cancel_url: options.cancelUrl,
  };
  // A company that paid before keeps one Stripe customer.
  if (options.customerId) params.customer = options.customerId;
  const session = await stripe<{ id?: string; url?: string }>("POST", "/checkout/sessions", params);
  if (!session.id?.startsWith("cs_") || !session.url?.startsWith("https://")) {
    throw new StripeError("Stripe answered without a Checkout session id and URL.");
  }
  return { id: session.id, url: session.url };
}

// The Checkout session that created a subscription. A subscription event
// carries no session id, so the webhook asks Stripe for it and then finds the
// company from its own record of that session, the same way as for
// checkout.session.completed.
export async function checkoutSessionForSubscription(subscriptionId: string): Promise<string | null> {
  const { data } = await stripe<{ data: { id: string }[] }>("GET", "/checkout/sessions", {
    subscription: subscriptionId,
    limit: "1",
  });
  return data[0]?.id ?? null;
}

// ---- Webhook signatures ----------------------------------------------------
//
// Stripe signs every webhook (Stripe docs, "Verify webhook signatures"). The
// Stripe-Signature header looks like  t=1700000000,v1=5257a8...,v1=...
// and v1 is HMAC-SHA256, keyed with the endpoint's signing secret, of
//   <t> + "." + <the raw request body, byte for byte>
// So the check runs on the raw text, before any JSON parsing: re-encoding the
// parsed JSON would give different bytes and fail.
//
// A signature older than five minutes is refused, so a captured request can't
// be replayed later (Stripe's libraries use the same tolerance).
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  nowSeconds = Math.floor(Date.now() / 1000),
  secret: string = stripeWebhookSecret(),
): Promise<SignatureCheck> {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return { ok: false, reason: "no webhook signing secret is set" };
  if (!header) return { ok: false, reason: "no Stripe-Signature header" };

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2).map((s) => s.trim());
    if (key === "t" && value && /^\d+$/.test(value)) timestamp = Number(value);
    if (key === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return { ok: false, reason: "the Stripe-Signature header has no timestamp or v1 signature" };
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "the signature is too old or from the future" };

  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  return signatures.some((signature) => sameHex(signature, expected)) ? { ok: true } : { ok: false, reason: "no signature matches" };
}

// Exported for the tests, which sign their own fake events with it.
export async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Compares every character whatever the answer, so the time taken doesn't
// tell an attacker how much of a forged signature was right.
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
