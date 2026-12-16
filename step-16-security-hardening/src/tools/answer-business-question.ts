import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { storageError, toolError } from "./errors";
import { count, dateRangeError, day } from "./inputs";

const inputSchema = z.object({
  question: z
    .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
    .describe(QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].answers}`).join(". ")),
  from: day("from").optional().describe("First day to include, YYYY-MM-DD. Leave it out to start from the first order."),
  to: day("to").optional().describe("Last day to include, YYYY-MM-DD. Leave it out to go up to the latest order."),
  limit: count("limit", 1, 25, 10)
    .describe("Most rows to return for ranked lists (top products, best customers...). Default 10."),
});

// Every answer is a small table: named columns, plain values.
const valueSchema = z.union([z.string(), z.number(), z.null()]);
const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  from: z.string().nullable().describe("The first day included, or null for from the start."),
  to: z.string().nullable().describe("The last day included, or null for up to the latest order."),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), valueSchema)),
});

export function registerAnswerBusinessQuestion(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed questions about the user's company's sales, optionally for a date range: " +
        "monthly_revenue, top_products, best_customers, revenue_by_category, average_order_value, revenue_by_city, " +
        "repeat_customers, biggest_orders, unsold_products, lapsed_customers. Answers in text, with no screen. Use it " +
        "for the questions only it covers (average order value, revenue by category or city, repeat, lapsed or " +
        "unsold, biggest orders), or when the user wants a quick figure in words. To show revenue over months, top " +
        "products or best customers, prefer get_sales_summary, which draws a chart; to see orders, list_orders, " +
        "which shows a table. Turn phrases like 'last month' into from and to dates (the data's latest month is in " +
        "monthly_revenue). Money is in dollars. If no question fits, say so rather than stretching one. It cannot " +
        "run other queries.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }, ctx) => {
      const { orgId } = tenantOf(ctx);
      const rangeError = dateRangeError(from, to);
      if (rangeError) return toolError(rangeError);

      const { title, sql, usesLimit } = QUESTIONS[question];
      // The company always comes from the token, never from the arguments.
      const params: unknown[] = [orgId, from ?? null, to ?? null];
      if (usesLimit) params.push(limit);

      let rows: Record<string, string | number | null>[];
      let columns: string[];
      try {
        const result = await forTenant(ctx, (db) => db.query<Record<string, string | number | null>>(sql, params));
        rows = result.rows;
        columns = result.fields.map((field) => field.name);
      } catch (error) {
        return storageError("answer_business_question", error);
      }

      const period = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : "";
      const text =
        rows.length === 0
          ? `${title}${period}: no matching sales. If the company has no sales data at all, describe_schema shows 0 rows; ` +
            "an admin can load the sample data."
          : `${title}${period}:\n` +
            rows.map((row) => `- ${columns.map((c) => `${c}: ${row[c] ?? "none"}`).join(", ")}`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, columns, rows },
      };
    },
  );
}
