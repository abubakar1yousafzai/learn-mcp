import { z } from "zod";

// What get_sales_summary, open_order_form and create_order return as
// structured content. Like orders.ts, each schema is used twice: the Worker
// advertises it as the tool's output schema, and a widget checks the result
// it receives against it before drawing anything (SalesChart, OrderForm). So
// this file imports nothing but Zod.

// ---- get_sales_summary -> SalesChart ----------------------------------------

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export const salesSummaryOutputSchema = z.object({
  group_by: z.enum(GROUP_BY),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(
    z.object({
      group: z.string().describe("The month (YYYY-MM), product name or customer name."),
      id: z.number().nullable().describe("product_id or customer_id, for list_orders and create_order; null for months."),
      orders: z.number(),
      units: z.number(),
      revenue: z.number().describe("Dollars."),
    }),
  ),
  // What the rows leave out, so a top-N answer never passes for the whole.
  // Orders aren't given: one order can include several products, so order
  // counts don't add up across groups the way units and revenue do.
  others: z
    .object({ groups: z.number(), units: z.number(), revenue: z.number() })
    .nullable()
    .describe("Groups beyond the limit, added together; null when every group is shown."),
  totals: z
    .object({ orders: z.number(), units: z.number(), revenue: z.number().describe("Dollars.") })
    .describe("The whole period, every group included."),
});

export type SalesSummary = z.infer<typeof salesSummaryOutputSchema>;

// ---- open_order_form -> OrderForm -------------------------------------------

export const ORDER_FORM_CHOICES = 100; // at most this many customers, and products

export const orderFormOutputSchema = z.object({
  customers: z.array(z.object({ id: z.number(), name: z.string(), city: z.string() })),
  products: z.array(
    z.object({ id: z.number(), name: z.string(), category: z.string(), list_price: z.number().describe("Dollars.") }),
  ),
  more_customers: z.boolean().describe(`True when the company has more than ${ORDER_FORM_CHOICES} customers; only the first are listed.`),
  more_products: z.boolean().describe(`True when the company has more than ${ORDER_FORM_CHOICES} products; only the first are listed.`),
  prefill: z
    .object({
      customer_id: z.number().nullable(),
      items: z.array(z.object({ product_id: z.number(), quantity: z.number() })),
    })
    .describe("The customer and products the form starts with: the ones asked for that exist in this company."),
});

export type OrderForm = z.infer<typeof orderFormOutputSchema>;

// ---- create_order (called by the model, or by OrderForm) ---------------------

export const createdOrderSchema = z.object({
  order_id: z.number(),
  order_no: z.string().describe("The new invoice number, like SO-10131."),
  order_date: z.string(),
  customer_id: z.number(),
  customer: z.string(),
  lines: z.array(
    z.object({
      product_id: z.number(),
      product: z.string(),
      quantity: z.number(),
      unit_price: z.number().describe("Dollars: the list price when the order was created."),
      line_total: z.number(),
    }),
  ),
  total: z.number().describe("Dollars."),
});

export type CreatedOrderResult = z.infer<typeof createdOrderSchema>;
