# 2026-11-28: Launch preparation

## Goal

Get the site and client portal ready to launch: do everything that can be done from the code and the database, and list the steps that need the user's accounts.

## Done

- Atlas: deleted the three test accounts with their 2 intake forms, 1 comment, 4 sessions and 1 lockout record. The database now holds no users or client data. The unused `admin_totp` collection (left over from the authenticator-app login) could not be dropped from here. It is harmless; drop it in the Atlas UI if you want.
- `pages/privacy.html`: describes portal accounts (password stored only as a hash), intake and consultation answers, messages and Garo's comments, the Taxo chat (sent to Google Gemini, not saved by the assistant), the one login cookie and the last-activity time saved in the browser, the service providers (GitHub Pages, Cloudflare, MongoDB Atlas in the United States, Google Gemini), one form per client, and how to ask for access or deletion. It asks visitors not to enter SSNs or account numbers. There are no tracking or advertising scripts on the site. Have it reviewed if you want legal certainty; it describes what the code does, nothing more.
- `src/js/main.js`: `API_BASE` is `https://api.818accountingserve.com` on `818accountingserve.com` and `www.`, and `""` on any other host. Checked against look-alike hostnames. The portal pages' CSP already allows that origin, and the other pages have no CSP.
- Backup: the 8 gitignored files (`.env`, `worker/.dev.vars`, the admin code rule and template, the hash script and the admin session logs) were copied to `~/818-private-backup/2026-11-28/`, readable only by the user. That copy is on the same machine.
- Commit `afd227c` on `full`: 44 files, checked first for API keys, connection strings, password hashes, the admin password, the code rule and database hostnames. Not pushed.

## Do not merge `full` into `main` yet

The live site would then call `api.818accountingserve.com` before it exists, and the chat and portal would fail. Merge only after step 6 below works.

## Launch steps for the user, in order

1. Email first (no MX records are published): ask GoDaddy which MX and other mail records the mailbox needs.
2. Move DNS to Cloudflare: add the domain on the Free plan, copy every GoDaddy record including the GitHub Pages `A` records, `www`, SPF and the mail records from step 1, and set the GitHub Pages records to DNS only (grey cloud). Turn off DNSSEC at GoDaddy if it is on, then switch the nameservers. Wait until Cloudflare shows the domain as Active, and check the site and email.
3. Upgrade to Workers Paid ($5/month). Signup and login use about 35 ms of CPU each, over the free plan's 10 ms.
4. `cd worker && npx wrangler login`, then `npx wrangler secret put GEMINI_API_KEY`, `MONGODB_URI` and `ADMIN_PASSWORD_HASH`, pasting the values from `worker/.dev.vars`.
5. `npx wrangler deploy` from the machine that has `src/admin-code.js` (it is bundled from the local copy). In the Cloudflare dashboard, add the Custom Domain `api.818accountingserve.com` to the Worker.
6. Check `https://api.818accountingserve.com/auth/me` from the site: it should answer "Please log in." Then push `full`, merge into `main`, and test signup, the intake form, Garo's login and comments on the live site.
7. Copy `~/818-private-backup` off this machine (a password manager or encrypted storage). Once the admin password is saved there, delete the `Admin_Pass` line from `.env`.

## Not done (needs the user's input or accounts)

- Real Instagram and LinkedIn URLs, the third testimonial and Garo's credentials on the Tax Guide (never made up).
- Password reset (needs an email-sending service) and signup spam protection (Cloudflare Turnstile needs a site key from the user's account).
- A US West Atlas cluster for faster responses (about 1 s per action now, from Virginia).
