import { z } from "zod";

// The SQL and the cursor behind list_orders.
//
// Pagination is by keyset, not OFFSET: orders come newest first, sorted by
// (order_date, order_id), and the next page starts strictly after the last
// order of this one. OFFSET would make Postgres walk past every earlier row on
// every page, and a new order arriving between two calls would shift the
// pages, repeating or skipping an order. A keyset never does either.
//
// Parameters:
//   $1  the caller's company (org_id), from the verified token
//   $2  first day to include, or null      $3  last day to include, or null
//   $4  customer_id, or null               $5  product_id, or null
//   $6  cursor date, or null               $7  cursor order_id, or null
//   $8  rows to fetch: the page size plus one, to learn if there is more
export const LIST_ORDERS_SQL = `
  select o.order_id,
         o.order_no,
         to_char(o.order_date, 'YYYY-MM-DD') as order_date,
         o.customer_id,
         c.name as customer,
         count(oi.product_id)::int as items,
         coalesce(sum(oi.quantity), 0)::int as units,
         round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 as total
  from orders o
  join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
  left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1
    and ($2::date is null or o.order_date >= $2::date)
    and ($3::date is null or o.order_date <= $3::date)
    and ($4::int is null or o.customer_id = $4::int)
    and ($5::int is null or exists (
          select 1 from order_items f
          where f.org_id = o.org_id and f.order_id = o.order_id and f.product_id = $5::int))
    and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::int))
  group by o.org_id, o.order_id, c.name
  order by o.order_date desc, o.order_id desc
  limit $8`;

export type OrderRow = {
  order_id: number;
  order_no: string;
  order_date: string;
  customer_id: number;
  customer: string;
  items: number;
  units: number;
  total: number;
};

export type OrderFilters = {
  from: string | null;
  to: string | null;
  customer_id: number | null;
  product_id: number | null;
};

// What a cursor carries: where the last page stopped, and the filters it was
// made for. A cursor is only valid with the same filters: with others, "after
// order 812" means nothing, and silently mixing two lists would mislead.
const cursorSchema = z.object({
  after: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    id: z.number().int().min(1),
  }),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer_id: z.number().int().nullable(),
    product_id: z.number().int().nullable(),
  }),
});
type Cursor = z.infer<typeof cursorSchema>;

// Opaque to the model: base64url of a small JSON object. It is not a secret
// and not signed. Editing it can only move where the caller's own list
// starts, because the company never comes from the cursor.
export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(text: string): Cursor | null {
  try {
    const json = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function sameFilters(a: OrderFilters, b: OrderFilters): boolean {
  return a.from === b.from && a.to === b.to && a.customer_id === b.customer_id && a.product_id === b.product_id;
}
