import type { McpServer } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { SCOPES } from "../auth/scopes";
import { z } from "zod";
import { tenantOf } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { storageError } from "./errors";

// The sales tables, in the order a reader should meet them, with one line
// each on what a row means. Only these tables are described: never the
// runner's schema_migrations, never the staging schema.
const TABLES = {
  categories: "One row per product category the company uses.",
  customers: "One row per customer. The email is unique within the company.",
  products: "One row per product, in one category. list_price is today's catalog price.",
  orders: "One row per order, placed by one customer on one date. order_no is the invoice number.",
  order_items: "One row per product on an order: how many, at the price it was sold at (kept on purpose, so old orders keep their totals when list prices change).",
} as const;
type TableName = keyof typeof TABLES;
const TABLE_NAMES = Object.keys(TABLES) as [TableName, ...TableName[]];

const inputSchema = z.object({
  table: z
    .enum(TABLE_NAMES, { error: `table must be one of: ${TABLE_NAMES.join(", ")}. Leave it out for all tables.` })
    .optional()
    .describe("Describe just this table. Leave it out to describe all five."),
});

const columnSchema = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres type, e.g. integer, text, numeric, date."),
  nullable: z.boolean().describe("False when the column is NOT NULL."),
});
const foreignKeySchema = z.object({
  columns: z.array(z.string()),
  referencesTable: z.string(),
  referencesColumns: z.array(z.string()),
});
const tableSchema = z.object({
  name: z.string(),
  description: z.string(),
  rowsInYourCompany: z.number().int().describe("How many rows the signed-in user's company has in this table."),
  columns: z.array(columnSchema),
  primaryKey: z.array(z.string()).describe("The columns that together identify one row."),
  uniqueKeys: z.array(z.array(z.string())).describe("Other column sets that must be unique."),
  foreignKeys: z.array(foreignKeySchema).describe("Columns that must match a row in another table."),
  checks: z.array(z.string()).describe("CHECK constraints, as Postgres prints them."),
});
const outputSchema = z.object({
  tables: z.array(tableSchema),
});
type Table = z.infer<typeof tableSchema>;

// Fixed SQL. The only inputs are the list of table names (from the constant
// above, never from the model) and the caller's company.
const COLUMNS_SQL = `
  select table_name, column_name, data_type, is_nullable = 'YES' as nullable
  from information_schema.columns
  where table_schema = 'public' and table_name = any($1::text[])
  order by table_name, ordinal_position`;

// Keys and checks from Postgres's catalog. conkey and confkey are column
// numbers; the subqueries turn them into names, in key order.
const CONSTRAINTS_SQL = `
  select
    rel.relname as table_name,
    con.contype as kind,
    array(select att.attname::text
          from unnest(con.conkey) with ordinality as k(attnum, pos)
          join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum
          order by k.pos) as columns,
    ref.relname::text as references_table,
    array(select att.attname::text
          from unnest(con.confkey) with ordinality as k(attnum, pos)
          join pg_attribute att on att.attrelid = con.confrelid and att.attnum = k.attnum
          order by k.pos) as references_columns,
    pg_get_constraintdef(con.oid) as definition
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  left join pg_class ref on ref.oid = con.confrelid
  where ns.nspname = 'public' and rel.relname = any($1::text[]) and con.contype in ('p', 'u', 'f', 'c')
  order by rel.relname, con.conname`;

// One count per table, each filtered to the caller's company.
const COUNTS_SQL = `
  select 'categories' as table_name, count(*)::int as n from categories where org_id = $1
  union all select 'customers', count(*)::int from customers where org_id = $1
  union all select 'products', count(*)::int from products where org_id = $1
  union all select 'orders', count(*)::int from orders where org_id = $1
  union all select 'order_items', count(*)::int from order_items where org_id = $1`;

type ColumnRow = { table_name: string; column_name: string; data_type: string; nullable: boolean };
type ConstraintRow = {
  table_name: string;
  kind: "p" | "u" | "f" | "c";
  columns: string[];
  references_table: string | null;
  references_columns: string[];
  definition: string;
};

export function registerDescribeSchema(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the company's sales database: its five tables (categories, customers, products, orders, " +
        "order_items), each table's columns and types, primary keys, unique keys, foreign keys and CHECK rules, and " +
        "how many rows the user's company has in each. Use it when the user asks how the data is organised, what a " +
        "table or column means, how tables relate, or why the design keeps each fact in one place. It describes the " +
        "structure only; for sales themselves use get_sales_summary (a chart), list_orders (a table) or " +
        "answer_business_question.",
      inputSchema,
      outputSchema,
      // The token must carry stockroom:read (src/auth/scopes.ts), else 403.
      scopeChallenge: requireScopes(SCOPES.read),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ table }, ctx) => {
      const { orgId } = tenantOf(ctx);
      const names: TableName[] = table ? [table] : [...TABLE_NAMES];

      let tables: Table[];
      try {
        tables = await forTenant(ctx, async (db) => {
          const columns = (await db.query<ColumnRow>(COLUMNS_SQL, [names])).rows;
          const constraints = (await db.query<ConstraintRow>(CONSTRAINTS_SQL, [names])).rows;
          const counts = new Map((await db.query<{ table_name: string; n: number }>(COUNTS_SQL, [orgId])).rows.map((r) => [r.table_name, r.n]));

          return names.map((name) => {
            const own = constraints.filter((c) => c.table_name === name);
            return {
              name,
              description: TABLES[name],
              rowsInYourCompany: counts.get(name) ?? 0,
              columns: columns
                .filter((c) => c.table_name === name)
                .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable })),
              primaryKey: own.find((c) => c.kind === "p")?.columns ?? [],
              uniqueKeys: own.filter((c) => c.kind === "u").map((c) => c.columns),
              foreignKeys: own
                .filter((c) => c.kind === "f")
                .map((c) => ({ columns: c.columns, referencesTable: c.references_table ?? "", referencesColumns: c.references_columns })),
              checks: own.filter((c) => c.kind === "c").map((c) => c.definition),
            };
          });
        });
      } catch (error) {
        return storageError("describe_schema", error);
      }

      const lines = tables.map((t) => {
        const fks = t.foreignKeys.map((fk) => `(${fk.columns.join(", ")}) -> ${fk.referencesTable}`).join("; ");
        return `- ${t.name} (${t.rowsInYourCompany} rows): key (${t.primaryKey.join(", ")})${fks ? `; references ${fks}` : ""}. ${t.description}`;
      });
      return {
        content: [
          {
            type: "text",
            text:
              `${lines.join("\n")}\n` +
              "Every key starts with org_id, the company, so a row can only point at rows of the same company.",
          },
        ],
        structuredContent: { tables },
      };
    },
  );
}
