-- 0003: second normal form (2NF).
--
-- The rule: the table is in 1NF, and every column that is not part of the
-- key depends on the WHOLE key, not on just part of it. (It only matters
-- when the key has more than one column, as ours does.)
--
-- What breaks it in staging.sales_1nf, whose key is (order_no, product_name):
-- - order_date, customer_name, customer_email and customer_city depend on
--   order_no alone. Knowing the order is enough; the product adds nothing.
--   So they are copied onto every line of the order.
-- - category depends on product_name alone. It is copied onto every sale
--   of that product, which is how Nitrile Gloves ended up filed under both
--   Cleaning and Safety.
-- - unit_price and quantity depend on both: how many of THIS product on
--   THIS order, at what price. They are the only columns that stay.
--
-- The fix: one table per thing the facts describe. Facts about an order go
-- in orders_2nf (key order_no), facts about a product go in products_2nf
-- (key product_name), and the line keeps only what needs both.

create table staging.orders_2nf (
  order_no       text primary key,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null
);

-- distinct folds an order's repeated lines into one row. If two lines of
-- the same order disagreed about the date or customer, the primary key
-- would refuse the second row and the migration would stop, which is what
-- we want: a person must decide which is right.
insert into staging.orders_2nf (order_no, order_date, customer_name, customer_email, customer_city)
select distinct order_no, order_date, customer_name, customer_email, customer_city
from staging.sales_1nf;

create table staging.products_2nf (
  product_name text primary key,
  category     text not null
);

-- A product gets ONE category now, so the Cleaning/Safety conflict must be
-- settled here. We keep the category used most often (mode): the gloves
-- were filed under Safety only for February 2026, so they stay Cleaning.
insert into staging.products_2nf (product_name, category)
select product_name, mode() within group (order by category)
from staging.sales_1nf
group by product_name;

create table staging.order_lines_2nf (
  order_no     text          not null references staging.orders_2nf (order_no),
  product_name text          not null references staging.products_2nf (product_name),
  unit_price   numeric(10,2) not null,
  quantity     integer       not null,
  primary key (order_no, product_name)
);

insert into staging.order_lines_2nf (order_no, product_name, unit_price, quantity)
select order_no, product_name, unit_price, quantity
from staging.sales_1nf;
