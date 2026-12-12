// Conversations between a client and Garo. Each belongs to one case and is
// reached by the path of what started it: /intakes/:id, /consultations/:id
// or, for cases Garo opened by hand, /cases/:id. Messages are keyed by that
// id (intakeId, consultationId or caseId) and always carry caseId too.

import { HttpError, toId } from "./http.js";
import { SOURCES, SOURCE_FOR_KIND, ensureCase, NOT_ARCHIVED } from "./cases.js";
import { logEvent } from "./events.js";
import { claimMessageNotification } from "./email.js";

// The conversation a message route is about: { _id, userId, field, caseDoc }.
// _id names the live room as well. Clients reach only their own conversations
// on current (not archived) forms and cases; anything else is a plain 404.
// Garo reaches any.
export async function threadFor(db, ObjectId, user, kind, id) {
  const source = SOURCE_FOR_KIND[kind];
  if (!source) throw new HttpError(404, "Not found.");
  const missing = kind === "intakes" ? "Intake not found." : kind === "consultations" ? "Consultation not found." : "Case not found.";
  const _id = toId(ObjectId, id, missing);
  const mine = user.role === "admin" ? {} : { userId: user._id, ...NOT_ARCHIVED };
  if (source === "manual") {
    const caseDoc = await db.collection("cases").findOne({ _id, ...mine });
    if (!caseDoc) throw new HttpError(404, missing);
    // A form's case is reached by the form's path, so its room and messages match.
    if (caseDoc.source !== "manual") return { _id: caseDoc.sourceId, userId: caseDoc.userId, field: SOURCES[caseDoc.source].field, caseDoc };
    return { _id: caseDoc._id, userId: caseDoc.userId, field: "caseId", caseDoc };
  }
  const doc = await db.collection(kind).findOne({ _id, ...mine });
  if (!doc) throw new HttpError(404, missing);
  const caseDoc = await ensureCase(db, source, doc);
  return { _id: doc._id, userId: doc.userId, field: SOURCES[source].field, caseDoc };
}

export function sideOf(user) {
  return user.role === "admin" ? "garo" : "client";
}

export function publicMessage(doc) {
  return { id: doc._id.toString(), from: doc.from, body: doc.body, createdAt: doc.createdAt, readAt: doc.readAt || null };
}

export function room(env, threadId) {
  return env.ROOMS.get(env.ROOMS.idFromName(String(threadId)));
}

// Saves a message and does everything that goes with it: the case's activity
// dates and "client waiting" flag, the activity log, the live push to open
// pages, and (for Garo's messages) the client's email notification. Returns
// { message, notify }; pass notify to ctx.waitUntil.
export async function postMessage(db, env, thread, from, body, { automated = false } = {}) {
  const now = new Date();
  const doc = {
    [thread.field]: thread._id,
    caseId: thread.caseDoc._id,
    userId: thread.userId,
    from,
    direction: from === "client" ? "inbound" : "outbound",
    body,
    createdAt: now,
  };
  if (automated) doc.automated = true;
  const { insertedId } = await db.collection("messages").insertOne(doc);
  doc._id = insertedId;
  const caseUpdate = from === "client"
    ? { lastClientActivityAt: now, clientWaiting: true, updatedAt: now }
    : { lastAdminActivityAt: now, clientWaiting: false, updatedAt: now };
  await db.collection("cases").updateOne({ _id: thread.caseDoc._id }, { $set: caseUpdate });
  // Garo answering means he has read what the client sent.
  if (from === "garo") {
    await db.collection("messages").updateMany({ caseId: thread.caseDoc._id, from: "client", readAt: { $exists: false } }, { $set: { readAt: now } });
  }
  await logEvent(db, thread.caseDoc, "message_sent", from === "client" ? "client" : automated ? "system" : "garo", { from, automated });
  const message = publicMessage(doc);
  if (env.ROOMS) {
    try {
      await room(env, thread._id).fetch("https://room/broadcast", { method: "POST", body: JSON.stringify({ type: "message", message }) });
    } catch (e) {
      // Saved anyway; the other side sees it when their page catches up.
      console.error("Could not push message", e);
    }
  }
  let notify = null;
  if (from === "garo") {
    notify = await claimMessageNotification(db, env, thread.caseDoc);
    if (notify) await logEvent(db, thread.caseDoc, "notification_sent", "system", { kind: "new_message" });
  }
  return { message, notify };
}

// How many messages each intake form or consultation (field is "intakeId"
// or "consultationId") has and who sent the last one, so Garo's lists can
// flag the ones where the client is waiting for an answer.
export async function threadSummary(db, field, docs) {
  const threads = new Map();
  const summary = await db.collection("messages").aggregate([
    { $match: { [field]: { $in: docs.map((d) => d._id) } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: "$" + field, count: { $sum: 1 }, lastFrom: { $first: "$from" }, lastAt: { $first: "$createdAt" } } },
  ]).toArray();
  for (const t of summary) threads.set(t._id.toString(), { count: t.count, lastFrom: t.lastFrom, lastAt: t.lastAt });
  return threads;
}

