import { z } from "zod";

// What list_orders returns as structured content. One schema, used in two
// places:
// - the Worker (src/tools/list-orders.ts) advertises it as the tool's output
//   schema, and the SDK checks every result against it;
// - the OrdersTable widget (widgets/src/orders-table) checks the result it
//   receives against it before drawing anything.
// So this file imports nothing but Zod: no Worker or browser code, because
// both bundles include it.

export const orderSchema = z.object({
  order_id: z.number(),
  order_no: z.string().describe("The invoice number people use, like SO-10001."),
  order_date: z.string(),
  customer_id: z.number(),
  customer: z.string(),
  items: z.number().describe("Order lines (different products)."),
  units: z.number(),
  total: z.number().describe("Dollars."),
});

export const listOrdersOutputSchema = z.object({
  orders: z.array(orderSchema),
  next_cursor: z.string().nullable().describe("Pass this as cursor for the next page; null when this is the last page."),
});

export type Order = z.infer<typeof orderSchema>;
export type ListOrdersOutput = z.infer<typeof listOrdersOutputSchema>;
