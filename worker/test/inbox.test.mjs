import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, INTAKE, CONSULTATION } from "./helpers.mjs";

let admin, ana, ben, anaCase, benCase;

before(async () => {
  await reset();
  admin = await adminCookie();
  ana = await makeClient({ name: "Ana Inbox" });
  ben = await makeClient({ name: "Ben Inbox" });
  await call("POST", "/intake", { cookie: ana.cookie, body: INTAKE });
  await call("POST", "/consultation", { cookie: ben.cookie, body: CONSULTATION });
  anaCase = (await call("GET", "/admin/cases?q=Ana", { cookie: admin })).body.cases[0];
  benCase = (await call("GET", "/admin/cases?q=Ben", { cookie: admin })).body.cases[0];
});
after(close);

test("the inbox and templates need Garo's session", async () => {
  for (const [method, path] of [["GET", "/admin/inbox"], ["GET", "/admin/inbox/unread"], ["GET", "/admin/templates"], ["POST", "/admin/templates"]]) {
    assert.equal((await call(method, path, { body: method === "POST" ? {} : undefined })).status, 401, path);
    assert.equal((await call(method, path, { cookie: ana.cookie, body: method === "POST" ? {} : undefined })).status, 403, path);
  }
});

test("conversations list unread first, with filters and search", async () => {
  await call("POST", `${benCase.thread}/messages`, { cookie: admin, body: { body: "Hello Ben, here is your plan." } });
  await call("POST", `${anaCase.thread}/messages`, { cookie: ana.cookie, body: { body: "Question about my rental property" } });
  await call("POST", `${benCase.thread}/messages`, { cookie: admin, body: { body: "One more note for Ben." } });

  let { body } = await call("GET", "/admin/inbox", { cookie: admin });
  assert.deepEqual(body.conversations.map((c) => c.client.name), ["Ana Inbox", "Ben Inbox"], "unread comes first even if older");
  assert.equal(body.conversations[0].unread, 1);
  assert.equal(body.conversations[0].last.snippet, "Question about my rental property");
  assert.equal((await call("GET", "/admin/inbox/unread", { cookie: admin })).body.unread, 1);

  assert.equal((await call("GET", "/admin/inbox?filter=waiting", { cookie: admin })).body.total, 1);
  assert.equal((await call("GET", "/admin/inbox?q=rental", { cookie: admin })).body.conversations[0].client.name, "Ana Inbox");
  assert.equal((await call("GET", "/admin/inbox?q=Ben%20Inbox", { cookie: admin })).body.total, 1);
  assert.equal((await call("GET", "/admin/inbox?q=nothing-matches", { cookie: admin })).body.total, 0);

  await call("POST", `/admin/cases/${anaCase.id}/read`, { cookie: admin, body: {} });
  ({ body } = await call("GET", "/admin/inbox?filter=unread", { cookie: admin }));
  assert.equal(body.total, 0);
  // Read, but still waiting for an answer.
  assert.equal((await call("GET", "/admin/inbox?filter=waiting", { cookie: admin })).body.total, 1);
});

test("the client's page marks Garo's messages read", async () => {
  await call("GET", `${benCase.thread}/messages`, { cookie: ben.cookie });
  const msgs = (await call("GET", `${benCase.thread}/messages`, { cookie: admin })).body.messages;
  assert.ok(msgs.every((m) => m.readAt), "seen by the client");
});

test("reply templates are validated and saved", async () => {
  assert.equal((await call("POST", "/admin/templates", { cookie: admin, body: { name: "", body: "x" } })).status, 400);
  assert.equal((await call("POST", "/admin/templates", { cookie: admin, body: { name: "Bad", body: "SSN 123-45-6789" } })).status, 400);
  assert.equal((await call("POST", "/admin/templates", { cookie: admin, body: { name: "Long", body: "x".repeat(2001) } })).status, 400);
  const created = await call("POST", "/admin/templates", { cookie: admin, body: { name: "Welcome", category: "Intro", body: "Hi {{first_name}}, thanks for reaching out." } });
  assert.equal(created.status, 201);
  const id = created.body.template.id;
  const edited = await call("PATCH", `/admin/templates/${id}`, { cookie: admin, body: { name: "Welcome note" } });
  assert.equal(edited.body.template.name, "Welcome note");
  assert.equal(edited.body.template.body, "Hi {{first_name}}, thanks for reaching out.");
  assert.equal((await call("GET", "/admin/templates", { cookie: admin })).body.templates.length, 1);
  assert.equal((await call("DELETE", `/admin/templates/${id}`, { cookie: admin })).status, 200);
  assert.equal((await call("DELETE", `/admin/templates/${id}`, { cookie: admin })).status, 404);
});
