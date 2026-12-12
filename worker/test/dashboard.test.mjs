import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, INTAKE, CONSULTATION } from "./helpers.mjs";

let db, admin;

before(async () => {
  db = await reset();
  admin = await adminCookie();
});
after(close);

test("the dashboard needs Garo's session", async () => {
  const client = await makeClient();
  assert.equal((await call("GET", "/admin/dashboard")).status, 401);
  assert.equal((await call("GET", "/admin/dashboard", { cookie: client.cookie })).status, 403);
});

test("every counter matches the case list it links to", async () => {
  const a = await makeClient({ name: "Waiting Wendy" });
  const b = await makeClient({ name: "Quiet Quinn" });
  const t = await makeClient({ name: "Flow Tester", isTest: true });
  await call("POST", "/intake", { cookie: a.cookie, body: INTAKE });
  await call("POST", "/consultation", { cookie: b.cookie, body: CONSULTATION });
  await call("POST", "/consultation", { cookie: t.cookie, body: CONSULTATION });

  const wendy = (await call("GET", "/admin/cases?q=Wendy", { cookie: admin })).body.cases[0];
  const quinn = (await call("GET", "/admin/cases?q=Quinn", { cookie: admin })).body.cases[0];
  await call("POST", `${wendy.thread}/messages`, { cookie: a.cookie, body: { body: "Any news?" } });
  await call("POST", `${quinn.thread}/messages`, { cookie: admin, body: { body: "Can you send last year's return?" } });
  await call("PATCH", `/admin/cases/${quinn.id}`, { cookie: admin, body: { status: "contacted" } });
  const soon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  await call("PATCH", `/admin/cases/${wendy.id}`, { cookie: admin, body: { deadline: soon } });

  const { status, body } = await call("GET", "/admin/dashboard", { cookie: admin });
  assert.equal(status, 200);
  assert.deepEqual(body.counts, { new: 1, waiting_on_me: 1, waiting_on_client: 1, docs_missing: 0, solutions_due: 1 });
  for (const [queue, n] of Object.entries(body.counts)) {
    const list = await call("GET", `/admin/cases?queue=${queue}`, { cookie: admin });
    assert.equal(list.body.total, n, `queue ${queue}`);
  }
  assert.equal(body.oldestWaiting.length, 1);
  assert.equal(body.oldestWaiting[0].client.name, "Waiting Wendy");
  assert.equal(body.deadlines[0].id, wendy.id);
  assert.ok(body.activity.length >= 5);
  assert.ok(body.activity.every((e) => e.clientName !== "Flow Tester"), "test records are hidden");

  const withTests = await call("GET", "/admin/dashboard?tests=1", { cookie: admin });
  assert.equal(withTests.body.counts.new, 2);
});
