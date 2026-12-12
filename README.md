# 818

Website for 818accountingserve.com, hosted on GitHub Pages from the `main` branch root. Work happens on the `full` branch and goes live when merged into `main`.

```
index.html            Landing page
pages/
  services.html       Services
  why-us.html         Why choose us
  reviews.html        Client reviews
  contact.html        Contact form
  consultation.html   Free consultation questionnaire
  tax-guide.html      Tax guide with table of contents
  privacy.html        Privacy Policy
  terms.html          Terms of Use
  coming-soon.html    Coming soon page
  login.html          Client portal: log in (also Garo's admin login)
  signup.html         Client portal: create an account
  dashboard.html      Client portal: client's forms, status and messages
  intake.html         Client portal: intake form
  admin.html          Client portal: Garo's view of every client
src/
  css/styles.css      Shared styles
  js/main.js          API_BASE, contact form, newsletter, back links
  js/chat.js          Taxo chat assistant widget
  js/consultation.js  Free consultation questionnaire
  js/portal.js        Client portal pages
  img/logo.svg        Logo and favicon
worker/               Cloudflare Worker: chat (Gemini) and client portal API (MongoDB)
claude-sessions/      Notes from each Claude Code session
```

The site is static, so every secret (Gemini key, MongoDB connection string, admin password hash) lives in the Worker, never in the site files.

## Run locally

The root `.env` (gitignored, template in `.env.example`) holds the Worker's settings.

```
cd worker && npm install && npm run dev       # API on http://localhost:8787
python3 -m http.server 8000                   # site on http://localhost:8000 (from repo root)
```

Use port 8000 or 8080 for the site: those are the only local origins the Worker accepts.

## Deploy the Worker

```
cd worker
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put MONGODB_URI
npx wrangler deploy
```

Then attach the custom domain `api.818accountingserve.com` to the Worker in the Cloudflare dashboard. The site picks the API address itself (`API_BASE` in `src/js/main.js`), so nothing in the site needs to change. The assistant's instructions are `SYSTEM_PROMPT` in `worker/src/chat.js`.

See `CLAUDE.md` for the full architecture and rules.
