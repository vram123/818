# 2026-11-28: Taxo chat not answering

## Goal

Find out why the Taxo chat widget was not replying, and fix it.

## Cause

The first model in `MODELS` (`gemini-3.8-flash`) was overloaded. With the full system prompt it did not return a quick 503; the request hung for more than 100 seconds. `worker/src/chat.js` had no timeout, so it never moved on to the fallback models, which answer in about a second. Each chat message took a minute or more, or never finished.

## Changes

- `worker/src/chat.js`: every Gemini attempt now has a 12 second limit (`MODEL_TIMEOUT_MS`, via `AbortSignal.timeout`). A timeout or network error is logged and the next model is tried. If every model fails, the Worker returns 502 and the widget shows its fallback message.

## Notes

- While `gemini-3.8-flash` is overloaded, a reply takes about 13 seconds (the 12 second wait plus the fallback). Once it recovers, replies are fast again.
- The local dev server had been started with plain `wrangler dev`, which reads `worker/.dev.vars`. It was restarted with `npm run dev`, which reads the root `.env`.

## Left for the user

- Nothing required. If slow replies keep happening, put `gemini-3.5-flash-lite` first in `MODELS`, or lower `MODEL_TIMEOUT_MS`.
