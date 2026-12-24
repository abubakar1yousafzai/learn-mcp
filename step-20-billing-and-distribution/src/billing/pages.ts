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
  return billingMessage(page.title, page.text);
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// One plain page: a title, a line of text, and optionally one button that
// posts a hidden value back to this server (the upgrade link's "Continue to
// Stripe", src/billing/upgrade-link.ts). Everything is escaped.
export function billingMessage(
  title: string,
  text: string,
  form?: { action: string; field: string; value: string; button: string },
  status = 200,
): Response {
  const button = form
    ? `<form method="post" action="${escapeHtml(form.action)}"><input type="hidden" name="${escapeHtml(form.field)}" value="${escapeHtml(form.value)}">` +
      `<button type="submit" style="font: inherit; padding: .6rem 1.2rem">${escapeHtml(form.button)}</button></form>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>
${button}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      // No script at all, and only inline style attributes. The one form may
      // post only to this server, which then redirects to Stripe's Checkout
      // (some browsers check form-action on that redirect too).
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; " +
        `form-action ${form ? "'self' https://checkout.stripe.com" : "'none'"}`,
      "referrer-policy": "no-referrer",
    },
  });
}
