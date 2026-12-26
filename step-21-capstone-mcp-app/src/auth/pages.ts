// The three pages a person sees while Claude or ChatGPT connects them:
//   /sign-in         sign in or create an account (email and password)
//   /select-company  choose which company this connection is for (only shown
//                    when the user belongs to more than one)
//   /consent         allow or deny the AI app access
// and one more, outside that flow:
//   /accept-invitation  accept or decline an invitation from invite_member
//
// Better Auth's /oauth2/authorize sends the browser to each page with a
// signed copy of the OAuth request in the query string. Each page passes it
// back untouched as `oauth_query`, and Better Auth checks the signature, so a
// page can't change which client, scopes or redirect the request is for.
//
// Plain HTML with a little inline script, no framework. Anything that comes
// from the URL is shown with textContent, never innerHTML, so it can't inject
// markup.

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: .8rem 0 .2rem; }
  input[type=email], input[type=password], input[type=text] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; }
  .error { color: #d1242f; min-height: 1.2rem; }
  code { background: #f6f8fa; padding: .1rem .3rem; }
`;

// Shared browser helpers. post() sends JSON and asks for JSON back, which is
// how Better Auth returns { redirect: true, url } instead of a 302 that fetch
// would follow silently. go() follows that url, or shows the error.
const HELPERS = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  async function post(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  }
  function go({ ok, data }) {
    if (ok && data.url) { location.href = data.url; return true; }
    errorBox.textContent = data.message || data.error_description || data.error || (ok ? "" : "Something went wrong. Please try again.");
    return false;
  }
`;

function page(title: string, body: string, script: string): Response {
  // A fresh random nonce per response. The CSP below lets only the <style>
  // and <script> carrying it run, so even if some text ever slipped into the
  // page as markup, an injected script would be blocked.
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}
<p id="error" class="error" role="alert"></p>
<script nonce="${nonce}">${HELPERS}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Never cache: each page belongs to one sign-in attempt.
      "cache-control": "no-store",
      // Can't be framed, so another site can't trick a click on "Allow".
      "x-frame-options": "DENY",
      // Nothing loads except our own nonce'd style and script; fetch() may
      // only call this Worker; no <base> tricks; and no site may frame us.
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "referrer-policy": "no-referrer",
    },
  });
}

function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">An AI app wants to connect to your Stockroom Inventory data.</p>
<form id="form">
  <div id="name-row" hidden>
    <label for="name">Your name</label>
    <input id="name" type="text" autocomplete="name">
  </div>
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password</label>
  <input id="password" type="password" autocomplete="current-password" minlength="8" required>
  <button id="submit" type="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>
<hr>
<form id="sso-form">
  <label for="sso-email">Sign in with your company (SSO)</label>
  <input id="sso-email" type="email" autocomplete="email" placeholder="you@yourcompany.com" required>
  <button type="submit">Continue with your company</button>
</form>
<p class="muted">Works if your company's admin has set up single sign-on for its email domain.</p>`,
    `
  let signingUp = false;
  document.getElementById("toggle").addEventListener("click", (e) => {
    e.preventDefault();
    signingUp = !signingUp;
    document.getElementById("name-row").hidden = !signingUp;
    document.getElementById("submit").textContent = signingUp ? "Create account" : "Sign in";
    e.target.textContent = signingUp ? "Already have an account? Sign in" : "New here? Create an account";
  });
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("email").value;
    const password = document.getElementById("password").value;
    const name = document.getElementById("name").value || email;
    const result = signingUp
      ? await post("/api/auth/sign-up/email", { name, email, password, oauth_query: oauthQuery })
      : await post("/api/auth/sign-in/email", { email, password, oauth_query: oauthQuery });
    if (!go(result) && result.ok) errorBox.textContent = "Signed in. You can close this tab.";
  });
  // SSO: Better Auth finds the company's identity provider from the email's
  // domain and returns its sign-in URL. oauth_query travels with it, so
  // after the company sign-in Better Auth carries on with this same
  // connection (company choice, consent, back to Claude or ChatGPT).
  document.getElementById("sso-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    go(await post("/api/auth/sign-in/sso", {
      email: document.getElementById("sso-email").value,
      callbackURL: "/sign-in",
      errorCallbackURL: "/sign-in",
      oauth_query: oauthQuery,
    }));
  });
  const ssoError = new URLSearchParams(location.search).get("error");
  if (ssoError) errorBox.textContent = "Company sign-in failed: " + ssoError;
`,
  );
}

function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company is this for?</h1>
<p class="muted">The AI app will only see this company's data. To use another company, connect again.</p>
<form id="form"><div id="companies">Loading…</div><button type="submit">Continue</button></form>`,
    `
  (async () => {
    const res = await fetch("/api/auth/organization/list", { headers: { accept: "application/json" } });
    const companies = res.ok ? await res.json() : [];
    // The session's company is ticked: after a company sign-in (SSO) it is
    // the company whose identity provider was used.
    const sessionRes = await fetch("/api/auth/get-session", { headers: { accept: "application/json" } });
    const active = sessionRes.ok ? ((await sessionRes.json().catch(() => null)) || {}).session?.activeOrganizationId : null;
    const preferred = companies.some((c) => c.id === active) ? active : companies[0]?.id;
    const box = document.getElementById("companies");
    box.textContent = "";
    companies.forEach((company) => {
      const label = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = "company"; radio.value = company.id; radio.checked = company.id === preferred;
      label.append(radio, " ", company.name);
      box.append(label);
    });
  })();
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const picked = document.querySelector("input[name=company]:checked");
    if (!picked) { errorBox.textContent = "Choose a company."; return; }
    const set = await post("/api/auth/organization/set-active", { organizationId: picked.value });
    if (!set.ok) { go(set); return; }
    // Better Auth re-checks the choice (postLogin.shouldRedirect) before it continues.
    go(await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery }));
  });
`,
  );
}

function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
<p><strong id="client"></strong> wants to use your Stockroom Inventory data for the company you chose, as you.</p>
<p id="unverified" class="error" hidden>This app registered itself and its name can't be checked. Only allow it if you started this connection yourself.</p>
<p class="muted">After you allow it, you go back to <strong id="return-to"></strong>. If you don't recognise that site, choose Deny.</p>
<p class="muted">It asks for: <code id="scope"></code></p>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
    `
  const params = new URLSearchParams(location.search);
  // Show the host of the client_id (for CIMD clients, e.g. chatgpt.com), so
  // the person sees who is really asking.
  // A CIMD client's ID is an https URL on its own domain (chatgpt.com,
  // claude.ai), so its host is a name the person can trust. A client that
  // registered itself through DCR has a random ID and a name it chose, so we
  // say so instead of showing either.
  const clientId = params.get("client_id") || "";
  let who = "An app";
  let verified = false;
  try {
    const url = new URL(clientId);
    if (url.protocol === "https:") { who = url.host; verified = true; }
  } catch {}
  document.getElementById("client").textContent = who;
  document.getElementById("unverified").hidden = verified;
  // Where the authorization code will be sent: the real destination.
  let returnTo = "an unknown address";
  try { returnTo = new URL(params.get("redirect_uri") || "").host || returnTo; } catch {}
  document.getElementById("return-to").textContent = returnTo;
  document.getElementById("scope").textContent = params.get("scope") || "";
  document.getElementById("allow").addEventListener("click", async () => {
    go(await post("/api/auth/oauth2/consent", { accept: true, oauth_query: oauthQuery }));
  });
  document.getElementById("deny").addEventListener("click", async () => {
    go(await post("/api/auth/oauth2/consent", { accept: false, oauth_query: oauthQuery }));
  });
`,
  );
}

// Where an invited person accepts. invite_member gives the admin a link to
// /accept-invitation?id=<invitation id>; no email is sent.
//
// The page itself only reads. Signing in, accepting and declining are Better
// Auth's own endpoints, called with this browser's session cookie, and
// Better Auth does the checks: the invitation is pending and unexpired, the
// signed-in user's email is the invited one, and that email is verified
// (requireEmailVerificationOnInvitation in create-auth.ts). The page never
// decides anything; it shows Better Auth's answer.
function acceptInvitationPage(): Response {
  return page(
    "Join a company",
    `<h1>Join a company on Stockroom</h1>
<div id="signed-out" hidden>
  <p>Sign in with the email address the invitation was sent to.</p>
  <form id="sign-in">
    <label for="email">Email</label>
    <input id="email" type="email" autocomplete="email" required>
    <label for="password">Password</label>
    <input id="password" type="password" autocomplete="current-password" minlength="8" required>
    <button type="submit">Sign in</button>
  </form>
</div>
<div id="invitation" hidden>
  <p>You are invited to join <strong id="company"></strong> as <strong id="role"></strong>.</p>
  <p class="muted">Invited address: <code id="invited-email"></code></p>
  <button id="accept">Accept</button> <button id="decline">Decline</button>
</div>
<p id="done" hidden></p>
<p class="muted">Only the person the invitation is for can accept it, signed in with that email address, and the address must be verified.</p>`,
    `
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  const show = (id) => { document.getElementById(id).hidden = false; };
  async function load() {
    if (!invitationId) { errorBox.textContent = "This link has no invitation in it. Ask your admin for a new one."; return; }
    const session = await fetch("/api/auth/get-session", { headers: { accept: "application/json" } });
    const signedIn = session.ok && (await session.json().catch(() => null));
    if (!signedIn) { show("signed-out"); return; }
    const res = await fetch("/api/auth/organization/get-invitation?id=" + encodeURIComponent(invitationId), { headers: { accept: "application/json" } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { errorBox.textContent = data.message || "This invitation can't be shown."; return; }
    document.getElementById("company").textContent = data.organizationName;
    document.getElementById("role").textContent = data.role || "member";
    document.getElementById("invited-email").textContent = data.email;
    show("invitation");
  }
  document.getElementById("sign-in").addEventListener("submit", async (e) => {
    e.preventDefault();
    const result = await post("/api/auth/sign-in/email", {
      email: document.getElementById("email").value,
      password: document.getElementById("password").value,
    });
    if (!result.ok) { go(result); return; }
    document.getElementById("signed-out").hidden = true;
    errorBox.textContent = "";
    load();
  });
  async function answer(path, message) {
    const result = await post(path, { invitationId });
    if (!result.ok) { go(result); return; }
    document.getElementById("invitation").hidden = true;
    const done = document.getElementById("done");
    done.textContent = message;
    done.hidden = false;
  }
  document.getElementById("accept").addEventListener("click", () =>
    answer("/api/auth/organization/accept-invitation",
      "You joined the company. To use it in Claude or ChatGPT, connect Stockroom again and choose it when asked."));
  document.getElementById("decline").addEventListener("click", () =>
    answer("/api/auth/organization/reject-invitation", "You declined the invitation."));
  load();
`,
  );
}

// Returns the page for this path, or undefined if it isn't one of ours.
export function authPage(pathname: string): Response | undefined {
  switch (pathname) {
    case "/sign-in":
      return signInPage();
    case "/select-company":
      return selectCompanyPage();
    case "/consent":
      return consentPage();
    case "/accept-invitation":
      return acceptInvitationPage();
    default:
      return undefined;
  }
}
