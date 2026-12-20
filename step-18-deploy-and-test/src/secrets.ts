import { env } from "cloudflare:workers";

// Step 17: the only module that reads a secret from env (ARCHITECTURE.md,
// rule 3; scripts/check-architecture.sh checks it).
//
// The Worker has two secrets, set with `npx cf workers secrets update <NAME>`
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
