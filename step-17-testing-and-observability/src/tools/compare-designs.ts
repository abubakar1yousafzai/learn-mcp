import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import type { ClientBase } from "pg";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { storageError } from "./errors";

// Runs the same question against the old flat spreadsheet
// (staging.flat_sales) and against the normalized tables, and reports where
// the answers differ and which anomaly causes it.
//
// staging.flat_sales has no org_id: it is Stockroom's sample spreadsheet,
// the import the normalized design was built from, and the same for every
// company. It holds no company's private data. The normalized side is always
// read for the caller's company only, so the comparison lines up for a
// company that holds the sample data (the demo copy from npm run db:seed).

type Value = string | number | string[] | null;
type Row = Record<string, Value>;
type Comparison = { flatSpreadsheet: Row[]; normalized: Row[]; differences: Row[]; anomalies: string[] };

// Each comparison: fixed SQL, with the caller's company as $1 on the
// normalized side. Nothing from the model reaches the SQL.
const COMPARISONS = {
  customer_count: {
    asks: "how many customers are there",
    run: async (db: ClientBase, orgId: string): Promise<Comparison> => {
      const flat = (
        await db.query<Row>(`
          select count(distinct customer_name)::int as customer_names,
                 count(distinct customer_email)::int as customer_emails
          from staging.flat_sales`)
      ).rows;
      const normalized = (await db.query<Row>("select count(*)::int as customers from customers where org_id = $1", [orgId])).rows;
      // Customers (same email) typed with more than one name.
      const spellings = (
        await db.query<{ email: string; names: string[] }>(`
          select customer_email as email, array_agg(distinct customer_name order by customer_name)::text[] as names
          from staging.flat_sales
          group by customer_email
          having count(distinct customer_name) > 1`)
      ).rows;
      const stored = await namesByEmail(db, orgId, spellings.map((s) => s.email));
      const differences = spellings.map((s) => ({ email: s.email, flatNames: s.names, normalizedName: stored.get(s.email)?.name ?? null }));

      const names = Number(flat[0]?.customer_names ?? 0);
      const emails = Number(flat[0]?.customer_emails ?? 0);
      const anomalies =
        names === emails
          ? []
          : [
              `Counting names in the spreadsheet gives ${names} customers, but there are only ${emails} emails: ` +
                `${spellings.map((s) => s.names.join(" / ")).join("; ")} is one customer typed two ways, so it counts ` +
                "twice. That is an update anomaly: the name is copied onto every row, and the copies drifted apart. " +
                "The normalized design stores each customer once, in customers.",
            ];
      return { flatSpreadsheet: flat, normalized, differences, anomalies };
    },
  },
  customer_cities: {
    asks: "which city is each customer in",
    run: async (db: ClientBase, orgId: string): Promise<Comparison> => {
      const flat = (
        await db.query<{ email: string; name: string; cities: string[]; rows: number }>(`
          select customer_email as email, min(customer_name) as name,
                 array_agg(distinct customer_city order by customer_city)::text[] as cities,
                 count(*)::int as rows
          from staging.flat_sales
          group by customer_email
          having count(distinct customer_city) > 1`)
      ).rows;
      const stored = await namesByEmail(db, orgId, flat.map((f) => f.email));
      const normalized = flat.flatMap((f) => {
        const customer = stored.get(f.email);
        return customer ? [{ email: f.email, name: customer.name, city: customer.city }] : [];
      });
      const differences = flat.map((f) => ({ email: f.email, flatCities: f.cities, normalizedCity: stored.get(f.email)?.city ?? null }));
      const anomalies = flat.map(
        (f) =>
          `${f.name} is in ${f.cities.join(" on some rows and ")} on others (${f.rows} rows in all). The city is ` +
          "copied onto every order, so when the customer moved only the new rows changed: an update anomaly. The " +
          "normalized design keeps one city per customer, so a move is one update.",
      );
      return { flatSpreadsheet: flat, normalized, differences, anomalies };
    },
  },
  revenue_by_category: {
    asks: "how much revenue each category earned",
    run: async (db: ClientBase, orgId: string): Promise<Comparison> => {
      // Only rows with a single number can be summed; list cells are skipped.
      const flat = (
        await db.query<{ category: string; revenue: number }>(`
          select category, round(sum(unit_price::numeric * quantity::int), 2)::float8 as revenue
          from staging.flat_sales
          where position(';' in unit_price) = 0
          group by category
          order by revenue desc`)
      ).rows;
      const skipped = (
        await db.query<{ rows: number }>("select count(*)::int as rows from staging.flat_sales where position(';' in unit_price) > 0")
      ).rows[0]?.rows ?? 0;
      const normalized = (
        await db.query<{ category: string; revenue: number }>(
          `select c.name as category, round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
           from order_items oi
           join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
           join categories c on c.org_id = p.org_id and c.category_id = p.category_id
           where oi.org_id = $1
           group by c.name
           order by revenue desc`,
          [orgId],
        )
      ).rows;
      const differences = compareByKey(flat, normalized, "category", "revenue");
      const onlyInFlat = flat.filter((f) => !normalized.some((n) => n.category === f.category)).map((f) => f.category);

      const anomalies: string[] = [];
      if (skipped > 0) {
        anomalies.push(
          `${skipped} spreadsheet rows list several products in one cell ("6.75; 3.10"), so their price and ` +
            "quantity aren't numbers and can't be summed: the spreadsheet's totals leave them out. That breaks 1NF " +
            "(one value per cell); the normalized design has one row per product.",
        );
      }
      if (onlyInFlat.length > 0) {
        anomalies.push(
          `The spreadsheet has a category the normalized data doesn't: ${onlyInFlat.join(", ")}. A product's ` +
            "category is copied onto every sale, and some sales were filed differently, so one product's revenue is " +
            "split across two categories. The normalized design gives each product one category.",
        );
      }
      return { flatSpreadsheet: flat, normalized, differences, anomalies };
    },
  },
  units_by_product: {
    asks: "how many units of each product were sold",
    run: async (db: ClientBase, orgId: string): Promise<Comparison> => {
      const flat = (
        await db.query<{ product: string; units: number }>(`
          select product_name as product, sum(quantity::int)::int as units
          from staging.flat_sales
          where position(';' in quantity) = 0
          group by product_name
          order by product_name`)
      ).rows;
      const normalized = (
        await db.query<{ product: string; units: number }>(
          `select p.name as product, sum(oi.quantity)::int as units
           from order_items oi
           join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
           where oi.org_id = $1
           group by p.name
           order by p.name`,
          [orgId],
        )
      ).rows;
      const differences = compareByKey(flat, normalized, "product", "units");
      const anomalies =
        differences.length === 0
          ? []
          : [
              `${differences.length} products show fewer units in the spreadsheet than in the normalized tables. ` +
                "Their missing units are hidden in cells that list several products, which a search on " +
                "product_name doesn't match and a sum can't add. That breaks 1NF; the normalized design has one row " +
                "per product per order.",
            ];
      return { flatSpreadsheet: flat, normalized, differences, anomalies };
    },
  },
} as const;
type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

// The caller's customers with these emails.
async function namesByEmail(db: ClientBase, orgId: string, emails: string[]): Promise<Map<string, { name: string; city: string }>> {
  const { rows } = await db.query<{ email: string; name: string; city: string }>(
    "select email, name, city from customers where org_id = $1 and email = any($2::text[])",
    [orgId, emails],
  );
  return new Map(rows.map((r) => [r.email, { name: r.name, city: r.city }]));
}

// Rows of the two sides whose value differs, keyed by `key`.
function compareByKey<K extends string, V extends string>(
  flat: Record<K | V, string | number>[],
  normalized: Record<K | V, string | number>[],
  key: K,
  value: V,
): Row[] {
  const keys = [...new Set([...flat, ...normalized].map((r) => String(r[key])))].sort();
  return keys.flatMap((k) => {
    const f = flat.find((r) => String(r[key]) === k)?.[value] ?? null;
    const n = normalized.find((r) => String(r[key]) === k)?.[value] ?? null;
    return f === n ? [] : [{ [key]: k, flatSpreadsheet: f, normalized: n }];
  });
}

const inputSchema = z.object({
  question: z
    .enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}.` })
    .describe(COMPARISON_NAMES.map((name) => `${name}: ${COMPARISONS[name].asks}`).join(". ")),
});

const valueSchema = z.union([z.string(), z.number(), z.array(z.string()), z.null()]);
const rowSchema = z.record(z.string(), valueSchema);
const outputSchema = z.object({
  question: z.enum(COMPARISON_NAMES),
  flatSpreadsheet: z.array(rowSchema).describe("The answer from staging.flat_sales, the old spreadsheet."),
  normalized: z.array(rowSchema).describe("The answer from the normalized tables, for the user's company."),
  differences: z.array(rowSchema).describe("Where the two answers disagree."),
  anomalies: z.array(z.string()).describe("Which design flaw causes each difference, in plain words."),
});

export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Ask one question of both the old flat sales spreadsheet and the normalized tables, and show where the " +
        "answers differ and which anomaly causes it (a customer with two cities or two spellings, products hidden " +
        "in a cell that lists several, a product filed under two categories). Questions: customer_count, " +
        "customer_cities, revenue_by_category, units_by_product. Use it when the user asks why the spreadsheet was " +
        "unreliable, why normalization matters, or why a customer had two cities. For ordinary sales questions use " +
        "get_sales_summary (a chart), list_orders (a table) or answer_business_question instead.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }, ctx) => {
      const { orgId } = tenantOf(ctx);

      let result: Comparison;
      try {
        result = await forTenant(ctx, (db) => COMPARISONS[question].run(db, orgId));
      } catch (error) {
        return storageError("compare_designs", error);
      }

      const anomalies = [...result.anomalies];
      if (result.normalized.length === 0 || result.normalized.every((r) => Object.values(r).every((v) => v === 0))) {
        anomalies.push(
          "The user's company has no rows in the normalized tables yet, so only the spreadsheet side has numbers. " +
            "An admin can load the sample data to compare like with like.",
        );
      }

      const text =
        `${question}: ${result.differences.length} difference(s) between the spreadsheet and the normalized tables.` +
        (anomalies.length > 0 ? `\n${anomalies.map((a) => `- ${a}`).join("\n")}` : "\nBoth designs give the same answer here.");
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, ...result, anomalies },
      };
    },
  );
}
