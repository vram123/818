# Live messages between client and Garo

## Goal

Add a live, WebSocket-style chat between a client and Garo under each intake form.

## Changes

- `worker/src/room.js` (new): `IntakeRoom` Durable Object, one per intake. Holds the open WebSockets (hibernation API), pushes `message`, `typing` and `presence` events, answers `ping` with `pong` without waking up, and closes sockets older than 5 minutes (code 4000) so the page reconnects and the session is checked again.
- `worker/src/api.js`: `GET|POST /intakes/:id/messages` and `handleLive` for the `/intakes/:id/live` upgrade (Origin, session and ownership checked before the socket reaches the room). Messages use the same size and sensitive-number rules as comments, with a limit of 20 per minute per side. A new form deletes the old form's messages. `GET /admin/intakes` adds a message count and who sent the last one.
- `worker/src/auth.js`: `currentUser(..., { touch: false })` checks a session without extending it, so reconnects and catch-ups do not defeat the 10 minute idle timeout.
- `worker/src/index.js`, `wrangler.toml`: export the Durable Object, `ROOMS` binding and `v1` migration; WebSocket upgrades are routed to `handleLive`. `db.js`: index on `messages`.
- `src/js/portal.js`: `messagesSection` (chat bubbles, Enter to send, typing notice, "Garo is here now" status, reconnect with backoff). Shown under the form on the dashboard; on the admin page each card has an "Open messages" button and a "Client waiting" badge.
- CSP `connect-src` on the five portal pages now allows the `ws://` and `wss://` API origins. Styles in `styles.css`. Dashboard warning mentions messages are deleted with a replaced form.

## Notes

Tested end to end against a throwaway local MongoDB: live push, refusal for another client and a foreign origin, sensitive-number rejection, catch-up with `after`, and deletion on form replacement. The admin side was not tested in a browser (it needs the admin login).

## Left for the user

- The first `npx wrangler deploy` after this creates the Durable Object (migration `v1`); Durable Objects need the Workers Paid plan, which signup already requires.
- Try it in two browsers locally: one logged in as a client on `dashboard.html`, one as Garo on `admin.html`.
