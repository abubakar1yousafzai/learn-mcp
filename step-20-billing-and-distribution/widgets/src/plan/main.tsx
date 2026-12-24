// Plan: the screen for get_my_plan (step 20). The company's plan, a bar of
// this month's credits used, and when they reset.
//
// It shows the plan and nothing else. No checkout, no payment form and no
// "who has paid" logic live here (book lesson 20.15): an upgrade is asked for
// in the chat (upgrade_plan), Stripe's own page takes the payment, and the
// plan changes only when Stripe's webhook says so.

import { type MyPlan, myPlanSchema } from "../../../src/schemas/plan";
import { Panel, Pill } from "../shared/components";
import { formatCount } from "../shared/format";
import { useToolApp } from "../shared/use-tool-app";
import { mountWidget, useToolData, waitingMessage } from "../shared/widget";

const resetLabel = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }) + ", 00:00 UTC";

function Plan() {
  const tool = useToolApp("stockroom-plan");
  const { data, problem } = useToolData(tool, myPlanSchema, {
    failed: "The plan could not be read.",
    unknownShape: "The plan arrived in a shape this card doesn't know. The chat's text answer has it.",
  });
  const waiting = waitingMessage(tool, problem, data !== null, {
    loading: "Reading your plan…",
    cancelled: "The request was cancelled, so there is no plan to show.",
  });
  if (waiting || !data) return waiting;
  return <PlanCard plan={data} />;
}

function PlanCard({ plan }: { plan: MyPlan }) {
  const share = plan.credits_limit === 0 ? 1 : Math.min(1, plan.credits_used / plan.credits_limit);
  const status =
    plan.credits_left === 0 ? <Pill tone="bad">Limit reached</Pill> : share >= 0.9 ? <Pill tone="bad">Almost used</Pill> : <Pill tone="good">Active</Pill>;
  const upgrade = plan.can_upgrade
    ? "To get more credits, ask in the chat to upgrade. You pay on Stripe's own page, never here."
    : plan.upgrade_to
      ? "Only a company owner or admin can upgrade the plan."
      : "";
  return (
    <Panel title={`${plan.plan_name} plan`} subtitle={`${plan.price_per_month} a month`} aside={status} note={upgrade || undefined}>
      <p style={{ margin: "8px 0 4px", fontSize: "1.6em", fontWeight: 600 }}>{formatCount(plan.credits_left)} credits left</p>
      {/* The bar: one series, the theme's validated data colour on a muted
          track, with the numbers in text beside it so nothing is colour alone. */}
      <div
        role="meter"
        aria-label="Credits used this month"
        aria-valuemin={0}
        aria-valuemax={plan.credits_limit}
        aria-valuenow={plan.credits_used}
        style={{ height: 8, borderRadius: 4, background: "var(--w-bg-muted)", overflow: "hidden" }}
      >
        <div style={{ width: `${share * 100}%`, height: "100%", borderRadius: 4, background: "var(--w-series)" }} />
      </div>
      <p className="w-muted" style={{ margin: "4px 0 0" }}>
        {formatCount(plan.credits_used)} of {formatCount(plan.credits_limit)} used in {plan.period}. Resets {resetLabel(plan.resets_at)}.
      </p>
    </Panel>
  );
}

mountWidget(Plan);
