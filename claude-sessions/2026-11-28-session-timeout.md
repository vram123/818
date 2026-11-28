# 2026-11-28: Session timeout after 10 idle minutes

## Goal
Each login (client or Garo) gets a session that ends after 10 minutes of inactivity. If someone tries to do something after that, they go to the login page with a "session expired" message.

## Changes
- `worker/src/auth.js`: `IDLE_MINUTES = 10`. New sessions expire 10 minutes after the last request; each request pushes `expiresAt` forward, up to a hard limit stored as `maxExpiresAt` (7 days for clients, 12 hours for Garo, as before).
- `worker/src/api.js`: a request that has a session cookie but no live session gets 401 with `code: "session_expired"` and "Your session has expired. Please log in again."
- `src/js/portal.js`: any API reply with that code goes to `login.html?expired=1&next=<page>`, and the login page shows the message. `watchIdle()` on the dashboard, intake and admin pages counts clicks, keys and scrolling as activity, keeps the session alive with a ping at most once a minute, and redirects the first interaction after 10 idle minutes. Tabs share the last activity time through localStorage.
- `CLAUDE.md`: documented the timeout.

## Notes
- Tested against a throwaway local MongoDB: a session's expiry moves forward on each request, an expired session returns `session_expired` on both reads and edits, and a request with no cookie still gets the plain "Please log in."
- Sessions created before this change keep their old expiry until their next request, which shortens them to 10 minutes.

## Left for the user
- Redeploy the Worker (`cd worker && npx wrangler deploy`) and merge into `main`.
- Change the length in both copies of `IDLE_MINUTES` if 10 minutes is not right.
