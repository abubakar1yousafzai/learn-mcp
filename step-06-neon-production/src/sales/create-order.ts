import type { ClientBase } from "pg";

// Writes one order and its lines, all or nothing.
//
// Everything happens in one transaction: check the customer and products,
// take the next order number, insert the order, insert its lines. If any step
// fails, ROLLBACK undoes the steps before it, so there is never an order
// without its lines, or lines for an order that was refused.
//
// The price is copied, not referenced: each line's unit_price is the
// product's list_price at this moment (the design from step 5). A later price
// change moves list_price only; the order keeps what the customer was charged.

export type NewOrder = {
  customer_id: number;
  order_date: string;
  items: { product_id: number; quantity: number }[];
};

export type CreatedLine = { product_id: number; product: string; quantity: number; unit_price: number; line_total: number };
export type CreatedOrder = {
  order_id: number;
  order_no: string;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: CreatedLine[];
  total: number;
};

// A request that can't be saved as asked. The message is for the model, and
// the transaction is rolled back before it reaches the tool.
export class OrderRefused extends Error {}

export async function createOrder(db: ClientBase, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  await db.query("begin");
  try {
    const created = await insertOrder(db, orgId, order);
    await db.query("commit");
    return created;
  } catch (error) {
    // Best effort: if the connection itself died, there is nothing to undo,
    // and the original error is the one worth reporting.
    await db.query("rollback").catch(() => {});
    throw error;
  }
}

async function insertOrder(db: ClientBase, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  // One order number at a time per company. Two orders created at the same
  // moment would otherwise both read the same highest number and one would
  // fail on the unique (org_id, order_no). The lock is released at COMMIT or
  // ROLLBACK, and is per company, so companies never wait on each other.
  // (A transaction-level lock: Hyperdrive's pool supports these, not session
  // locks.)
  await db.query("select pg_advisory_xact_lock(hashtext('create_order:' || $1))", [orgId]);

  // The customer must be this company's. A missing id and another company's
  // id get the same answer, so the reply can't reveal what exists elsewhere.
  const customer = await db.query<{ name: string }>(
    "select name from customers where org_id = $1 and customer_id = $2",
    [orgId, order.customer_id],
  );
  const customerName = customer.rows[0]?.name;
  if (customerName === undefined) {
    throw new OrderRefused(
      `customer_id ${order.customer_id} was not found in your company. Look it up with get_sales_summary ` +
        "(group_by customer) or list_orders, then try again.",
    );
  }

  // Every product must be this company's, with the same rule.
  const ids = order.items.map((item) => item.product_id);
  const found = await db.query<{ product_id: number }>(
    "select product_id from products where org_id = $1 and product_id = any($2::int[])",
    [orgId, ids],
  );
  const known = new Set(found.rows.map((row) => row.product_id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new OrderRefused(
      `product_id ${missing.join(", ")} ${missing.length === 1 ? "was" : "were"} not found in your company. ` +
        "Look products up with get_sales_summary (group_by product), then try again. Nothing was saved.",
    );
  }

  // The next number after this company's highest SO- number (the sample data
  // starts at SO-10001).
  const next = await db.query<{ order_no: string }>(
    `select 'SO-' || (coalesce(max(substring(order_no from 4)::int), 10000) + 1) as order_no
     from orders where org_id = $1`,
    [orgId],
  );
  const orderNo = next.rows[0]!.order_no;

  const inserted = await db.query<{ order_id: number }>(
    `insert into orders (org_id, order_no, customer_id, order_date)
     values ($1, $2, $3, $4::date)
     returning order_id`,
    [orgId, orderNo, order.customer_id, order.order_date],
  );
  const orderId = inserted.rows[0]!.order_id;

  // The lines, with today's list_price copied into unit_price, in one
  // statement. The two arrays are the products and quantities, side by side.
  await db.query(
    `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
     select $1, $2, p.product_id, i.quantity, p.list_price
     from unnest($3::int[], $4::int[]) as i(product_id, quantity)
     join products p on p.org_id = $1 and p.product_id = i.product_id`,
    [orgId, orderId, ids, order.items.map((item) => item.quantity)],
  );

  // Read back what was saved, so the reply shows the stored prices, not ours.
  const lines = await db.query<CreatedLine>(
    `select oi.product_id, p.name as product, oi.quantity,
            oi.unit_price::float8 as unit_price,
            round(oi.quantity * oi.unit_price, 2)::float8 as line_total
     from order_items oi
     join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
     where oi.org_id = $1 and oi.order_id = $2
     order by p.name`,
    [orgId, orderId],
  );
  if (lines.rows.length !== order.items.length) {
    // Can't happen after the checks above; if it ever does, refuse the whole
    // order rather than save part of it.
    throw new Error(`create_order saved ${lines.rows.length} of ${order.items.length} lines`);
  }

  const total = lines.rows.reduce((sum, line) => sum + Math.round(line.line_total * 100), 0) / 100;
  return {
    order_id: orderId,
    order_no: orderNo,
    order_date: order.order_date,
    customer_id: order.customer_id,
    customer: customerName,
    lines: lines.rows,
    total,
  };
}
