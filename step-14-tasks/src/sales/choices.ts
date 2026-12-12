import type { ClientBase } from "pg";
import { ORDER_FORM_CHOICES, type OrderForm } from "../schemas/sales";

// The SQL behind open_order_form: the customers and products the order form
// offers, and the starting values the model asked for.
//
// It must run inside forTenant (src/db/tenant.ts): every query also says
// `where org_id = $1`, and row-level security is the second guard.

const CUSTOMERS_SQL = `
  select customer_id as id, name, city
  from customers
  where org_id = $1
  order by name, customer_id
  limit $2`;

const PRODUCTS_SQL = `
  select p.product_id as id, p.name, c.name as category, p.list_price::float8 as list_price
  from products p
  join categories c on c.org_id = p.org_id and c.category_id = p.category_id
  where p.org_id = $1
  order by p.name, p.product_id
  limit $2`;

// The same columns for chosen ids only, so an asked-for customer or product
// beyond the first page still reaches the form. Ids of another company match
// nothing here, so they are dropped like ids that don't exist.
const CUSTOMERS_BY_ID_SQL = `
  select customer_id as id, name, city from customers
  where org_id = $1 and customer_id = any($2::int[])`;

const PRODUCTS_BY_ID_SQL = `
  select p.product_id as id, p.name, c.name as category, p.list_price::float8 as list_price
  from products p
  join categories c on c.org_id = p.org_id and c.category_id = p.category_id
  where p.org_id = $1 and p.product_id = any($2::int[])`;

type Customer = OrderForm["customers"][number];
type Product = OrderForm["products"][number];

export type Prefill = { customer_id?: number; items?: { product_id: number; quantity: number }[] };

// Adds the asked-for rows that the first page left out, keeping the order.
function withChosen<T extends { id: number; name: string }>(page: T[], chosen: T[]): T[] {
  const missing = chosen.filter((row) => !page.some((listed) => listed.id === row.id));
  return [...page, ...missing].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

export async function loadOrderForm(db: ClientBase, orgId: string, prefill: Prefill): Promise<OrderForm> {
  // One row more than we show, to learn whether there are more.
  const customers = (await db.query<Customer>(CUSTOMERS_SQL, [orgId, ORDER_FORM_CHOICES + 1])).rows;
  const products = (await db.query<Product>(PRODUCTS_SQL, [orgId, ORDER_FORM_CHOICES + 1])).rows;

  const askedCustomer = prefill.customer_id === undefined ? [] : [prefill.customer_id];
  const askedProducts = (prefill.items ?? []).map((item) => item.product_id);
  const chosenCustomers = askedCustomer.length
    ? (await db.query<Customer>(CUSTOMERS_BY_ID_SQL, [orgId, askedCustomer])).rows
    : [];
  const chosenProducts = askedProducts.length
    ? (await db.query<Product>(PRODUCTS_BY_ID_SQL, [orgId, askedProducts])).rows
    : [];

  const customerFound = chosenCustomers.length > 0;
  const productFound = new Set(chosenProducts.map((product) => product.id));

  return {
    customers: withChosen(customers.slice(0, ORDER_FORM_CHOICES), chosenCustomers),
    products: withChosen(products.slice(0, ORDER_FORM_CHOICES), chosenProducts),
    more_customers: customers.length > ORDER_FORM_CHOICES,
    more_products: products.length > ORDER_FORM_CHOICES,
    prefill: {
      customer_id: customerFound ? prefill.customer_id! : null,
      items: (prefill.items ?? []).filter((item) => productFound.has(item.product_id)),
    },
  };
}
