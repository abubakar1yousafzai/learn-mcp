import { env } from "cloudflare:workers";
import { z } from "zod";
import { errorForLog } from "../db/log-error";
import { confirmationKey } from "../secrets";
import { resolveEnvelope } from "../tenant/context";
import { checkConfirmationKey } from "../tools/confirm";
import { startCheckout } from "./checkout";
import { billingMessage } from "./pages";
import { PAID_PLANS, type PaidPlan } from "./plans";

// Step 20: the plain upgrade link, for a message that opens OUTSIDE the chat:
// the "monthly limit reached" error (src/billing/plan-check.ts) and any client
// without URL-mode elicitation.
//
//   GET  /billing/upgrade?t=...   a page naming the plan, with one button
//   POST /billing/upgrade         checks again, makes the Checkout session,
//                                 records it, and redirects to Stripe
//
// Why a link to this server and not a Checkout URL: making a Checkout session
// calls Stripe and records a row, which a refused tool call shouldn't do every
// time, and a link preview in a chat app would make one just by fetching it.
// So the GET only shows a page; the session is made when the user presses
// the button.
//
// The link carries a signed token: company, user, plan and a 30-minute expiry,
// signed with HMAC-SHA256 under CONFIRMATION_HMAC_KEY (the step 16 key, in a
// separate domain so a link can never pass for a confirmation). It is made
// only for an owner or admin, from the verified token. The POST re-reads that
// user's membership and role in D1 before anything happens, so a user who was
// removed or demoted since gets nothing (authority is checked at run time).
// The token lets its holder start a payment for that company, nothing more:
// no data, no plan change (only Stripe's webhook changes the plan).

export const UPGRADE_PATH = "/billing/upgrade";
export const UPGRADE_LINK_TTL_SECONDS = 30 * 60;
const DOMAIN = "stockroom.upgrade-link.v1";

const payloadSchema = z.strictObject({
  o: z.string().min(1).max(200),
  u: z.string().min(1).max(200),
  p: z.enum(PAID_PLANS),
  e: z.number().int(),
});
type Payload = z.infer<typeof payloadSchema>;

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(checkConfirmationKey(confirmationKey())), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

const signed = (body: string) => encoder.encode(`${DOMAIN}.${body}`);

export async function upgradeLink(who: { orgId: string; userId: string }, plan: PaidPlan, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const payload: Payload = { o: who.orgId, u: who.userId, p: plan, e: nowSeconds + UPGRADE_LINK_TTL_SECONDS };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(), signed(body)));
  const base = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  return `${base}${UPGRADE_PATH}?t=${body}.${toBase64Url(mac)}`;
}

// The payload when the token is this server's, unchanged and in date.
// crypto.subtle.verify compares the MAC in constant time.
export async function readUpgradeToken(token: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<Payload | "expired" | null> {
  if (token.length > 1024) return null;
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return null;
  const macBytes = fromBase64Url(mac);
  const bodyBytes = fromBase64Url(body);
  if (!macBytes || !bodyBytes) return null;
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(), macBytes, signed(body)))) return null;
  let parsed: z.ZodSafeParseResult<Payload>;
  try {
    parsed = payloadSchema.safeParse(JSON.parse(new TextDecoder().decode(bodyBytes)));
  } catch {
    return null;
  }
  if (!parsed.success) return null;
  return parsed.data.e < nowSeconds ? "expired" : parsed.data;
}

const PLAN_NAMES: Record<PaidPlan, string> = { team: "Team ($29 a month, 10,000 credits)", business: "Business ($99 a month, 50,000 credits)" };

const notValid = () =>
  billingMessage(
    "This link doesn't work",
    "The upgrade link is not valid or has expired (a link lasts 30 minutes). Nothing was charged. Ask in your chat to upgrade the plan for a new one.",
    undefined,
    400,
  );

export async function handleUpgradeLink(request: Request): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    const payload = await readUpgradeToken(token);
    if (payload === null || payload === "expired") return notValid();
    return billingMessage(
      "Upgrade your Stockroom plan",
      `You are about to move your company to the ${PLAN_NAMES[payload.p]} plan. The button takes you to Stripe's own page to pay. ` +
        "Your plan changes only when Stripe confirms the payment.",
      { action: UPGRADE_PATH, field: "t", value: token, button: "Continue to Stripe" },
    );
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > 4096) return notValid();
  const form = await request.formData().catch(() => null);
  const token = form?.get("t");
  const payload = typeof token === "string" ? await readUpgradeToken(token) : null;
  if (payload === null || payload === "expired") return notValid();

  // Authority at run time: is this user still an owner or admin of this
  // company, right now? resolveEnvelope reads the membership from D1, the
  // same check background work makes before acting for a user.
  const tenant = await resolveEnvelope({ orgId: payload.o, userId: payload.u, requestId: crypto.randomUUID() });
  if (!tenant || tenant.role !== "admin") {
    return billingMessage(
      "Only an admin can upgrade",
      "You are no longer an owner or admin of this company, so this link can't start an upgrade. Nothing was charged.",
      undefined,
      403,
    );
  }

  try {
    const started = await startCheckout({ orgId: tenant.orgId, userId: tenant.userId }, payload.p);
    if (started.ok) return Response.redirect(started.url, 303);
    const why =
      started.reason === "already_on_plan"
        ? "Your company is already on this plan."
        : started.reason === "change_paid_plan"
          ? "Your company is on a paid plan already. Moving between paid plans isn't available here yet."
          : "This plan is not set up yet.";
    return billingMessage("No upgrade needed", `${why} Nothing was charged.`);
  } catch (error) {
    console.error(JSON.stringify({ event: "upgrade_link_failed", error: errorForLog(error) }));
    return billingMessage("Try again in a minute", "Stripe's payment page could not be prepared just now. Nothing was charged.", undefined, 503);
  }
}
