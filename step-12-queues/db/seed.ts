import type { ClientBase } from "pg";

// Copies the demo company's sales (loaded by migration 0004) into another
// company. Used by `npm run db:seed` (scripts/seed-my-company.ts) and by the
// tests, which give a test company the same data. Runs in Node and in the
// Workers runtime, as the owner role.
//
// Row-level security (migration 0006) is forced on these tables, so this sets
// the company for the transaction, the same way the Worker does, instead of
// relying on the owner's BYPASSRLS. A copy can't be one INSERT ... SELECT any
// more: reading needs the company set to org_demo, and writing needs it set
// to the target, and one statement sees only one setting. So it reads every
// table as org_demo, then switches the setting (still in the same
// transaction) and writes every table as the target.

export const DEMO_ORG = "org_demo";

// Each table, parents before children so every foreign key finds its row,
// with the columns to copy (all but org_id) and their types, for
// json_to_recordset.
//
// The ids are copied as they are. That is safe because the company is part
// of every key: (your org, customer 3) and (org_demo, customer 3) are
// different rows, and your order 7 still points at your customer 3. New rows
// get ids from a shared sequence that is already past every demo id, so they
// never collide with the copies. `on conflict do nothing` makes a second run
// copy nothing.
const TABLES: { table: string; columns: string }[] = [
  { table: "categories", columns: "category_id int, name text" },
  { table: "customers", columns: "customer_id int, name text, email text, city text" },
  { table: "products", columns: "product_id int, category_id int, name text, list_price numeric, description text" },
  { table: "orders", columns: "order_id int, order_no text, customer_id int, order_date date" },
  { table: "order_items", columns: "order_id int, product_id int, quantity int, unit_price numeric" },
];

// "category_id int, name text" -> "category_id, name"
const names = (columns: string) => columns.split(",").map((column) => column.trim().split(" ")[0]).join(", ");

// Copies every table in one transaction: all of it or none of it. Returns
// how many rows each table gained.
export async function seedCompany(db: ClientBase, orgId: string): Promise<Record<string, number>> {
  // Better Auth ids are short strings of letters, digits, _ and -.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
    throw new Error(`"${orgId}" is not a company id to seed (use your company's id, not ${DEMO_ORG}).`);
  }
  const copied: Record<string, number> = {};
  await db.query("begin");
  try {
    // Read, as the demo company. The table names and columns are constants
    // above, never input; the company is a parameter.
    await db.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG]);
    const demo: Record<string, unknown> = {};
    for (const { table, columns } of TABLES) {
      const { rows } = await db.query<{ rows: unknown }>(
        `select coalesce(json_agg(t), '[]'::json) as rows
         from (select ${names(columns)} from ${table} where org_id = $1) t`,
        [DEMO_ORG],
      );
      demo[table] = rows[0]?.rows ?? [];
    }

    // Write, as the target company.
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    for (const { table, columns } of TABLES) {
      const result = await db.query(
        `insert into ${table} (org_id, ${names(columns)})
         select $1, ${names(columns)} from json_to_recordset($2::json) as x(${columns})
         on conflict do nothing`,
        [orgId, JSON.stringify(demo[table])],
      );
      copied[table] = result.rowCount ?? 0;
    }
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
  return copied;
}
