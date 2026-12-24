// Step 20: where Stripe Checkout sends the user's browser back to.
//   /billing/done        after a payment
//   /billing/cancelled   after they closed Checkout without paying
//
// Plain pages with fixed text: nothing on them decides who has paid (book
// lesson 20.15), and arriving here changes nothing. The plan changes only
// when Stripe's signed webhook says the payment went through, a few seconds
// later. They read no query string, so a hand-made URL can't put text on them.

export const BILLING_DONE_PATH = "/billing/done";
export const BILLING_CANCELLED_PATH = "/billing/cancelled";

const PAGES: Record<string, { title: string; text: string }> = {
  [BILLING_DONE_PATH]: {
    title: "Thank you",
    text:
      "Stripe has your payment. Your company's plan changes as soon as Stripe confirms it to Stockroom, " +
      "usually within a minute. You can close this tab and go back to your chat.",
  },
  [BILLING_CANCELLED_PATH]: {
    title: "No change made",
    text: "You left Checkout without paying, so nothing was charged and your plan is the same. You can close this tab.",
  },
};

export function billingPage(pathname: string): Response | undefined {
  const page = PAGES[pathname];
  if (!page) return undefined;
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5">
<h1>${page.title}</h1>
<p>${page.text}</p>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      // No script at all, and only the inline style attribute above.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "referrer-policy": "no-referrer",
    },
  });
}
