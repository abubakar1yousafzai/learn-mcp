import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { readSettings, type Settings, settingsSchema } from "../settings/settings";
import { storageError } from "./errors";

// Anyone in the company (staff or manager) may read its settings. No input:
// the company is the one this connection is for.
const inputSchema = z.object({});

const outputSchema = z.object({
  configured: z.boolean().describe("False until a manager saves the settings for the first time."),
  settings: settingsSchema.nullable().describe("The company's settings, or null when none are saved yet."),
});

export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show the signed-in user's company settings for Stockroom Inventory: its currency, the supplier lead time " +
        "used when a supplier has none of its own, and how often an approved purchase order that hasn't arrived is " +
        "checked for being overdue. Use it before you state money in a currency or estimate a delivery date. If the " +
        "company has no settings yet it says so; do not guess them.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      let settings: Settings | null;
      try {
        settings = await readSettings(ctx);
      } catch (error) {
        return storageError("get_company_settings", error);
      }

      if (!settings) {
        return {
          content: [
            {
              type: "text",
              text: "This company has no settings yet. A manager can save them with update_company_settings (the currency is required).",
            },
          ],
          structuredContent: { configured: false, settings: null },
        };
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Currency ${settings.currency}; default supplier lead time ${settings.default_lead_time_days} days; ` +
              `late purchase orders are checked every ${settings.po_reminder_days} days.`,
          },
        ],
        structuredContent: { configured: true, settings },
      };
    },
  );
}
