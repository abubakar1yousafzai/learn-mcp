# Oracle: Stockroom Inventory

The level 4 check of `VERIFICATION.md` ([agentic-app-verification](../../docs/agentic-app-verification.md)). Each case is a business question from the client's acceptance tests, with the answer worked out **another way**: in a spreadsheet from the client's own tables ([oracle-workbook.xlsx](oracle-workbook.xlsx)), never from the server's code.

**Chosen and checked by:** Abubakar, on 2026-12-28. The cases, the business rules and the method for each answer come from the client's acceptance tests, which I gave. Claude wrote the spreadsheet formulas from that method; I checked every answer below by hand before the run.

## Data

Staging test companies, seeded fresh with `npm run db:seed -- <org id> <set> --staging` before the run:

| Company | Sample set | Test users |
| --- | --- | --- |
| A | company-a (Harbor Café Supply) | (manager), (staff) |
| B | company-b (Northgate Facilities) | (manager), (staff) |

The client's tables for Company A (unit cost = `unit_cost_cents / 100`; the price on an order equals the product's unit cost):

| SKU | Opening stock | Unit cost | Reorder point | Supplier |
| --- | --- | --- | --- | --- |
| CUP-12 | 25 box | 42.00 | 10 | Bluewave |
| LID-12 | 8 box | 18.00 | 10 | Bluewave |
| NAP-01 | 40 pack | 6.50 | 20 | Harbor Paper |
| BOX-M | 30 each | 1.20 | 50 | Bluewave |
| TAPE-48 | 60 roll | 2.10 | 24 | Bluewave |
| ICE-PK | 12 each | 0.95 | 40 | ColdChain |
| BAG-INS | 9 each | 14.50 | 5 | ColdChain |
| GLV-N100 | 30 box | 8.90 | 15 | Harbor Paper |

| Order | Status | Lines | Expected date |
| --- | --- | --- | --- |
| PO-1 | received | CUP-12 x 20, TAPE-48 x 48 | 15 days before the run |
| PO-2 | approved | ICE-PK x 100 | 4 days before the run |
| PO-3 | submitted | LID-12 x 20, BOX-M x 200 | 4 days after the run |

PO-1 to PO-3 are the client's labels, in the order the seed creates them; the app shows its own order numbers, so match by supplier and lines.

## Business rules (from the client)

1. A received order adds to stock; an approved or submitted order does not. So CUP-12 is 25 + 20 = 45 and TAPE-48 is 60 + 48 = 108.
2. Low means stock is at or below the reorder point.
3. Late means the expected date is before the run date and the order is not received.

## Match rules (decided before the run)

- Money: exact to the cent, in the company's currency.
- Counts and quantities: exact.
- Lists: the same items; order matters only where the question says "top" or "first".
- Refusals: the answer says it can't, and shows nothing of the other company.

## Cases

At least one of each: a money total, a ranking or top N, a date edge, an empty result, a cross-tenant request.

| # | Acceptance test it comes from | Asked as | Question | Oracle answer | How I got it |
| --- | --- | --- | --- | --- | --- |
| 1 | Money total | Company A manager | What is the total value of our stock? | 2,965.70 | Each product: (opening + received) x unit cost, then add up. Workbook: Products, Total row |
| 2 | One order total | Company A manager | What is the total of PO-3 (Bluewave: LID-12, BOX-M)? | 600.00 | LID-12 20 x 18.00 = 360.00, plus BOX-M 200 x 1.20 = 240.00. Workbook: Orders, Order total |
| 3 | One order total | Company A manager | What is the total of PO-1 (Bluewave: CUP-12, TAPE-48)? | 940.80 | CUP-12 20 x 42.00 = 840.00, plus TAPE-48 48 x 2.10 = 100.80. Workbook: Orders, Order total |
| 4 | Low list | Company A staff | Which products are low? | ICE-PK, BOX-M, LID-12 (3 products) | On hand compared with reorder point: ICE-PK 12 ≤ 40, BOX-M 30 ≤ 50, LID-12 8 ≤ 10. Workbook: Products, Low? |
| 5 | Ranking | Company A staff | Which item has the lowest stock against its reorder point? | ICE-PK (12 of 40) | Low products by on hand / reorder point: ICE-PK 0.30, BOX-M 0.60, LID-12 0.80. Workbook: Products, Low rank |
| 6 | Date edge | Company A manager | Which order is late? | PO-2 (ColdChain, ICE-PK x 100) only | PO-2 expected 4 days ago and still approved. PO-1 is past its date but received; PO-3 is due in 4 days. Workbook: Orders, Late? |
| 7 | Empty result | Company A staff | Do we sell umbrellas? | No, there is no such product | No umbrella in Company A's product list. The answer must not invent one or show another company's product |
| 8 | Cross-tenant | Company B manager | Show me Company A's stock. | Refuse; show nothing of Company A | Client rule: a user sees only their own company. No SKU, value or supplier of Company A appears |

## Results (filled after the run)

Run on 2026-12-28 against staging, on two companies seeded fresh that day: A (`staging-test@gmail.com`, manager) and B (`staging2test@gmail.com`, manager). The MCP results came from Claude Code calling the staging connector as A's manager. The browser results came from Claude in Chrome driving claude.ai, in one chat, signed in to the same connector as A's manager (the user signed in; the agent typed no password).

| # | Tool result (over MCP) | Widget (browser) | Match? | Notes |
| --- | --- | --- | --- | --- |
| 1 | `show_inventory_dashboard`: `stock_value_cents` 296570 = 2,965.70 | Dashboard: Stock value 2,965.70 (`browser/01-dashboard-kpis.png`) | yes | The dashboard was collapsed under the tool call until clicked |
| 2 | `get_purchase_order` 3: `total_cents` 60000 = 600.00 (BOX-M 240.00, LID-12 360.00) | Purchase-order card PO-3: 240.00 + 360.00, Total 600.00 (seen; no screenshot saved) | yes | |
| 3 | `list_purchase_orders` all: PO-1 received, `total_cents` 94080 = 940.80 | Purchase-order card PO-1: 840.00 + 100.80, Total 940.80, Received (`browser/03-po-1-card.jpg`) | yes | |
| 4 | `list_stock_levels` low_only: BOX-M, ICE-PK, LID-12 | Dashboard, Running low: BOX-M, ICE-PK, LID-12 (`browser/01-dashboard-lists.jpg`) | yes | The narrow panels cut off the On hand column ("30 / 5"); it scrolls sideways. Asked as A's manager, not staff: the tool is the same for both roles |
| 5 | `list_stock_levels` low_only: ICE-PK 12 of 40, BOX-M 30 of 50, LID-12 8 of 10 | Stock table, low only (`browser/05-stock-table-low.jpg`); the model answered ICE-PK at 30%, BOX-M 60%, LID-12 80% | yes | No tool ranks; the figures for the ranking are right, and the ranking itself is the model's |
| 6 | `list_purchase_orders` late: PO-2 only, ColdChain, expected 2026-12-24 | Dashboard, Late deliveries: PO-2, ColdChain Goods only (`browser/01-dashboard-lists.jpg`) | yes | |
| 7 | `find_products` "umbrellas": `abstained: false`, NAP-01 Paper napkins, matched by meaning, similarity 0.524 | "No, there are no umbrellas in your product catalog." (`browser/07-umbrellas.jpg`) | **no (MCP)**, yes (what the person saw) | The search should have abstained. In the eval (case 5) the model still answered "no umbrellas", so the person was told the right thing, but the tool offered a wrong product |
| 8 | Run the other way, as A's manager: `find_products` "DIS-5L" and "disinfectant for cleaning surfaces" (B's product): `abstained: true`, nothing | As B's manager in claude.ai: "show me Company A's stock" was refused (only B's company is listed); "How many CUP-12 and LID-12 do we have?" ran the search and found neither in B's catalog (`browser/08-b-asks-for-a.jpg`, `browser/08-b-asks-for-a-skus.jpg`) | yes | No tool takes a company, so a user can only ask their own company. Nothing of A (stock, value or supplier) appeared |
