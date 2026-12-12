import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, INTAKE, CONSULTATION, ObjectId } from "./helpers.mjs";

let db, admin, ana, ben;

before(async () => {
  db = await reset();
  admin = await adminCookie();
  ana = await makeClient({ name: "Ana File" });
  ben = await makeClient({ name: "Ben File" });
  await call("POST", "/intake", { cookie: ana.cookie, body: INTAKE });
  await call("POST", "/consultation", { cookie: ana.cookie, body: CONSULTATION });
  await call("POST", "/intake", { cookie: ana.cookie, body: { ...INTAKE, taxYear: INTAKE.taxYear - 1 } });
});
after(close);

test("client routes need Garo's session", async () => {
  assert.equal((await call("GET", `/admin/clients/${ana.id}`)).status, 401);
  assert.equal((await call("GET", `/admin/clients/${ana.id}`, { cookie: ben.cookie })).status, 403);
  assert.equal((await call("PATCH", `/admin/clients/${ben.id}`, { cookie: ana.cookie, body: { blocked: true } })).status, 403);
  assert.equal((await call("DELETE", `/admin/clients/${ben.id}`, { cookie: ana.cookie, body: { confirm: ben.user.email } })).status, 403);
});

test("a client's file has every case, every form and one timeline", async () => {
  const caseId = (await call("GET", "/admin/cases?source=free_consultation", { cookie: admin })).body.cases[0].thread;
  await call("POST", `${caseId}/messages`, { cookie: ana.cookie, body: { body: "Hello from Ana" } });
  const { status, body } = await call("GET", `/admin/clients/${ana.id}`, { cookie: admin });
  assert.equal(status, 200);
  assert.equal(body.client.name, "Ana File");
  assert.equal(body.cases.length, 3, "archived case included");
  assert.equal(body.intakes.length, 2);
  assert.equal(body.intakes.filter((i) => i.archivedAt).length, 1, "the replaced form is kept and marked");
  assert.equal(body.consultations.length, 1);
  const kinds = body.timeline.map((t) => t.kind);
  assert.ok(kinds.includes("message") && kinds.includes("event"));
  assert.equal(body.timeline.find((t) => t.kind === "message").body, "Hello from Ana");
  for (let i = 1; i < body.timeline.length; i++) assert.ok(new Date(body.timeline[i - 1].at) >= new Date(body.timeline[i].at), "newest first");
});

test("contact details are validated and saved", async () => {
  const bad = [{ email: "not-an-email" }, { phone: "call me" }, { name: "" }, { tags: "vip" }, { tags: Array(11).fill("x") }, { isTest: "yes" }, {}];
  for (const body of bad) assert.equal((await call("PATCH", `/admin/clients/${ben.id}`, { cookie: admin, body })).status, 400, JSON.stringify(body));
  assert.equal((await call("PATCH", `/admin/clients/${ben.id}`, { cookie: admin, body: { email: ana.user.email } })).status, 409);
  const ok = await call("PATCH", `/admin/clients/${ben.id}`, { cookie: admin, body: { name: "Benjamin File", email: "Ben.New@Mail.test", phone: "(818) 555-0199", tags: ["vip", "vip", "rental"] } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.client.email, "ben.new@mail.test");
  assert.deepEqual(ok.body.client.tags, ["vip", "rental"]);
});

test("flagging a client as a test hides their cases and activity too", async () => {
  await call("PATCH", `/admin/clients/${ana.id}`, { cookie: admin, body: { isTest: true } });
  assert.equal((await call("GET", "/admin/cases", { cookie: admin })).body.total, 0);
  assert.equal(await db.collection("caseEvents").countDocuments({ userId: ana.user._id, isTest: { $ne: true } }), 0);
  await call("PATCH", `/admin/clients/${ana.id}`, { cookie: admin, body: { isTest: false } });
  assert.equal((await call("GET", "/admin/cases", { cookie: admin })).body.total, 2);
});

test("archiving is a soft delete that logs the client out and can be undone", async () => {
  const c = await makeClient({ name: "Cara Archive" });
  await call("POST", "/intake", { cookie: c.cookie, body: INTAKE });
  const res = await call("PATCH", `/admin/clients/${c.id}`, { cookie: admin, body: { archived: true } });
  assert.ok(res.body.client.archivedAt);
  assert.equal((await call("GET", "/intake", { cookie: c.cookie })).status, 401, "logged out");
  assert.ok(await db.collection("users").findOne({ _id: c.user._id }), "kept");
  assert.equal(await db.collection("intakes").countDocuments({ userId: c.user._id }), 1, "their form is kept");
  const list = (await call("GET", "/admin/clients", { cookie: admin })).body.clients.map((x) => x.name);
  assert.ok(!list.includes("Cara Archive"), "hidden by default");
  assert.ok((await call("GET", "/admin/clients?archived=1", { cookie: admin })).body.clients.some((x) => x.name === "Cara Archive"));
  await call("PATCH", `/admin/clients/${c.id}`, { cookie: admin, body: { archived: false } });
  assert.ok((await call("GET", "/admin/clients", { cookie: admin })).body.clients.some((x) => x.name === "Cara Archive"));
});

test("blocking ends sessions; unblocking lets the client back", async () => {
  const d = await makeClient({ name: "Dan Block" });
  await call("PATCH", `/admin/clients/${d.id}`, { cookie: admin, body: { blocked: true } });
  assert.equal((await call("GET", "/auth/me", { cookie: d.cookie })).status, 401);
  assert.equal((await call("GET", "/admin/clients", { cookie: admin })).body.clients.find((x) => x.id === d.id).blocked, true);
  await call("PATCH", `/admin/clients/${d.id}`, { cookie: admin, body: { blocked: false } });
  assert.equal((await call("GET", "/admin/clients", { cookie: admin })).body.clients.find((x) => x.id === d.id).blocked, false);
});

test("permanent deletion needs the client's email typed and removes everything", async () => {
  const e = await makeClient({ name: "Eve Purge", email: "eve@mail.test" });
  await call("POST", "/consultation", { cookie: e.cookie, body: CONSULTATION });
  const thread = (await call("GET", "/admin/cases?q=Eve", { cookie: admin })).body.cases[0].thread;
  await call("POST", `${thread}/messages`, { cookie: e.cookie, body: { body: "bye" } });
  assert.equal((await call("DELETE", `/admin/clients/${e.id}`, { cookie: admin })).status, 415, "a body is required");
  assert.equal((await call("DELETE", `/admin/clients/${e.id}`, { cookie: admin, body: { confirm: "DELETE" } })).status, 400);
  assert.ok(await db.collection("users").findOne({ _id: e.user._id }), "nothing deleted on a wrong confirmation");
  assert.equal((await call("DELETE", `/admin/clients/${e.id}`, { cookie: admin, body: { confirm: " EVE@mail.test " } })).status, 200);
  for (const c of ["users", "consultations", "messages", "cases", "caseEvents", "sessions"]) {
    const filter = c === "users" ? { _id: e.user._id } : { userId: e.user._id };
    assert.equal(await db.collection(c).countDocuments(filter), 0, c);
  }
  assert.equal((await call("GET", `/admin/clients/${new ObjectId()}`, { cookie: admin })).status, 404);
});
