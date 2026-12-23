// The panels and periods as the tester types them. Written out here because
// Node runs the recorder without a build, and src/ needs one;
// test/dashboard-eval.test.ts fails if they differ from src/schemas/dashboard.ts.
export const PANELS: readonly string[] = [
  "kpis",
  "chart month",
  "chart product",
  "chart customer",
  "chart category",
  "chart city",
  "table orders",
  "table biggest_orders",
  "table lapsed_customers",
  "table repeat_customers",
  "table unsold_products",
  "forecast",
  "draft",
  "imports",
  "reports",
];

export const PERIOD_NAMES: readonly string[] = [
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_fiscal_year",
  "last_fiscal_year",
  "last_12_months",
  "all_time",
  "custom",
];
