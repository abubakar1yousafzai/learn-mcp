import { z } from "zod";

// Step 20: what get_my_plan returns, and what the plan widget reads
// (widgets/src/plan/). One schema for the tool's output, its type and the
// widget's check.

export const planCodeSchema = z.enum(["free", "team", "business"]);

export const myPlanSchema = z.object({
  plan: planCodeSchema.describe("The plan whose limits apply now. Free unless a paid subscription is active."),
  plan_name: z.string().max(40),
  price_per_month: z.string().max(20).describe("The plan's price, e.g. $29.00, or $0.00 for Free."),
  period: z.string().regex(/^\d{4}-\d{2}$/).describe("The month being counted, YYYY-MM in UTC."),
  credits_used: z.number().int().min(0),
  credits_limit: z.number().int().min(0),
  credits_left: z.number().int().min(0),
  resets_at: z.string().describe("When the credits reset: 00:00 UTC on the 1st of next month (ISO 8601)."),
  can_upgrade: z
    .boolean()
    .describe("True when the caller is an owner or admin and a bigger plan can be bought from the chat (with upgrade_plan)."),
  upgrade_to: planCodeSchema.nullable().describe("The plan upgrade_plan would move to, or null."),
});
export type MyPlan = z.infer<typeof myPlanSchema>;
