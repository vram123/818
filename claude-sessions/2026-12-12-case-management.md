# 2026-12-12: Case management for Garo's admin page

## Goal

Turn the admin page into a client-management system: one case pipeline for every request, a dashboard, a unified inbox, a full client file, internal notes and tasks, a document checklist (no file storage), email notifications and two-factor admin login. Phases 7 to 10 of the brief (solutions, automations, billing, search and audit log) are on hold until review.

## Changes

- Phase 0: request helpers moved to `worker/src/http.js`; a migration runner (`npm run migrate -- status|plan|up|down`) with additive, reversible migrations; `node:test` tests (`npm test`) that only run against a local `_test` database; `users.isTest` for test accounts (migration 001).
- Phase 1: `cases` and `caseEvents`. Every intake form and consultation request is a case with one status; migration 002 backfills existing ones (nothing mapped to closed, unclear ones to the earlier status, client-waiting kept). Replaced forms are archived, not deleted. Cases board and list replace Intake forms and Manage forms.
- Phase 2: dashboard with counters, oldest unanswered, deadlines, recent activity, from one request.
- Phase 3: inbox with unread counts, filters, search and reply templates; read receipts on messages.
- Phase 4: client file with editable contact details, tabs, Block, Archive (soft delete) and Permanently delete (typed email). Delete & block left the nav; blocked clients are under Settings.
- Phase 5: internal notes and tasks, with a test that they never reach a client.
- Phase 6 (checklist only): document requests, an upload link per case, client "I sent this", accept or send back, reminders, checklist templates (migration 003 adds three starters).
- Email notifications through Resend: only "You have a new message from Garo" and a link.
- Two-factor admin login with an authenticator app and recovery codes.

## Notes

- Garo is still the only admin; there are no staff roles or assignees.
- Tested with 44 API tests and headless-browser checks of every admin view, against local databases only.

## Left for the user

- Review the backup location and the dry-run counts, then approve running migrations 001 to 003 on the real database.
- Create a Resend account, add the domain, add its DNS records in Cloudflare, and set the `RESEND_API_KEY` Worker secret.
- Deploy the Worker after the migrations run; test two-factor setup in Settings.
