import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, INTAKE, CONSULTATION } from "./helpers.mjs";

let admin, ana, ben, intakeCase, manualCase;
const NOTE_MARK = "INTERNAL-NOTE-7f3a";
const TASK_MARK = "INTERNAL-TASK-91bc";

before(async () => {
  await reset();
  admin = await adminCookie();
  ana = await makeClient({ name: "Ana Notes" });
  ben = await makeClient({ name: "Ben Notes" });
  await call("POST", "/intake", { cookie: ana.cookie, body: INTAKE });
  await call("POST", "/consultation", { cookie: ana.cookie, body: CONSULTATION });
  intakeCase = (await call("GET", "/admin/cases?source=intake_form", { cookie: admin })).body.cases[0];
  manualCase = (await call("POST", "/admin/cases", { cookie: admin, body: { clientId: ana.id, title: "Amended return" } })).body.case;
});
after(close);

test("notes and tasks need Garo's session", async () => {
  for (const [method, path] of [["POST", "/admin/notes"], ["POST", "/admin/tasks"], ["GET", "/admin/tasks"]]) {
    assert.equal((await call(method, path, { body: method === "POST" ? { clientId: ana.id, body: "x", title: "x" } : undefined })).status, 401);
    assert.equal((await call(method, path, { cookie: ana.cookie, body: method === "POST" ? { clientId: ana.id, body: "x", title: "x" } : undefined })).status, 403);
  }
});

test("notes are validated, pinned and shown on the case and client file", async () => {
  assert.equal((await call("POST", "/admin/notes", { cookie: admin, body: { body: "no owner" } })).status, 400);
  assert.equal((await call("POST", "/admin/notes", { cookie: admin, body: { clientId: ana.id, body: "" } })).status, 400);
  assert.equal((await call("POST", "/admin/notes", { cookie: admin, body: { clientId: ana.id, body: "SSN 123-45-6789" } })).status, 400);
  assert.equal((await call("POST", "/admin/notes", { cookie: admin, body: { caseId: "0123456789abcdef01234567", body: "x" } })).status, 404);
  const n1 = await call("POST", "/admin/notes", { cookie: admin, body: { caseId: intakeCase.id, body: `${NOTE_MARK} prefers phone calls` } });
  assert.equal(n1.status, 201);
  assert.equal(n1.body.note.clientId, ana.id, "the case decides the client");
  const n2 = await call("POST", "/admin/notes", { cookie: admin, body: { clientId: ana.id, body: "General note", pinned: true } });
  const detail = await call("GET", `/admin/cases/${intakeCase.id}`, { cookie: admin });
  assert.deepEqual(detail.body.notes.map((n) => n.id), [n1.body.note.id], "only this case's notes");
  assert.ok(detail.body.events.some((e) => e.type === "note_added"));
  const file = await call("GET", `/admin/clients/${ana.id}`, { cookie: admin });
  assert.deepEqual(file.body.notes.map((n) => n.id), [n2.body.note.id, n1.body.note.id], "pinned first");
  const edited = await call("PATCH", `/admin/notes/${n2.body.note.id}`, { cookie: admin, body: { pinned: false, body: "Edited note" } });
  assert.equal(edited.body.note.pinned, false);
  assert.equal((await call("DELETE", `/admin/notes/${n2.body.note.id}`, { cookie: admin })).status, 200);
});

test("tasks feed My tasks on the dashboard", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const day = (n) => { const d = new Date(today + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  assert.equal((await call("POST", "/admin/tasks", { cookie: admin, body: { title: "x", dueDate: "tomorrow" } })).status, 400);
  const mk = async (title, dueDate, extra = {}) => (await call("POST", "/admin/tasks", { cookie: admin, body: { title, dueDate, ...extra } })).body.task;
  const late = await mk(`${TASK_MARK} call Ana back`, day(-2), { caseId: manualCase.id });
  await mk("File extension", today, { clientId: ana.id });
  await mk("Order supplies", day(3));
  await mk("Read new FTB guidance", null);
  const { body } = await call("GET", "/admin/dashboard", { cookie: admin });
  assert.deepEqual(body.tasks.overdue.map((t) => t.title), [late.title]);
  assert.equal(body.tasks.overdue[0].clientName, "Ana Notes");
  assert.equal(body.tasks.overdue[0].caseTitle, "Amended return");
  assert.equal(body.tasks.today.length, 1);
  assert.equal(body.tasks.upcoming.length, 1);
  assert.equal(body.tasks.someday.length, 1);
  const done = await call("PATCH", `/admin/tasks/${late.id}`, { cookie: admin, body: { status: "done" } });
  assert.equal(done.body.task.status, "done");
  assert.ok(done.body.task.completedAt);
  assert.equal((await call("GET", "/admin/dashboard", { cookie: admin })).body.tasks.overdue.length, 0);
  assert.equal((await call("PATCH", `/admin/tasks/${late.id}`, { cookie: admin, body: { status: "finished" } })).status, 400);
});

test("internal notes and tasks never appear in anything a client can fetch", async () => {
  await call("POST", "/admin/notes", { cookie: admin, body: { caseId: manualCase.id, body: `${NOTE_MARK} on the manual case` } });
  await call("POST", "/admin/tasks", { cookie: admin, body: { caseId: intakeCase.id, title: `${TASK_MARK} open task` } });
  const consult = (await call("GET", "/consultation", { cookie: ana.cookie })).body.consultation;
  const intake = (await call("GET", "/intake", { cookie: ana.cookie })).body.intake;
  const clientRoutes = [
    "/auth/me", "/intake", "/consultation", "/my/cases",
    `/intakes/${intake.id}/messages`, `/consultations/${consult.id}/messages`, `/cases/${manualCase.id}/messages`,
  ];
  for (const path of clientRoutes) {
    const res = await call("GET", path, { cookie: ana.cookie });
    assert.equal(res.status, 200, path);
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes(NOTE_MARK), `note leaked in ${path}`);
    assert.ok(!text.includes(TASK_MARK), `task leaked in ${path}`);
    assert.ok(!/"notes"\s*:\s*\[/.test(text) && !/"tasks"\s*:\s*\[/.test(text), `notes or tasks list in ${path}`);
  }
  // And another client cannot reach them at all.
  assert.equal((await call("GET", `/admin/cases/${manualCase.id}`, { cookie: ben.cookie })).status, 403);
});
