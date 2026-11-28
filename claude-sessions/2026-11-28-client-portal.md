# 2026-11-28: Client portal on the Worker (Option A)

## Goal

Add accounts, a client intake form and an accountant view to the existing Cloudflare Worker, backed by MongoDB Atlas, without breaking the Taxo chat.

## Changes

- `worker/src/index.js`: now a router. `/chat` goes to `chat.js`, everything else to `api.js`.
- `worker/src/chat.js`: the old chat code, moved unchanged (only re-indented). `ALLOWED_ORIGINS` moved to `worker/src/config.js` so both handlers share it.
- `worker/src/api.js`, `auth.js`, `db.js`, `intake.js`: portal API. Routes, sessions, PBKDF2 and the intake rules are described in `CLAUDE.md`.
- `worker/wrangler.toml`: `compatibility_date = "2026-11-20"`, `compatibility_flags = ["nodejs_compat"]`.
- `worker/package.json`: `mongodb` 7.9.1, `wrangler` 4.169.0 (dev), `overrides: { bson: "^7.3.2" }`. `mongodb` is also imported inside the request handler, not at module load.
- `worker/scripts/make-admin.mjs`: promotes an existing account to admin (`npm run make-admin -- <email>`).
- `src/js/main.js`: new `API_BASE`. `src/js/chat.js`: `CHAT_API_URL` is now `API_BASE + "/chat"`.
- `src/js/portal.js` and `pages/login.html`, `signup.html`, `dashboard.html`, `intake.html`, `admin.html`. The intake page tells clients not to enter SSNs or account numbers.
- `src/css/styles.css`: new `--error` token (the quiz error now uses it) and a "Client portal" section.
- `CLAUDE.md`: portal architecture, local test database, deploy steps.

## Tests (local, against MongoDB 8.0 in Docker)

- 30 curl checks covered chat, signup, login, wrong and forged sessions, the lockout after 10 failures, intake validation (SSN, account number, bad choices, extra fields dropped, non-JSON rejected, other origins rejected), role checks (client vs admin), CORS headers and logout. All passed.
- Headless Chrome ran the full flow: redirect to login, signup, intake form (business type toggle, SSN blocked in the browser), the dashboard, a client blocked from `admin.html`, admin login and "Mark reviewed". Client text containing `<script>` rendered as plain text.
- Chat: `/chat` answers exactly as before. Gemini response times varied from 1 s to over 2 minutes, with 503 fallbacks, for both the old and the new code.

## CPU measurements

Measured as `workerd` process CPU over 20 requests each on an Apple M5. Local dev cannot report Workers CPU time directly.

| Request | CPU per request |
| --- | --- |
| Session check (no hashing) | 2 to 3.5 ms |
| Signup (PBKDF2 600k) | 37 ms |
| Login (PBKDF2 600k) | 36.5 ms |

PBKDF2 alone at 600k iterations takes about 32 ms. The Workers runtime accepted 600k iterations, so there is no 100k cap. Signup and login do not fit the free plan's 10 ms. Workers Paid is needed.

## Atlas

- Cluster region: AWS `US_EAST_1` (N. Virginia), shared tier.
- From this Mac, a new connection (TLS and authentication) took about 1 s, and each round trip after that about 80 ms. The Worker opens a new connection for every request.

## Left for the user

- Upgrade to Workers Paid before the portal goes live.
- Decide whether to move the Atlas cluster to a US West region, or enable Smart Placement.
- DNS is at GoDaddy, not Cloudflare. Move it as described in the session's chat instructions, then confirm before `API_BASE` is pointed at `api.818accountingserve.com`.
- No MX records were found for the domain. Check that email to the work address is delivered.
- Remove or lock down the temporary `/health/db` route before deploying.
- Not built yet: password reset (no email sending), signup spam protection (for example Turnstile), and a "Client Login" link in the nav.
