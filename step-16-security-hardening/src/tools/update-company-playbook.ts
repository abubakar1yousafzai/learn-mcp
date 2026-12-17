import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { PLAYBOOK_LIMITS, type PlaybookWrite, playbookSchema, writePlaybook } from "../playbook/playbook";
import { tenantOf } from "../tenant/context";
import { forbidden, storageError } from "./errors";
import { checkWriteLimit } from "./write-limit";
import { confirm, confirmationTokenField } from "./confirm";

// Saves the company's sales playbook, which the server serves to that
// company's users as the company-playbook skill (src/skills/).
//
// What an admin types here ends up in the model's context, so the input is
// plain data with tight limits: a number and short single-line texts. No
// line breaks (a text can't start a new heading or block in the skill), no
// control or invisible format characters (no hidden text, no right-to-left
// tricks), and short enough that a playbook stays a few hundred words. The
// skill then quotes each text as data under a fixed heading; this schema is
// the first guard, the rendering the second.

// One line of plain text: trimmed, 1 to `max` characters.
// \p{Cc} covers control characters (line breaks, tabs, NUL); \p{Cf} covers
// invisible format characters (zero-width spaces, bidirectional overrides).
//
// A refine, not .regex(): a .regex() becomes a "pattern" in the tool's JSON
// Schema, and clients check that schema with their own regex engine. Python's
// (ChatGPT's connector) has no \p{...} classes, so it refused the whole
// tools/list and the connection failed. A refine runs only here, on the
// server, and leaves the schema to plain lengths that every client reads.
const PLAIN_LINE = /^[^\p{Cc}\p{Cf}]*$/u;
const line = (field: string, max: number) =>
  z
    .string({ error: `${field} must be text.` })
    .trim()
    .min(1, { error: `${field} can't be empty.` })
    .max(max, { error: `${field} must be at most ${max} characters.` })
    .refine((text) => PLAIN_LINE.test(text), {
      error: `${field} must be one line of plain text, with no line breaks, tabs or invisible characters.`,
    });

const inputSchema = z.object({
  monthly_revenue_target: z
    .number({ error: "monthly_revenue_target must be a number of dollars, like 25000 or 12500.50." })
    .min(0, { error: "monthly_revenue_target can't be negative." })
    .max(9_999_999_999.99, { error: "monthly_revenue_target must be below 10 billion." })
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, {
      error: "monthly_revenue_target can have at most 2 decimal places.",
    })
    .describe("The company's revenue target for one month, in dollars (the unit get_sales_summary reports)."),
  product_terms: z
    .array(
      z.object({
        product: line("product", PLAYBOOK_LIMITS.productChars).describe(
          `The product or product group, at most ${PLAYBOOK_LIMITS.productChars} characters.`,
        ),
        terms: line("terms", PLAYBOOK_LIMITS.termsChars).describe(
          `Its terms in one line, at most ${PLAYBOOK_LIMITS.termsChars} characters, e.g. "Minimum order 100 units".`,
        ),
      }),
      { error: "product_terms must be a list of { product, terms }." },
    )
    .max(PLAYBOOK_LIMITS.productTerms, { error: `product_terms can have at most ${PLAYBOOK_LIMITS.productTerms} entries.` })
    .default([])
    .describe(`Terms for particular products, at most ${PLAYBOOK_LIMITS.productTerms}. Leave it out for none.`),
  sign_off_steps: z
    .array(line("Each sign-off step", PLAYBOOK_LIMITS.stepChars), { error: "sign_off_steps must be a list of steps." })
    .min(1, { error: "sign_off_steps needs at least one step." })
    .max(PLAYBOOK_LIMITS.signOffSteps, { error: `sign_off_steps can have at most ${PLAYBOOK_LIMITS.signOffSteps} steps.` })
    .describe(
      `What someone does before a monthly review counts as done, in order: 1 to ${PLAYBOOK_LIMITS.signOffSteps} steps, ` +
        `each one line of at most ${PLAYBOOK_LIMITS.stepChars} characters.`,
    ),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  playbook: playbookSchema.describe("The company's playbook as saved."),
});

const dollars = (value: number) => `$${value.toFixed(2)}`;

export function registerUpdateCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Save the signed-in user's company sales playbook: its monthly revenue target in dollars, terms for particular " +
        "products, and the sign-off steps for a monthly review. Send the whole playbook: it replaces the saved one. " +
        "The company's users then get it as the company-playbook skill, and their apps may ask them to approve the " +
        "changed skill. Only company admins may use this; for anyone else it returns a permission error, so do not " +
        "retry it. The old playbook is replaced, so the user must confirm: their app asks them to type REPLACE, or, if " +
        "it can't, the first call returns a summary and a confirmation_token to send back after they say yes.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // It replaces the old playbook (not additive), so destructive; saving
      // the same playbook twice leaves the same result, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token, ...change }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "update_company_playbook");
      if (limited) return limited;

      // The role was read from the member table for this request, so a
      // demoted admin is refused on their very next call.
      if (tenantOf(ctx).role !== "admin") return forbidden("change the company playbook");

      // The user types REPLACE to confirm (src/tools/confirm.ts). The summary
      // shows the whole new playbook, since it replaces the saved one.
      const terms = change.product_terms.map((entry) => `${entry.product}: ${entry.terms}`);
      const outcome = await confirm(
        ctx,
        {
          tool: "update_company_playbook",
          args: change,
          summary:
            `Replace this company's sales playbook with: a monthly revenue target of ${dollars(change.monthly_revenue_target)}; ` +
            `${terms.length} product term(s)${terms.length ? ` (${terms.join("; ")})` : ""}; ` +
            `${change.sign_off_steps.length} sign-off step(s) (${change.sign_off_steps.join("; ")}). ` +
            "The saved playbook is replaced, and every user of the company gets the new one as the company-playbook skill.",
          phrase: "REPLACE",
          phraseLabel: "the word",
        },
        confirmation_token,
      );
      if (!outcome.confirmed) return outcome.result;

      let written: PlaybookWrite;
      try {
        written = await writePlaybook(ctx, change);
      } catch (error) {
        return storageError("update_company_playbook", error, "Try the same call once more; it replaces the whole playbook, so repeating it is safe.");
      }

      const { playbook, cacheCleared } = written;
      const note = cacheCleared ? "" : " Some reads may show the old playbook for up to a minute.";
      return {
        content: [
          {
            type: "text",
            text:
              `Saved the company playbook: a monthly target of ${dollars(playbook.monthly_revenue_target)}, ` +
              `${playbook.product_terms.length} product term(s) and ${playbook.sign_off_steps.length} sign-off step(s). ` +
              `The company's users get it as the company-playbook skill; because its content changed, their apps may ` +
              `ask them to approve it again.${note}`,
          },
        ],
        structuredContent: { playbook },
      };
    },
  );
}
