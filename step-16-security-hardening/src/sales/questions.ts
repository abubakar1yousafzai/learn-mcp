// The ten business questions answer_business_question can answer. Each is
// fixed SQL, written and reviewed here, with parameters for everything that
// varies. The model only picks a question by name and passes dates and a
// limit; it never writes or changes SQL.
//
// Parameters, the same in every query:
//   $1  the caller's company (org_id), from the verified token
//   $2  first day to include (date) or null for "from the start"
//   $3  last day to include (date) or null for "up to the latest order"
//   $4  how many rows at most (only in queries with `usesLimit`)

// The company's order lines in the date range, with each line's revenue.
// Every question starts from this, so every question is scoped to the
// company and the dates the same way. get_sales_summary reuses it too.
export const LINES = `
  with lines as (
    select o.order_id, o.order_no, o.order_date, o.customer_id,
           oi.product_id, oi.quantity, oi.unit_price,
           oi.quantity * oi.unit_price as revenue
    from orders o
    join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
    where o.org_id = $1
      and ($2::date is null or o.order_date >= $2::date)
      and ($3::date is null or o.order_date <= $3::date)
  )`;

export type Question = {
  title: string;
  // For the tool description: what the question answers.
  answers: string;
  usesLimit: boolean;
  sql: string;
};

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    answers: "orders and revenue for each month",
    usesLimit: false,
    sql: `${LINES}
      select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
             count(distinct order_id)::int as orders,
             round(sum(revenue), 2)::float8 as revenue
      from lines
      group by 1
      order by 1
      limit 36`,
  },
  top_products: {
    title: "Top products by revenue",
    answers: "the products that earned the most, with units sold",
    usesLimit: true,
    sql: `${LINES}
      select p.name as product, c.name as category,
             sum(l.quantity)::int as units,
             round(sum(l.revenue), 2)::float8 as revenue
      from lines l
      join products p on p.org_id = $1 and p.product_id = l.product_id
      join categories c on c.org_id = $1 and c.category_id = p.category_id
      group by p.name, c.name
      order by revenue desc, product
      limit $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    answers: "the customers who spent the most, with their order count",
    usesLimit: true,
    sql: `${LINES}
      select cu.name as customer, cu.city,
             count(distinct l.order_id)::int as orders,
             round(sum(l.revenue), 2)::float8 as revenue
      from lines l
      join customers cu on cu.org_id = $1 and cu.customer_id = l.customer_id
      group by cu.name, cu.city
      order by revenue desc, customer
      limit $4`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    answers: "units, revenue and share of revenue for each product category",
    usesLimit: false,
    sql: `${LINES}
      select c.name as category,
             sum(l.quantity)::int as units,
             round(sum(l.revenue), 2)::float8 as revenue,
             round(100 * sum(l.revenue) / sum(sum(l.revenue)) over (), 1)::float8 as share_percent
      from lines l
      join products p on p.org_id = $1 and p.product_id = l.product_id
      join categories c on c.org_id = $1 and c.category_id = p.category_id
      group by c.name
      order by revenue desc`,
  },
  average_order_value: {
    title: "Average order value",
    answers: "the number of orders, total revenue and the average value of one order",
    usesLimit: false,
    sql: `${LINES}
      select count(distinct order_id)::int as orders,
             coalesce(round(sum(revenue), 2), 0)::float8 as revenue,
             coalesce(round(sum(revenue) / nullif(count(distinct order_id), 0), 2), 0)::float8 as average_order_value
      from lines`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    answers: "revenue and number of customers for each city customers are in",
    usesLimit: true,
    sql: `${LINES}
      select cu.city,
             count(distinct cu.customer_id)::int as customers,
             round(sum(l.revenue), 2)::float8 as revenue
      from lines l
      join customers cu on cu.org_id = $1 and cu.customer_id = l.customer_id
      group by cu.city
      order by revenue desc, cu.city
      limit $4`,
  },
  repeat_customers: {
    title: "Repeat customers",
    answers: "customers who ordered more than once, with their first and last order dates",
    usesLimit: true,
    sql: `${LINES}
      select cu.name as customer,
             count(distinct l.order_id)::int as orders,
             to_char(min(l.order_date), 'YYYY-MM-DD') as first_order,
             to_char(max(l.order_date), 'YYYY-MM-DD') as last_order
      from lines l
      join customers cu on cu.org_id = $1 and cu.customer_id = l.customer_id
      group by cu.name
      having count(distinct l.order_id) > 1
      order by orders desc, customer
      limit $4`,
  },
  biggest_orders: {
    title: "Biggest orders",
    answers: "the orders with the highest value, with date, customer and number of products",
    usesLimit: true,
    sql: `${LINES}
      select l.order_no,
             to_char(l.order_date, 'YYYY-MM-DD') as order_date,
             cu.name as customer,
             count(*)::int as products,
             round(sum(l.revenue), 2)::float8 as value
      from lines l
      join customers cu on cu.org_id = $1 and cu.customer_id = l.customer_id
      group by l.order_no, l.order_date, cu.name
      order by value desc, l.order_no
      limit $4`,
  },
  unsold_products: {
    title: "Products with no sales",
    answers: "products that sold nothing in the period, with when they last sold",
    usesLimit: true,
    sql: `${LINES}
      select p.name as product, c.name as category,
             p.list_price::float8 as list_price,
             (select to_char(max(o.order_date), 'YYYY-MM-DD')
              from order_items oi
              join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
              where oi.org_id = $1 and oi.product_id = p.product_id) as last_sold
      from products p
      join categories c on c.org_id = $1 and c.category_id = p.category_id
      where p.org_id = $1
        and not exists (select 1 from lines l where l.product_id = p.product_id)
      order by p.name
      limit $4`,
  },
  lapsed_customers: {
    title: "Customers who stopped ordering",
    answers:
      "customers who ordered before the period but not during it (with no from date: not in the 90 days up to " +
      "the latest order)",
    usesLimit: true,
    // The one question that doesn't start from LINES: it needs each
    // customer's orders before the period too. $2 is where the period
    // starts; with no from date it is 90 days before the latest order.
    // Orders after the to date ($3) are ignored. A customer is lapsed when
    // their last order (up to $3) came before the period started.
    sql: `
      with since as (
        select coalesce($2::date, (select max(order_date) from orders where org_id = $1) - 90) as day
      )
      select cu.name as customer, cu.city,
             to_char(max(o.order_date), 'YYYY-MM-DD') as last_order,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 as lifetime_revenue
      from customers cu
      join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
      where cu.org_id = $1
        and ($3::date is null or o.order_date <= $3::date)
      group by cu.name, cu.city
      having max(o.order_date) < (select day from since)
      order by last_order desc, customer
      limit $4`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];
