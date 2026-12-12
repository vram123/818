// Garo's internal notes and tasks. Notes are never sent to a client: only
// admin routes and the admin parts of the case page, client file and
// dashboard read these collections (test/notes.test.mjs checks every client
// route). A note or task belongs to a client and optionally to one case.

import { HttpError, readJson, requireUser, toId, toText, toBool, toDay, toChoice, addDays } from "./http.js";
import { logEvent } from "./events.js";
import { CASE_DETAIL_PARTS } from "./cases.js";
import { CLIENT_FILE_PARTS } from "./clients.js";
import { DASHBOARD_PARTS } from "./dashboard.js";
import { looksSensitive } from "./intake.js";

const NOTE_MAX = 5000;
const TITLE_MAX = 200;
const SENSITIVE = "Please do not put Social Security, bank or account numbers in notes or tasks.";

function publicNote(n) {
  return {
    id: n._id.toString(),
    clientId: n.userId.toString(),
    caseId: n.caseId ? n.caseId.toString() : null,
    body: n.body,
    pinned: Boolean(n.pinned),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt || null,
  };
}

function publicTask(t) {
  return {
    id: t._id.toString(),
    clientId: t.userId ? t.userId.toString() : null,
    caseId: t.caseId ? t.caseId.toString() : null,
    title: t.title,
    dueDate: t.dueDate || null,
    status: t.status,
    createdAt: t.createdAt,
    completedAt: t.completedAt || null,
  };
}

// The client (and case, if any) a note or task is for. A case decides the client.
async function owner(db, ObjectId, b, { clientRequired }) {
  let caseDoc = null;
  let userId = null;
  if (b.caseId != null && b.caseId !== "") {
    caseDoc = await db.collection("cases").findOne({ _id: toId(ObjectId, b.caseId, "Case not found.") });
    if (!caseDoc) throw new HttpError(404, "Case not found.");
    userId = caseDoc.userId;
  } else if (b.clientId != null && b.clientId !== "") {
    userId = toId(ObjectId, b.clientId, "Client not found.");
    if (!(await db.collection("users").findOne({ _id: userId }, { projection: { _id: 1 } }))) throw new HttpError(404, "Client not found.");
  } else if (clientRequired) {
    throw new HttpError(400, "Choose a client or a case.");
  }
  return { caseDoc, userId };
}

function noteBody(value) {
  const body = toText(value, NOTE_MAX, "note", { required: true });
  if (looksSensitive(body)) throw new HttpError(400, SENSITIVE);
  return body;
}

function taskTitle(value) {
  const title = toText(value, TITLE_MAX, "task", { required: true });
  if (looksSensitive(title)) throw new HttpError(400, SENSITIVE);
  return title;
}

// ---------- Notes ----------

async function createNote({ db, ObjectId, request, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const { caseDoc, userId } = await owner(db, ObjectId, b, { clientRequired: true });
  const now = new Date();
  const doc = { userId, body: noteBody(b.body), pinned: b.pinned == null ? false : toBool(b.pinned, "pinned"), createdAt: now, updatedAt: now };
  if (caseDoc) doc.caseId = caseDoc._id;
  const { insertedId } = await db.collection("notes").insertOne(doc);
  doc._id = insertedId;
  if (caseDoc) await logEvent(db, caseDoc, "note_added", "garo");
  return [{ note: publicNote(doc) }, 201];
}

async function updateNote({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const set = {};
  if ("body" in b) set.body = noteBody(b.body);
  if ("pinned" in b) set.pinned = toBool(b.pinned, "pinned");
  if (!Object.keys(set).length) throw new HttpError(400, "Nothing to change.");
  const doc = await db.collection("notes").findOneAndUpdate(
    { _id: toId(ObjectId, params.id, "Note not found.") },
    { $set: { ...set, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!doc) throw new HttpError(404, "Note not found.");
  return [{ note: publicNote(doc) }, 200];
}

async function deleteNote({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const res = await db.collection("notes").deleteOne({ _id: toId(ObjectId, params.id, "Note not found.") });
  if (!res.deletedCount) throw new HttpError(404, "Note not found.");
  return [{ ok: true }, 200];
}

// ---------- Tasks ----------

async function createTask({ db, ObjectId, request, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const { caseDoc, userId } = await owner(db, ObjectId, b, { clientRequired: false });
  const doc = { title: taskTitle(b.title), dueDate: toDay(b.dueDate, "due date"), status: "open", createdAt: new Date() };
  if (userId) doc.userId = userId;
  if (caseDoc) doc.caseId = caseDoc._id;
  const { insertedId } = await db.collection("tasks").insertOne(doc);
  doc._id = insertedId;
  if (caseDoc) await logEvent(db, caseDoc, "task_added", "garo", { title: doc.title });
  return [{ task: publicTask(doc) }, 201];
}

async function updateTask({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const set = {};
  const unset = {};
  if ("title" in b) set.title = taskTitle(b.title);
  if ("dueDate" in b) set.dueDate = toDay(b.dueDate, "due date");
  if ("status" in b) {
    set.status = toChoice(b.status, ["open", "done"], "task status");
    if (set.status === "done") set.completedAt = new Date();
    else unset.completedAt = "";
  }
  if (!Object.keys(set).length) throw new HttpError(400, "Nothing to change.");
  const update = { $set: set };
  if (Object.keys(unset).length) update.$unset = unset;
  const before = await db.collection("tasks").findOneAndUpdate({ _id: toId(ObjectId, params.id, "Task not found.") }, update, { returnDocument: "before" });
  if (!before) throw new HttpError(404, "Task not found.");
  const doc = { ...before, ...set };
  for (const key of Object.keys(unset)) delete doc[key];
  if (set.status === "done" && before.status !== "done" && before.caseId) {
    const caseDoc = await db.collection("cases").findOne({ _id: before.caseId });
    if (caseDoc) await logEvent(db, caseDoc, "task_done", "garo", { title: doc.title });
  }
  return [{ task: publicTask(doc) }, 200];
}

async function deleteTask({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const res = await db.collection("tasks").deleteOne({ _id: toId(ObjectId, params.id, "Task not found.") });
  if (!res.deletedCount) throw new HttpError(404, "Task not found.");
  return [{ ok: true }, 200];
}

// Open tasks, soonest first (tasks with no due date last), for "My tasks".
async function listTasks({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const filter = url.searchParams.get("status") === "done" ? { status: "done" } : { status: "open" };
  const docs = await db.collection("tasks").find(filter).sort({ dueDate: 1, createdAt: 1 }).limit(500).toArray();
  docs.sort((a, b) => (!a.dueDate) - (!b.dueDate));
  return [{ tasks: await withNames(db, docs) }, 200];
}

// Adds the client's name and the case title to tasks, in two queries.
async function withNames(db, docs) {
  const userIds = [...new Map(docs.filter((t) => t.userId).map((t) => [t.userId.toString(), t.userId])).values()];
  const caseIds = [...new Map(docs.filter((t) => t.caseId).map((t) => [t.caseId.toString(), t.caseId])).values()];
  const [users, cases] = await Promise.all([
    db.collection("users").find({ _id: { $in: userIds } }, { projection: { name: 1 } }).toArray(),
    db.collection("cases").find({ _id: { $in: caseIds } }, { projection: { title: 1 } }).toArray(),
  ]);
  const names = new Map(users.map((u) => [u._id.toString(), u.name]));
  const titles = new Map(cases.map((c) => [c._id.toString(), c.title]));
  return docs.map((t) => ({
    ...publicTask(t),
    clientName: t.userId ? names.get(t.userId.toString()) || "" : "",
    caseTitle: t.caseId ? titles.get(t.caseId.toString()) || "" : "",
  }));
}

// ---------- Parts of other pages ----------

function notesAndTasks(db, filter) {
  return Promise.all([
    db.collection("notes").find(filter).sort({ pinned: -1, createdAt: -1 }).limit(200).toArray(),
    db.collection("tasks").find(filter).sort({ status: -1, dueDate: 1, createdAt: 1 }).limit(200).toArray(),
  ]).then(async ([notes, tasks]) => ({ notes: notes.map(publicNote), tasks: await withNames(db, tasks) }));
}

CASE_DETAIL_PARTS.push((db, caseDoc) => notesAndTasks(db, { caseId: caseDoc._id }));
CLIENT_FILE_PARTS.push((db, user) => notesAndTasks(db, { userId: user._id }));

// "My tasks" on the dashboard: overdue, due today and coming up (next 14
// days), leaving out tasks of test clients unless they are shown.
DASHBOARD_PARTS.push(async (db, today, hide) => {
  const filter = { status: "open" };
  if (hide.isTest) filter.userId = { $nin: await db.collection("users").distinct("_id", { isTest: true }) };
  const docs = await db.collection("tasks").find(filter).sort({ dueDate: 1, createdAt: 1 }).limit(200).toArray();
  const tasks = await withNames(db, docs);
  return {
    tasks: {
      overdue: tasks.filter((t) => t.dueDate && t.dueDate < today),
      today: tasks.filter((t) => t.dueDate === today),
      upcoming: tasks.filter((t) => t.dueDate && t.dueDate > today && t.dueDate <= addDays(today, 14)),
      someday: tasks.filter((t) => !t.dueDate).slice(0, 10),
    },
  };
});

export const routes = [
  ["POST", /^\/admin\/notes$/, createNote],
  ["PATCH", /^\/admin\/notes\/(?<id>[^/]+)$/, updateNote],
  ["DELETE", /^\/admin\/notes\/(?<id>[^/]+)$/, deleteNote],
  ["GET", /^\/admin\/tasks$/, listTasks],
  ["POST", /^\/admin\/tasks$/, createTask],
  ["PATCH", /^\/admin\/tasks\/(?<id>[^/]+)$/, updateTask],
  ["DELETE", /^\/admin\/tasks\/(?<id>[^/]+)$/, deleteTask],
];
