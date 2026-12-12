// Cases: every request a client makes (an intake form, a free consultation
// request, or one Garo opens by hand) becomes one case with one status, so
// Garo works from a single pipeline. A case points back at what started it
// (source + sourceId) and keeps the activity dates the dashboard and inbox
// need. Garo only, except myCases, which gives a client the few fields of
// their own open cases that they may see.

import { HttpError, readJson, requireUser, toId, toText, toChoice, toBool, toDay, toInt, escapeRegex, laDay, addDays } from "./http.js";
import { logEvent, publicEvent } from "./events.js";

// In pipeline order, then the two side states.
export const CASE_STATUSES = ["new", "contacted", "consult_booked", "docs_needed", "in_progress", "solution_delivered", "closed", "on_hold", "declined"];
export const DONE_STATUSES = ["closed", "declined"];
export const PRIORITIES = ["low", "normal", "high"];

// Where each kind of case comes from and where its conversation lives.
// Messages are keyed by the source's id (intakeId, consultationId), or by the
// case's own id for manual cases, and always carry caseId as well.
export const SOURCES = {
  intake_form: { collection: "intakes", field: "intakeId", path: "/intakes/" },
  free_consultation: { collection: "consultations", field: "consultationId", path: "/consultations/" },
  manual: { collection: null, field: "caseId", path: "/cases/" },
};
export const SOURCE_FOR_KIND = { intakes: "intake_form", consultations: "free_consultation", cases: "manual" };

// The four-step tracker on the client's dashboard still reads intake.status.
// A case status moves it to the matching step, never backwards (see
// syncIntakeStage). on_hold and declined leave it where it is.
const STAGES = ["new", "reviewed", "answered", "final"];
export const STAGE_FOR_STATUS = {
  new: "new",
  contacted: "reviewed",
  consult_booked: "reviewed",
  docs_needed: "reviewed",
  in_progress: "answered",
  solution_delivered: "final",
  closed: "final",
};
// The other way, for the older PATCH /admin/intakes/:id { status } route.
export const STATUS_FOR_STAGE = { new: "new", reviewed: "contacted", answered: "in_progress", final: "solution_delivered" };

const TITLE_MAX = 200;
const URL_MAX = 500;
const PAGE_MAX = 200;

export function caseTitle(source, doc) {
  if (source === "intake_form") return `${doc.answers?.taxYear ?? ""} tax return`.trim();
  if (source === "free_consultation") return "Free consultation";
  return "Case";
}

// What the client wants help with, from the answers that started the case.
export function helpWanted(source, doc) {
  if (!doc || !doc.answers) return [];
  if (source === "intake_form") return doc.answers.services || [];
  if (source === "free_consultation") return doc.answers.help || [];
  return [];
}

export function threadPath(c) {
  return c.source === "manual" ? "/cases/" + c._id : SOURCES[c.source].path + c.sourceId;
}

const live = { archivedAt: { $exists: false } };
export const NOT_ARCHIVED = live;

// The case for an intake form or consultation, created the first time it is
// needed. The unique index on { source, sourceId } makes this safe to run
// twice at once and keeps the backfill (migrations/002) from duplicating.
export async function ensureCase(db, source, doc, { status = "new", actor = "client" } = {}) {
  const cases = db.collection("cases");
  const existing = await cases.findOne({ source, sourceId: doc._id });
  if (existing) return existing;
  const user = await db.collection("users").findOne({ _id: doc.userId }, { projection: { isTest: 1 } });
  const now = new Date();
  const created = doc.createdAt || now;
  const caseDoc = {
    userId: doc.userId,
    source,
    sourceId: doc._id,
    title: caseTitle(source, doc),
    status,
    priority: "normal",
    taxYear: doc.answers?.taxYear ?? null,
    deadline: doc.deadline || null,
    clientWaiting: false,
    isTest: Boolean(user && user.isTest),
    createdAt: created,
    updatedAt: now,
    lastClientActivityAt: created,
  };
  if (doc.archivedAt) caseDoc.archivedAt = doc.archivedAt;
  try {
    const { insertedId } = await cases.insertOne(caseDoc);
    caseDoc._id = insertedId;
  } catch (e) {
    if (e.code === 11000) return cases.findOne({ source, sourceId: doc._id });
    throw e;
  }
  await logEvent(db, caseDoc, "created", actor, { source });
  return caseDoc;
}

// Archives the cases of replaced forms (a client sending a new intake form
// or consultation request keeps the old one for history, hidden).
export async function archiveCasesOf(db, source, sourceIds, reason) {
  if (!sourceIds.length) return;
  const docs = await db.collection("cases").find({ source, sourceId: { $in: sourceIds }, ...live }).toArray();
  if (!docs.length) return;
  const now = new Date();
  await db.collection("cases").updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $set: { archivedAt: now, updatedAt: now } });
  await Promise.all(docs.map((d) => logEvent(db, d, "archived", "system", { reason })));
}

// Moves the client's dashboard tracker forward to match the case status.
export async function syncIntakeStage(db, caseDoc) {
  if (caseDoc.source !== "intake_form") return;
  const stage = STAGE_FOR_STATUS[caseDoc.status];
  if (!stage) return;
  const intake = await db.collection("intakes").findOne({ _id: caseDoc.sourceId }, { projection: { status: 1 } });
  if (!intake || STAGES.indexOf(intake.status) >= STAGES.indexOf(stage)) return;
  await db.collection("intakes").updateOne({ _id: intake._id }, { $set: { status: stage, statusChangedAt: new Date() } });
}

export function publicCase(c) {
  return {
    id: c._id.toString(),
    clientId: c.userId.toString(),
    source: c.source,
    sourceId: c.sourceId ? c.sourceId.toString() : null,
    title: c.title,
    status: c.status,
    priority: c.priority || "normal",
    taxYear: c.taxYear ?? null,
    deadline: c.deadline || null,
    uploadLink: c.uploadLink || "",
    clientWaiting: Boolean(c.clientWaiting),
    isTest: Boolean(c.isTest),
    archivedAt: c.archivedAt || null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt || null,
    closedAt: c.closedAt || null,
    lastClientActivityAt: c.lastClientActivityAt || null,
    lastAdminActivityAt: c.lastAdminActivityAt || null,
    thread: threadPath(c),
  };
}

// Adds the client, what they want help with and the unread message count to
// a page of cases, in a fixed number of queries whatever the page size.
export async function enrichCases(db, docs) {
  if (!docs.length) return [];
  const userIds = [...new Map(docs.map((d) => [d.userId.toString(), d.userId])).values()];
  const intakeIds = docs.filter((d) => d.source === "intake_form").map((d) => d.sourceId);
  const consultIds = docs.filter((d) => d.source === "free_consultation").map((d) => d.sourceId);
  const [users, intakes, consults, unread, required] = await Promise.all([
    db.collection("users").find({ _id: { $in: userIds } }, { projection: { name: 1, email: 1, phone: 1, deletedAt: 1 } }).toArray(),
    db.collection("intakes").find({ _id: { $in: intakeIds } }, { projection: { "answers.services": 1 } }).toArray(),
    db.collection("consultations").find({ _id: { $in: consultIds } }, { projection: { "answers.help": 1, "answers.phone": 1 } }).toArray(),
    db.collection("messages").aggregate([
      { $match: { caseId: { $in: docs.map((d) => d._id) }, from: "client", readAt: { $exists: false } } },
      { $group: { _id: "$caseId", count: { $sum: 1 } } },
    ]).toArray(),
    db.collection("documentRequests").aggregate([
      { $match: { caseId: { $in: docs.map((d) => d._id) }, required: true, status: { $in: ["requested", "rejected"] } } },
      { $group: { _id: "$caseId", count: { $sum: 1 } } },
    ]).toArray(),
  ]);
  const byId = (list) => new Map(list.map((x) => [x._id.toString(), x]));
  const userMap = byId(users), intakeMap = byId(intakes), consultMap = byId(consults), unreadMap = byId(unread), missingMap = byId(required);
  return docs.map((d) => {
    const u = userMap.get(d.userId.toString());
    const source = d.source === "intake_form" ? intakeMap.get(String(d.sourceId)) : d.source === "free_consultation" ? consultMap.get(String(d.sourceId)) : null;
    return {
      ...publicCase(d),
      client: u ? { id: u._id.toString(), name: u.name, email: u.email, phone: u.phone || source?.answers?.phone || "", archived: Boolean(u.deletedAt) } : null,
      helpWanted: helpWanted(d.source, source),
      unread: unreadMap.get(d._id.toString())?.count || 0,
      docsMissing: missingMap.get(d._id.toString())?.count || 0,
    };
  });
}

// ---------- Filters shared by the case list and the dashboard ----------

// Named queues, each one of the dashboard's counters.
export function queueFilter(queue, today = laDay()) {
  const open = { status: { $nin: DONE_STATUSES } };
  switch (queue) {
    case "new":
      return { status: "new" };
    case "waiting_on_me":
      return { ...open, clientWaiting: true };
    case "waiting_on_client":
      // Garo spoke last (and the client has not answered), or he asked for documents.
      return {
        ...open,
        clientWaiting: { $ne: true },
        $or: [
          { status: "docs_needed" },
          { lastAdminActivityAt: { $exists: true }, $expr: { $gt: ["$lastAdminActivityAt", { $ifNull: ["$lastClientActivityAt", new Date(0)] }] } },
        ],
      };
    case "solutions_due":
      return { status: { $nin: [...DONE_STATUSES, "solution_delivered"] }, deadline: { $ne: null, $lte: addDays(today, 7) } };
    default:
      return null;
  }
}

async function casesWithMissingDocs(db) {
  return db.collection("documentRequests").distinct("caseId", { required: true, status: { $in: ["requested", "rejected"] } });
}

// The filter for GET /admin/cases from its query string. Archived cases and
// test records are hidden unless asked for.
export async function caseFilter(db, params, ObjectId) {
  const filter = {};
  const and = [];
  if (params.get("archived") !== "1") Object.assign(filter, live);
  if (params.get("tests") !== "1") filter.isTest = { $ne: true };
  const statuses = (params.get("status") || "").split(",").filter((s) => CASE_STATUSES.includes(s));
  if (statuses.length) and.push({ status: { $in: statuses } });
  const priority = params.get("priority");
  if (PRIORITIES.includes(priority)) filter.priority = priority;
  const source = params.get("source");
  if (SOURCES[source]) filter.source = source;
  if (params.get("client")) filter.userId = toId(ObjectId, params.get("client"), "Client not found.");
  const queue = params.get("queue");
  if (queue === "docs_missing") and.push({ _id: { $in: await casesWithMissingDocs(db) }, status: { $nin: DONE_STATUSES } });
  else if (queueFilter(queue)) and.push(queueFilter(queue));
  const q = (params.get("q") || "").trim().slice(0, 100);
  if (q) {
    const re = new RegExp(escapeRegex(q), "i");
    const users = await db.collection("users").find({ $or: [{ name: re }, { email: re }, { phone: re }] }, { projection: { _id: 1 } }).limit(500).toArray();
    and.push({ $or: [{ userId: { $in: users.map((u) => u._id) } }, { title: re }] });
  }
  if (and.length) filter.$and = and;
  return filter;
}

const SORTS = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  updated: { updatedAt: -1 },
  deadline: { deadline: 1, createdAt: 1 },
  waiting: { clientWaiting: -1, lastClientActivityAt: 1 },
};

// ---------- Routes ----------

async function listCases({ db, ObjectId, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const params = url.searchParams;
  const filter = await caseFilter(db, params, ObjectId);
  const limit = toInt(params.get("limit"), 1, PAGE_MAX, 50);
  const offset = toInt(params.get("offset"), 0, 100000, 0);
  const sort = SORTS[params.get("sort")] || SORTS.newest;
  const [docs, total] = await Promise.all([
    db.collection("cases").find(filter).sort({ ...sort, _id: -1 }).skip(offset).limit(limit).toArray(),
    db.collection("cases").countDocuments(filter),
  ]);
  return [{ cases: await enrichCases(db, docs), total, offset, nextOffset: offset + docs.length < total ? offset + docs.length : null }, 200];
}

export async function findCase(db, ObjectId, id) {
  const doc = await db.collection("cases").findOne({ _id: toId(ObjectId, id, "Case not found.") });
  if (!doc) throw new HttpError(404, "Case not found.");
  return doc;
}

// Everything on one case for Garo's case page. Notes, tasks and the document
// checklist are added by those modules through CASE_DETAIL_PARTS.
export const CASE_DETAIL_PARTS = [];

async function getCase({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const doc = await findCase(db, ObjectId, params.id);
  const [enriched] = await enrichCases(db, [doc]);
  const sourceDoc = doc.source === "manual" ? null : await db.collection(SOURCES[doc.source].collection).findOne({ _id: doc.sourceId });
  const [events, comments] = await Promise.all([
    db.collection("caseEvents").find({ caseId: doc._id }).sort({ createdAt: -1 }).limit(200).toArray(),
    db.collection("comments").find({ userId: doc.userId }).sort({ createdAt: 1 }).toArray(),
  ]);
  const body = {
    case: enriched,
    source: sourceDoc ? {
      id: sourceDoc._id.toString(),
      kind: doc.source,
      createdAt: sourceDoc.createdAt,
      updatedAt: sourceDoc.updatedAt || null,
      status: sourceDoc.status || null,
      deadline: sourceDoc.deadline || null,
      archivedAt: sourceDoc.archivedAt || null,
      answers: sourceDoc.answers,
    } : null,
    events: events.map(publicEvent),
    comments: comments.map((c) => ({ id: c._id.toString(), body: c.body, createdAt: c.createdAt })),
  };
  for (const part of CASE_DETAIL_PARTS) Object.assign(body, await part(db, doc));
  return [body, 200];
}

const CASE_FIELDS = ["status", "priority", "title", "deadline", "uploadLink", "archived"];

// Garo changes a case: any of status, priority, title, deadline, uploadLink,
// archived. Each saves on its own and is logged.
async function updateCase({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  if (!CASE_FIELDS.some((key) => key in b)) throw new HttpError(400, "Nothing to change.");
  const doc = await findCase(db, ObjectId, params.id);
  const now = new Date();
  const set = { updatedAt: now };
  const unset = {};
  const events = [];
  if ("status" in b) {
    const status = toChoice(b.status, CASE_STATUSES, "status");
    if (status !== doc.status) {
      set.status = status;
      if (DONE_STATUSES.includes(status)) set.closedAt = now;
      else unset.closedAt = "";
      events.push(["status_changed", { from: doc.status, to: status }]);
    }
  }
  if ("priority" in b) {
    const priority = toChoice(b.priority, PRIORITIES, "priority");
    if (priority !== (doc.priority || "normal")) {
      set.priority = priority;
      events.push(["priority_changed", { from: doc.priority || "normal", to: priority }]);
    }
  }
  if ("title" in b) {
    set.title = toText(b.title, TITLE_MAX, "title", { required: true });
    events.push(["title_changed", { to: set.title }]);
  }
  if ("deadline" in b) {
    const deadline = toDay(b.deadline, "deadline");
    set.deadline = deadline;
    events.push(["deadline_changed", { to: deadline }]);
  }
  if ("uploadLink" in b) {
    const link = toText(b.uploadLink, URL_MAX, "upload link");
    if (link && !/^https:\/\/[^\s<>"']+$/i.test(link)) throw new HttpError(400, "The upload link must start with https://.");
    if (link) set.uploadLink = link;
    else unset.uploadLink = "";
    events.push(["upload_link_changed", { set: Boolean(link) }]);
  }
  if ("archived" in b) {
    const archived = toBool(b.archived, "archived");
    if (archived && !doc.archivedAt) {
      set.archivedAt = now;
      events.push(["archived", { reason: "by Garo" }]);
    } else if (!archived && doc.archivedAt) {
      unset.archivedAt = "";
      events.push(["restored", {}]);
    }
  }
  // Same values as before: nothing to save.
  if (Object.keys(set).length === 1 && !Object.keys(unset).length) return [{ case: (await enrichCases(db, [doc]))[0] }, 200];
  const update = { $set: set };
  if (Object.keys(unset).length) update.$unset = unset;
  const updated = await db.collection("cases").findOneAndUpdate({ _id: doc._id }, update, { returnDocument: "after" });
  for (const [type, payload] of events) await logEvent(db, updated, type, "garo", payload);
  if (set.status) await syncIntakeStage(db, updated);
  // The client sees the deadline on their intake card.
  if ("deadline" in set && updated.source === "intake_form") {
    await db.collection("intakes").updateOne({ _id: updated.sourceId }, set.deadline ? { $set: { deadline: set.deadline } } : { $unset: { deadline: "" } });
  }
  return [{ case: (await enrichCases(db, [updated]))[0] }, 200];
}

// A case Garo opens by hand for a client (a phone call, a referral).
async function createCase({ db, ObjectId, request, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const userId = toId(ObjectId, b.clientId, "Client not found.");
  const user = await db.collection("users").findOne({ _id: userId }, { projection: { isTest: 1, deletedAt: 1 } });
  if (!user) throw new HttpError(404, "Client not found.");
  if (user.deletedAt) throw new HttpError(400, "Restore this client before opening a case.");
  const thisYear = new Date().getUTCFullYear();
  const now = new Date();
  const doc = {
    userId,
    source: "manual",
    title: toText(b.title, TITLE_MAX, "title", { required: true }),
    status: "new",
    priority: b.priority == null ? "normal" : toChoice(b.priority, PRIORITIES, "priority"),
    taxYear: b.taxYear == null || b.taxYear === "" ? null : toInt(b.taxYear, thisYear - 10, thisYear + 1, NaN),
    deadline: null,
    clientWaiting: false,
    isTest: Boolean(user.isTest),
    createdAt: now,
    updatedAt: now,
    lastAdminActivityAt: now,
  };
  if (Number.isNaN(doc.taxYear)) throw new HttpError(400, "Please choose a valid tax year.");
  const { insertedId } = await db.collection("cases").insertOne(doc);
  doc._id = insertedId;
  await logEvent(db, doc, "created", "garo", { source: "manual" });
  return [{ case: (await enrichCases(db, [doc]))[0] }, 201];
}

// Garo has read the client's messages on this case (the inbox and the case
// page call this when a conversation is open).
async function markRead({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const doc = await findCase(db, ObjectId, params.id);
  await db.collection("messages").updateMany({ caseId: doc._id, from: "client", readAt: { $exists: false } }, { $set: { readAt: new Date() } });
  return [{ ok: true }, 200];
}

// A client's open cases, with only what they may see: the title, where to
// talk to Garo about it, the upload link and the document checklist (added
// by checklist.js through MY_CASE_PARTS). Never status details, priority,
// notes, tasks or the activity log.
export const MY_CASE_PARTS = [];

async function myCases({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const docs = await db.collection("cases").find({ userId: user._id, ...live, status: { $ne: "declined" } }).sort({ createdAt: -1 }).limit(50).toArray();
  const cases = docs.map((c) => ({ id: c._id.toString(), title: c.title, source: c.source, thread: threadPath(c), uploadLink: c.uploadLink || "" }));
  for (const part of MY_CASE_PARTS) await part(db, docs, cases);
  return [{ cases }, 200];
}

export const routes = [
  ["GET", /^\/admin\/cases$/, listCases],
  ["POST", /^\/admin\/cases$/, createCase],
  ["GET", /^\/admin\/cases\/(?<id>[^/]+)$/, getCase],
  ["PATCH", /^\/admin\/cases\/(?<id>[^/]+)$/, updateCase],
  ["POST", /^\/admin\/cases\/(?<id>[^/]+)\/read$/, markRead],
  ["GET", /^\/my\/cases$/, myCases],
];
