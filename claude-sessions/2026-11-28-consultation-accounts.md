# Free consultation saves to an account

## Goal
On the last step of the Free Consultation ("Where can Garo reach you?"), save the visitor's answers and have them create an account or log in.

## Changes
- `pages/consultation.html`: the contact step has a Create account / I have an account toggle, password fields, and a "Logged in as" note for clients who are already logged in. The done screen has a saved version with a Go to Your Portal button.
- `src/js/consultation.js`: account modes (signup, login, already logged in, and email when the portal is off), signs up or logs in, then sends the answers to `POST /consultation`. A signup with an email that already has an account switches to the login form.
- `worker/src/consultation.js` (new): validation for the consultation answers.
- `worker/src/api.js`: `POST /consultation`, `GET /consultation` (clients), `GET /admin/consultations` (Garo). One consultation per client; a new one replaces the old.
- `worker/src/db.js`: indexes for the `consultations` collection.
- `pages/dashboard.html`, `pages/admin.html`, `src/js/portal.js`: show the saved consultation to the client and all requests to Garo.
- `src/css/styles.css`: small styles for the account step.

## Notes
- Tested the API against a local Mongo: saving, the SSN check on notes, bad answers, and clients blocked from the admin list.
- The live site still has an empty `API_BASE`, so there it keeps the old email behavior until the Worker is deployed.

## Left for the user
- Try the questionnaire in a browser at http://localhost:8000/pages/consultation.html with the Worker running.
- Redeploy the Worker (`npx wrangler deploy`) when ready.

## Follow-up: two buttons on the last step
- "Send to Garo" became **Email Garo** (opens the email app, as before).
- Above it, **Create Account to Save Your Info**, with the line "Save your answers, view your tax info anytime, and discuss more with Garo." Its first click shows the password fields and the Create account / I have an account toggle; the next click creates the account (or logs in) and saves. Logged-in clients save in one click.
- On phones the buttons stack full width. When the portal is off, only Email Garo shows.

## Follow-up: one button
- Removed Email Garo. The last step has only **Create Account to Save Your Info**, with the account fields showing right away; it creates the account (or logs in) and saves every answer.
- While the portal is off on the live site, the account fields are hidden and the button reads Send to Garo (email), so the page still works there.

## Follow-up: button goes to signup, dashboard saves
- The button did nothing useful when the local Worker was not running, and the dashboard code that shows the saved request had never been added (an edit silently missed).
- New flow: the button keeps the answers in sessionStorage and opens signup.html (name and email filled in, Log in link goes to the dashboard). After signup or login, the dashboard saves the answers to the account and shows them under "Your free consultation request".
- The password fields and account toggle were removed from the consultation page.
- Tested the whole flow in headless Chrome against a local Mongo: questionnaire, signup, dashboard showing the saved answers.

## Follow-up: chat with Garo about the consultation
- The button looked dead in the browser because it still had the old `consultation.js` cached, which looked for the removed password fields and threw. The consultation and portal pages now load their scripts with `?v=20261128`; bump it when those scripts change.
- Messages were only possible on an intake form, so a client who only did the consultation could not reach Garo. Consultations now have their own conversation: `GET|POST /consultations/:id/messages` and the WebSocket `/consultations/:id/live`, same rules as intake messages. Messages are stored with `consultationId` and deleted when a newer consultation replaces the old one.
- Dashboard: the consultation card has a "Messages with Garo" box. Admin page: each consultation card has an "Open messages" button and a "Client waiting" badge.
- Tested in headless Chrome against a local Mongo: questionnaire, signup, dashboard with the saved answers and a live chat (message sent); and the existing-account path (signup page, Log in link, dashboard). Garo's side was not tested in the browser.

## Left for the user
- Redeploy the Worker (`cd worker && npx wrangler deploy`) so the new message routes exist in production.
