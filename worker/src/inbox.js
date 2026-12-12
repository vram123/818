// Garo's inbox: every conversation with a client in one list, newest
// unread first, plus his reply templates. Garo only. The list is polled by
// the page, with ?passive=1 so polling never keeps an idle session alive.

import { HttpError, readJson, requireUser, toId, toText, escapeRegex } from "./http.js";
import { enrichCases, NOT_ARCHIVED } from "./cases.js";
import { looksSensitive } from "./intake.js";

const SNIPPET = 140;
const LIST_MAX = 150;

async function conversations(db, url) {
  const params = url.searchParams;
  const hide = params.get("tests") === "1" ? {} : { isTest: { $ne: true } };
  const q = (params.get("q") || "").trim().slice(0, 100);
  const match = { caseId: { $exists: true } };
  if (q) {
    // A match on the client, the case title or any message text.
    const re = new RegExp(escapeRegex(q), "i");
    const users = await db.collection("users").find({ $or: [{ name: re }, { email: re }, { phone: re }] }, { projection: { _id: 1 } }).limit(500).toArray();
    const [byClient, byTitle, byText] = await Promise.all([
      db.collection("cases").distinct("_id", { userId: { $in: users.map((u) => u._id) } }),
      db.collection("cases").distinct("_id", { title: re }),
      db.collection("messages").distinct("caseId", { body: re }),
    ]);
    match.caseId = { $in: [...byClient, ...byTitle, ...byText] };
  }
  const threads = await db.collection("messages").aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    { $group: {
      _id: "$caseId",
      lastAt: { $first: "$createdAt" },
      lastFrom: { $first: "$from" },
      lastBody: { $first: "$body" },
      count: { $sum: 1 },
      unread: { $sum: { $cond: [{ $and: [{ $eq: ["$from", "client"] }, { $not: ["$readAt"] }] }, 1, 0] } },
    } },
    { $sort: { lastAt: -1 } },
    { $limit: 1000 },
  ]).toArray();
  const byCase = new Map(threads.map((t) => [t._id.toString(), t]));
  const docs = await db.collection("cases").find({ _id: { $in: threads.map((t) => t._id) }, ...NOT_ARCHIVED, ...hide }).toArray();
  let list = (await enrichCases(db, docs)).map((c) => {
    const t = byCase.get(c.id);
    return { ...c, last: { at: t.lastAt, from: t.lastFrom, snippet: t.lastBody.slice(0, SNIPPET) }, messageCount: t.count };
  });
  const filter = params.get("filter");
  if (filter === "unread") list = list.filter((c) => c.unread > 0);
  if (filter === "waiting") list = list.filter((c) => c.clientWaiting);
  list.sort((a, b) => (b.unread > 0) - (a.unread > 0) || new Date(b.last.at) - new Date(a.last.at));
  return list;
}

async function inbox({ db, request, url, env }) {
  await requireUser(db, request, env, "admin", { touch: url.searchParams.get("passive") !== "1" });
  const list = await conversations(db, url);
  return [{ conversations: list.slice(0, LIST_MAX), total: list.length }, 200];
}

// Unread client messages on live, non-test cases: the badge on the Inbox link.
async function unreadCount({ db, request, url, env }) {
  await requireUser(db, request, env, "admin", { touch: url.searchParams.get("passive") !== "1" });
  const hidden = await db.collection("cases").distinct("_id", { $or: [{ archivedAt: { $exists: true } }, { isTest: true }] });
  const unread = await db.collection("messages").countDocuments({ from: "client", readAt: { $exists: false }, caseId: { $exists: true, $nin: hidden } });
  return [{ unread }, 200];
}

// ---------- Reply templates ----------
// Placeholders such as {{first_name}} are filled in by the page when Garo
// inserts a template; the stored body keeps them as written.

function publicTemplate(t) {
  return { id: t._id.toString(), name: t.name, category: t.category || "", body: t.body, updatedAt: t.updatedAt || t.createdAt };
}

function templateFields(b, partial) {
  const out = {};
  if (!partial || "name" in b) out.name = toText(b.name, 100, "template name", { required: true });
  if (!partial || "category" in b) out.category = toText(b.category, 50, "category");
  if (!partial || "body" in b) {
    out.body = toText(b.body, 2000, "template text", { required: true });
    if (looksSensitive(out.body)) throw new HttpError(400, "Please do not put Social Security, bank or account numbers in templates.");
  }
  return out;
}

async function listTemplates({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const docs = await db.collection("messageTemplates").find({}).sort({ category: 1, name: 1 }).limit(500).toArray();
  return [{ templates: docs.map(publicTemplate) }, 200];
}

async function createTemplate({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const doc = { ...templateFields(await readJson(request), false), createdAt: new Date() };
  const { insertedId } = await db.collection("messageTemplates").insertOne(doc);
  doc._id = insertedId;
  return [{ template: publicTemplate(doc) }, 201];
}

async function updateTemplate({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const set = templateFields(await readJson(request), true);
  if (!Object.keys(set).length) throw new HttpError(400, "Nothing to change.");
  const doc = await db.collection("messageTemplates").findOneAndUpdate(
    { _id: toId(ObjectId, params.id, "Template not found.") },
    { $set: { ...set, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!doc) throw new HttpError(404, "Template not found.");
  return [{ template: publicTemplate(doc) }, 200];
}

async function deleteTemplate({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const res = await db.collection("messageTemplates").deleteOne({ _id: toId(ObjectId, params.id, "Template not found.") });
  if (!res.deletedCount) throw new HttpError(404, "Template not found.");
  return [{ ok: true }, 200];
}

export const routes = [
  ["GET", /^\/admin\/inbox$/, inbox],
  ["GET", /^\/admin\/inbox\/unread$/, unreadCount],
  ["GET", /^\/admin\/templates$/, listTemplates],
  ["POST", /^\/admin\/templates$/, createTemplate],
  ["PATCH", /^\/admin\/templates\/(?<id>[^/]+)$/, updateTemplate],
  ["DELETE", /^\/admin\/templates\/(?<id>[^/]+)$/, deleteTemplate],
];
