# Narrative template

The written part of the monthly sales review. It sits under the dashboard and the table, so it explains them rather than repeating them. Aim for 120 to 200 words. Use plain words and full sentences, with no jargon.

## Shape

```markdown
## Sales review: <Month YYYY>

**Headline.** <Revenue> from <orders> orders (<units> units), <up or down X%> on <previous month>
<and <up or down Y%> on <same month last year>, only if the user asked and there is one>. <Fiscal year
to date: <revenue> (<first month> to <review month>), only if the user asked.>

**What sold.** <Top product> led with <revenue> (<share>% of the month). <One sentence on the
rest of the top products, or on a product that rose or fell a lot.>

**Who bought.** <Top customer> spent <revenue> (<share>%). <One sentence on the other top customers,
or on how concentrated sales were.>

**Large orders.** <N> orders at or above <threshold>: <order numbers>. <Or: "None this month.">

**Recommendations**
1. <Action>, because <the number it is based on>.
2. <Action>, because <the number it is based on>.
3. <Optional third action.>

<If the company playbook is available:>
**Against target.** <Revenue> against a target of <target>: <X% of target>.

**Sign-off**
- [ ] <Each sign-off step from the playbook, as written there.>
```

## Good recommendations

- **Specific.** "Call Acme: they spent 40% less than in March" is useful. "Focus on key customers" is not.
- **Grounded.** Each one points to a number in the review.
- **Doable here.** Where it fits, name the tool that helps: `list_orders` for a customer's or product's orders, `get_sales_summary` for a longer trend, or `search_sales_policy` for the company's terms.

## Say it plainly when

- A comparison month has no data: "There is no April 2025 to compare with."
- The month is partial: "This covers 1 to 18 June only; the month isn't over."
- There are more than 50 orders: "The table shows the latest 50 of <N> orders."
- Settings are missing: "Large orders couldn't be judged: the company has no large-sale threshold yet."
