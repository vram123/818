// Client portal API: accounts, intake answers and the accountant's admin view.
// Every permission check happens here; hiding pages in the site is not security.

import { ALLOWED_ORIGINS } from "./config.js";
import { withDb } from "./db.js";
import { ADMIN, adminKey, hashPassword, verifyPassword, dummyVerify, createSession, currentUser, deleteSession, sessionCookie, readToken } from "./auth.js";
import { expectedAdminCode } from "./admin-code.js";
import { validateIntake, looksSensitive } from "./intake.js";
import { validateConsultation } from "./consultation.js";

// Failed logins allowed per email and per IP address (and signups per IP)
// in a LOGIN_WINDOW_MINUTES window. The window starts at the first attempt.
const MAX_FAILED_LOGINS = 3;
const MAX_FAILED_ADMIN_LOGINS = 3;
const MAX_SIGNUPS = 3;
const LOGIN_WINDOW_MINUTES = 10;
// The daily code has few possible values, so wrong codes are also counted
// for everyone together: after this many in a day, admin login closes until
// the next day, even with the right code. Only someone who already knows the
// password gets this far, so this cannot be used to lock Garo out otherwise.
const MAX_WRONG_ADMIN_CODES = 3;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 5;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Progress of a client's intake, in order: form sent, received by Garo,
// Garo answered, final solution. Keep in sync with STAGES in src/js/portal.js.
const STAGES = ["new", "reviewed", "answered", "final"];
const COMMENT_MAX = 2000;
const MESSAGE_MAX = 2000;
// Messages one side may send on one intake per minute.
const MESSAGES_PER_MINUTE = 20;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function headers(origin) {
  const h = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
  };
  if (ALLOWED_ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function reply(body, status, origin, cookie) {
  const h = headers(origin);
  if (cookie) h["Set-Cookie"] = cookie;
  return new Response(JSON.stringify(body), { status, headers: h });
}

// Request bodies are parsed here and nowhere else. Besides size, this refuses
// any key MongoDB could read as an operator or a path ("$gt", "$where",
// "a.b") and prototype keys, at any depth, so a body can never smuggle a
// query operator into a filter or update even if a route forgot to coerce a
// value. Routes still coerce every value to the type they expect.
function checkJson(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new HttpError(400, "Invalid request.");
  if (Array.isArray(value)) return value.forEach((v) => checkJson(v, depth + 1));
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (key.startsWith("$") || key.includes(".") || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new HttpError(400, "Invalid request.");
      }
      checkJson(value[key], depth + 1);
    }
  }
}

async function readJson(request) {
  if (!(request.headers.get("Content-Type") || "").startsWith("application/json")) {
    throw new HttpError(415, "Expected JSON");
  }
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  let text;
  try {
    text = await request.text();
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Invalid request.");
  checkJson(body);
  return body;
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "local";
}

async function requireUser(db, request, env, role, options) {
  const user = await currentUser(db, request, env, options);
  if (!user) {
    // A session cookie that no longer matches a live session means it timed
    // out (IDLE_MINUTES without activity, or its hard limit). The pages send
    // the person to login.html?expired=1 when they see this code.
    if (readToken(request)) throw new HttpError(401, "Your session has expired. Please log in again.", "session_expired");
    throw new HttpError(401, "Please log in.");
  }
  if (role && user.role !== role) throw new HttpError(403, "You do not have access to this page.");
  return user;
}

function publicUser(user) {
  return { name: user.name, email: user.email, role: user.role };
}

function publicIntake(doc) {
  return {
    id: doc._id.toString(),
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt || null,
    statusChangedAt: doc.statusChangedAt || null,
    deadline: doc.deadline || null,
    answers: doc.answers,
  };
}

// A deadline Garo sets on an intake: a plain calendar date, "YYYY-MM-DD",
// stored as text so it means the same day in every time zone. Empty clears it.
function parseDeadline(value) {
  if (value == null || value === "") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  if (!date || date.getUTCMonth() !== +match[2] - 1 || +match[1] < 2000 || +match[1] > 2100) {
    throw new HttpError(400, "Please choose a valid deadline date.");
  }
  return match[0];
}

// Garo's comments belong to the client, not to one form, so they survive the
// client sending a new form (which replaces the old one).
function publicComment(doc) {
  return { id: doc._id.toString(), body: doc.body, createdAt: doc.createdAt };
}

// Messages between the client and Garo, one conversation per intake form.
// "from" is "client" or "garo".
function publicMessage(doc) {
  return { id: doc._id.toString(), from: doc.from, body: doc.body, createdAt: doc.createdAt };
}

function commentsFor(db, userIds) {
  return db.collection("comments").find({ userId: { $in: userIds } }).sort({ createdAt: 1 }).toArray();
}

// Login attempts are counted before the password is checked, in one atomic
// update, so firing many requests at once cannot get past the limit. A
// window that has expired (but not yet been swept by the TTL index) restarts
// at 1. Keys always carry a prefix (email:, login-ip:, admin-ip:,
// signup-ip:) so a typed-in "email" can never land on another counter such
// as admin-code:<date>.
async function takeAttempt(db, key, max, minutes = LOGIN_WINDOW_MINUTES) {
  const now = new Date();
  const live = { $gt: ["$expiresAt", now] };
  const doc = await db.collection("login_failures").findOneAndUpdate(
    { _id: key },
    [{ $set: {
      count: { $cond: [live, { $add: ["$count", 1] }, 1] },
      expiresAt: { $cond: [live, "$expiresAt", new Date(now.getTime() + minutes * 60000)] },
    } }],
    { upsert: true, returnDocument: "after" },
  );
  if (doc.count > max) {
    const wait = Math.max(1, Math.ceil((doc.expiresAt - now) / 60000));
    throw new HttpError(429, `Too many attempts. Please try again in ${wait} minute${wait === 1 ? "" : "s"}.`, "rate_limited");
  }
}

function clearAttempts(db, key) {
  return db.collection("login_failures").deleteOne({ _id: key });
}

// A successful login gives back the attempt it took from its IP's counter,
// so the IP counter holds only failures. It is never cleared outright:
// logging in to one account must not reset failures against others.
function refundAttempt(db, key) {
  return db.collection("login_failures").updateOne({ _id: key, count: { $gt: 0 } }, { $inc: { count: -1 } });
}

// Today's date in Los Angeles, where Garo is.
function laToday() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

function sameText(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// ---------- Routes ----------

async function signup({ db, request }) {
  const b = await readJson(request);
  const name = String(b.name || "").trim();
  const email = String(b.email || "").trim().toLowerCase();
  const password = String(b.password || "");
  if (!name || name.length > 100) throw new HttpError(400, "Please enter your name.");
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, "Please enter a valid email.");
  if (password.length < 10 || password.length > 200) throw new HttpError(400, "Password must be 10 to 200 characters.");
  await takeAttempt(db, "signup-ip:" + clientIp(request), MAX_SIGNUPS);

  // Website accounts are always clients. Nothing here, or in the database,
  // can make one an admin (see adminLogin).
  const user = { name, email, passwordHash: await hashPassword(password), createdAt: new Date(), role: "client" };
  try {
    const { insertedId } = await db.collection("users").insertOne(user);
    user._id = insertedId;
  } catch (e) {
    if (e.code === 11000) throw new HttpError(409, "An account with this email already exists. Please log in.");
    throw e;
  }
  const token = await createSession(db, user._id);
  return [{ user: publicUser(user) }, 201, sessionCookie(request, token)];
}

async function login({ db, request }) {
  const b = await readJson(request);
  const email = String(b.email || "").trim().toLowerCase();
  const password = String(b.password || "").slice(0, 200);
  if (!email) throw new HttpError(400, "Please enter your email.");
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(401, "Incorrect email or password.");

  // Both counters are taken before the password is checked: one stops
  // guessing at one account, the other stops one address trying many.
  const ipKey = "login-ip:" + clientIp(request);
  const emailKey = "email:" + email;
  await takeAttempt(db, ipKey, MAX_FAILED_LOGINS);
  await takeAttempt(db, emailKey, MAX_FAILED_LOGINS);
  const user = await db.collection("users").findOne({ email });
  const ok = user ? await verifyPassword(password, user.passwordHash) : await dummyVerify(password);
  if (!ok) throw new HttpError(401, "Incorrect email or password.");
  await clearAttempts(db, emailKey);
  await refundAttempt(db, ipKey);
  // Said only after the right password, so it does not reveal who is blocked.
  if (user.blocked) throw new HttpError(403, "This account has been blocked. Please call 310-941-1144.");
  const token = await createSession(db, user._id);
  return [{ user: publicUser(user) }, 200, sessionCookie(request, token)];
}

// Garo's login: no email, his password plus today's admin code. The
// password's hash is the ADMIN_PASSWORD_HASH Worker secret (npm run
// hash-admin-password); the code's rule is in the gitignored admin-code.js.
// With either missing, admin login is off. Attempts are counted per IP
// address, so guessing from one place is slowed down without letting anyone
// lock Garo out from everywhere.
async function adminLogin({ db, request, env }) {
  const b = await readJson(request);
  const password = String(b.password || "").slice(0, 200);
  const code = String(b.code || "").replace(/\s/g, "").slice(0, 20);
  const today = laToday();
  const expected = expectedAdminCode(today);
  if (!env.ADMIN_PASSWORD_HASH || !expected) {
    console.error("ADMIN_PASSWORD_HASH or the admin code rule (src/admin-code.js) is missing; admin login is disabled");
    throw new HttpError(503, "Admin login is not set up.");
  }
  if (!code) throw new HttpError(400, "Enter your admin code.");

  const key = "admin-ip:" + clientIp(request);
  await takeAttempt(db, key, MAX_FAILED_ADMIN_LOGINS);
  const dayKey = `admin-code:${today.year}-${today.month}-${today.day}`;
  const wrongCodes = await db.collection("login_failures").findOne({ _id: dayKey });
  if (wrongCodes && wrongCodes.count >= MAX_WRONG_ADMIN_CODES) {
    throw new HttpError(429, "Admin login is closed for today. Please try again tomorrow.");
  }
  // One message covers either check failing, so a response never says the
  // password alone was right.
  const passwordOk = await verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  const codeOk = sameText(code, String(expected));
  if (passwordOk && !codeOk) {
    console.error("Admin login: right password, wrong code");
    await db.collection("login_failures").updateOne(
      { _id: dayKey },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(Date.now() + 26 * 3600000) } },
      { upsert: true },
    );
  }
  if (!passwordOk || !codeOk) throw new HttpError(401, "Incorrect password or code.");
  await clearAttempts(db, key);
  const token = await createSession(db, null, { admin: await adminKey(env) });
  return [{ user: publicUser(ADMIN) }, 200, sessionCookie(request, token, true)];
}

async function logout({ db, request }) {
  await deleteSession(db, request);
  return [{ ok: true }, 200, sessionCookie(request, null)];
}

async function me({ db, request, env }) {
  return [{ user: publicUser(await requireUser(db, request, env)) }, 200];
}

// Each client has one intake form. A new one replaces the old one: it is
// saved first and the old ones are deleted after, so a failure loses nothing.
async function submitIntake({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const { answers, error } = validateIntake(await readJson(request));
  if (error) throw new HttpError(400, error);
  const intakes = db.collection("intakes");
  const doc = { userId: user._id, answers, status: "new", createdAt: new Date() };
  const { insertedId } = await intakes.insertOne(doc);
  doc._id = insertedId;
  // The old forms' messages go with them.
  const old = await intakes.find({ userId: user._id, _id: { $ne: insertedId } }, { projection: { _id: 1 } }).toArray();
  await intakes.deleteMany({ userId: user._id, _id: { $in: old.map((d) => d._id) } });
  if (old.length) await db.collection("messages").deleteMany({ intakeId: { $in: old.map((d) => d._id) } });
  return [{ intake: publicIntake(doc) }, 201];
}

function latestIntake(db, user) {
  return db.collection("intakes").findOne({ userId: user._id }, { sort: { createdAt: -1 } });
}

async function myIntake({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const doc = await latestIntake(db, user);
  const comments = await commentsFor(db, [user._id]);
  return [{ intake: doc ? publicIntake(doc) : null, comments: comments.map(publicComment) }, 200];
}

// Edits the client's current form. Its status stays where Garo left it.
async function editIntake({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const { answers, error } = validateIntake(await readJson(request));
  if (error) throw new HttpError(400, error);
  const doc = await latestIntake(db, user);
  if (!doc) throw new HttpError(404, "You have not sent an intake form yet.");
  const updatedAt = new Date();
  await db.collection("intakes").updateOne({ _id: doc._id, userId: user._id }, { $set: { answers, updatedAt } });
  return [{ intake: publicIntake({ ...doc, answers, updatedAt }) }, 200];
}

// Free consultation answers from pages/consultation.html. Like the intake,
// each client keeps one: a new request is saved, then older ones are deleted.
function publicConsultation(doc) {
  return { id: doc._id.toString(), createdAt: doc.createdAt, answers: doc.answers };
}

async function submitConsultation({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const { answers, error } = validateConsultation(await readJson(request));
  if (error) throw new HttpError(400, error);
  const consultations = db.collection("consultations");
  const doc = { userId: user._id, answers, createdAt: new Date() };
  const { insertedId } = await consultations.insertOne(doc);
  doc._id = insertedId;
  // The old requests' messages go with them, as with intake forms.
  const old = await consultations.find({ userId: user._id, _id: { $ne: insertedId } }, { projection: { _id: 1 } }).toArray();
  await consultations.deleteMany({ userId: user._id, _id: { $ne: insertedId } });
  if (old.length) await db.collection("messages").deleteMany({ consultationId: { $in: old.map((d) => d._id) } });
  return [{ consultation: publicConsultation(doc) }, 201];
}

async function myConsultation({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const doc = await db.collection("consultations").findOne({ userId: user._id }, { sort: { createdAt: -1 } });
  return [{ consultation: doc ? publicConsultation(doc) : null }, 200];
}

async function adminConsultations({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const docs = await db.collection("consultations").find({}).sort({ createdAt: -1 }).limit(200).toArray();
  const ids = [...new Map(docs.map((d) => [d.userId.toString(), d.userId])).values()];
  const users = await db.collection("users").find({ _id: { $in: ids } }, { projection: { name: 1, email: 1 } }).toArray();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  const threads = await threadSummary(db, "consultationId", docs);
  const consultations = docs.map((d) => {
    const u = byId.get(d.userId.toString());
    return {
      ...publicConsultation(d),
      client: u ? { id: u._id.toString(), name: u.name, email: u.email } : null,
      messages: threads.get(d._id.toString()) || { count: 0, lastFrom: null, lastAt: null },
    };
  });
  return [{ consultations }, 200];
}

// How many messages each intake form or consultation (field is "intakeId"
// or "consultationId") has and who sent the last one, so Garo's lists can
// flag the ones where the client is waiting for an answer.
async function threadSummary(db, field, docs) {
  const threads = new Map();
  const summary = await db.collection("messages").aggregate([
    { $match: { [field]: { $in: docs.map((d) => d._id) } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: "$" + field, count: { $sum: 1 }, lastFrom: { $first: "$from" }, lastAt: { $first: "$createdAt" } } },
  ]).toArray();
  for (const t of summary) threads.set(t._id.toString(), { count: t.count, lastFrom: t.lastFrom, lastAt: t.lastAt });
  return threads;
}

async function adminIntakes({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const status = url.searchParams.get("status");
  const filter = STAGES.includes(status) ? { status } : {};
  const docs = await db.collection("intakes").find(filter).sort({ createdAt: -1 }).limit(200).toArray();
  const ids = [...new Map(docs.map((d) => [d.userId.toString(), d.userId])).values()];
  const users = await db.collection("users").find({ _id: { $in: ids } }, { projection: { name: 1, email: 1 } }).toArray();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  const comments = new Map();
  for (const c of await commentsFor(db, ids)) {
    const key = c.userId.toString();
    if (!comments.has(key)) comments.set(key, []);
    comments.get(key).push(publicComment(c));
  }
  const threads = await threadSummary(db, "intakeId", docs);
  const intakes = docs.map((d) => {
    const u = byId.get(d.userId.toString());
    return {
      ...publicIntake(d),
      client: u ? { id: u._id.toString(), name: u.name, email: u.email } : null,
      comments: comments.get(d.userId.toString()) || [],
      messages: threads.get(d._id.toString()) || { count: 0, lastFrom: null, lastAt: null },
    };
  });
  return [{ intakes }, 200];
}

// Garo adds a comment to a client's intake. The client sees it on their
// dashboard, so the same rule as the intake notes applies: no SSNs or
// account numbers.
async function addComment({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const raw = (await readJson(request)).body;
  const body = typeof raw === "string" ? raw.trim() : "";
  if (!body) throw new HttpError(400, "Please write a comment.");
  if (body.length > COMMENT_MAX) throw new HttpError(400, `Comments can be up to ${COMMENT_MAX} characters.`);
  if (looksSensitive(body)) throw new HttpError(400, "Please do not put Social Security, bank or account numbers in comments.");
  if (!ObjectId.isValid(params.id)) throw new HttpError(404, "Intake not found.");
  const intake = await db.collection("intakes").findOne({ _id: new ObjectId(params.id) }, { projection: { userId: 1 } });
  if (!intake) throw new HttpError(404, "Intake not found.");
  const doc = { userId: intake.userId, body, createdAt: new Date() };
  const { insertedId } = await db.collection("comments").insertOne(doc);
  doc._id = insertedId;
  return [{ comment: publicComment(doc) }, 201];
}

async function deleteComment({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  if (!ObjectId.isValid(params.id)) throw new HttpError(404, "Comment not found.");
  const res = await db.collection("comments").deleteOne({ _id: new ObjectId(params.id) });
  if (!res.deletedCount) throw new HttpError(404, "Comment not found.");
  return [{ ok: true }, 200];
}

// Garo changes an intake's status, its deadline, or both. Each field is
// optional; the admin page sends one as soon as he changes it.
async function updateIntake({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  const set = {};
  if ("status" in b) {
    if (!STAGES.includes(b.status)) throw new HttpError(400, "Unknown status.");
    set.status = b.status;
    set.statusChangedAt = new Date();
  }
  const unset = {};
  if ("deadline" in b) {
    const deadline = parseDeadline(b.deadline);
    if (deadline) set.deadline = deadline;
    else unset.deadline = "";
  }
  if (!Object.keys(set).length && !Object.keys(unset).length) throw new HttpError(400, "Nothing to change.");
  if (!ObjectId.isValid(params.id)) throw new HttpError(404, "Intake not found.");
  const update = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  const doc = await db.collection("intakes").findOneAndUpdate({ _id: new ObjectId(params.id) }, update, { returnDocument: "after" });
  if (!doc) throw new HttpError(404, "Intake not found.");
  return [{ intake: publicIntake(doc) }, 200];
}

// ---------- Garo's client management ----------

const NO_THREAD = { count: 0, lastFrom: null, lastAt: null };

function publicClient(u) {
  return { id: u._id.toString(), name: u.name, email: u.email, createdAt: u.createdAt || null, blocked: Boolean(u.blocked) };
}

// The latest document per client in a collection, keyed by the client's id.
async function latestByUser(db, collection, ids) {
  const docs = await db.collection(collection).find({ userId: { $in: ids } }).sort({ createdAt: -1 }).toArray();
  const byUser = new Map();
  for (const d of docs) if (!byUser.has(d.userId.toString())) byUser.set(d.userId.toString(), d);
  return byUser;
}

// Every client account, newest first, with a summary of their intake form
// and consultation request: the clients table, the manage and block lists
// and the calendar on admin.html all come from this.
async function adminClients({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const users = await db.collection("users").find({}, { projection: { name: 1, email: 1, createdAt: 1, blocked: 1 } })
    .sort({ createdAt: -1 }).limit(1000).toArray();
  const ids = users.map((u) => u._id);
  const [intakes, consultations] = await Promise.all([latestByUser(db, "intakes", ids), latestByUser(db, "consultations", ids)]);
  const [intakeThreads, consultThreads] = await Promise.all([
    threadSummary(db, "intakeId", [...intakes.values()]),
    threadSummary(db, "consultationId", [...consultations.values()]),
  ]);
  const clients = users.map((u) => {
    const key = u._id.toString();
    const intake = intakes.get(key);
    const consultation = consultations.get(key);
    return {
      ...publicClient(u),
      intake: intake ? {
        id: intake._id.toString(),
        taxYear: intake.answers?.taxYear ?? null,
        status: intake.status,
        createdAt: intake.createdAt,
        updatedAt: intake.updatedAt || null,
        statusChangedAt: intake.statusChangedAt || null,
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
  if (!ObjectId.isValid(id)) throw new HttpError(404, "Client not found.");
  const user = await db.collection("users").findOne({ _id: new ObjectId(id) }, { projection: { passwordHash: 0 } });
  if (!user) throw new HttpError(404, "Client not found.");
  return user;
}

// Everything one client sees on their dashboard, for Garo's view of it.
async function adminClient({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const user = await findClient(db, ObjectId, params.id);
  const [intake, consultation, comments] = await Promise.all([
    latestIntake(db, user),
    db.collection("consultations").findOne({ userId: user._id }, { sort: { createdAt: -1 } }),
    commentsFor(db, [user._id]),
  ]);
  const [intakeThreads, consultThreads] = await Promise.all([
    threadSummary(db, "intakeId", intake ? [intake] : []),
    threadSummary(db, "consultationId", consultation ? [consultation] : []),
  ]);
  const client = { id: user._id.toString(), name: user.name, email: user.email };
  return [{
    client: publicClient(user),
    intake: intake ? { ...publicIntake(intake), client, messages: intakeThreads.get(intake._id.toString()) || NO_THREAD } : null,
    consultation: consultation ? { ...publicConsultation(consultation), client, messages: consultThreads.get(consultation._id.toString()) || NO_THREAD } : null,
    comments: comments.map(publicComment),
  }, 200];
}

// Blocks or unblocks a client. Blocking ends their sessions at once, and
// currentUser and login refuse a blocked account from then on.
async function updateClient({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const b = await readJson(request);
  if (typeof b.blocked !== "boolean") throw new HttpError(400, "Nothing to change.");
  const user = await findClient(db, ObjectId, params.id);
  await db.collection("users").updateOne({ _id: user._id }, b.blocked ? { $set: { blocked: true, blockedAt: new Date() } } : { $unset: { blocked: "", blockedAt: "" } });
  if (b.blocked) await db.collection("sessions").deleteMany({ userId: user._id });
  return [{ client: publicClient({ ...user, blocked: b.blocked }) }, 200];
}

// Deletes a client's account and everything that belongs to it: sessions,
// intake form, consultation request, Garo's comments and their messages.
async function deleteClient({ db, ObjectId, request, params, env }) {
  await requireUser(db, request, env, "admin");
  const user = await findClient(db, ObjectId, params.id);
  const mine = { userId: user._id };
  await db.collection("sessions").deleteMany(mine);
  await Promise.all([
    db.collection("intakes").deleteMany(mine),
    db.collection("consultations").deleteMany(mine),
    db.collection("comments").deleteMany(mine),
    db.collection("messages").deleteMany(mine),
    db.collection("login_failures").deleteOne({ _id: "email:" + user.email }),
  ]);
  await db.collection("users").deleteOne({ _id: user._id });
  return [{ ok: true }, 200];
}

// Conversations hang off an intake form or a free consultation request:
// /intakes/:id/... or /consultations/:id/..., with the messages keyed by
// intakeId or consultationId.
const THREADS = {
  intakes: { field: "intakeId", missing: "Intake not found." },
  consultations: { field: "consultationId", missing: "Consultation not found." },
};

// The form a message route is about, as { _id, userId, field }. Clients
// reach only their own (anyone else's is a plain 404); Garo reaches any.
async function threadFor(db, ObjectId, user, kind, id) {
  const thread = THREADS[kind];
  if (!thread) throw new HttpError(404, "Not found.");
  if (!ObjectId.isValid(id)) throw new HttpError(404, thread.missing);
  const filter = { _id: new ObjectId(id) };
  if (user.role !== "admin") filter.userId = user._id;
  const doc = await db.collection(kind).findOne(filter, { projection: { userId: 1 } });
  if (!doc) throw new HttpError(404, thread.missing);
  return { _id: doc._id, userId: doc.userId, field: thread.field };
}

function sideOf(user) {
  return user.role === "admin" ? "garo" : "client";
}

function room(env, intakeId) {
  return env.ROOMS.get(env.ROOMS.idFromName(String(intakeId)));
}

// The conversation on one intake form or consultation. ?after=<ISO date> returns only newer
// messages (the page catching up after a reconnect). ?passive=1 checks the
// session without extending it, for those automatic catch-ups.
async function listMessages({ db, ObjectId, request, url, params, env }) {
  const passive = url.searchParams.get("passive") === "1";
  const user = await requireUser(db, request, env, null, { touch: !passive });
  const thread = await threadFor(db, ObjectId, user, params.kind, params.id);
  const filter = { [thread.field]: thread._id };
  const after = new Date(url.searchParams.get("after") || "");
  if (!isNaN(after)) filter.createdAt = { $gte: after };
  const docs = await db.collection("messages").find(filter).sort({ createdAt: 1 }).limit(500).toArray();
  return [{ messages: docs.map(publicMessage) }, 200];
}

// Saves a message, then pushes it to every open page on this conversation. Same
// rule as the intake notes and comments: no SSNs or account numbers.
async function sendMessage({ db, ObjectId, request, params, env }) {
  const user = await requireUser(db, request, env);
  const raw = (await readJson(request)).body;
  const body = typeof raw === "string" ? raw.trim() : "";
  if (!body) throw new HttpError(400, "Please write a message.");
  if (body.length > MESSAGE_MAX) throw new HttpError(400, `Messages can be up to ${MESSAGE_MAX} characters.`);
  if (looksSensitive(body)) throw new HttpError(400, "Please do not put Social Security, bank or account numbers in messages.");
  const thread = await threadFor(db, ObjectId, user, params.kind, params.id);
  const from = sideOf(user);
  const messages = db.collection("messages");
  const recent = await messages.countDocuments({ [thread.field]: thread._id, from, createdAt: { $gt: new Date(Date.now() - 60000) } });
  if (recent >= MESSAGES_PER_MINUTE) throw new HttpError(429, "You are sending messages too quickly. Please wait a minute.");
  const doc = { [thread.field]: thread._id, userId: thread.userId, from, body, createdAt: new Date() };
  const { insertedId } = await messages.insertOne(doc);
  doc._id = insertedId;
  const message = publicMessage(doc);
  if (env.ROOMS) {
    try {
      await room(env, thread._id).fetch("https://room/broadcast", { method: "POST", body: JSON.stringify({ type: "message", message }) });
    } catch (e) {
      // Saved anyway; the other side sees it when their page catches up.
      console.error("Could not push message", e);
    }
  }
  return [{ message }, 201];
}

const ROUTES = [
  ["POST", /^\/auth\/signup$/, signup],
  ["POST", /^\/auth\/login$/, login],
  ["POST", /^\/auth\/admin-login$/, adminLogin],
  ["POST", /^\/auth\/logout$/, logout],
  ["GET", /^\/auth\/me$/, me],
  ["POST", /^\/intake$/, submitIntake],
  ["GET", /^\/intake$/, myIntake],
  ["PUT", /^\/intake$/, editIntake],
  ["POST", /^\/consultation$/, submitConsultation],
  ["GET", /^\/consultation$/, myConsultation],
  ["GET", /^\/admin\/intakes$/, adminIntakes],
  ["GET", /^\/admin\/consultations$/, adminConsultations],
  ["PATCH", /^\/admin\/intakes\/(?<id>[^/]+)$/, updateIntake],
  ["GET", /^\/admin\/clients$/, adminClients],
  ["GET", /^\/admin\/clients\/(?<id>[^/]+)$/, adminClient],
  ["PATCH", /^\/admin\/clients\/(?<id>[^/]+)$/, updateClient],
  ["DELETE", /^\/admin\/clients\/(?<id>[^/]+)$/, deleteClient],
  ["POST", /^\/admin\/intakes\/(?<id>[^/]+)\/comments$/, addComment],
  ["DELETE", /^\/admin\/comments\/(?<id>[^/]+)$/, deleteComment],
  ["GET", /^\/(?<kind>intakes|consultations)\/(?<id>[^/]+)\/messages$/, listMessages],
  ["POST", /^\/(?<kind>intakes|consultations)\/(?<id>[^/]+)\/messages$/, sendMessage],
];

// GET /intakes/:id/live or /consultations/:id/live with Upgrade: websocket.
// The person's session (not extended, see currentUser) and access to the form
// are checked here, then the socket is handed to that form's IntakeRoom
// (rooms are named by the form's id, and ids never repeat across collections). Browsers send the session
// cookie and Origin on WebSocket requests, and the Origin check keeps other
// sites from opening one with a visitor's cookie.
export async function handleLive(request, env, ctx) {
  const origin = request.headers.get("Origin") || "";
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response("Origin not allowed", { status: 403 });
  const match = new URL(request.url).pathname.match(/^\/(intakes|consultations)\/([^/]+)\/live$/);
  if (!match || request.method !== "GET") return new Response("Not found", { status: 404 });
  if (!env.ROOMS) return new Response("Live messages are not set up", { status: 503 });
  let side, threadId;
  try {
    [side, threadId] = await withDb(env, ctx, async (db, ObjectId) => {
      const user = await requireUser(db, request, env, null, { touch: false });
      const thread = await threadFor(db, ObjectId, user, match[1], match[2]);
      return [sideOf(user), thread._id];
    });
  } catch (e) {
    if (!(e instanceof HttpError)) console.error("Live connect error", e);
    return new Response(null, { status: e instanceof HttpError ? e.status : 500 });
  }
  return room(env, threadId).fetch("https://room/connect", { headers: { Upgrade: "websocket", "X-Room-Side": side } });
}

export async function handleApi(request, env, ctx) {
  const origin = request.headers.get("Origin") || "";
  const url = new URL(request.url);
  const matches = ROUTES.filter(([, re]) => re.test(url.pathname));

  if (!matches.length) return reply({ error: "Not found" }, 404, origin);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: headers(origin) });

  const route = matches.find(([method]) => method === request.method);
  if (!route) return reply({ error: "Method not allowed" }, 405, origin);

  // Browsers always send Origin on these cross-origin calls. Rejecting unknown
  // origins blocks other sites from using a visitor's session cookie.
  if (!ALLOWED_ORIGINS.includes(origin)) return reply({ error: "Origin not allowed" }, 403, origin);

  try {
    const params = url.pathname.match(route[1]).groups || {};
    const [body, status, cookie] = await withDb(env, ctx, (db, ObjectId) => route[2]({ db, ObjectId, request, url, params, env }));
    return reply(body, status, origin, cookie);
  } catch (e) {
    if (e instanceof HttpError) return reply(e.code ? { error: e.message, code: e.code } : { error: e.message }, e.status, origin);
    console.error("API error", e);
    return reply({ error: "Something went wrong. Please try again." }, 500, origin);
  }
}
