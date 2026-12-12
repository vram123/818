import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, sentEmails, INTAKE, CONSULTATION, ObjectId } from "./helpers.mjs";

let db, admin, ana, ben;

before(async () => {
  db = await reset();
  admin = await adminCookie();
  ana = await makeClient({ name: "Ana Client" });
  ben = await makeClient({ name: "Ben Client" });
});
after(close);

test("case routes need Garo's session", async () => {
  assert.equal((await call("GET", "/admin/cases")).status, 401);
  assert.equal((await call("GET", "/admin/cases", { cookie: ana.cookie })).status, 403);
  assert.equal((await call("POST", "/admin/cases", { cookie: ana.cookie, body: { clientId: ana.id, title: "x" } })).status, 403);
  assert.equal((await call("GET", "/admin/cases", { cookie: admin, origin: "https://evil.example" })).status, 403);
});

test("an intake form and a consultation request each become a case", async () => {
  assert.equal((await call("POST", "/intake", { cookie: ana.cookie, body: INTAKE })).status, 201);
  assert.equal((await call("POST", "/consultation", { cookie: ana.cookie, body: CONSULTATION })).status, 201);
  const { body } = await call("GET", "/admin/cases", { cookie: admin });
  assert.equal(body.total, 2);
  const sources = body.cases.map((c) => c.source).sort();
  assert.deepEqual(sources, ["free_consultation", "intake_form"]);
  for (const c of body.cases) {
    assert.equal(c.status, "new");
    assert.equal(c.client.name, "Ana Client");
  }
  const intakeCase = body.cases.find((c) => c.source === "intake_form");
  assert.deepEqual(intakeCase.helpWanted, ["Tax preparation"]);
  assert.match(intakeCase.thread, /^\/intakes\/[a-f0-9]{24}$/);
});

test("a new intake form archives the old one and its case instead of deleting them", async () => {
  const first = await db.collection("intakes").findOne({ userId: ana.user._id });
  await call("POST", `/intakes/${first._id}/messages`, { cookie: ana.cookie, body: { body: "About my old form" } });
  assert.equal((await call("POST", "/intake", { cookie: ana.cookie, body: { ...INTAKE, filingStatus: "Head of household" } })).status, 201);

  assert.ok((await db.collection("intakes").findOne({ _id: first._id })).archivedAt, "old form kept, archived");
  assert.equal(await db.collection("messages").countDocuments({ intakeId: first._id }), 1, "its messages are kept");
  const mine = await call("GET", "/intake", { cookie: ana.cookie });
  assert.equal(mine.body.intake.answers.filingStatus, "Head of household");

  const active = await call("GET", "/admin/cases?source=intake_form", { cookie: admin });
  assert.equal(active.body.total, 1, "archived case hidden by default");
  const all = await call("GET", "/admin/cases?source=intake_form&archived=1", { cookie: admin });
  assert.equal(all.body.total, 2);
  // The client can no longer reach the archived form's conversation.
  assert.equal((await call("GET", `/intakes/${first._id}/messages`, { cookie: ana.cookie })).status, 404);
});

test("changing a case's status logs it and moves the client's tracker forward only", async () => {
  const { body } = await call("GET", "/admin/cases?source=intake_form", { cookie: admin });
  const c = body.cases[0];
  let res = await call("PATCH", `/admin/cases/${c.id}`, { cookie: admin, body: { status: "in_progress" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.case.status, "in_progress");
  assert.equal((await db.collection("intakes").findOne({ _id: new ObjectId(c.sourceId) })).status, "answered");
  res = await call("PATCH", `/admin/cases/${c.id}`, { cookie: admin, body: { status: "contacted" } });
  assert.equal(res.body.case.status, "contacted");
  const intake = await call("GET", "/intake", { cookie: ana.cookie });
  assert.equal(intake.body.intake.status, "answered", "the tracker never moves backwards");

  const detail = await call("GET", `/admin/cases/${c.id}`, { cookie: admin });
  const changes = detail.body.events.filter((e) => e.type === "status_changed").map((e) => e.payload.to);
  assert.deepEqual(changes, ["contacted", "in_progress"]);
});

test("case updates are validated on the server", async () => {
  const { body } = await call("GET", "/admin/cases?source=intake_form", { cookie: admin });
  const id = body.cases[0].id;
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { status: "closed-ish" } })).status, 400);
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { priority: "urgent" } })).status, 400);
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { uploadLink: "http://insecure.example" } })).status, 400);
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { deadline: "2026-02-30" } })).status, 400);
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { status: { $ne: "x" } } })).status, 400);
  assert.equal((await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: {} })).status, 400);
  assert.equal((await call("PATCH", "/admin/cases/not-an-id", { cookie: admin, body: { status: "new" } })).status, 404);
  assert.equal((await call("GET", "/admin/cases?limit=99999&status=bogus", { cookie: admin })).status, 200);
  const ok = await call("PATCH", `/admin/cases/${id}`, { cookie: admin, body: { deadline: "2027-04-15", priority: "high", uploadLink: "https://secure.example/upload" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.case.deadline, "2027-04-15");
  assert.equal((await call("GET", "/intake", { cookie: ana.cookie })).body.intake.deadline, "2027-04-15", "client sees the deadline");
});

test("client messages flag the case; Garo's reply clears it and emails a link only", async () => {
  const { body } = await call("GET", "/admin/cases?source=free_consultation", { cookie: admin });
  const c = body.cases[0];
  await call("POST", `${c.thread}/messages`, { cookie: ana.cookie, body: { body: "Do I qualify for the home office deduction?" } });
  let after = (await call("GET", `/admin/cases/${c.id}`, { cookie: admin })).body.case;
  assert.equal(after.clientWaiting, true);
  assert.equal(after.unread, 1);
  const waiting = await call("GET", "/admin/cases?queue=waiting_on_me", { cookie: admin });
  assert.ok(waiting.body.cases.some((x) => x.id === c.id));

  sentEmails.length = 0;
  await call("POST", `${c.thread}/messages`, { cookie: admin, body: { body: "Yes, your 2025 home office qualifies." } });
  after = (await call("GET", `/admin/cases/${c.id}`, { cookie: admin })).body.case;
  assert.equal(after.clientWaiting, false);
  assert.equal(after.unread, 0);
  assert.equal(sentEmails.length, 1);
  const mail = sentEmails[0];
  assert.equal(mail.subject, "You have a new message from Garo");
  assert.deepEqual(mail.to, [ana.user.email]);
  assert.ok(!mail.text.includes("home office") && !mail.html.includes("home office"), "no message content in the email");
  assert.ok(mail.text.includes("https://818accountingserve.com/pages/dashboard.html"));

  // A second message right away does not send a second email.
  await call("POST", `${c.thread}/messages`, { cookie: admin, body: { body: "One more thing." } });
  assert.equal(sentEmails.length, 1);
});

test("clients reach only their own conversations and cases", async () => {
  const { body } = await call("GET", "/admin/cases?source=free_consultation", { cookie: admin });
  const thread = body.cases[0].thread;
  assert.equal((await call("GET", `${thread}/messages`, { cookie: ben.cookie })).status, 404);
  assert.equal((await call("POST", `${thread}/messages`, { cookie: ben.cookie, body: { body: "hi" } })).status, 404);
  assert.equal((await call("GET", `/admin/cases/${body.cases[0].id}`, { cookie: ben.cookie })).status, 403);
  const bens = await call("GET", "/my/cases", { cookie: ben.cookie });
  assert.deepEqual(bens.body.cases, []);
});

test("Garo can open a case by hand and talk to the client on it", async () => {
  const res = await call("POST", "/admin/cases", { cookie: admin, body: { clientId: ben.id, title: "Payroll setup call", priority: "high" } });
  assert.equal(res.status, 201);
  assert.equal(res.body.case.source, "manual");
  assert.equal(res.body.case.thread, `/cases/${res.body.case.id}`);
  assert.equal((await call("POST", "/admin/cases", { cookie: admin, body: { clientId: ben.id } })).status, 400);
  assert.equal((await call("POST", "/admin/cases", { cookie: admin, body: { clientId: "0123456789abcdef01234567", title: "x" } })).status, 404);

  await call("POST", `${res.body.case.thread}/messages`, { cookie: admin, body: { body: "Let's set up payroll." } });
  const mine = await call("GET", "/my/cases", { cookie: ben.cookie });
  assert.equal(mine.body.cases.length, 1);
  for (const hidden of ["priority", "status", "clientWaiting", "isTest", "notes", "tasks", "events"]) {
    assert.equal(hidden in mine.body.cases[0], false, `clients never see ${hidden}`);
  }
  const msgs = await call("GET", `${res.body.case.thread}/messages`, { cookie: ben.cookie });
  assert.equal(msgs.body.messages.length, 1);
  assert.equal((await call("GET", `${res.body.case.thread}/messages`, { cookie: ana.cookie })).status, 404);
});
