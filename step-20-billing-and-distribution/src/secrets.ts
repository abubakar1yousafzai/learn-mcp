import { env } from "cloudflare:workers";

// Step 17: the only module that reads a secret from env (ARCHITECTURE.md,
// rule 3; scripts/check-architecture.sh checks it).
//
// The Worker has four secrets (two of them Stripe's, step 20), set with `npx cf workers secrets update <NAME>`
// and, for local dev, in .dev.vars. Neither is ever logged, returned to a
// client or passed to anything outside this server. Each is read on every
// call rather than once at load, so a rotated secret is used on the next
// request, and tests that swap env still see the swap.
//
// The checks for a missing or short secret stay beside the code that needs
// it (checkSecret in src/auth/auth.ts, checkConfirmationKey in
// src/tools/confirm.ts), so the message names what breaks.

// Signs Better Auth's sessions and tokens, and list_orders' cursors.
export function authSecret(): string {
  return env.BETTER_AUTH_SECRET;
}

// Seals the requestState of a confirmation (step 16).
export function confirmationKey(): string {
  return env.CONFIRMATION_HMAC_KEY;
}

// Step 20: Stripe's secret API key (test mode only: sk_test_...). Used only by
// src/billing/stripe.ts, for calls this server makes to Stripe's API.
export function stripeSecretKey(): string {
  return env.STRIPE_SECRET_KEY;
}

// Step 20: the signing secret of this Worker's Stripe webhook endpoint
// (whsec_...). Proves a webhook request really came from Stripe.
export function stripeWebhookSecret(): string {
  return env.STRIPE_WEBHOOK_SECRET;
}
