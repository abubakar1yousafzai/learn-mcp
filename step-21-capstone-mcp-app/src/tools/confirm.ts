import { confirmationKey } from "../secrets";
import {
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
  createRequestStateCodec,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { clientIdOf, tenantOf } from "../tenant/context";

// Confirmations for the tools that destroy or hand out power (step 16):
// remove_member, update_company_settings, update_company_playbook, and
// invite_member when the role is admin.
//
// A line in a tool description ("confirm with the user first") is a request
// to the model, not a control: a model mistake or injected text can skip it.
// Here the SERVER refuses to act until the user has confirmed, in one of two
// ways:
//
// 1. Elicitation (the client declared `elicitation` in this request's
//    capabilities). The first call answers input_required with a form-mode
//    elicitation: it says exactly what will happen and asks the user to type
//    the email address, or the word the tool names. The client retries the
//    same call with the user's answer (inputResponses) and the requestState we
//    sealed (spec: basic/patterns/mrtr and client/elicitation).
// 2. Two calls, for clients without elicitation. The first call does nothing
//    and returns a summary and a sealed confirmation_token; the second call
//    must send that token back. The model is told to show the summary and ask
//    the user before it does.
//
// The form asks for one plain text field and nothing else. Never ask for a
// password, a token, an API key or payment details in a form (the spec says
// MUST NOT; those go through URL mode, step 20).
//
// Sealing. The requestState and the confirmation_token travel through the
// client, so they are attacker-controlled. MCP SDK v2's
// createRequestStateCodec seals them with HMAC-SHA256 under
// CONFIRMATION_HMAC_KEY (a Worker secret, never in code), adds an expiry, and
// on the way back checks the MAC, the expiry and a "bind tag" in constant
// time. The codec binds only what our bind function gives it, so bindingOf()
// below puts in everything a confirmation is for.
//
// What sealing does not give: single use. Within its 5 minutes the same user
// could send the same confirmation twice, for the same tool and arguments.
// The four tools are idempotent (removing or saving the same thing twice
// leaves the same result), so that changes nothing.

export const CONFIRMATION_TTL_SECONDS = 300;
const MIN_KEY_BYTES = 32;

// The key must be at least 32 bytes (the codec throws otherwise). Refuse a
// missing or short one with a message that says how to set it.
export function checkConfirmationKey(key: string | undefined): string {
  if (!key || new TextEncoder().encode(key).byteLength < MIN_KEY_BYTES) {
    throw new Error(
      `CONFIRMATION_HMAC_KEY is missing or shorter than ${MIN_KEY_BYTES} bytes. ` +
        "Set it with `npx cf workers secrets update CONFIRMATION_HMAC_KEY` (and in .dev.vars for local dev).",
    );
  }
  return key;
}

// The argument every confirming tool adds, for the two-call fallback.
export const confirmationTokenField = z
  .string({ error: "confirmation_token must be the text the previous call returned." })
  .min(1, { error: "confirmation_token can't be empty." })
  .max(2048, { error: "confirmation_token is too long; send back exactly what the previous call returned." })
  .optional()
  .describe(
    "Only for the second call of a confirmation: the confirmation_token the first call returned. Send it only after " +
      "the user has seen the summary and said yes, with the same other arguments.",
  );

export type Confirmation = {
  // The tool's name, as registered.
  tool: string;
  // The validated arguments, without confirmation_token.
  args: Record<string, unknown>;
  // Exactly what will happen, in plain words, for the user.
  summary: string;
  // What the user types to confirm: an email address, or a word like UPDATE.
  phrase: string;
  // How to name it in the form: "the email address" or "the word".
  phraseLabel: string;
};

export type ConfirmOutcome =
  | { confirmed: true }
  | { confirmed: false; result: CallToolResult | InputRequiredResult };

// "url" (step 20): a URL-mode elicitation's requestState (upgrade_plan opens
// Stripe's Checkout page), so it can't be sent back as a form's, or the other way.
type Mode = "elicit" | "token" | "url";

// What a sealed value is bound to besides the verified caller: the tool and
// its validated arguments.
type Bound = Pick<Confirmation, "tool" | "args">;

// Why a returned confirmation was refused. The codec's reasons ("malformed",
// "mac", "expired", "bind") plus "missing": answers sent with no requestState.
export type Refusal = "missing" | "malformed" | "mac" | "expired" | "bind";

// ---- What a confirmation is bound to ----------------------------------------

// JSON with the keys of every object sorted, so the same arguments always
// give the same text (and the same digest), whatever order the client sent.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// THE BINDING. Everything a confirmation is valid for, from the verified
// request only (never from tool input):
//   "stockroom.confirm.v1"  what the value is for, so it can't be confused
//                           with any other use of the key
//   mode                    "elicit" or "token": a requestState can't be sent
//                           back as a confirmation_token, nor the other way
//   orgId                   the company, from the verified token
//   userId                  the user, from the verified token
//   clientId                the OAuth client (the token's azp), so another
//                           app of the same user can't reuse it
//   tool                    the tool's name
//   argsDigest              SHA-256 of the canonical arguments, so changing
//                           any argument (another email, another value) breaks it
// The codec turns this text into an HMAC tag (the first 16 bytes of
// HMAC(key, "mcp.requestState.bind:" + text)) and stores only the tag, so
// none of these values is readable in what the client holds. On the way
// back it rebuilds the text from the retry and compares the tags.
async function bindingOf(ctx: ServerContext, mode: Mode, confirmation: Bound): Promise<string> {
  const { orgId, userId } = tenantOf(ctx);
  const clientId = clientIdOf(ctx);
  const argsDigest = await sha256Hex(canonicalJson(confirmation.args));
  // A JSON array: no separator inside one value can shift the others.
  return JSON.stringify(["stockroom.confirm.v1", mode, orgId, userId, clientId, confirmation.tool, argsDigest]);
}

// What the sealed value carries in clear. It is signed, not encrypted: the
// client can read it, so it holds nothing but the tool's name.
type Payload = { tool: string };

// One codec per call, because its bind callback is this call's binding. The
// codec's own bind receives only the request context, which has no tool
// arguments, so we compute the binding first and hand it over.
async function codecFor(ctx: ServerContext, mode: Mode, confirmation: Bound) {
  const binding = await bindingOf(ctx, mode, confirmation);
  return createRequestStateCodec<Payload>({
    key: checkConfirmationKey(confirmationKey()),
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: () => binding,
  });
}

async function seal(ctx: ServerContext, mode: Mode, confirmation: Bound): Promise<string> {
  return (await codecFor(ctx, mode, confirmation)).mint({ tool: confirmation.tool }, ctx);
}

// Checks a returned value. The codec checks the MAC (any change to the value),
// the expiry, and the bind tag (another company, user, client, tool, mode or
// arguments), and throws one fixed reason; it never says more than that.
async function unseal(ctx: ServerContext, mode: Mode, confirmation: Bound, sealed: string): Promise<Refusal | null> {
  try {
    await (await codecFor(ctx, mode, confirmation)).verify(sealed, ctx);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    return reason === "expired" || reason === "bind" || reason === "mac" ? reason : "malformed";
  }
}

// ---- What the client supports ------------------------------------------------

const capabilitiesSchema = z.object({
  elicitation: z.object({ form: z.unknown().optional(), url: z.unknown().optional() }).optional(),
});

// Did the client declare form-mode elicitation on THIS request? An empty
// `elicitation: {}` means form only (spec, for backwards compatibility).
// A server must never send an elicitation to a client that didn't declare it.
function declaredElicitation(ctx: ServerContext): { form?: unknown; url?: unknown } | undefined {
  for (const source of [ctx.mcpReq.envelope, ctx.mcpReq._meta] as unknown[]) {
    if (typeof source !== "object" || source === null) continue;
    const parsed = capabilitiesSchema.safeParse((source as Record<string, unknown>)[CLIENT_CAPABILITIES_META_KEY]);
    const elicitation = parsed.success ? parsed.data.elicitation : undefined;
    if (elicitation !== undefined) return elicitation;
  }
  return undefined;
}

function supportsFormElicitation(ctx: ServerContext): boolean {
  const elicitation = declaredElicitation(ctx);
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// Step 20: did the client declare URL-mode elicitation on THIS request? It
// must say `url` itself: an empty `elicitation: {}` means form only.
export function supportsUrlElicitation(ctx: ServerContext): boolean {
  return declaredElicitation(ctx)?.url !== undefined;
}

// ---- The same sealing for a URL-mode elicitation (step 20) --------------------

// A requestState for a URL-mode elicitation, bound like a confirmation's to
// the company, user, client, tool and arguments, with the same expiry.
export async function sealUrlState(ctx: ServerContext, bound: Bound): Promise<string> {
  return seal(ctx, "url", bound);
}

// null when the returned requestState is one this server sealed for this
// caller, tool and arguments, still in date; otherwise why not.
export async function checkUrlState(ctx: ServerContext, bound: Bound, sealed: string): Promise<Refusal | null> {
  return unseal(ctx, "url", bound, sealed);
}

// ---- Answers -----------------------------------------------------------------

const answerSchema = z.object({ confirm_text: z.string().max(254) });

// Spaces around it and capitals don't matter: "update" confirms UPDATE, and
// emails are compared in lower case anyway.
const matches = (typed: string, phrase: string) => typed.trim().toLowerCase() === phrase.trim().toLowerCase();

function refused(ctx: ServerContext, confirmation: Confirmation, mode: Mode, reason: Refusal): ConfirmOutcome {
  console.warn(
    JSON.stringify({
      event: "confirmation_refused",
      tool: confirmation.tool,
      mode,
      reason,
      requestId: tenantOf(ctx).requestId,
    }),
  );
  const why: Record<Refusal, string> = {
    missing: "it came back with the user's answer but without the requestState it was sent with, so it can't be checked.",
    expired: `it expired (a confirmation lasts ${CONFIRMATION_TTL_SECONDS / 60} minutes).`,
    bind: "it was made for a different call: another user, company, app, tool or other arguments.",
    mac: "it was changed after this server made it.",
    malformed: "it is not one this server made.",
  };
  return {
    confirmed: false,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Refused: the confirmation for ${confirmation.tool} is not valid, because ${why[reason]} Nothing was changed. ` +
            `To go ahead, call ${confirmation.tool} again without a confirmation and let the user confirm the new one.`,
        },
      ],
    },
  };
}

// ---- The two ways to confirm -------------------------------------------------

async function askInForm(ctx: ServerContext, confirmation: Confirmation, retryNote = ""): Promise<ConfirmOutcome> {
  return {
    confirmed: false,
    result: inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message:
            `${retryNote}${confirmation.summary}\n\n` +
            `To confirm, type ${confirmation.phraseLabel} ${confirmation.phrase} below. To stop, decline.`,
          // One plain text field. Never a password, token or card number.
          requestedSchema: {
            type: "object",
            properties: {
              confirm_text: {
                type: "string",
                title: "Type to confirm",
                description: `Type ${confirmation.phrase} exactly.`,
                maxLength: 254,
              },
            },
            required: ["confirm_text"],
          },
        }),
      },
      requestState: await seal(ctx, "elicit", confirmation),
    }),
  };
}

async function confirmByElicitation(ctx: ServerContext, confirmation: Confirmation): Promise<ConfirmOutcome> {
  const state = ctx.mcpReq.requestState();
  const responses = ctx.mcpReq.inputResponses;
  const hasResponses = responses !== undefined && Object.keys(responses).length > 0;

  if (typeof state !== "string") {
    // Answers without the state that came with the question: refuse. A first
    // call (no state, no answers) gets the question.
    return hasResponses ? refused(ctx, confirmation, "elicit", "missing") : askInForm(ctx, confirmation);
  }

  const refusal = await unseal(ctx, "elicit", confirmation, state);
  if (refusal) return refused(ctx, confirmation, "elicit", refusal);

  const answer = inputResponse(responses, "confirm");
  if (answer.kind !== "elicit") return askInForm(ctx, confirmation); // no answer yet: ask again (spec: SHOULD)
  if (answer.action !== "accept") {
    return {
      confirmed: false,
      result: {
        isError: true,
        content: [{ type: "text", text: `The user did not confirm, so nothing was changed. Don't call ${confirmation.tool} again unless they ask.` }],
      },
    };
  }
  const parsed = answerSchema.safeParse(answer.content);
  if (!parsed.success || !matches(parsed.data.confirm_text, confirmation.phrase)) {
    return askInForm(ctx, confirmation, "What was typed didn't match, so nothing was changed yet.\n\n");
  }
  return { confirmed: true };
}

async function confirmByToken(ctx: ServerContext, confirmation: Confirmation, token: string | undefined): Promise<ConfirmOutcome> {
  if (token !== undefined) {
    const refusal = await unseal(ctx, "token", confirmation, token);
    return refusal ? refused(ctx, confirmation, "token", refusal) : { confirmed: true };
  }

  const sealed = await seal(ctx, "token", confirmation);
  return {
    confirmed: false,
    result: {
      // Not done yet, and the output schema's fields don't exist yet, so this
      // is an error result; its structuredContent gives the token to clients
      // that read it, and the text gives it to everyone else.
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Not done yet: this needs the user's confirmation. Show the user exactly this and ask them to confirm:\n\n` +
            `${confirmation.summary}\n\n` +
            `Only if they say yes, call ${confirmation.tool} again with the same arguments plus ` +
            `confirmation_token: "${sealed}". It works for ${CONFIRMATION_TTL_SECONDS / 60} minutes, only for this user ` +
            `and these arguments. If they say no, don't call it again.`,
        },
      ],
      structuredContent: {
        confirmation_required: true,
        summary: confirmation.summary,
        confirmation_token: sealed,
        expires_in_seconds: CONFIRMATION_TTL_SECONDS,
      },
    },
  };
}

// The one entry point. Returns { confirmed: true } only when the user has
// confirmed THIS call; otherwise the tool returns `result` as it is.
//
//   const outcome = await confirm(ctx, { tool, args, summary, phrase, phraseLabel }, confirmation_token);
//   if (!outcome.confirmed) return outcome.result;
//
// A client that supports elicitation always gets the form, even if it sends a
// confirmation_token: the user types the confirmation themselves.
export async function confirm(ctx: ServerContext, confirmation: Confirmation, token: string | undefined): Promise<ConfirmOutcome> {
  return supportsFormElicitation(ctx) ? confirmByElicitation(ctx, confirmation) : confirmByToken(ctx, confirmation, token);
}
