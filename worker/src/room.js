// Live messages for one intake: a Durable Object per intake holds the open
// WebSockets of the client and Garo. It stores nothing. Messages are saved in
// MongoDB by POST /intakes/:id/messages (api.js), which then calls
// /broadcast here so every open page shows them at once. The sockets carry
// only pushes from here plus "typing" notices from the pages.
//
// Who may connect is decided in api.js (handleLive) before the request gets
// here; it passes the person's side ("client" or "garo") in X-Room-Side.
// A socket is trusted for RECHECK_MS: after that it is closed with code 4000
// the next time something is sent, and the page reconnects, which checks the
// session again (so a timed-out session stops receiving messages).

import { DurableObject } from "cloudflare:workers";

const RECHECK_MS = 5 * 60000;
const SIDES = ["client", "garo"];

export class IntakeRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answered without waking the object, so keep-alive pings cost nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/broadcast" && request.method === "POST") {
      this.send(await request.json());
      return new Response("ok");
    }
    if (pathname === "/connect" && request.headers.get("Upgrade") === "websocket") {
      const side = request.headers.get("X-Room-Side");
      if (!SIDES.includes(side)) return new Response("Bad side", { status: 400 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [side]);
      server.serializeAttachment({ side, since: Date.now() });
      this.sendPresence();
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Not found", { status: 404 });
  }

  // Sends an event to every socket (or only those on one side), closing the
  // ones that are due for a session check instead.
  send(event, side, except) {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets(side)) {
      if (ws === except) continue;
      const info = ws.deserializeAttachment() || {};
      try {
        if (Date.now() - (info.since || 0) > RECHECK_MS) ws.close(4000, "recheck");
        else ws.send(data);
      } catch {}
    }
  }

  // Who has the conversation open, so each side can see if the other is there.
  sendPresence(closing) {
    const online = {};
    for (const side of SIDES) online[side] = this.ctx.getWebSockets(side).some((ws) => ws !== closing);
    this.send({ type: "presence", online }, undefined, closing);
  }

  webSocketMessage(ws, data) {
    if (typeof data !== "string" || data.length > 100) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event.type !== "typing") return;
    const { side } = ws.deserializeAttachment() || {};
    const other = side === "garo" ? "client" : "garo";
    this.send({ type: "typing", from: side }, other);
  }

  webSocketClose(ws) {
    this.sendPresence(ws);
    try { ws.close(1000, "closed"); } catch {}
  }

  webSocketError(ws) {
    this.sendPresence(ws);
  }
}
