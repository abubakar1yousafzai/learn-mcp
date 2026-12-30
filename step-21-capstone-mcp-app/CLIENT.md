# Stockroom Inventory: client validation

> **Status (2026-12-29): no client session has taken place yet.** The interview, the live demo and the client's acceptance tests have not been done, so sections 1, 4, 5 and 6 are empty on purpose: nothing in them is made up. The proposal (section 2) and the price (section 3) are drafts built from the product as it is. The questions and tables stay ready for the first real session.

> **How to use this file.** Everything marked `FILL` comes from the client: their words, their numbers, their feedback. Never fill it from guesses or from the sample data. The proposal and price are drafts built from the product as it is; change them after the interview if the client's answers say so.

| | |
| --- | --- |
| Client | FILL: business name, or "classmate playing (name of business type)" |
| Real business or role-play | FILL |
| Person interviewed | FILL: first name and role (owner, store manager, ...) |
| Interview date | FILL |
| Demo date | FILL |
| Interviewer | FILL |

## 1. Discovery notes (30-minute interview)

Ask the questions in order, write their answers in their words, and don't demo or pitch before the last section. Quote them where you can.

### Questions to ask

**The business (5 minutes)**
1. What do you sell, and to whom?
2. How many products (SKUs) do you keep in stock? How many suppliers?
3. How many people touch stock: receive deliveries, take things out, order?
4. One storeroom, or several places?

**How they track stock today (10 minutes)**
5. Walk me through the last time something came in from a supplier. What did you write down, and where?
6. How do you know what is running low? Who notices, and when?
7. How do you place an order? Who decides the quantity? Who approves the spend?
8. How do you find out an order is late?
9. When did you last count everything? Did the count match what you expected?
10. What tools do you use: paper, Excel, WhatsApp, an accounting app?

**The pain (10 minutes)**
11. Tell me about the last time you ran out of something. What did it cost you?
12. Tell me about the last time you over-ordered or something expired.
13. What takes the most time each week?
14. What would you want to ask your stock, if you could just ask?
15. Do your staff use ChatGPT or Claude already? On phone or computer?

**Money and next steps (5 minutes)**
16. What do you pay today for the tools you use?
17. If this saved you one stock-out a month, what would that be worth?
18. Who else has to agree before you'd pay for something like this?

### Answers

| # | Their answer (their words) |
| --- | --- |
| 1 | FILL |
| 2 | FILL |
| 3 | FILL |
| 4 | FILL |
| 5 | FILL |
| 6 | FILL |
| 7 | FILL |
| 8 | FILL |
| 9 | FILL |
| 10 | FILL |
| 11 | FILL |
| 12 | FILL |
| 13 | FILL |
| 14 | FILL |
| 15 | FILL |
| 16 | FILL |
| 17 | FILL |
| 18 | FILL |

### What I learned

- **Their biggest problem:** FILL
- **What they do today, in one line:** FILL
- **What fits Stockroom Inventory as built:** FILL
- **What doesn't fit (a gap):** FILL (for example several locations, email to suppliers, barcode scanning)

## 2. Proposal (one page)

**Draft. Update the scope after the interview.**

**For:** FILL (client) **From:** FILL (you), FDE for Stockroom **Date:** FILL

**The problem.** FILL: one or two sentences in the client's terms, from "What I learned".

**What we will deliver.** Stockroom Inventory for your company, used by asking Claude or ChatGPT in plain words:

- **Stock on hand at any time.** "What's running low?" shows a stock table. Every change is recorded with who did it and why, so stock is never overwritten by mistake.
- **Recording what comes in and goes out.** Staff record issues, write-offs and counts by asking.
- **Purchase orders with approval.** Staff build an order from a reorder form prefilled with what is low; a manager approves it before it is sent. Late deliveries are marked overdue and shown on the dashboard.
- **A dashboard for the manager.** Stock value, low items, late and waiting orders.
- **Answers from your return rules,** citing the line they came from.
- **Your data stays yours.** Each company sees only its own data, enforced by the database. Staff and managers have different rights.
- **Setup and training.** We load your suppliers, products and opening stock, invite your staff, and run a 30-minute training.

**Out of scope (not in this proposal).**

- Email or WhatsApp to suppliers: you forward the order yourself.
- More than one storeroom or location.
- Barcode scanning, point of sale, or syncing with your accounting software.
- Importing a large spreadsheet (over about 200 products): entered by chat during setup.
- Online card payments for the subscription: invoiced monthly during the pilot.
- FILL: anything else the client asked for that we won't build now.

**How we'll know it works.** The five acceptance tests in section 5, written by you and run by you on your own data.

**Timeline.** Week 1: setup and data. Weeks 2 to 5: pilot with your staff. End of week 5: acceptance tests and a decision.

**Price.** See section 3.

## 3. Price

**Suggested: USD 49 per company per month, up to 10 users. First month free for the pilot.** For the international market (small distributors and retailers abroad), priced in USD. One-time setup: FILL (for example free in the pilot, then USD 99, about two hours of work).

**FILL after the interview:** does the price fit what they pay today (answer 16) and what a stock-out costs them (answer 17)? Change it here and in `NOTES.md` if not, and say why.

**What it costs to serve one company** (prices checked 2026-12-28; usage is estimated):

| Item | Price | Per company, pilot scale | Label |
| --- | --- | --- | --- |
| Cloudflare Workers Paid ([pricing](https://developers.cloudflare.com/workers/platform/pricing/)) | USD 5 a month per account, 10 million requests included | A share of USD 5; a small company makes a few thousand calls a month | Verified (price), Inferred (usage) |
| D1, Hyperdrive, Durable Objects, Workflows | Included in Workers Paid up to large limits | 0 | Verified (price), Inferred (usage) |
| Workers AI, bge-m3 ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)) | 10,000 neurons a day free | 0 | Verified (price), Inferred (usage) |
| Neon Launch ([pricing](https://neon.com/pricing)) | USD 0.106 per CU-hour, USD 0.35 per GB-month, no minimum | About USD 1.60 (2 active hours a day at 0.25 CU) | Verified (price), Inferred (usage) |
| The AI model | Paid by the client's own Claude or ChatGPT plan | 0 to us | Verified (how MCP works) |
| Support and updates | Your time | About 1 hour a month | Inferred |

**So:** under USD 2 of platform cost per company plus USD 5 fixed, against USD 49. The rest pays for setup, support and improvements. Full reasoning: `NOTES.md`, "Suggested monthly price".

## 4. Live demo notes

Follow the three-minute demo script in `NOTES.md` on staging, then let the client drive with their own questions. Write what they said, not what you hoped.

| | |
| --- | --- |
| Where | FILL (in person, video call) |
| Client used | FILL (claude.ai, ChatGPT; phone or computer) |
| Data | FILL (sample company A, or their own products) |

| Moment | What happened | What they said (their words) |
| --- | --- | --- |
| Stock table ("What's running low?") | FILL | FILL |
| Reorder form | FILL | FILL |
| Staff tries to approve (refused) | FILL | FILL |
| Manager dashboard | FILL | FILL |
| Approving an order | FILL | FILL |
| Return rules question | FILL | FILL |
| Their own question 1 | FILL | FILL |
| Their own question 2 | FILL | FILL |

**Feedback**

- **Liked:** FILL
- **Confused by:** FILL
- **Missing:** FILL
- **Would they pay? At what price?** FILL
- **What I will change because of this:** FILL (and whether it goes in now or after the pilot)

## 5. Acceptance tests (in their words)

Ask the client: "What five things must this do before you'd pay for it?" Write each one exactly as they say it, then turn it into steps they can run. They run each test themselves, on staging, signed in as their test user. Mark it only after they have tried it.

| # | In their words | Steps | Expected | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| 1 | FILL | FILL | FILL | FILL: passed / failed | FILL |
| 2 | FILL | FILL | FILL | FILL: passed / failed | FILL |
| 3 | FILL | FILL | FILL | FILL: passed / failed | FILL |
| 4 | FILL | FILL | FILL | FILL: passed / failed | FILL |
| 5 | FILL | FILL | FILL | FILL: passed / failed | FILL |

**Result:** FILL of 5 passed. **For each failed test:** what failed, why, and what you will do (fix now, fix after the pilot, or out of scope and agreed with the client).

**Tie to verification:** a test with a number in the answer (for example a stock value) also belongs in `verification/oracle.md`, worked out from the client's own figures.

## 6. Decision

- **Client's decision:** FILL (start the pilot, pay, not now, and why)
- **Next step and date:** FILL
