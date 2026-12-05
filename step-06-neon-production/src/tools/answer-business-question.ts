import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callerOf } from "../auth/caller";
import { withDb } from "../db/client";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { storageError, toolError } from "./errors";

// A calendar date. The regex keeps the format exact; the refine catches
// dates that match it but don't exist, like 2026-02-30. Zod runs the refine
// even when the regex already failed, so it must not throw on text like
// "May 2026" (an invalid Date's toISOString() would).
const isRealDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return true; // the regex reports this one
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};
const day = (field: string) =>
  z
    .string({ error: `${field} must be a date like 2026-05-01.` })
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: `${field} must be a date like 2026-05-01.` })
    .refine(isRealDate, { error: `${field} is not a real calendar date.` });

const inputSchema = z.object({
  question: z
    .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
    .describe(QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].answers}`).join(". ")),
  from: day("from").optional().describe("First day to include, YYYY-MM-DD. Leave it out to start from the first order."),
  to: day("to").optional().describe("Last day to include, YYYY-MM-DD. Leave it out to go up to the latest order."),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 25." })
    .int({ error: "limit must be a whole number from 1 to 25." })
    .min(1, { error: "limit must be at least 1." })
    .max(25, { error: "limit can be at most 25." })
    .default(10)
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
        "repeat_customers, biggest_orders, unsold_products, lapsed_customers. Use it whenever the user asks about " +
        "revenue, products, customers or orders, picking the closest question and turning phrases like 'last month' " +
        "into from and to dates (the data's latest month is in monthly_revenue). Money is in dollars. If no question " +
        "fits, say so rather than stretching one. It cannot run other queries.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }, ctx) => {
      const { orgId } = callerOf(ctx);
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or leave one out.`);
      }

      const { title, sql, usesLimit } = QUESTIONS[question];
      // The company always comes from the token, never from the arguments.
      const params: unknown[] = [orgId, from ?? null, to ?? null];
      if (usesLimit) params.push(limit);

      let rows: Record<string, string | number | null>[];
      let columns: string[];
      try {
        const result = await withDb((db) => db.query<Record<string, string | number | null>>(sql, params));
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
