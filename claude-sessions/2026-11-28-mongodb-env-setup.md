# 2026-11-28: MongoDB connection string in the root .env

## Goal

Store the Worker's MongoDB Atlas connection string (`MONGODB_URI`) in the root `.env` and have every local command read its secrets from that one file, replacing `worker/.dev.vars`.

## Changes

- `.env` (gitignored, not committed): added `MONGODB_URI` with a `YOURPASSWORD` placeholder.
- `.env.example`: added an empty `MONGODB_URI=` entry.
- `worker/package.json`: `npm run dev` now runs `wrangler dev --port 8787 --env-file ../.env`. Added `npm run make-admin -- <email> [--remove]`, which runs `node --env-file=../.env scripts/make-admin.mjs`.
- `worker/wrangler.toml`: `MONGODB_DB` changed from `accounting` to `accounting_app` to match the database named in the Atlas URI. The comment now says local secrets come from the root `.env`.
- `worker/scripts/make-admin.mjs`: default database changed to `accounting_app`, and the usage comments now show `npm run make-admin`.
- `CLAUDE.md`: updated the local dev command, the first-time deploy steps (`wrangler secret put MONGODB_URI`) and the Worker architecture note.

## Notes

- `.env` is no more secure than `.dev.vars`, since both are gitignored. The point of the move is to keep every secret in one file.
- Wrangler only reads env files from `worker/` on its own, so the root `.env` has to be passed with `--env-file`. The installed Wrangler is 4.169.0, which has this flag.
- `db.js` calls `client.db(env.MONGODB_DB)`, so the database name comes from `wrangler.toml`, not from the path in the URI.
- If the password has special characters, they must be URL-encoded in the URI (`@` becomes `%40`, `:` becomes `%3A`, `/` becomes `%2F`, `#` becomes `%23`).
- The deployed Worker never reads `.env`. Production needs `npx wrangler secret put MONGODB_URI` once.

## Left for the user

- Replace `YOURPASSWORD` in `.env` with the real `app_backend` password. (Done; see the test below.)
- Delete `worker/.dev.vars` and `worker/.dev.vars.example` (the deletion was blocked by the permission check). `.dev.vars` held the same Gemini key that is already in `.env`. If it stays, Wrangler may read it instead of `.env` and miss `MONGODB_URI`.
- Run `npx wrangler secret put MONGODB_URI` before deploying.

## Atlas connection test (same day)

- Added a TEMPORARY `GET /health/db` route (`worker/src/health.js`, wired in `worker/src/index.js`). It pings `accounting_app` and returns `{ ok, ms }` or `{ ok: false, error: <error type> }`, never the error message. Remove it or lock it down before deploying.
- Ran `wrangler dev --env-file ../.env` on port 8790 (8787 and 8788 were held by older `wrangler dev` sessions). Three calls all returned `ok: true`: 1201 ms (cold), 939 ms, 817 ms. Local dev does not report CPU time.
- `POST /chat` (Taxo) still returns a reply (200), but took about 26 s.
- `MONGODB_URI` was read from the root `.env`. `worker/.dev.vars` still holds only `GEMINI_API_KEY`.

## Header Log In and Sign Up links (same day)

- Added `Log In` (to `login.html`) and `Sign Up` (to `signup.html`, outlined pill) after `Contact` in the header of `index.html` and every page in `pages/` except `coming-soon.html`.
- CSS: `.menu-auth` links stay visible below 960px, where the rest of the menu hides; below 600px only `Log In` shows (the login page links to signup). Header links no longer wrap (`white-space: nowrap`). The desktop menu is now 17px with a 20px gap, with smaller steps at 1320px and 1100px so it fits the header card.
- Checked in headless Chrome at 1920, 1440, 1321, 1320, 1280, 1100, 1000, 961, 800, 600, 390 and 360px.
- The links are static. They do not switch to "Dashboard" or "Log out" when someone is logged in.
