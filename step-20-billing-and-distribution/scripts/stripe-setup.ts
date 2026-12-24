// npm run stripe:setup
//
// Creates Stockroom's two paid plans in YOUR Stripe account, in TEST MODE:
// one product and one monthly price each, with the lookup keys the server
// looks prices up by (db/migrations/0019_billing.sql, plans.stripe_lookup_key).
//
//   Team       $29.00 a month   lookup key stockroom_team_monthly
//   Business   $99.00 a month   lookup key stockroom_business_monthly
//
// Safe to run again: a plan whose lookup key already has an active price is
// left as it is. Nothing account-specific is written anywhere; the Worker
// finds the prices by their lookup keys.
//
// The key: STRIPE_SECRET_KEY, read by name from .dev.vars (git-ignored),
// which `npm run stripe:setup` loads. It must be a test key (sk_test_...),
// or the script stops before any request. It is never printed.

// A module (top-level await below), with nothing to export.
export {};

const API = "https://api.stripe.com/v1";

const PLANS = [
  { lookupKey: "stockroom_team_monthly", product: "Stockroom Team", cents: 2900, credits: 10_000 },
  { lookupKey: "stockroom_business_monthly", product: "Stockroom Business", cents: 9900, credits: 50_000 },
] as const;

const key = process.env.STRIPE_SECRET_KEY;
if (!key || !key.startsWith("sk_test_") || key.includes("replace-with")) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be your Stripe TEST secret key (sk_test_...). Nothing was created.");
  process.exit(1);
}

// Basic auth with the key as the user name, as Stripe's API reference says.
const auth = `Basic ${Buffer.from(`${key}:`).toString("base64")}`;

async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const response = await fetch(method === "GET" ? `${API}${path}?${query}` : `${API}${path}`, {
    method,
    headers: { authorization: auth, ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: method === "POST" ? query : undefined,
  });
  const data = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${response.status} ${data.error?.message ?? ""}`);
  return data;
}

for (const plan of PLANS) {
  const existing = await stripe<{ data: { id: string; unit_amount: number }[] }>("GET", "/prices", {
    "lookup_keys[]": plan.lookupKey,
    active: "true",
  });
  if (existing.data[0]) {
    console.log(`${plan.product}: already set up (price ${existing.data[0].id}, ${existing.data[0].unit_amount} cents a month).`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", {
    name: plan.product,
    description: `${plan.credits.toLocaleString("en-US")} credits a month for Stockroom's sales assistant.`,
  });
  const price = await stripe<{ id: string }>("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
  });
  console.log(`${plan.product}: created product ${product.id} and price ${price.id} (lookup key ${plan.lookupKey}).`);
}
console.log("Done. Stripe test mode only; no card was charged.");
