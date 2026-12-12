# 2026-12-12: Docs refresh

## Goal

Check CLAUDE.md against the code and bring README.md up to date.

## Changes

- CLAUDE.md: split the long client portal paragraph into sub-bullets (routes, comments, admin login, rate limits, sessions, passwords, CSRF and injection, CSP) with the same content. Noted that the Worker has no test suite and how to verify changes, the Worker name, where the database name and Durable Object are declared (`worker/wrangler.toml`), where the Gemini model list lives, and that all five portal pages share one `portal.js` version.
- README.md: replaced outdated instructions (hand-set `CHAT_API_URL`, `SYSTEM_PROMPT` in `index.js`, `.dev.vars` only) with the current layout, local run steps and Worker deploy steps.

## Left for the user

Nothing.
