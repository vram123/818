import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, ObjectId } from "./helpers.mjs";
import testFlags from "../migrations/001-test-flags.mjs";
import backfill from "../migrations/002-cases-backfill.mjs";
import { isLocal } from "../scripts/migrate.mjs";

let db;
const ids = {};

// Existing data shaped like production before cases existed.
async function seed() {
  const users = db.collection("users");
  const mk = async (name, email) => (await users.insertOne({ name, email, role: "client", createdAt: new Date("2026-11-01") })).insertedId;
  ids.real = await mk("Ana Real", "ana@mail.test");
  ids.real2 = await mk("Ben Real", "ben@mail.test");
  ids.tester = await mk("Flow Tester", "flow@mail.test");
  ids.example = await mk("Someone", "someone@example.com");
  ids.contest = await mk("Contestant", "contest@mail.test"); // "test" inside a word is not a test account

  const intake = async (userId, status, at) => (await db.collection("intakes").insertOne({
    userId, status, createdAt: new Date(at), answers: { taxYear: 2025, services: ["Tax preparation"] },
  })).insertedId;
  ids.iNew = await intake(ids.real, "new", "2026-11-02");
  ids.iReviewedQuiet = await intake(ids.real2, "reviewed", "2026-11-03");
  ids.iReviewedTalked = await intake(ids.tester, "reviewed", "2026-11-04");
  ids.iAnswered = await intake(ids.example, "answered", "2026-11-05");
  ids.iFinal = await intake(ids.contest, "final", "2026-11-06");
  ids.cQuiet = (await db.collection("consultations").insertOne({ userId: ids.real, createdAt: new Date("2026-11-07"), answers: { help: ["Tax planning"] } })).insertedId;
  ids.cReplied = (await db.collection("consultations").insertOne({ userId: ids.real2, createdAt: new Date("2026-11-08"), answers: { help: ["Payroll"] } })).insertedId;

  const msg = (field, id, userId, from, at) => ({ [field]: id, userId, from, body: "hello", createdAt: new Date(at) });
  await db.collection("messages").insertMany([
    msg("intakeId", ids.iReviewedTalked, ids.tester, "client", "2026-11-04T10:00Z"),
    msg("intakeId", ids.iReviewedTalked, ids.tester, "garo", "2026-11-04T11:00Z"),
    msg("intakeId", ids.iReviewedTalked, ids.tester, "client", "2026-11-04T12:00Z"), // unanswered
    msg("consultationId", ids.cReplied, ids.real2, "client", "2026-11-08T10:00Z"),
    msg("consultationId", ids.cReplied, ids.real2, "garo", "2026-11-08T11:00Z"),
  ]);
}

before(async () => {
  db = await reset();
  await seed();
});
after(close);

test("001 flags test accounts only by email domain or the word test/tester", async () => {
  const plan = await testFlags.plan(db);
  assert.equal(plan.wouldFlag, 2);
  assert.deepEqual(plan.accounts.sort(), ["Flow Tester <flow@mail.test>", "Someone <someone@example.com>"]);
  assert.equal((await db.collection("users").countDocuments({ isTest: true })), 0, "plan writes nothing");
  await testFlags.up(db);
  assert.equal(await db.collection("users").countDocuments({ isTest: true }), 2);
  assert.equal(await db.collection("users").countDocuments({}), 5, "nothing deleted");
});

test("002 plan is a dry run with counts per resulting status", async () => {
  const plan = await backfill.plan(db);
  assert.equal(await db.collection("cases").countDocuments(), 0, "plan writes nothing");
  assert.equal(plan.casesToCreate, 7);
  assert.deepEqual(plan.byResultingStatus, { new: 3, contacted: 3, solution_delivered: 1 });
  assert.equal(plan.clientWaiting, 1);
  assert.equal(plan.testRecords, 2);
  assert.equal(plan.messagesToLink, 5);
});

test("002 maps each record to the right status and never to closed", async () => {
  await backfill.up(db);
  const statusOf = async (sourceId) => (await db.collection("cases").findOne({ sourceId })).status;
  assert.equal(await statusOf(ids.iNew), "new");
  assert.equal(await statusOf(ids.iReviewedQuiet), "new", "received but never contacted goes to the earlier status");
  assert.equal(await statusOf(ids.iReviewedTalked), "contacted");
  assert.equal(await statusOf(ids.iAnswered), "contacted");
  assert.equal(await statusOf(ids.iFinal), "solution_delivered");
  assert.equal(await statusOf(ids.cQuiet), "new");
  assert.equal(await statusOf(ids.cReplied), "contacted");
  assert.equal(await db.collection("cases").countDocuments({ status: "closed" }), 0);

  const waiting = await db.collection("cases").findOne({ sourceId: ids.iReviewedTalked });
  assert.equal(waiting.clientWaiting, true);
  assert.equal(waiting.isTest, true);
  assert.equal((await db.collection("cases").findOne({ sourceId: ids.cReplied })).clientWaiting, false);

  // Messages are linked; only the client's message after Garo's reply is unread.
  assert.equal(await db.collection("messages").countDocuments({ caseId: { $exists: false } }), 0);
  const unread = await db.collection("messages").find({ readAt: { $exists: false } }).toArray();
  assert.equal(unread.length, 1);
  assert.equal(unread[0].from, "client");
  assert.equal(unread[0].direction, "inbound");
  // The forms themselves are untouched.
  assert.equal((await db.collection("intakes").findOne({ _id: ids.iAnswered })).status, "answered");
});

test("002 is safe to run again", async () => {
  const report = await backfill.up(db);
  assert.deepEqual(report, { casesCreated: 0, messagesLinked: 0 });
  assert.equal(await db.collection("cases").countDocuments(), 7);
  assert.equal(await db.collection("caseEvents").countDocuments(), 7);
});

test("002 and 001 roll back exactly what they added", async () => {
  // A case made by the app (not the backfill) must survive the rollback.
  await db.collection("cases").insertOne({ userId: ids.real, source: "manual", title: "Phone call", status: "new", createdAt: new Date() });
  const report = await backfill.down(db);
  assert.equal(report.casesRemoved, 7);
  assert.equal(await db.collection("cases").countDocuments(), 1);
  assert.equal(await db.collection("caseEvents").countDocuments(), 0);
  assert.equal(await db.collection("messages").countDocuments({ caseId: { $exists: true } }), 0);
  assert.equal(await db.collection("messages").countDocuments(), 5, "no message deleted");
  await testFlags.down(db);
  assert.equal(await db.collection("users").countDocuments({ isTest: { $exists: true } }), 0);
});

test("the migration runner only treats this computer as local", () => {
  assert.equal(isLocal("mongodb://127.0.0.1:27017"), true);
  assert.equal(isLocal("mongodb://localhost:27017/x"), true);
  assert.equal(isLocal("mongodb+srv://user:pw@cluster0.abcde.mongodb.net"), false);
  assert.equal(isLocal("mongodb://db.example.net:27017"), false);
  assert.equal(new ObjectId().toString().length, 24);
});
