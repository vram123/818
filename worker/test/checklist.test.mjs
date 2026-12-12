import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, sentEmails, INTAKE } from "./helpers.mjs";
import starters from "../migrations/003-checklist-templates.mjs";

let db, admin, ana, ben, c;

before(async () => {
  db = await reset();
  admin = await adminCookie();
  ana = await makeClient({ name: "Ana Docs" });
  ben = await makeClient({ name: "Ben Docs" });
  await call("POST", "/intake", { cookie: ana.cookie, body: INTAKE });
  c = (await call("GET", "/admin/cases", { cookie: admin })).body.cases[0];
});
after(close);

test("checklist routes need the right person", async () => {
  assert.equal((await call("POST", `/admin/cases/${c.id}/documents`, { cookie: ana.cookie, body: { label: "W-2" } })).status, 403);
  assert.equal((await call("GET", "/admin/documents", { cookie: ana.cookie })).status, 403);
  assert.equal((await call("GET", "/admin/checklists")).status, 401);
});

test("Garo requests documents; the client sees them and marks them sent", async () => {
  assert.equal((await call("POST", `/admin/cases/${c.id}/documents`, { cookie: admin, body: { label: "" } })).status, 400);
  assert.equal((await call("POST", `/admin/cases/${c.id}/documents`, { cookie: admin, body: { label: "W-2", dueDate: "soon" } })).status, 400);
  const w2 = (await call("POST", `/admin/cases/${c.id}/documents`, { cookie: admin, body: { label: "W-2 from each employer", dueDate: "2027-02-15" } })).body.document;
  const hsa = (await call("POST", `/admin/cases/${c.id}/documents`, { cookie: admin, body: { label: "HSA statement", required: false } })).body.document;
  await call("PATCH", `/admin/cases/${c.id}`, { cookie: admin, body: { uploadLink: "https://secure.example/u/ana" } });

  const mine = (await call("GET", "/my/cases", { cookie: ana.cookie })).body.cases[0];
  assert.equal(mine.uploadLink, "https://secure.example/u/ana");
  assert.deepEqual(mine.documents.map((d) => [d.label, d.status, d.required]), [["W-2 from each employer", "requested", true], ["HSA statement", "requested", false]]);
  assert.equal("reviewedAt" in mine.documents[0], false, "no review fields for clients");

  const dash = await call("GET", "/admin/dashboard", { cookie: admin });
  assert.equal(dash.body.counts.docs_missing, 1);

  assert.equal((await call("POST", `/documents/${w2.id}/sent`, { cookie: ben.cookie, body: {} })).status, 404, "not Ben's");
  assert.equal((await call("POST", `/documents/${w2.id}/sent`, { cookie: admin, body: {} })).status, 403);
  const sent = await call("POST", `/documents/${w2.id}/sent`, { cookie: ana.cookie, body: {} });
  assert.equal(sent.body.document.status, "uploaded");
  assert.equal((await call("POST", `/documents/${w2.id}/sent`, { cookie: ana.cookie, body: {} })).status, 400, "already sent");
  const review = (await call("GET", "/admin/documents", { cookie: admin })).body;
  assert.deepEqual(review.toReview.map((d) => d.label), ["W-2 from each employer"]);
  assert.equal(review.toReview[0].clientName, "Ana Docs");
  assert.deepEqual(review.missing.map((d) => d.id), [hsa.id]);
});

test("sending a document back explains why in the conversation and re-requests it", async () => {
  const w2 = (await call("GET", "/admin/documents", { cookie: admin })).body.toReview[0];
  assert.equal((await call("PATCH", `/admin/documents/${w2.id}`, { cookie: admin, body: { status: "rejected" } })).status, 400, "a reason is required");
  assert.equal((await call("PATCH", `/admin/documents/${w2.id}`, { cookie: admin, body: { status: "uploaded" } })).status, 400, "only the client marks sent");
  sentEmails.length = 0;
  const res = await call("PATCH", `/admin/documents/${w2.id}`, { cookie: admin, body: { status: "rejected", rejectionReason: "The second page is missing." } });
  assert.equal(res.status, 200);
  assert.equal(res.body.document.status, "rejected");
  const msgs = (await call("GET", `${c.thread}/messages`, { cookie: ana.cookie })).body.messages;
  assert.match(msgs.at(-1).body, /second page is missing/);
  assert.equal(sentEmails.length, 1);
  assert.ok(!sentEmails[0].text.includes("second page"), "the email has no details");
  const mine = (await call("GET", "/my/cases", { cookie: ana.cookie })).body.cases[0].documents[0];
  assert.equal(mine.rejectionReason, "The second page is missing.");
  await call("POST", `/documents/${w2.id}/sent`, { cookie: ana.cookie, body: {} });
});

test("accepting every required document says so, so the page can offer In progress", async () => {
  const w2 = (await call("GET", "/admin/documents", { cookie: admin })).body.toReview[0];
  const res = await call("PATCH", `/admin/documents/${w2.id}`, { cookie: admin, body: { status: "accepted" } });
  assert.equal(res.body.allRequiredAccepted, true, "the optional HSA statement does not block it");
  assert.equal((await call("GET", "/admin/dashboard", { cookie: admin })).body.counts.docs_missing, 0);
});

test("reminders list what is missing, at most once a day", async () => {
  const res = await call("POST", `/admin/cases/${c.id}/remind`, { cookie: admin, body: {} });
  assert.equal(res.status, 201);
  assert.match(res.body.message.body, /HSA statement \(optional\)/);
  assert.equal((await call("POST", `/admin/cases/${c.id}/remind`, { cookie: admin, body: {} })).status, 429);
});

test("checklist templates are seeded, validated and applied without duplicates", async () => {
  assert.deepEqual((await starters.plan(db)).wouldAdd.length, 3);
  await starters.up(db);
  assert.equal((await starters.up(db)).added, 0, "safe to run again");
  const list = (await call("GET", "/admin/checklists", { cookie: admin })).body.checklists;
  assert.equal(list.length, 3);
  assert.equal((await call("POST", "/admin/checklists", { cookie: admin, body: { name: "Empty", items: [] } })).status, 400);
  assert.equal((await call("POST", "/admin/checklists", { cookie: admin, body: { name: "Bad", items: [{ label: "acct 123456789" }] } })).status, 400);
  const mine = (await call("POST", "/admin/checklists", { cookie: admin, body: { name: "Mine", items: [{ label: "w-2 FROM EACH EMPLOYER" }, { label: "Property tax bill", required: false }] } })).body.checklist;
  const applied = await call("POST", `/admin/cases/${c.id}/checklists/${mine.id}`, { cookie: admin, body: {} });
  assert.equal(applied.body.added, 1, "the W-2 is already on the case");
  assert.ok(applied.body.documents.some((d) => d.label === "Property tax bill"));
  await call("PATCH", `/admin/checklists/${mine.id}`, { cookie: admin, body: { name: "Mine, edited" } });
  assert.equal((await call("DELETE", `/admin/checklists/${mine.id}`, { cookie: admin })).status, 200);
  assert.equal((await starters.down(db)).removed, 3);
});
