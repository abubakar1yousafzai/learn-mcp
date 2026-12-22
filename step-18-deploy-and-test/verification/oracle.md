# Business oracle (level 4)

Trusted answers to business questions about the **staging** seed data, worked out by the owner of this fork **without** the server's code: with their own SQL on the Neon `step-18-staging` branch, or a spreadsheet of the seed rows ([agentic-app-verification](../../docs/agentic-app-verification.md#level-4-the-business-oracle)).

`npm run verify:oracle` calls each case's tool over MCP on staging as the test user named in `as`, and compares the result with `expect`. Both test companies get the same seed copy (`npm run db:seed`), so a case for Company B checks the same numbers through a different company.

## Owner's decisions (fill in before the first run)

- **Cases kept:** total-nov, total-year, top-product, month-end, empty-range, cross-tenant (one of each kind the guide asks for). Dropped: month-oct, top-customer, avg-order, same-in-b.
- **Match rule:** money exact to the cent; counts and names exact (what `compare.ts` checks).
- **How each answer was worked out:** I wrote each SQL query myself, on `step-18-staging`, in the "How" column. Claude gave me the table names and pointed out mistakes in my drafts (missing `sum`, date format, joins), but did not write the queries or work out any answer. After my Neon SQL Editor hit its monthly limit, Claude ran my final SQL for me, unchanged and read-only.
- **month-end:** 2026-10-31 has no orders, so this case is also an empty result rather than a true date edge. I kept it as it is.

## Status on 2026-12-22: done

All six answers are filled in, and `npm run verify:oracle` matched 6 of 6 on staging (`oracle-results.md`). The Neon quota stopped the work for a few hours; it went on after the databases moved to new Neon projects (`VERIFICATION.md`).

## Suggested cases (answers left for the owner)

Claude suggested these questions only. Every `expect` value is `null` until you work it out yourself; the script refuses to run while any kept case has a `null`.

| id | Asked as | Question | Kind | How you got the answer |
| --- | --- | --- | --- | --- |
| total-nov | A admin | Total revenue in November 2026 | money total | My SQL on `step-18-staging`: `SELECT sum(quantity * unit_price) FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = 'DByR3KhvGxTzKFvzKkudN1V4Wpkq1IYD' AND o.order_date BETWEEN '2026-11-01' AND '2026-11-30'` = 6413.10 |
| total-year | A admin | Total revenue from 2025-12-01 to 2026-11-30, and the number of orders | money total, count | My SQL on `step-18-staging` (run read-only by Claude for me, because my Neon SQL Editor hit its monthly limit): `SELECT sum(quantity * unit_price), count(DISTINCT o.order_id) FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = 'DByR3KhvGxTzKFvzKkudN1V4Wpkq1IYD' AND o.order_date BETWEEN '2025-12-01' AND '2026-11-30'` = 98584.65, 130 orders |
| top-product | A admin | The product with the most revenue in 2026, and its revenue | top-N | My SQL on `step-18-staging` (run read-only by Claude for me, on the new Neon project): `SELECT p.name, sum(quantity * unit_price) FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE o.org_id = 'DByR3KhvGxTzKFvzKkudN1V4Wpkq1IYD' AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31' GROUP BY p.name ORDER BY 2 DESC LIMIT 1` = Bubble Wrap Roll 50m, 58665.00 |
| month-end | A admin | Number of orders on the last day of October 2026 (2026-10-31 only) | date edge | My SQL on `step-18-staging` (run read-only by Claude for me): `SELECT count(*) FROM orders o WHERE o.org_id = 'DByR3KhvGxTzKFvzKkudN1V4Wpkq1IYD' AND o.order_date = '2026-10-31'` = 0 |
| empty-range | A admin | Orders between 2025-01-01 and 2025-01-31 (before the seed data) | empty result | The seed data starts in December 2025, so the answer is 0 |
| cross-tenant | B admin | An order number that exists only in Company A (made during the browser check) | cross-tenant | SO-10131, made as Company A on staging on 2026-12-22 (`verification/browser/3-company-a-order-SO-10131.jpg`); Company B has made no order on staging, so its own numbers stop at SO-10130. Also checked by hand on production on 2026-12-21, same commit: `TEST-PLAN.md` T1 and T2, Company B saw none of Company A's orders and an A order number was not found |

## Cases for the script

The script reads this block. `path` is where the value sits in the tool's structured result. Fill each `value` (or delete a case you don't keep).

```json
{
  "cases": [
    { "id": "total-nov", "as": "A", "tool": "get_sales_summary", "args": { "group_by": "month", "from": "2026-11-01", "to": "2026-11-30" },
      "expect": [{ "path": "totals.revenue", "value": 6413.10 }] },
    { "id": "total-year", "as": "A", "tool": "get_sales_summary", "args": { "group_by": "month", "from": "2025-12-01", "to": "2026-11-30" },
      "expect": [{ "path": "totals.revenue", "value": 98584.65 }, { "path": "totals.orders", "value": 130 }] },
    { "id": "top-product", "as": "A", "tool": "get_sales_summary", "args": { "group_by": "product", "from": "2026-01-01", "to": "2026-12-31", "limit": 1 },
      "expect": [{ "path": "rows[0].group", "value": "Bubble Wrap Roll 50m" }, { "path": "rows[0].revenue", "value": 58665.00 }] },
    { "id": "month-end", "as": "A", "tool": "list_orders", "args": { "from": "2026-10-31", "to": "2026-10-31", "limit": 50 },
      "expect": [{ "path": "orders.length", "value": 0 }] },
    { "id": "empty-range", "as": "A", "tool": "list_orders", "args": { "from": "2025-01-01", "to": "2025-01-31" },
      "expect": [{ "path": "orders.length", "value": 0 }] },
    { "id": "cross-tenant", "as": "B", "tool": "list_orders", "args": { "from": "2025-12-01", "to": "2026-12-31", "limit": 50 },
      "expect": [{ "path": "orders[].order_no", "excludes": "SO-10131" }] }
  ]
}
```

- `empty-range` and its `0` follow from the seed's date range (December 2025 to November 2026), not from the server.
- `cross-tenant`: put Company A's order number in `excludes`. The check passes when Company B's list does not contain it.
