import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { readSettings, type Settings, settingsSchema, SettingsIncomplete, writeSettings } from "../settings/settings";
import { tenantOf } from "../tenant/context";
import { forbidden, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";
import { confirm, confirmationTokenField } from "./confirm";

// The currencies the runtime knows (ISO 4217), so a typo like "USX" is
// refused with a clear message instead of saved.
const CURRENCIES = new Set(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : []);

const days = (field: string, min: number, max: number) =>
  z
    .number({ error: `${field} must be a whole number of days from ${min} to ${max}.` })
    .int({ error: `${field} must be a whole number of days from ${min} to ${max}.` })
    .min(min, { error: `${field} must be at least ${min}.` })
    .max(max, { error: `${field} can be at most ${max}.` });

const inputSchema = z
  .object({
    currency: z
      .string({ error: "currency must be a 3-letter ISO 4217 code, like USD or PKR." })
      .regex(/^[A-Z]{3}$/, { error: "currency must be a 3-letter ISO 4217 code in capitals, like USD or PKR." })
      .refine((code) => CURRENCIES.size === 0 || CURRENCIES.has(code), { error: "currency is not an ISO 4217 code this server knows." })
      .optional()
      .describe("ISO 4217 currency code in capitals, e.g. USD, PKR or EUR. Required the first time."),
    default_lead_time_days: days("default_lead_time_days", 0, 365)
      .optional()
      .describe("Days a supplier usually takes to deliver, for suppliers with no lead time of their own (default 7)."),
    po_reminder_days: days("po_reminder_days", 1, 30)
      .optional()
      .describe("How often, in days, an approved purchase order that hasn't arrived is checked and marked overdue (default 3)."),
    confirmation_token: confirmationTokenField,
  })
  .refine(({ confirmation_token: _token, ...change }) => Object.values(change).some((value) => value !== undefined), {
    error: "Give at least one of currency, default_lead_time_days or po_reminder_days.",
  });

type Change = Omit<z.infer<typeof inputSchema>, "confirmation_token">;

const outputSchema = z.object({
  settings: settingsSchema.describe("The company's settings after the change."),
});

// "Change this company's settings (currency: USD -> PKR; ...)". One line per
// field that is sent, with its saved value first (or "not set").
function settingsSummary(current: Settings | null, change: Change): string {
  const show = (value: unknown) => (value === undefined ? "not set" : String(value));
  const labels: [keyof Change, string][] = [
    ["currency", "currency"],
    ["default_lead_time_days", "default lead time (days)"],
    ["po_reminder_days", "overdue check (days)"],
  ];
  const lines = labels
    .filter(([field]) => change[field] !== undefined)
    .map(([field, label]) => `${label}: ${show(current?.[field])} -> ${show(change[field])}`);
  return `Change this company's settings (${lines.join("; ")}). The old values are replaced for everyone in the company.`;
}

export function registerUpdateCompanySettings(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in user's company settings: currency, the default supplier lead time in days, and how " +
        "often a late purchase order is checked. Send only the fields that change; the first time a company saves " +
        "settings, send the currency. Only managers may use this; for staff it returns a permission error, so do not " +
        "retry it. The old values are replaced, so the user must confirm: their app asks them to type UPDATE, or, if " +
        "it can't, the first call returns a summary and a confirmation_token to send back after they say yes.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:admin (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.admin),
      // It replaces the old values (not additive), so destructive; saving the
      // same values twice leaves the same result, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token, ...change }, ctx) => {
      // At most 20 writes per user per minute (src/tools/write-limit.ts).
      const limited = await checkWriteLimit(ctx, "update_company_settings");
      if (limited) return limited;

      // The role was read from the member table for this request, so a
      // demoted manager is refused on their very next call.
      if (tenantOf(ctx).role !== "manager") return forbidden("change company settings");

      // The current values, so the confirmation shows old and new side by side.
      let current: Settings | null;
      try {
        current = await readSettings(ctx);
      } catch (error) {
        return storageError("update_company_settings", error);
      }
      // A first save without the currency would fail: say so before asking
      // the user to confirm it.
      if (!current && change.currency === undefined) {
        return toolError("This company has no settings yet, so the first save needs the currency (for example USD or PKR).");
      }

      // The user types UPDATE to confirm (src/tools/confirm.ts).
      const outcome = await confirm(
        ctx,
        {
          tool: "update_company_settings",
          args: change,
          summary: settingsSummary(current, change),
          phrase: "UPDATE",
          phraseLabel: "the word",
        },
        confirmation_token,
      );
      if (!outcome.confirmed) return outcome.result;

      let settings: Settings;
      try {
        settings = await writeSettings(ctx, change);
      } catch (error) {
        if (error instanceof SettingsIncomplete) return toolError(error.message);
        return storageError(
          "update_company_settings",
          error,
          "Check the settings with get_company_settings first; if they didn't change, try once more.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Currency ${settings.currency}; default supplier lead time ${settings.default_lead_time_days} days; ` +
              `late purchase orders are checked every ${settings.po_reminder_days} days.`,
          },
        ],
        structuredContent: { settings },
      };
    },
  );
}
