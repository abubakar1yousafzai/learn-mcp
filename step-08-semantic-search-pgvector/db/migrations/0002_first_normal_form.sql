-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, there are no repeating groups, and
-- every row can be told apart by a key.
--
-- What breaks it in staging.flat_sales: four rows put several products in
-- one cell. In those rows product_name, category, unit_price and quantity
-- each hold a list ("6.75; 3.10"), so:
-- - unit_price and quantity can't be numbers, so we can't add them up;
-- - "how many Compostable Lids did we sell?" misses the lids hidden in a list;
-- - nothing but the position in the list ties a price to its product.
--
-- The fix: one row per product per order. Each list is split, item by item,
-- into its own row, and the columns get real types (numeric, integer). The
-- spreadsheet's line_no stops being the key: a row is now one product on one
-- order, so the key is (order_no, product_name).

-- Refuse to split a row whose lists don't line up (three products but two
-- prices): splitting it would pair a price with the wrong product.
do $$
begin
  if exists (
    select 1 from staging.flat_sales
    where cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(category, ';'))
       or cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(unit_price, ';'))
       or cardinality(string_to_array(product_name, ';')) <> cardinality(string_to_array(quantity, ';'))
  ) then
    raise exception 'staging.flat_sales has a row whose product, category, price and quantity lists differ in length';
  end if;
end $$;

create table staging.sales_1nf (
  order_no       text          not null,
  order_date     date          not null,
  customer_name  text          not null,
  customer_email text          not null,
  customer_city  text          not null,
  product_name   text          not null,
  category       text          not null,
  unit_price     numeric(10,2) not null,
  quantity       integer       not null,
  -- One product appears once per order, so these two together name a row.
  primary key (order_no, product_name)
);

-- unnest with several arrays walks them side by side: the first product
-- with the first category, price and quantity, and so on. A row with one
-- product gives one item, so ordinary rows pass through unchanged.
insert into staging.sales_1nf
  (order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
select
  f.order_no,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(item.product_name),
  trim(item.category),
  trim(item.unit_price)::numeric(10,2),
  trim(item.quantity)::integer
from staging.flat_sales as f
cross join lateral unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) as item(product_name, category, unit_price, quantity);
