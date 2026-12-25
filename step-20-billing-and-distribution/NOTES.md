# Step 20 notes: billing and distribution

Live server: https://learn-mcp-step-20.fde-bootcamp-1-2.workers.dev/mcp
Route: On my own / FDE Hackathon

## What I built and how to run it

The sales server is now a product Stockroom can sell, with plans, monthly usage limits and payment on Stripe's own page.

- **Three plans** (migration `0019`): Free (500 credits a month), Team ($29, 10,000) and Business ($99, 50,000). Stripe runs in test mode only.
- **A plan check on every tool call** (`src/billing/plan-check.ts`), after the token check. Each tool has a credit weight (`src/billing/credits.ts`). A call over the limit gets a `402 Plan limit reached` tool error, and nothing is done.
- **Usage per company** in the `CompanyUsage` Durable Object, named `org:<orgId>`, so one company's usage never counts against another's.
- **`get_my_plan`** with a plan widget, and **`upgrade_plan`**, which sends an admin to Stripe Checkout through URL elicitation, or a plain link for clients without it.
- **A cost confirmation** before a call that uses 10% or more of the month's credits.
- **The Stripe webhook** (`/stripe/webhook`) checks the signature and is the only thing that changes a plan.
- **Queued reports and imports stop** if the plan they started on has ended.
- **[DISTRIBUTION.md](DISTRIBUTION.md):** the directory checklists, privacy and terms drafts, the reviewer account plan and the screenshot plan.

```bash
npm run dev                        # local server
npm run check:architecture         # boundary rules
npm run deploy:production          # deploy (the first deploy used deploy:production:first)
```

## My decisions

- **Weighted credits, not a count of calls.** A report or an AI search costs more than a plain read.
- **One Worker and one usage count for every client**, so a company's credits are the same in Claude and ChatGPT.

## Known gaps

### A Team company can't move to Business

**What happens now:**

- `nextPlan()` (`src/billing/plan-check.ts`) suggests only Free to Team. On Team, `get_my_plan` shows no upgrade, and the limit message says only that the credits come back when the month resets.
- `startCheckout()` (`src/billing/checkout.ts`) refuses a new checkout for a company already on a paid plan (`change_paid_plan`), and `upgrade_plan` says changing a paid plan is not available in the chat yet.
- So a Team company that reaches its limit has no way to pay for Business. It has to wait for the month to reset.

**Why the block is there:** a new Checkout for a company that already has a running Team subscription would create a second subscription, and the company would pay for both.

**How to fix it later:**

1. Add a link to Stripe's Customer Portal, where an admin changes the running subscription from Team to Business (or changes the card or cancels). The webhook already updates the plan on `customer.subscription.updated`.
2. Make `nextPlan()` suggest Business for a Team company, with the portal link instead of a checkout link.
3. Optionally, list all three plans in `get_my_plan`.
4. Keep the portal link out of a ChatGPT listing: it is a transactional page (OpenAI's plugin guidelines, section 5.1, and DISTRIBUTION.md section 10).

### Other gaps found while testing

- **Two questions for one long report.** A 36-month report first asks for the plan's credit confirmation, then the report's own "more than 12 months" question.
- **The model misreported a report's cost.** The report's size question doesn't mention credits, so Claude said "about 5 credits" when the cost was 180.


## Reflection

- What I learned: how to add a payment gateway to my own MCP app, and how to test it using Stripe in test mode.
- What was hard, and how I got past it: not much was hard in this step; it went smoothly.
