# Verification: step 18, 2026-12-22, commit ce32c78

The release checked is commit `ce32c78`: CI deployed it to staging (version `7ca62229`) and, after my approval, to production. No file under `src/` has changed since that commit; the later changes are release documents and `verification/` only. Levels follow [Agentic Application Verification](../docs/agentic-app-verification.md).

## Levels

| Level | What was checked | Result |
| --- | --- | --- |
| 1. Source code | `npm run typecheck`, `bash scripts/check-architecture.sh` | Pass (2026-12-22) |
| 2. Automated tests | CI run for `ce32c78`: 744 tests (cross-tenant suite included) and the retrieval set 3/3; locally `unit-logic` 31/31, `eval-set` 9/9, `import-consumer` 8/8 | Pass |
| 2b. Manual cross-client pass | `TEST-PLAN.md` on production, 2026-12-21: claude.ai 28/28 (Company A), ChatGPT 28/28 (Company B), tenant isolation section passed; Claude Desktop not run | Pass, with notes in `TEST-PLAN.md` |
| 3. Running app in a browser | Claude in Chrome (my choice: it drives the real claude.ai with my own sign-in, at no extra cost), on staging, as Company A's test admin, signed in by me | Pass: see below |
| 4. Business oracle | `npm run verify:oracle` on staging: 6 cases from `verification/oracle.md`, answers worked out with my own SQL | Pass: 6 of 6 match (`verification/oracle-results.md`) |

## Level 3: what the browser saw (staging, 2026-12-22)

| Prompt | Widget | What it showed | Oracle | Console errors | Screenshot |
| --- | --- | --- | --- | --- | --- |
| Show me all our orders from November 2026 | orders table | 12 orders, $6,413.10, 2026-11-01 to 2026-11-30 | total-nov 6413.10: match | none | `verification/browser/1-orders-table-nov-2026.jpg` |
| Show our top products by revenue for 2026 as a chart | sales chart | Bubble Wrap Roll 50m first, $58,665.00 (120 orders, $91,896.60 in all) | top-product: match | none | `verification/browser/2-sales-chart-top-products-2026.jpg` |
| Create one order for Northside Hardware, 1 Packing Tape 48mm | none (text) | Order SO-10131, $3.20, 2026-12-22 | used for the cross-tenant case | none | `verification/browser/3-company-a-order-SO-10131.jpg` |

## Level 4: the oracle comparison

| Case | Kind | Result |
| --- | --- | --- |
| total-nov | money total | match |
| total-year | money total and count | match |
| top-product | top-N | match |
| month-end | date edge (that day has no orders) | match |
| empty-range | empty result | match |
| cross-tenant | Company B's orders must not include Company A's SO-10131 | match |

Match rule: money exact to the cent, counts and names exact.

## What failed and what I changed

- **The Neon shared and enterprise projects reached their monthly compute quota** (Postgres code 53000) on 2026-12-22, and every database refused connections. I made a new shared project and a new enterprise project, ran all 18 migrations on dev, staging and production, set the `stockroom_app` passwords, pointed the same four Hyperdrive configs at the new databases (caching still off, no new config), and seeded and embedded the five companies again (three on production, two test companies on staging). No server code changed. Production was checked in claude.ai afterwards.
- `verification/compare.ts` failed twice before its first real run, both my script's faults, not the server's: the server refused calls without the `Mcp-Name` header, and the oracle file's Windows line endings did not match the script's pattern. Both fixed.
- My Neon SQL Editor hit its own limit, so Claude ran my final SQL unchanged and read-only.
- Practice rollback on staging: back to `c7ec5ab8` in 6 seconds and forward again (`RELEASE.md`).

## What this does not prove

- The oracle answers come from my SQL on the same seed data the server reads. They check the server's logic, not whether the seed data is right.
- Only Company A's view was checked in the browser; Company B was checked through the oracle script and by hand on production.
- Six oracle cases cover one of each kind; other questions (customers, cities, averages) were not compared.
- Claude Desktop was not tested.
- The data was seeded again into new databases, so orders made during the 2026-12-21 test plan no longer exist.
