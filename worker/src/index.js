// 818 Accounting Serve API (Cloudflare Worker)
//   POST /chat      Taxo chat assistant (Gemini), see chat.js
//   /auth/*, /intake, /intakes/*, /consultation, /consultations/*, /admin/*   client portal, see api.js
//   /intakes/:id/live, /consultations/:id/live   WebSocket for live client and Garo messages, see room.js

import { handleChat } from "./chat.js";
import { handleApi, handleLive } from "./api.js";
import { handleDbHealth } from "./health.js";

export { IntakeRoom } from "./room.js";

export default {
  async fetch(request, env, ctx) {
    const { pathname, hostname } = new URL(request.url);
    if (pathname === "/chat") return handleChat(request, env);
    if (request.headers.get("Upgrade") === "websocket") return handleLive(request, env, ctx);
    // Database check for local development only (wrangler dev on localhost);
    // in production this path is a plain 404.
    const local = hostname === "localhost" || hostname === "127.0.0.1";
    if (local && pathname === "/health/db" && request.method === "GET") return handleDbHealth(env);
    return handleApi(request, env, ctx);
  },
};
