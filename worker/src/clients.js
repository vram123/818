// Garo's client management: the clients sheet, each client's file (cases,
// every form they sent, timeline, plus notes, tasks and documents from
// their modules), editing contact details, blocking, archiving (a soft
// delete: hidden, kept, can be restored) and, only for a client's request to
// remove their data, permanent deletion with a typed confirmation.

import { HttpError, readJson, requireUser, toId, toText, toBool } from "./http.js";
import { enrichCases, DONE_STATUSES } from "./cases.js";
import { threadSummary } from "./messaging.js";
import { publicIntake, publicConsultation, publicComment } from "./public.js";
import { publicEvent } from "./events.js";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[0-9()+.\-\s]{7,25}$/;
const TAGS_MAX = 10;
const TAG_MAX = 30;
const TIMELINE_MAX = 300;
const NO_THREAD = { count: 0, lastFrom: null, lastAt: null };
const live = { archivedAt: { $exists: false } };

// Every collection that holds a client's data, for permanent deletion.
const CLIENT_DATA = ["sessions", "intakes", "consultations", "comments", "messages", "cases", "caseEvents", "notes", "tasks", "documentRequests"];

export function publicClient(u) {
  return {
    id: u._id.toString(),
    name: u.name,
    email: u.email,
    phone: u.phone || "",
    tags: u.tags || [],
    createdAt: u.createdAt || null,
    blocked: Boolean(u.blocked),
    isTest: Boolean(u.isTest),
    archivedAt: u.deletedAt || null,
  };
}

// The latest current (not archived) document per client, keyed by client id.
async function latestByUser(db, collection, ids) {
  const docs = await db.collection(collection).find({ userId: { $in: ids }, ...live }).sort({ createdAt: -1 }).toArray();
  const byUser = new Map();
  for (const d of docs) if (!byUser.has(d.userId.toString())) byUser.set(d.userId.toString(), d);
  return byUser;
}

// Every client account, newest first, with a summary of their current form,
// consultation request and cases: the clients sheet, the blocked list and
// the calendar come from this. Archived clients only with ?archived=1.
async function adminClients({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const filter = url.searchParams.get("archived") === "1" ? {} : { deletedAt: { $exists: false } };
  const users = await db.collection("users").find(filter, { projection: { passwordHash: 0 } }).sort({ createdAt: -1 }).limit(1000).toArray();
  const ids = users.map((u) => u._id);
  const [intakes, consultations, caseSummary] = await Promise.all([
    latestByUser(db, "intakes", ids),
    latestByUser(db, "consultations", ids),
    db.collection("cases").aggregate([
      { $match: { userId: { $in: ids }, ...live } },
      { $sort: { createdAt: -1 } },
      { $group: {
        _id: "$userId",
        open: { $sum: { $cond: [{ $in: ["$status", DONE_STATUSES] }, 0, 1] } },
        latestStatus: { $first: "$status" },
        waiting: { $max: { $cond: ["$clientWaiting", 1, 0] } },
      } },
    ]).toArray(),
  ]);
  const casesByUser = new Map(caseSummary.map((c) => [c._id.toString(), c]));
  const [intakeThreads, consultThreads] = await Promise.all([
    threadSummary(db, "intakeId", [...intakes.values()]),
    threadSummary(db, "consultationId", [...consultations.values()]),
  ]);
  const clients = users.map((u) => {
    const key = u._id.toString();
    const intake = intakes.get(key);
    const consultation = consultations.get(key);
    const cases = casesByUser.get(key);
    return {
      ...publicClient(u),
      // The phone from their consultation request until Garo saves one.
      phone: u.phone || consultation?.answers?.phone || "",
      cases: { open: cases ? cases.open : 0, latestStatus: cases ? cases.latestStatus : null, waiting: Boolean(cases && cases.waiting) },
      intake: intake ? {
        id: intake._id.toString(),
        taxYear: intake.answers?.taxYear ?? null,
        status: intake.status,
        createdAt: intake.createdAt,
        updatedAt: intake.updatedAt || null,
        deadline: intake.deadline || null,
        messages: intakeThreads.get(intake._id.toString()) || NO_THREAD,
      } : null,
      consultation: consultation ? {
        id: consultation._id.toString(),
        createdAt: consultation.createdAt,
        messages: consultThreads.get(consultation._id.toString()) || NO_THREAD,
      } : null,
    };
  });
  return [{ clients }, 200];
}

async function findClient(db, ObjectId, id) {
  const user = await db.collection("users").findOne({ _id: toId(ObjectId, id, "Client not found.") }, { projection: { passwordHash: 0 } });
  if (!user) throw new HttpError(404, "Client not found.");
  return user;
}

// Parts other modules add to a client's file (notes, tasks, documents):
// async (db, user) => fields.
export const CLIENT_FILE_PARTS = [];

// One client's whole file for Garo: every case (archived too), every form
// they sent, Garo's comments, and one timeline of case activity and
// messages, newest first.
async function clientFile({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const user = await findClient(db, ObjectId, params.id);
  const mine = { userId: user._id };
  const [caseDocs, intakes, consultations, comments, events, messages] = await Promise.all([
    db.collection("cases").find(mine).sort({ createdAt: -1 }).limit(200).toArray(),
    db.collection("intakes").find(mine).sort({ createdAt: -1 }).limit(100).toArray(),
    db.collection("consultations").find(mine).sort({ createdAt: -1 }).limit(100).toArray(),
    db.collection("comments").find(mine).sort({ createdAt: 1 }).toArray(),
    // Messages appear as themselves below, so their events are left out.
    db.collection("caseEvents").find({ ...mine, type: { $nin: ["message_sent", "notification_sent"] } }).sort({ createdAt: -1 }).limit(TIMELINE_MAX).toArray(),
    db.collection("messages").find(mine).sort({ createdAt: -1 }).limit(TIMELINE_MAX).toArray(),
  ]);
  const titles = new Map(caseDocs.map((c) => [c._id.toString(), c.title]));
  const timeline = [
    ...events.map((e) => ({ kind: "event", at: e.createdAt, caseTitle: titles.get(e.caseId.toString()) || "", ...publicEvent(e) })),
    ...messages.map((m) => ({
      kind: "message",
      at: m.createdAt,
      caseId: m.caseId ? m.caseId.toString() : null,
      caseTitle: m.caseId ? titles.get(m.caseId.toString()) || "" : "",
      from: m.from,
      body: m.body,
    })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, TIMELINE_MAX);
  const body = {
    client: publicClient(user),
    cases: await enrichCases(db, caseDocs),
    intakes: intakes.map((i) => ({ ...publicIntake(i), archivedAt: i.archivedAt || null })),
    consultations: consultations.map((c) => ({ ...publicConsultation(c), archivedAt: c.archivedAt || null })),
    comments: comments.map(publicComment),
    timeline,
  };
  for (const part of CLIENT_FILE_PARTS) Object.assign(body, await part(db, user));
  return [body, 200];
}

const CLIENT_FIELDS = ["name", "email", "phone", "tags", "isTest", "blocked", "archived"];

// Garo edits a client: any of name, email, phone, tags, isTest, blocked,
// archived. Blocking and archiving end the client's sessions at once, and
// currentUser and login refuse them from then on.
async function updateClient({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  if (!CLIENT_FIELDS.some((key) => key in b)) throw new HttpError(400, "Nothing to change.");
  const user = await findClient(db, ObjectId, params.id);
  const now = new Date();
  const set = {};
  const unset = {};
  let endSessions = false;
  if ("name" in b) set.name = toText(b.name, 100, "name", { required: true });
  if ("email" in b) {
    const email = toText(b.email, 254, "email", { required: true }).toLowerCase();
    if (!EMAIL.test(email)) throw new HttpError(400, "Please enter a valid email.");
    set.email = email;
  }
  if ("phone" in b) {
    const phone = toText(b.phone, 25, "phone");
    if (phone && !PHONE.test(phone)) throw new HttpError(400, "Please enter a valid phone number.");
    if (phone) set.phone = phone;
    else unset.phone = "";
  }
  if ("tags" in b) {
    if (!Array.isArray(b.tags) || b.tags.length > TAGS_MAX) throw new HttpError(400, `Use up to ${TAGS_MAX} tags.`);
    set.tags = [...new Set(b.tags.map((t) => toText(t, TAG_MAX, "tag")).filter(Boolean))];
  }
  if ("isTest" in b) {
    set.isTest = toBool(b.isTest, "test flag");
    unset.isTestAuto = "";
  }
  if ("blocked" in b) {
    if (toBool(b.blocked, "blocked")) {
      set.blocked = true;
      set.blockedAt = now;
      endSessions = true;
    } else {
      unset.blocked = "";
      unset.blockedAt = "";
    }
  }
  if ("archived" in b) {
    if (toBool(b.archived, "archived")) {
      if (!user.deletedAt) set.deletedAt = now;
      endSessions = true;
    } else {
      unset.deletedAt = "";
    }
  }
  const update = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  let updated;
  try {
    updated = await db.collection("users").findOneAndUpdate({ _id: user._id }, update, { returnDocument: "after", projection: { passwordHash: 0 } });
  } catch (e) {
    if (e.code === 11000) throw new HttpError(409, "Another account already uses this email.");
    throw e;
  }
  if (endSessions) await db.collection("sessions").deleteMany({ userId: user._id });
  // Test records are hidden everywhere, so the client's cases and activity follow the flag.
  if ("isTest" in set) {
    await db.collection("cases").updateMany({ userId: user._id }, { $set: { isTest: set.isTest } });
    await db.collection("caseEvents").updateMany({ userId: user._id }, { $set: { isTest: set.isTest } });
  }
  if (set.email && set.email !== user.email) await db.collection("login_failures").deleteOne({ _id: "email:" + user.email });
  return [{ client: publicClient(updated) }, 200];
}

// Permanently deletes a client and everything that belongs to them, for a
// client's request to remove their data. Archive (PATCH { archived: true })
// is the everyday way to remove a client; this cannot be undone, so the
// request must carry the client's email address, typed by Garo.
async function purgeClient({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const user = await findClient(db, ObjectId, params.id);
  if (String(b.confirm ?? "").trim().toLowerCase() !== user.email) {
    throw new HttpError(400, "Nothing was deleted. Type the client's email address exactly to confirm.");
  }
  const mine = { userId: user._id };
  await db.collection("sessions").deleteMany(mine);
  await Promise.all(CLIENT_DATA.filter((c) => c !== "sessions").map((c) => db.collection(c).deleteMany(mine)));
  await db.collection("login_failures").deleteOne({ _id: "email:" + user.email });
  await db.collection("users").deleteOne({ _id: user._id });
  return [{ ok: true }, 200];
}

export const routes = [
  ["GET", /^\/admin\/clients$/, adminClients],
  ["GET", /^\/admin\/clients\/(?<id>[^/]+)$/, clientFile],
  ["PATCH", /^\/admin\/clients\/(?<id>[^/]+)$/, updateClient],
  ["DELETE", /^\/admin\/clients\/(?<id>[^/]+)$/, purgeClient],
];
