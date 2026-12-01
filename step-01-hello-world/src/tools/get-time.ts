import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// True if the runtime knows this IANA time zone (for example "Asia/Karachi").
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(isValidTimeZone, {
      message:
        "Unknown time zone. Use an IANA name such as \"Asia/Karachi\", \"Europe/London\" or \"UTC\".",
    })
    .optional()
    .describe(
      "Optional IANA time zone name, for example \"Asia/Karachi\" or \"America/New_York\". Defaults to UTC.",
    ),
});

const outputSchema = z.object({
  iso: z.string().describe("The current instant in ISO 8601 format (UTC)."),
  timezone: z.string().describe("The IANA time zone used for the formatted time."),
  formatted: z.string().describe("The current date and time, readable, in that time zone."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, optionally in a given IANA time zone (UTC if none is given). " +
        "Use this when the user asks what time or date it is, here or somewhere else.",
      inputSchema,
      outputSchema,
      // Read-only, but not idempotent: the answer changes every call.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const now = new Date();
      const zone = timezone ?? "UTC";
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      const result = { iso: now.toISOString(), timezone: zone, formatted };
      return {
        content: [{ type: "text", text: `It is ${formatted} (${zone}).` }],
        structuredContent: result,
      };
    },
  );
}
