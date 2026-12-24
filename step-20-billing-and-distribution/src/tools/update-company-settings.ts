import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { readSettings, type Settings, type SettingsWrite, settingsSchema, SettingsIncomplete, writeSettings } from "../settings/settings";
import { tenantOf } from "../tenant/context";
import { forbidden, storageError, toolError } from "./errors";
import { checkWriteLimit } from "./write-limit";
import { confirm, confirmationTokenField } from "./confirm";

// The currencies the runtime knows (ISO 4217), so a typo like "USX" is
// refused with a clear message instead of saved.
const CURRENCIES = new Set(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : []);

const inputSchema = z
  .object({
    currency: z
      .string({ error: "currency must be a 3-letter ISO 4217 code, like USD or PKR." })
      .regex(/^[A-Z]{3}$/, { error: "currency must be a 3-letter ISO 4217 code in capitals, like USD or PKR." })
      .refine((code) => CURRENCIES.size === 0 || CURRENCIES.has(code), { error: "currency is not an ISO 4217 code this server knows." })
      .optional()
      .describe("ISO 4217 currency code in capitals, e.g. USD, PKR or EUR."),
    fiscal_year_start_month: z
      .number({ error: "fiscal_year_start_month must be a whole number from 1 to 12." })
      .int({ error: "fiscal_year_start_month must be a whole number from 1 to 12." })
      .min(1, { error: "fiscal_year_start_month must be from 1 (January) to 12 (December)." })
      .max(12, { error: "fiscal_year_start_month must be from 1 (January) to 12 (December)." })
      .optional()
      .describe("The month the fiscal year starts: 1 for January, 7 for July, and so on."),
    sales_threshold: z
      .number({ error: "sales_threshold must be a number, like 5000 or 2500.50." })
      .min(0, { error: "sales_threshold can't be negative." })
      .max(9_999_999_999.99, { error: "sales_threshold must be below 10 billion." })
      .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, { error: "sales_threshold can have at most 2 decimal places." })
      .optional()
      .describe("Order total at or above which a sale counts as large, in the company's currency."),
    // Step 15: the target behind the sales.threshold_reached event.
    monthly_sales_target: z
      .number({ error: "monthly_sales_target must be a number, like 250000, or null for no target." })
      .positive({ error: "monthly_sales_target must be above 0, or null for no target." })
      .max(9_999_999_999.99, { error: "monthly_sales_target must be below 10 billion." })
      .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, { error: "monthly_sales_target can have at most 2 decimal places." })
      .nullable()
      .optional()
      .describe(
        "Monthly sales at or above which the company's sales.threshold_reached event is sent, once per month, in the " +
          "company's currency. null turns it off.",
      ),
    confirmation_token: confirmationTokenField,
  })
  .refine(({ confirmation_token: _token, ...change }) => Object.values(change).some((value) => value !== undefined), {
    error: "Give at least one of currency, fiscal_year_start_month, sales_threshold or monthly_sales_target.",
  });

const outputSchema = z.object({
  settings: settingsSchema.describe("The company's settings after the change."),
});

// "Change this company's settings: currency USD -> PKR; ..." One line per
// field that is sent, with its saved value first (or "not set").
function settingsSummary(current: Settings | null, change: Omit<z.infer<typeof inputSchema>, "confirmation_token">): string {
  const show = (value: unknown) => (value === null ? "no target" : value === undefined ? "not set" : String(value));
  const labels: [keyof typeof change, string][] = [
    ["currency", "currency"],
    ["fiscal_year_start_month", "fiscal year start month"],
    ["sales_threshold", "large-sale threshold"],
    ["monthly_sales_target", "monthly sales target"],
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
        "Change the signed-in user's company settings: currency, fiscal year start month, the large-sale " +
        "threshold and the monthly sales target (which sends the sales.threshold_reached event). Send only the " +
        "fields that change; the first time a company saves settings, send currency, fiscal_year_start_month and " +
        "sales_threshold. " +
        "Only company admins may use this; for anyone else it returns a permission error, so do not retry it. " +
        "The old values are replaced, so the user must confirm: their app asks them to type UPDATE, or, if it can't, " +
        "the first call returns a summary and a confirmation_token to send back after they say yes.",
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
      // demoted admin is refused on their very next call.
      if (tenantOf(ctx).role !== "admin") return forbidden("change company settings");

      // The current values, so the confirmation shows old and new side by side.
      let current: Settings | null;
      try {
        current = (await readSettings(ctx)).settings;
      } catch (error) {
        return storageError("update_company_settings", error, "Try the same call once more.");
      }
      // A first save without all three fields would fail: say so before
      // asking the user to confirm it.
      if (!current && (change.currency === undefined || change.fiscal_year_start_month === undefined || change.sales_threshold === undefined)) {
        return toolError(
          "This company has no settings yet, so the first save needs all three: currency, fiscal_year_start_month and sales_threshold.",
        );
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

      let written: SettingsWrite;
      try {
        written = await writeSettings(ctx, change);
      } catch (error) {
        if (error instanceof SettingsIncomplete) return toolError(error.message);
        return storageError(
          "update_company_settings",
          error,
          "Check the settings with get_company_settings first; if they didn't change, try once more.",
        );
      }

      const { settings, cacheCleared } = written;
      const note = cacheCleared ? "" : " Other reads may show the old values for up to a minute.";
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Currency ${settings.currency}; fiscal year starts in month ${settings.fiscal_year_start_month}; ` +
              `large sales from ${settings.sales_threshold} ${settings.currency}; ` +
              (settings.monthly_sales_target === null
                ? "no monthly sales target."
                : `monthly sales target ${settings.monthly_sales_target} ${settings.currency}.`) +
              note,
          },
        ],
        structuredContent: { settings },
      };
    },
  );
}
