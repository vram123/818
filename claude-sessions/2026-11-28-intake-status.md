# 2026-11-28: Client dashboard status tracker, single intake form and editing

## Goal

When a client logs in, show where their intake stands, warn that a new intake form replaces the old one, and let them edit the form they sent.

## Changes

- `pages/dashboard.html`, `src/js/portal.js`, `src/css/styles.css`: the dashboard now shows, in order:
  - a Status tracker with four steps: Take the form, Received by Garo, Garo answers, Final solution (done steps are green, the current one is blue; stacks vertically on phones);
  - "If you need immediate answers, please call Garo right away at 310-941-1144";
  - an amber warning above the New Intake Form button (only when the client already has a form) saying the old form is deleted when a new one is sent;
  - "Your intake form" (singular) with an Edit button.
- `pages/intake.html` via `portal.js`: `intake.html?edit=1` fills the form with the saved answers, retitles it "Edit your intake form", and saves with "Save Changes". The dashboard then shows "Your changes were saved."
- `worker/src/api.js`:
  - `POST /intake` saves the new form, then deletes the client's older ones.
  - New `PUT /intake` edits the current form and sets `updatedAt`; its status is kept.
  - `GET /intake` now returns `{ intake }` (one form or null) instead of a list.
  - Statuses are now `new`, `reviewed`, `answered`, `final`. Existing `new` and `reviewed` records keep working without a migration.
  - Garo's status changes set `statusChangedAt`, so `updatedAt` only means the client edited.
- `pages/admin.html`: one filter per stage plus All, and a stage dropdown on each form instead of the old Mark reviewed toggle. Cards show "edited <date>" when a client changed their answers.
- `CLAUDE.md`: routes and the intake lifecycle.

## Notes

- Tested against a throwaway local MongoDB (Docker), not Atlas: two sends leave one form, an edit is saved and keeps the status, SSN-like notes are still rejected on edit, CORS allows PUT, and the dashboard and edit page were checked in headless Chrome at desktop and phone widths.
- "Garo answers" is a status only. Garo still replies by phone or email; there is no message box in the portal.

## Left for the user

- Clients with several older forms keep them until they send a new one; the dashboard shows only the newest.
- If you want Garo to see when a client edits a form after it was answered, that could move the status back to "Received by Garo". Right now it only shows "edited <date>".
