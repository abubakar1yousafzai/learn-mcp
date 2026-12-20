import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { readSettings, type SettingsRead, settingsSchema } from "../settings/settings";
import { storageError } from "./errors";

// Any member may read their company's settings. No input: the company is the
// one this connection is for.
const inputSchema = z.object({});

const outputSchema = z.object({
  configured: z.boolean().describe("False until an admin saves the settings for the first time."),
  settings: settingsSchema.nullable().describe("The company's settings, or null when none are saved yet."),
});

export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show the signed-in user's company settings: its currency, the month its fiscal year starts, and the order " +
        "total at or above which a sale counts as large. Use it before you call a sale large or count months by the " +
        "fiscal year. The sales tools report money in dollars whatever this currency is: never convert their " +
        "amounts with it. If the company has no settings yet it says so; do not guess them.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      let read: SettingsRead;
      try {
        read = await readSettings(ctx);
      } catch (error) {
        return storageError("get_company_settings", error);
      }

      const { settings } = read;
      if (!settings) {
        return {
          content: [
            {
              type: "text",
              text:
                "This company has no settings yet. A company admin can save them with update_company_settings " +
                "(currency, fiscal_year_start_month and sales_threshold).",
            },
          ],
          structuredContent: { configured: false, settings: null },
        };
      }

      const month = new Date(Date.UTC(2000, settings.fiscal_year_start_month - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
      return {
        content: [
          {
            type: "text",
            text:
              `Currency ${settings.currency}; fiscal year starts in ${month}; ` +
              `orders of ${settings.sales_threshold} ${settings.currency} or more are large sales; ` +
              (settings.monthly_sales_target === null
                ? "no monthly sales target."
                : `monthly sales target ${settings.monthly_sales_target} ${settings.currency} (sales.threshold_reached).`),
          },
        ],
        structuredContent: { configured: true, settings },
      };
    },
  );
}
