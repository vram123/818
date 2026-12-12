// Client portal API: accounts, intake answers and the accountant's admin view.
// Every permission check happens here; hiding pages in the site is not security.

import { ALLOWED_ORIGINS } from "./config.js";
import { withDb } from "./db.js";
import { ADMIN, adminKey, hashPassword, verifyPassword, dummyVerify, createSession, deleteSession, sessionCookie } from "./auth.js";
import { expectedAdminCode } from "./admin-code.js";
import { validateIntake, looksSensitive } from "./intake.js";
import { validateConsultation } from "./consultation.js";
import { HttpError, headers, reply, readJson, clientIp, requireUser, toDay } from "./http.js";
import { ensureCase, archiveCasesOf, STATUS_FOR_STAGE, NOT_ARCHIVED, routes as caseRoutes } from "./cases.js";
import { logEvent } from "./events.js";
import { routes as dashboardRoutes } from "./dashboard.js";
import { routes as inboxRoutes } from "./inbox.js";
import { threadFor, sideOf, publicMessage, room, postMessage, threadSummary } from "./messaging.js";
import { publicIntake, publicConsultation, publicComment } from "./public.js";
import { routes as clientRoutes } from "./clients.js";
import { routes as noteRoutes } from "./notes.js";
import { routes as checklistRoutes } from "./checklist.js";
import { securityDoc, activeSecret, checkSecondFactor, startSetup, pendingSecret, verifyTotp, enable as enableTotp, disable as disableTotp, newRecoveryCodes, recoveryLeft } from "./totp.js";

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
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Progress of a client's intake, in order: form sent, received by Garo,
// Garo answered, final solution. Keep in sync with STAGES in src/js/portal.js.
const STAGES = ["new", "reviewed", "answered", "final"];
const COMMENT_MAX = 2000;
const MESSAGE_MAX = 2000;
// Messages one side may send on one intake per minute.
const MESSAGES_PER_MINUTE = 20;

function publicUser(user) {
  return { name: user.name, email: user.email, role: user.role };
}


// Garo's comments (see public.js) for some clients, oldest first.
function commentsFor(db, userIds) {
  return db.collection("comments").find({ userId: { $in: userIds } }).sort({ createdAt: 1 }).toArray();
}

// Login attempts are counted before the password is checked, in one atomic
// update, so firing many requests at once cannot get past the limit. A
// window that has expired (but not yet been swept by the TTL index) restarts
// at 1. Keys always carry a prefix (email:, login-ip:, admin-ip:,
// signup-ip:, admin-2fa:) so a typed-in "email" can never land on another
// counter such as admin-code:<date>.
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
  if (user.deletedAt) throw new HttpError(403, "This account has been closed. Please call 310-941-1144.");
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
  if (!env.ADMIN_PASSWORD_HASH) {
    console.error("ADMIN_PASSWORD_HASH is missing; admin login is disabled");
    throw new HttpError(503, "Admin login is not set up.");
  }
  // With two-factor on, the second step is the authenticator code (or a
  // recovery code) instead of the daily admin code.
  const security = await securityDoc(db);
  const twoFactor = Boolean(await activeSecret(env, security));
  const expected = twoFactor ? null : expectedAdminCode(today);
  if (!twoFactor && !expected) {
    console.error("The admin code rule (src/admin-code.js) is missing and two-factor is off; admin login is disabled");
    throw new HttpError(503, "Admin login is not set up.");
  }
  if (!code) throw new HttpError(400, twoFactor ? "Enter the code from your authenticator app." : "Enter your admin code.");

  const key = "admin-ip:" + clientIp(request);
  await takeAttempt(db, key, MAX_FAILED_ADMIN_LOGINS);
  const dayKey = `admin-code:${today.year}-${today.month}-${today.day}`;
  const wrongCodes = await db.collection("login_failures").findOne({ _id: dayKey });
  if (wrongCodes && wrongCodes.count >= MAX_WRONG_ADMIN_CODES) {
    throw new HttpError(429, "Admin login is closed for today. Please try again tomorrow.");
  }
  // One message covers either check failing, so a response never says the
  // password alone was right. The second factor is only checked after the
  // right password, so a wrong password never uses up a recovery code.
  const passwordOk = await verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  const codeOk = passwordOk && (twoFactor ? Boolean(await checkSecondFactor(db, env, security, code)) : sameText(code, String(expected)));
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

// ---------- Garo's two-factor settings (see totp.js) ----------

async function twoFactorStatus({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const doc = await securityDoc(db);
  const enabled = Boolean(await activeSecret(env, doc));
  return [{ enabled, enabledAt: enabled ? doc.enabledAt : null, recoveryLeft: enabled ? recoveryLeft(doc) : 0 }, 200];
}

async function twoFactorSetup({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  if (await activeSecret(env, await securityDoc(db))) throw new HttpError(400, "Two-factor login is already on. Turn it off first to set up a new app.");
  return [await startSetup(db, env), 200];
}

// Codes typed on the settings page are limited like logins.
async function settingsCode(db, request) {
  const code = String((await readJson(request)).code || "").replace(/\s/g, "").slice(0, 20);
  if (!code) throw new HttpError(400, "Enter the code from your authenticator app.");
  await takeAttempt(db, "admin-2fa:" + clientIp(request), 5);
  return code;
}

async function twoFactorEnable({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const code = await settingsCode(db, request);
  const secret = await pendingSecret(env, await securityDoc(db));
  if (!secret) throw new HttpError(400, "Start the setup again: it expired or was not started.");
  const step = await verifyTotp(secret, code);
  if (step == null) throw new HttpError(400, "That code did not match. Check the time on your phone and try the newest code.");
  const recoveryCodes = await enableTotp(db, env, secret, step);
  await clearAttempts(db, "admin-2fa:" + clientIp(request));
  return [{ enabled: true, recoveryCodes }, 200];
}

async function twoFactorNewCodes({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const code = await settingsCode(db, request);
  const doc = await securityDoc(db);
  if (!(await checkSecondFactor(db, env, doc, code))) throw new HttpError(400, "That code did not match.");
  const { codes, stored } = await newRecoveryCodes();
  await db.collection("adminSecurity").updateOne({ _id: doc._id }, { $set: { recovery: stored } });
  await clearAttempts(db, "admin-2fa:" + clientIp(request));
  return [{ recoveryCodes: codes }, 200];
}

async function twoFactorDisable({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const code = await settingsCode(db, request);
  if (!(await checkSecondFactor(db, env, await securityDoc(db), code))) throw new HttpError(400, "That code did not match.");
  await disableTotp(db);
  await clearAttempts(db, "admin-2fa:" + clientIp(request));
  return [{ enabled: false }, 200];
}

async function logout({ db, request }) {
  await deleteSession(db, request);
  return [{ ok: true }, 200, sessionCookie(request, null)];
}

async function me({ db, request, env }) {
  return [{ user: publicUser(await requireUser(db, request, env)) }, 200];
}

// Each client has one current intake form. A new one replaces the old one:
// it is saved (with its case) first, then the old forms and their cases are
// archived: hidden, but kept with their messages for history.
async function submitIntake({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const { answers, error } = validateIntake(await readJson(request));
  if (error) throw new HttpError(400, error);
  const intakes = db.collection("intakes");
  const doc = { userId: user._id, answers, status: "new", createdAt: new Date() };
  const { insertedId } = await intakes.insertOne(doc);
  doc._id = insertedId;
  await ensureCase(db, "intake_form", doc);
  await archiveReplaced(db, "intakes", "intake_form", user, insertedId);
  return [{ intake: publicIntake(doc) }, 201];
}

async function archiveReplaced(db, collection, source, user, keepId) {
  const old = await db.collection(collection).find({ userId: user._id, _id: { $ne: keepId }, ...NOT_ARCHIVED }, { projection: { _id: 1 } }).toArray();
  if (!old.length) return;
  const ids = old.map((d) => d._id);
  await db.collection(collection).updateMany({ _id: { $in: ids } }, { $set: { archivedAt: new Date() } });
  await archiveCasesOf(db, source, ids, "replaced by a newer form");
}

function latestIntake(db, user) {
  return db.collection("intakes").findOne({ userId: user._id, ...NOT_ARCHIVED }, { sort: { createdAt: -1 } });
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
  const caseDoc = await ensureCase(db, "intake_form", doc);
  await db.collection("cases").updateOne({ _id: caseDoc._id }, { $set: { lastClientActivityAt: updatedAt, updatedAt, taxYear: answers.taxYear } });
  await logEvent(db, caseDoc, "intake_edited", "client");
  return [{ intake: publicIntake({ ...doc, answers, updatedAt }) }, 200];
}

// Free consultation answers from pages/consultation.html. Like the intake,
// each client keeps one current request: a new one is saved, then older ones
// are archived.
async function submitConsultation({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const { answers, error } = validateConsultation(await readJson(request));
  if (error) throw new HttpError(400, error);
  const doc = { userId: user._id, answers, createdAt: new Date() };
  const { insertedId } = await db.collection("consultations").insertOne(doc);
  doc._id = insertedId;
  await ensureCase(db, "free_consultation", doc);
  await archiveReplaced(db, "consultations", "free_consultation", user, insertedId);
  return [{ consultation: publicConsultation(doc) }, 201];
}

async function myConsultation({ db, request, env }) {
  const user = await requireUser(db, request, env, "client");
  const doc = await db.collection("consultations").findOne({ userId: user._id, ...NOT_ARCHIVED }, { sort: { createdAt: -1 } });
  return [{ consultation: doc ? publicConsultation(doc) : null }, 200];
}

async function adminConsultations({ db, request, env }) {
  await requireUser(db, request, env, "admin");
  const docs = await db.collection("consultations").find({ ...NOT_ARCHIVED }).sort({ createdAt: -1 }).limit(200).toArray();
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

async function adminIntakes({ db, request, url, env }) {
  await requireUser(db, request, env, "admin");
  const status = url.searchParams.get("status");
  const filter = STAGES.includes(status) ? { status, ...NOT_ARCHIVED } : { ...NOT_ARCHIVED };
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
    const deadline = toDay(b.deadline, "deadline");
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
  // The case follows: its status and deadline match the form's.
  const caseDoc = await ensureCase(db, "intake_form", doc, { status: STATUS_FOR_STAGE[doc.status] || "new" });
  const caseSet = { updatedAt: new Date() };
  if (set.status && STATUS_FOR_STAGE[set.status] !== caseDoc.status) {
    caseSet.status = STATUS_FOR_STAGE[set.status];
    await logEvent(db, caseDoc, "status_changed", "garo", { from: caseDoc.status, to: caseSet.status });
  }
  if ("deadline" in b) caseSet.deadline = set.deadline || null;
  await db.collection("cases").updateOne({ _id: caseDoc._id }, { $set: caseSet });
  return [{ intake: publicIntake(doc) }, 200];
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
  // The client's page shows whatever it fetches, so Garo's messages count as read.
  if (user.role === "client" && docs.some((d) => d.from === "garo" && !d.readAt)) {
    await db.collection("messages").updateMany({ [thread.field]: thread._id, from: "garo", readAt: { $exists: false } }, { $set: { readAt: new Date() } });
  }
  return [{ messages: docs.map(publicMessage) }, 200];
}

// Saves a message, then pushes it to every open page on this conversation. Same
// rule as the intake notes and comments: no SSNs or account numbers.
async function sendMessage({ db, ObjectId, request, params, env, ctx }) {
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
  const { message, notify } = await postMessage(db, env, thread, from, body);
  if (notify) ctx.waitUntil(notify);
  return [{ message }, 201];
}

const ROUTES = [
  ["POST", /^\/auth\/signup$/, signup],
  ["POST", /^\/auth\/login$/, login],
  ["POST", /^\/auth\/admin-login$/, adminLogin],
  ["POST", /^\/auth\/logout$/, logout],
  ["GET", /^\/admin\/2fa$/, twoFactorStatus],
  ["POST", /^\/admin\/2fa\/setup$/, twoFactorSetup],
  ["POST", /^\/admin\/2fa\/enable$/, twoFactorEnable],
  ["POST", /^\/admin\/2fa\/recovery-codes$/, twoFactorNewCodes],
  ["POST", /^\/admin\/2fa\/disable$/, twoFactorDisable],
  ["GET", /^\/auth\/me$/, me],
  ["POST", /^\/intake$/, submitIntake],
  ["GET", /^\/intake$/, myIntake],
  ["PUT", /^\/intake$/, editIntake],
  ["POST", /^\/consultation$/, submitConsultation],
  ["GET", /^\/consultation$/, myConsultation],
  ["GET", /^\/admin\/intakes$/, adminIntakes],
  ["GET", /^\/admin\/consultations$/, adminConsultations],
  ["PATCH", /^\/admin\/intakes\/(?<id>[^/]+)$/, updateIntake],
  ["POST", /^\/admin\/intakes\/(?<id>[^/]+)\/comments$/, addComment],
  ["DELETE", /^\/admin\/comments\/(?<id>[^/]+)$/, deleteComment],
  ["GET", /^\/(?<kind>intakes|consultations|cases)\/(?<id>[^/]+)\/messages$/, listMessages],
  ["POST", /^\/(?<kind>intakes|consultations|cases)\/(?<id>[^/]+)\/messages$/, sendMessage],
  ...caseRoutes,
  ...dashboardRoutes,
  ...inboxRoutes,
  ...clientRoutes,
  ...noteRoutes,
  ...checklistRoutes,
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
  const match = new URL(request.url).pathname.match(/^\/(intakes|consultations|cases)\/([^/]+)\/live$/);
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
    const [body, status, cookie] = await withDb(env, ctx, (db, ObjectId) => route[2]({ db, ObjectId, request, url, params, env, ctx }));
    return reply(body, status, origin, cookie);
  } catch (e) {
    if (e instanceof HttpError) return reply(e.code ? { error: e.message, code: e.code } : { error: e.message }, e.status, origin);
    console.error("API error", e);
    return reply({ error: "Something went wrong. Please try again." }, 500, origin);
  }
}
