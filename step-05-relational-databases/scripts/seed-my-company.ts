// npm run db:seed -- <your company's org id>
//
// Copies the demo company's sales (loaded by migration 0004) into your own
// company, so your signed-in account has data to ask about. It writes to the
// database in DATABASE_URL: your dev branch from .dev.vars, unless you set
// DATABASE_URL in the shell first (as for db:migrate).
//
// Your company's org id is in the auth database (D1), in the organization
// table. Sign in once, then:
//   npx wrangler d1 execute AUTH_DB --local  --command "select id, name from organization"   (npm run dev)
//   npx wrangler d1 execute AUTH_DB --remote --command "select id, name from organization"   (deployed)
//
// Safe to run again: rows the company already has are left alone.
import { Client } from "pg";

const DEMO_ORG = "org_demo";

const orgId = process.argv[2] ?? "";
// Better Auth ids are short strings of letters, digits, _ and -.
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- <org id>   (your company's id from the organization table, not org_demo)");
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Put your dev branch's connection string in .dev.vars.");
  process.exit(1);
}

const target = new URL(connectionString);
console.log(`Seeding company ${orgId} on ${target.hostname}${target.pathname}`);

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Connection error: ${error.message}`));

// Each statement copies one table from the demo company to $2, in key order
// (parents before children, so every foreign key finds its row).
//
// The ids are copied as they are. That is safe because the company is part
// of every key: (your org, customer 3) and (org_demo, customer 3) are
// different rows, and your order 7 still points at your customer 3. New rows
// get ids from a shared sequence that is already past every demo id, so they
// never collide with the copies.
const copies: { table: string; sql: string }[] = [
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

try {
  await client.connect();
  // All tables or none: a failure halfway leaves the company as it was.
  await client.query("begin");
  for (const { table, sql } of copies) {
    const result = await client.query(sql, [DEMO_ORG, orgId]);
    console.log(`  ${table.padEnd(12)} ${result.rowCount} row(s) copied`);
  }
  await client.query("commit");
  console.log("Done.");
} catch (error) {
  await client.query("rollback").catch(() => {});
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
