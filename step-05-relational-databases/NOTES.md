# Step 05 notes

**Live `/mcp` URL:** https://learn-mcp-step-05.fde-bootcamp.workers.dev/mcp

## From a flat spreadsheet to 3NF

Stockroom's customer kept a year of sales in one spreadsheet, loaded as is by
`db/migrations/0001_staging_flat_sales.sql` into `staging.flat_sales`: 312 rows,
one per order line, 130 orders from December 2025 to November 2026. Every row
repeats the customer's name, email and city and the product's name, category
and price.

Each normal form below is one migration. The in-between tables stay in the
`staging` schema so each step can be inspected; the server's tables are in
`public`.

| Form | Migration | Tables it makes | Rows |
|---|---|---|---|
| Flat | `0001_staging_flat_sales.sql` | `staging.flat_sales` | 312 |
| 1NF | `0002_first_normal_form.sql` | `staging.sales_1nf` | 317 |
| 2NF | `0003_second_normal_form.sql` | `staging.orders_2nf`, `staging.products_2nf`, `staging.order_lines_2nf` | 130, 16, 317 |
| 3NF | `0004_third_normal_form.sql` | `categories`, `customers`, `products`, `orders`, `order_items` | 4, 17, 16, 130, 317 |

Check: total revenue is $98,584.65 in both `staging.sales_1nf` and
`order_items`, so no sale was lost or doubled on the way.

### The anomalies in the flat table

| Anomaly | What happened |
|---|---|
| Update | Corner Cup Cafe's email sits in 16 rows. Changing one row left the cafe with two emails. Blue Door Bakery already has two cities (Portland, Seattle) and Green Leaf Grocers two spellings. |
| Insert | A new product can't be added until someone buys it: `order_no` is required. The only way in is a fake order, which then counts as a real order (130 became 131). |
| Delete | Cancelling Harbor View Hotel's only order erased the hotel's email and city. Cancelling the only Floor Scrubber sale erased the product and its price. |

All three come from one cause: one table holds facts about three different
things (customers, products and orders).

### 1NF: one value per cell

**Rule.** Every cell holds one value, there are no repeating groups, and a key
tells every row apart.

**What breaks it.** Four rows hold lists: `product_name`, `category`,
`unit_price` and `quantity` contain values like `Paper Coffee Cup 12oz (50);
Compostable Lid (50)` and `6.75; 3.10`. So price and quantity can't be numbers,
a product hidden in a list is missed by searches, and only the position in the
list ties a price to its product.

**Fix (0002).** Split each list into one row per product, item by item, and
give the columns real types (`numeric(10,2)`, `integer`). The migration first
refuses any row whose lists differ in length, because splitting it would pair a
price with the wrong product. 312 rows become 317. The key becomes
`(order_no, product_name)`: one product on one order.

### 2NF: every column depends on the whole key

**Rule.** In 1NF, and every non-key column depends on the whole key, not part
of it.

**What breaks it.** The key is `(order_no, product_name)`.

| Column | Depends on | Problem |
|---|---|---|
| `order_date`, `customer_name`, `customer_email`, `customer_city` | `order_no` only | copied onto every line of the order |
| `category` | `product_name` only | copied onto every sale of the product |
| `unit_price`, `quantity` | both | fine: they stay |

**Fix (0003).** One table per thing: `orders_2nf` (key `order_no`),
`products_2nf` (key `product_name`), and `order_lines_2nf` keeping only
`unit_price` and `quantity`. A product can now have only one category, so the
conflict had to be decided here: Nitrile Gloves were filed under Safety only in
February 2026, so they keep the category used most often, Cleaning.

### 3NF: nothing depends on a non-key column

**Rule.** In 2NF, and no non-key column depends on another non-key column.

**What breaks it.** In `orders_2nf`:
`order_no -> customer_email -> customer_name, customer_city`. The name and city
describe the customer, not the order, and reach the order only through the
email. That transitive dependency is why Blue Door Bakery is in Portland on old
orders and Seattle on new ones.

**Fix (0004).** `customers` gets its own table, and `orders` keeps only a
foreign key to it. Where old orders disagreed, we decided:

| Conflict | Decision |
|---|---|
| Blue Door Bakery: Portland or Seattle | the city on the latest order: Seattle |
| Green Leaf Grocers or Greenleaf Grocers | the spelling used most: Green Leaf Grocers |

Categories also get their own table. Strictly, `products_2nf` already meets 3NF
(a category name says nothing more about a product), but a category is
something the business names and renames: as its own row it is renamed once,
and a typo can't create a new category by accident.

### The copy we keep on purpose: `order_items.unit_price`

The catalog price belongs to the product (`products.list_price`), so strict 3NF
would look it up there. But the price a customer paid is a fact about that sale.
Prices rose on 2026-06-01: a Paper Coffee Cup sold at 6.75 before and 7.25
after, and its list price is now 7.25. If order lines read the list price, every
May invoice would change total when the catalog did. So each line keeps the
price it was sold at, and `list_price` is only today's price.

### The company in every key

Every table has `org_id`, the company from step 04's verified token. It is part
of every primary key, such as `(org_id, order_id)`, and every foreign key, such
as `(org_id, customer_id) references customers (org_id, customer_id)`. So a row
can only point at a row of the same company. Tried on the dev branch:

| Attempt | Result |
|---|---|
| Company B's order naming company A's customer | refused: `orders_org_id_customer_id_fkey` |
| Quantity of -3 | refused: `order_items_quantity_check` |
| Two customers with one email in the same company | refused: `customers_org_id_email_key` |
| The same email in another company | allowed: each company has its own customers |
| Order number `ORDER 5` | refused: `orders_order_no_check` |
| Blank `org_id` | refused: `categories_org_id_check` |

Postgres can't check that a company exists, because companies live in D1, a
separate database. The server only ever uses the company from the token.

### Demo company and seed

Migration 0004 loads the data into the company `org_demo`, which nobody signs
in as. To see it in your own account, copy it into your company:

```bash
npx wrangler d1 execute AUTH_DB --local --command "select id, name from organization"
npm run db:seed -- <your org id>
```

Use `--remote` for the deployed auth database, and set `DATABASE_URL` in the
shell first to seed a branch other than dev. Running it again copies nothing
new.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        integer category_id PK
        text name "unique per company"
    }
    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email "unique per company"
        text city
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK, FK
        integer order_id PK
        text order_no "unique per company"
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        integer order_id PK, FK
        integer product_id PK, FK
        integer quantity "greater than 0"
        numeric unit_price "price at sale, kept on purpose"
    }
```

## Reflection

- **What I learned:** I learned how to connect a database (Neon Postgres) to a Cloudflare Worker with the pg driver, and how to change it with numbered migrations that run once, in order.
- **What was hard and how I got past it:** I had no local Postgres for the tests, so each test run makes its own Neon branch through the Neon API and deletes it afterwards. The first deploy also failed because a new Worker can't take secrets before it exists, so I deployed with wrangler deploy --secrets-file.
- **What I will learn next on my own:** Production data tools on Neon: Hyperdrive and row-level security (step 6).
