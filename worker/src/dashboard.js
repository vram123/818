// Garo's home screen: one request (GET /admin/dashboard) returns every number
// and list on it, each from a real query, so the page never makes a call per
// case. Each counter is a named queue that GET /admin/cases?queue=... lists.

import { requireUser, laDay, addDays } from "./http.js";
import { queueFilter, enrichCases, DONE_STATUSES, NOT_ARCHIVED } from "./cases.js";
import { publicEvent } from "./events.js";

const QUEUES = ["new", "waiting_on_me", "waiting_on_client", "docs_missing", "solutions_due"];

// Parts other modules add (the task widget): async (db, today, hide) => fields.
export const DASHBOARD_PARTS = [];

async function dashboard({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const today = laDay();
  const hide = url.searchParams.get("tests") === "1" ? {} : { isTest: { $ne: true } };
  const base = { ...NOT_ARCHIVED, ...hide };
  const cases = db.collection("cases");

  const missingIds = await db.collection("documentRequests").distinct("caseId", { required: true, status: { $in: ["requested", "rejected"] } });
  const counts = {};
  await Promise.all(QUEUES.map(async (queue) => {
    const filter = queue === "docs_missing"
      ? { ...base, status: { $nin: DONE_STATUSES }, _id: { $in: missingIds } }
      : { ...base, ...queueFilter(queue, today) };
    counts[queue] = await cases.countDocuments(filter);
  }));

  const [oldest, deadlines, events] = await Promise.all([
    cases.find({ ...base, ...queueFilter("waiting_on_me", today) }).sort({ lastClientActivityAt: 1 }).limit(8).toArray(),
    cases.find({ ...base, status: { $nin: [...DONE_STATUSES, "solution_delivered"] }, deadline: { $ne: null, $lte: addDays(today, 45) } })
      .sort({ deadline: 1 }).limit(10).toArray(),
    db.collection("caseEvents").find(hide).sort({ createdAt: -1 }).limit(25).toArray(),
  ]);

  // Titles and client names for the activity feed, in two queries.
  const caseIds = [...new Map(events.map((e) => [e.caseId.toString(), e.caseId])).values()];
  const eventCases = new Map((await cases.find({ _id: { $in: caseIds } }, { projection: { title: 1, userId: 1 } }).toArray()).map((c) => [c._id.toString(), c]));
  const userIds = [...new Map([...eventCases.values()].map((c) => [c.userId.toString(), c.userId])).values()];
  const users = new Map((await db.collection("users").find({ _id: { $in: userIds } }, { projection: { name: 1 } }).toArray()).map((u) => [u._id.toString(), u]));

  const body = {
    today,
    counts,
    oldestWaiting: await enrichCases(db, oldest),
    deadlines: await enrichCases(db, deadlines),
    activity: events.map((e) => {
      const c = eventCases.get(e.caseId.toString());
      const u = c && users.get(c.userId.toString());
      return { ...publicEvent(e), caseTitle: c ? c.title : "", clientName: u ? u.name : "" };
    }),
  };
  for (const part of DASHBOARD_PARTS) Object.assign(body, await part(db, today, hide));
  return [body, 200];
}

export const routes = [["GET", /^\/admin\/dashboard$/, dashboard]];
