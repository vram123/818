# 2026-12-04: Login rate limits and injection hardening

## Goal
Limit logins to 3 attempts per 10 minutes and make sure crafted input cannot be used for injection.

## Changes (`worker/src/api.js`)
- Client login: 3 failed attempts per email and 3 per IP address in a 10-minute window, counted atomically before the password check. A success clears the email counter and refunds its own IP attempt, but never wipes earlier failures from that IP.
- Admin login: 3 attempts per IP per 10 minutes (was 5 per 15). The 3-wrong-codes-per-day rule is unchanged.
- Signup: 3 per IP per 10 minutes, so nobody can mass-create accounts.
- The 429 message now says how many minutes are left.
- Fixed a lockout bug: login used the typed email as the counter key with no prefix, so typing the admin daily-counter key as an "email" three times would close admin login for the day. Every key now has a prefix (`email:`, `login-ip:`, `signup-ip:`, `admin-ip:`) and login rejects anything that is not an email.
- `readJson` now rejects bodies over 64 KB, nesting deeper than 5, non-object bodies, and any key that MongoDB could read as an operator or path (`$...`, `a.b`) or a prototype key. This is defense in depth: routes already coerced every value.

## Notes
- The database is MongoDB, so classic SQL injection does not apply; the equivalent risk is operator injection (`{"email": {"$ne": null}}`), which is now refused at parsing and was already neutralized by `String(...)` coercion.
- Old `login_failures` docs keyed by bare email expire on their own through the TTL index.

## Left for the user
- Deploy the Worker (`cd worker && npx wrangler deploy`) for the new limits to take effect.
- People behind one shared IP (an office) share the 3-per-10-minute IP budget for failed logins.
