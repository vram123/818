# 2026-11-28: Garo's comments on intake forms

## Goal

On the admin page, let Garo write comments on each client's intake form: what he needs from the client and what he recommends. Clients read them on their dashboard.

## Decisions

- Comments are visible to the client, read-only. The request described them as "what he needs and thinks is best", and the "Garo answered" stage points the same way. If Garo also needs private notes, those would be a separate feature.
- Comments are stored in their own `comments` collection, keyed by the client's `userId`, not on the intake. Sending a new intake form deletes the old one, and comments stored on it would have been lost.

## Changes

- `worker/src/api.js`:
  - `POST /admin/intakes/:id/comments` and `DELETE /admin/comments/:id`, both admin only.
  - `GET /admin/intakes` adds `comments` to each intake. `GET /intake` returns `{ intake, comments }` for the client.
  - Comments must be a string of 1 to 2,000 characters. Anything that looks like an SSN or account number is rejected (`looksSensitive`, same as intake notes). `DELETE` was added to the CORS methods.
- `worker/src/db.js`: index `comments { userId: 1, createdAt: 1 }`.
- `src/js/portal.js`: `commentsSection()`.
  - Admin page: "Comments for the client" under each form, with a note that the client sees them, a Delete link on each comment (with a confirm), and an "Add comment" box. The SSN check also runs in the browser.
  - Client dashboard: read-only "Comments from Garo".
  - Rendered with `textContent` only.
- `src/css/styles.css`: comment styles.
- `CLAUDE.md`: routes and storage.

## Tests

Ran on a test Worker on port 8789 with throwaway admin credentials (password hash and 2FA secret) and its own `--persist-to` state, against Atlas.

- API: add (201), empty (400), SSN (400), bad intake id (404), list includes comments, client sees them, client adding or deleting (403), no login (401), comments survive a new intake form, admin delete (200), deleting again (404), and the preflight allows `DELETE`. A non-text comment was first saved as the literal text `[object Object]`; the API now rejects anything that is not a string (400).
- Browser: Garo added a comment (the box cleared), an SSN comment was blocked, and delete worked. The client dashboard showed the comments with no add box and no Delete links.

## Notes

- The portal pages now have a Content Security Policy that only allows the API on port 8787, so a test Worker on another port needs the browser test to bypass CSP. This is a good protection for the real pages.
- Two `wrangler dev` instances in the same `worker/` folder share `.wrangler/state`. When both reloaded at once, the second crashed with `SQLITE_BUSY`. Give an extra instance its own `--persist-to` directory.
- Cleanup: removed the test client with its intakes, comments and sessions, plus 3 admin sessions that could no longer log in (2 from older code without an `adminKey`, 1 test session). No comments remain in Atlas.
