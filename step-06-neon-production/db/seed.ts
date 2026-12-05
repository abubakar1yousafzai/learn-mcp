import type { ClientBase } from "pg";

// Copies the demo company's sales (loaded by migration 0004) into another
// company. Used by `npm run db:seed` (scripts/seed-my-company.ts) and by the
// tests, which give a test company the same data. Runs in Node and in the
// Workers runtime.

export const DEMO_ORG = "org_demo";

// Each statement copies one table from $1 (the demo company) to $2, parents
// before children, so every foreign key finds its row.
//
// The ids are copied as they are. That is safe because the company is part
// of every key: (your org, customer 3) and (org_demo, customer 3) are
// different rows, and your order 7 still points at your customer 3. New rows
// get ids from a shared sequence that is already past every demo id, so they
// never collide with the copies. `on conflict do nothing` makes a second run
// copy nothing.
const COPIES: { table: string; sql: string }[] = [
  {
    table: "categories",
    sql: `insert into categories (org_id, category_id, name)
          select $2, category_id, name from categories where org_id = $1
          on conflict do nothing`,
  },
  {
    table: "customers",
    sql: `insert into customers (org_id, customer_id, name, email, city)
          select $2, customer_id, name, email, city from customers where org_id = $1
          on conflict do nothing`,
  },
  {
    table: "products",
    sql: `insert into products (org_id, product_id, category_id, name, list_price)
          select $2, product_id, category_id, name, list_price from products where org_id = $1
          on conflict do nothing`,
  },
  {
    table: "orders",
    sql: `insert into orders (org_id, order_id, order_no, customer_id, order_date)
          select $2, order_id, order_no, customer_id, order_date from orders where org_id = $1
          on conflict do nothing`,
  },
  {
    table: "order_items",
    sql: `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
          select $2, order_id, product_id, quantity, unit_price from order_items where org_id = $1
          on conflict do nothing`,
  },
];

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
    for (const { table, sql } of COPIES) {
      copied[table] = (await db.query(sql, [DEMO_ORG, orgId])).rowCount ?? 0;
    }
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
  return copied;
}
