// Document checklists. No files are stored here: Garo lists the documents a
// case needs (documentRequests), the client sends them through the secure
// upload link Garo sets on the case and marks each one sent, and Garo
// accepts it or sends it back with a reason. Sending back and reminders post
// a message in the case's conversation, so the client's email notification
// stays the plain "You have a new message from Garo".
//
// Status: requested -> uploaded (client says sent) -> accepted, or rejected
// (back to the client, who can mark it sent again).

import { HttpError, readJson, requireUser, toId, toText, toBool, toDay, toChoice } from "./http.js";
import { logEvent } from "./events.js";
import { CASE_DETAIL_PARTS, MY_CASE_PARTS, SOURCES, NOT_ARCHIVED, findCase } from "./cases.js";
import { CLIENT_FILE_PARTS } from "./clients.js";
import { postMessage } from "./messaging.js";
import { looksSensitive } from "./intake.js";

export const DOC_STATUSES = ["requested", "uploaded", "accepted", "rejected"];
const MISSING = ["requested", "rejected"];
const ITEMS_MAX = 30;
const REMIND_EVERY_HOURS = 20;
const SENSITIVE = "Please do not put Social Security, bank or account numbers here.";

function clean(value, max, label, options) {
  const text = toText(value, max, label, options);
  if (looksSensitive(text)) throw new HttpError(400, SENSITIVE);
  return text;
}

function publicDoc(d) {
  return {
    id: d._id.toString(),
    caseId: d.caseId.toString(),
    label: d.label,
    description: d.description || "",
    required: Boolean(d.required),
    status: d.status,
    dueDate: d.dueDate || null,
    sentAt: d.sentAt || null,
    reviewedAt: d.reviewedAt || null,
    rejectionReason: d.rejectionReason || "",
    createdAt: d.createdAt,
  };
}

// What a client sees of a request: no review dates or internal fields.
function clientDoc(d) {
  return {
    id: d._id.toString(),
    label: d.label,
    description: d.description || "",
    required: Boolean(d.required),
    status: d.status,
    dueDate: d.dueDate || null,
    rejectionReason: d.status === "rejected" ? d.rejectionReason || "" : "",
  };
}

function docsFor(db, filter) {
  return db.collection("documentRequests").find(filter).sort({ createdAt: 1 }).limit(500).toArray();
}

// Whether every required request on the case is accepted (and there is one).
async function allRequiredAccepted(db, caseId) {
  const required = await db.collection("documentRequests").find({ caseId, required: true }, { projection: { status: 1 } }).toArray();
  return required.length > 0 && required.every((d) => d.status === "accepted");
}

// The case's conversation, for automatic messages from Garo.
function threadOf(caseDoc) {
  return caseDoc.source === "manual"
    ? { _id: caseDoc._id, userId: caseDoc.userId, field: "caseId", caseDoc }
    : { _id: caseDoc.sourceId, userId: caseDoc.userId, field: SOURCES[caseDoc.source].field, caseDoc };
}

// ---------- Garo: requests on a case ----------

function newRequest(caseDoc, item) {
  const now = new Date();
  return {
    caseId: caseDoc._id,
    userId: caseDoc.userId,
    label: clean(item.label, 120, "document name", { required: true }),
    description: clean(item.description, 500, "description"),
    required: item.required == null ? true : toBool(item.required, "required"),
    status: "requested",
    dueDate: toDay(item.dueDate, "due date"),
    isTest: Boolean(caseDoc.isTest),
    createdAt: now,
    updatedAt: now,
  };
}

async function addRequest({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const caseDoc = await findCase(db, ObjectId, params.id);
  const doc = newRequest(caseDoc, await readJson(request));
  const { insertedId } = await db.collection("documentRequests").insertOne(doc);
  doc._id = insertedId;
  await logEvent(db, caseDoc, "doc_requested", "garo", { label: doc.label });
  return [{ document: publicDoc(doc) }, 201];
}

async function updateRequest({ db, ObjectId, request, params, env, ctx }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const doc = await db.collection("documentRequests").findOne({ _id: toId(ObjectId, params.id, "Document request not found.") });
  if (!doc) throw new HttpError(404, "Document request not found.");
  const caseDoc = await db.collection("cases").findOne({ _id: doc.caseId });
  const now = new Date();
  const set = { updatedAt: now };
  const unset = {};
  if ("label" in b) set.label = clean(b.label, 120, "document name", { required: true });
  if ("description" in b) set.description = clean(b.description, 500, "description");
  if ("required" in b) set.required = toBool(b.required, "required");
  if ("dueDate" in b) set.dueDate = toDay(b.dueDate, "due date");
  let event = null;
  if ("status" in b) {
    const status = toChoice(b.status, ["requested", "accepted", "rejected"], "document status");
    set.status = status;
    if (status === "accepted") {
      set.reviewedAt = now;
      unset.rejectionReason = "";
      event = ["doc_accepted", {}];
    } else if (status === "rejected") {
      set.reviewedAt = now;
      set.rejectionReason = clean(b.rejectionReason, 500, "reason", { required: true });
      event = ["doc_rejected", {}];
    } else {
      unset.reviewedAt = "";
      unset.rejectionReason = "";
    }
  }
  if (Object.keys(set).length === 1 && !Object.keys(unset).length) throw new HttpError(400, "Nothing to change.");
  const update = { $set: set };
  if (Object.keys(unset).length) update.$unset = unset;
  const updated = await db.collection("documentRequests").findOneAndUpdate({ _id: doc._id }, update, { returnDocument: "after" });
  if (event && caseDoc) {
    await logEvent(db, caseDoc, event[0], "garo", { label: updated.label });
    if (event[0] === "doc_rejected") {
      // Re-requested: the client hears why in the conversation (and gets the
      // usual content-free email).
      const body = `I could not accept "${updated.label}": ${updated.rejectionReason} Please send it again through the upload link, then mark it as sent on your portal.`;
      const { notify } = await postMessage(db, env, threadOf(caseDoc), "garo", body, { automated: true });
      if (notify) ctx.waitUntil(notify);
    }
  }
  return [{
    document: publicDoc(updated),
    allRequiredAccepted: await allRequiredAccepted(db, doc.caseId),
    caseStatus: caseDoc ? caseDoc.status : null,
  }, 200];
}

async function deleteRequest({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const res = await db.collection("documentRequests").deleteOne({ _id: toId(ObjectId, params.id, "Document request not found.") });
  if (!res.deletedCount) throw new HttpError(404, "Document request not found.");
  return [{ ok: true }, 200];
}

// A reminder in the conversation listing what is still missing. At most one
// per case every REMIND_EVERY_HOURS, so a double click sends one.
async function remind({ db, ObjectId, request, params, env, ctx }) {
  await requireUser(db, request, env, "admin");
  const caseDoc = await findCase(db, ObjectId, params.id);
  const missing = await db.collection("documentRequests").find({ caseId: caseDoc._id, status: { $in: MISSING } }).sort({ createdAt: 1 }).toArray();
  if (!missing.length) throw new HttpError(400, "Nothing is missing on this case.");
  const since = new Date(Date.now() - REMIND_EVERY_HOURS * 3600000);
  const claimed = await db.collection("cases").findOneAndUpdate(
    { _id: caseDoc._id, $or: [{ lastDocReminderAt: { $exists: false } }, { lastDocReminderAt: { $lt: since } }] },
    { $set: { lastDocReminderAt: new Date() } },
  );
  if (!claimed) throw new HttpError(429, "You already sent a reminder on this case today.");
  const list = missing.map((d) => `- ${d.label}${d.required ? "" : " (optional)"}${d.dueDate ? ", due " + d.dueDate : ""}`).join("\n");
  const body = `A friendly reminder: I am still waiting on these documents.\n${list}\nPlease send them through the upload link, then mark each one as sent on your portal.`;
  const { message, notify } = await postMessage(db, env, threadOf(caseDoc), "garo", body, { automated: true });
  if (notify) ctx.waitUntil(notify);
  await logEvent(db, caseDoc, "doc_reminder", "garo", { count: missing.length });
  return [{ message }, 201];
}

// Every request waiting on Garo ("uploaded") or still missing, across live,
// non-test cases: the Documents view.
async function allRequests({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const hide = url.searchParams.get("tests") === "1" ? {} : { isTest: { $ne: true } };
  const live = await db.collection("cases").find({ ...NOT_ARCHIVED, ...hide }, { projection: { title: 1, userId: 1, status: 1 } }).toArray();
  const byCase = new Map(live.map((c) => [c._id.toString(), c]));
  const docs = await db.collection("documentRequests").find({ caseId: { $in: live.map((c) => c._id) }, status: { $in: ["uploaded", ...MISSING] } })
    .sort({ dueDate: 1, createdAt: 1 }).limit(1000).toArray();
  const userIds = [...new Map(live.map((c) => [c.userId.toString(), c.userId])).values()];
  const names = new Map((await db.collection("users").find({ _id: { $in: userIds } }, { projection: { name: 1 } }).toArray()).map((u) => [u._id.toString(), u.name]));
  const shape = (d) => {
    const c = byCase.get(d.caseId.toString());
    return { ...publicDoc(d), caseTitle: c.title, clientId: c.userId.toString(), clientName: names.get(c.userId.toString()) || "" };
  };
  return [{
    toReview: docs.filter((d) => d.status === "uploaded").map(shape),
    missing: docs.filter((d) => MISSING.includes(d.status)).map(shape),
  }, 200];
}

// ---------- Checklist templates ----------

function publicChecklist(t) {
  return { id: t._id.toString(), name: t.name, items: t.items, updatedAt: t.updatedAt || t.createdAt };
}

function checklistItems(value) {
  if (!Array.isArray(value) || !value.length || value.length > ITEMS_MAX) throw new HttpError(400, `A checklist needs 1 to ${ITEMS_MAX} documents.`);
  return value.map((item) => ({
    label: clean(item && item.label, 120, "document name", { required: true }),
    description: clean(item && item.description, 500, "description"),
    required: item && item.required != null ? toBool(item.required, "required") : true,
  }));
}

async function listChecklists({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const docs = await db.collection("checklistTemplates").find({}).sort({ name: 1 }).limit(200).toArray();
  return [{ checklists: docs.map(publicChecklist) }, 200];
}

async function createChecklist({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const doc = { name: clean(b.name, 100, "checklist name", { required: true }), items: checklistItems(b.items), createdAt: new Date() };
  const { insertedId } = await db.collection("checklistTemplates").insertOne(doc);
  doc._id = insertedId;
  return [{ checklist: publicChecklist(doc) }, 201];
}

async function updateChecklist({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const set = {};
  if ("name" in b) set.name = clean(b.name, 100, "checklist name", { required: true });
  if ("items" in b) set.items = checklistItems(b.items);
  if (!Object.keys(set).length) throw new HttpError(400, "Nothing to change.");
  const doc = await db.collection("checklistTemplates").findOneAndUpdate(
    { _id: toId(ObjectId, params.id, "Checklist not found.") },
    { $set: { ...set, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!doc) throw new HttpError(404, "Checklist not found.");
  return [{ checklist: publicChecklist(doc) }, 200];
}

async function deleteChecklist({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const res = await db.collection("checklistTemplates").deleteOne({ _id: toId(ObjectId, params.id, "Checklist not found.") });
  if (!res.deletedCount) throw new HttpError(404, "Checklist not found.");
  return [{ ok: true }, 200];
}

// Adds a checklist's documents to a case, skipping any already on it (same
// name, ignoring case).
async function applyChecklist({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const caseDoc = await findCase(db, ObjectId, params.id);
  const template = await db.collection("checklistTemplates").findOne({ _id: toId(ObjectId, params.templateId, "Checklist not found.") });
  if (!template) throw new HttpError(404, "Checklist not found.");
  const have = new Set((await docsFor(db, { caseId: caseDoc._id })).map((d) => d.label.toLowerCase()));
  const docs = template.items.filter((i) => !have.has(i.label.toLowerCase())).map((i) => newRequest(caseDoc, i));
  if (docs.length) await db.collection("documentRequests").insertMany(docs);
  await logEvent(db, caseDoc, "checklist_applied", "garo", { name: template.name, added: docs.length });
  return [{ added: docs.length, documents: (await docsFor(db, { caseId: caseDoc._id })).map(publicDoc) }, 200];
}

// ---------- The client ----------

// The client says they sent a document through the upload link.
async function markSent({ db, ObjectId, request, params, env }) {
  const user = await requireUser(db, request, env, "client");
  const doc = await db.collection("documentRequests").findOne({ _id: toId(ObjectId, params.id, "Document request not found."), userId: user._id });
  if (!doc) throw new HttpError(404, "Document request not found.");
  const caseDoc = await db.collection("cases").findOne({ _id: doc.caseId, userId: user._id, ...NOT_ARCHIVED });
  if (!caseDoc) throw new HttpError(404, "Document request not found.");
  if (!MISSING.includes(doc.status)) throw new HttpError(400, doc.status === "accepted" ? "Garo already accepted this document." : "You already marked this as sent.");
  const now = new Date();
  const updated = await db.collection("documentRequests").findOneAndUpdate(
    { _id: doc._id },
    { $set: { status: "uploaded", sentAt: now, updatedAt: now }, $unset: { rejectionReason: "" } },
    { returnDocument: "after" },
  );
  await db.collection("cases").updateOne({ _id: caseDoc._id }, { $set: { lastClientActivityAt: now, updatedAt: now } });
  await logEvent(db, caseDoc, "doc_sent", "client", { label: doc.label });
  return [{ document: clientDoc(updated) }, 200];
}

// ---------- Parts of other pages ----------

CASE_DETAIL_PARTS.push(async (db, caseDoc) => ({ documents: (await docsFor(db, { caseId: caseDoc._id })).map(publicDoc) }));
CLIENT_FILE_PARTS.push(async (db, user) => ({ documents: (await docsFor(db, { userId: user._id })).map(publicDoc) }));
MY_CASE_PARTS.push(async (db, docs, cases) => {
  const requests = await docsFor(db, { caseId: { $in: docs.map((d) => d._id) } });
  for (const c of cases) c.documents = requests.filter((r) => r.caseId.toString() === c.id).map(clientDoc);
});

export const routes = [
  ["GET", /^\/admin\/documents$/, allRequests],
  ["POST", /^\/admin\/cases\/(?<id>[^/]+)\/documents$/, addRequest],
  ["POST", /^\/admin\/cases\/(?<id>[^/]+)\/remind$/, remind],
  ["POST", /^\/admin\/cases\/(?<id>[^/]+)\/checklists\/(?<templateId>[^/]+)$/, applyChecklist],
  ["PATCH", /^\/admin\/documents\/(?<id>[^/]+)$/, updateRequest],
  ["DELETE", /^\/admin\/documents\/(?<id>[^/]+)$/, deleteRequest],
  ["GET", /^\/admin\/checklists$/, listChecklists],
  ["POST", /^\/admin\/checklists$/, createChecklist],
  ["PATCH", /^\/admin\/checklists\/(?<id>[^/]+)$/, updateChecklist],
  ["DELETE", /^\/admin\/checklists\/(?<id>[^/]+)$/, deleteChecklist],
  ["POST", /^\/documents\/(?<id>[^/]+)\/sent$/, markSent],
];
