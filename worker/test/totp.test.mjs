import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, close, call, adminCookie, makeClient, env, ADMIN_PASSWORD } from "./helpers.mjs";
import { base32Decode, base32Encode, totpAt, currentStep, verifyTotp } from "../src/totp.js";
import { expectedAdminCode } from "../src/admin-code.js";

let db, admin, secret;

function laToday() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get("year"), month: get("month"), day: get("day") };
}
const dailyCode = () => String(expectedAdminCode(laToday()));
const login = (code, password = ADMIN_PASSWORD) => call("POST", "/auth/admin-login", { body: { password, code } });

before(async () => {
  db = await reset();
  admin = await adminCookie();
});
after(close);

test("TOTP matches the RFC 6238 test vector", async () => {
  // RFC 6238 appendix B, SHA-1, T = 59 seconds -> 94287082 (8 digits); 6 digits -> 287082.
  const key = new TextEncoder().encode("12345678901234567890");
  assert.equal(await totpAt(key, 1), "287082");
  assert.deepEqual(base32Decode(base32Encode(key)), key);
  assert.equal(await verifyTotp(key, "287082", -1, 59000), 1);
  assert.equal(await verifyTotp(key, "287082", 1, 59000), null, "a used step is refused");
});

test("two-factor settings need Garo's session", async () => {
  const client = await makeClient();
  assert.equal((await call("GET", "/admin/2fa")).status, 401);
  assert.equal((await call("POST", "/admin/2fa/setup", { cookie: client.cookie, body: {} })).status, 403);
});

test("before setup, Garo logs in with the daily code", async () => {
  assert.equal((await call("GET", "/admin/2fa", { cookie: admin })).body.enabled, false);
  assert.equal((await login(dailyCode())).status, 200);
});

test("setting up an authenticator app returns recovery codes once", async () => {
  const setup = await call("POST", "/admin/2fa/setup", { cookie: admin, body: {} });
  assert.equal(setup.status, 200);
  assert.match(setup.body.uri, /^otpauth:\/\/totp\/.+secret=[A-Z2-7]+&issuer=818/);
  secret = base32Decode(setup.body.secret);
  const stored = JSON.stringify(await db.collection("adminSecurity").findOne({}));
  assert.ok(!stored.includes(setup.body.secret), "the secret is stored encrypted");
  assert.equal((await call("POST", "/admin/2fa/enable", { cookie: admin, body: { code: "000000" } })).status, 400);
  const res = await call("POST", "/admin/2fa/enable", { cookie: admin, body: { code: await totpAt(secret, currentStep()) } });
  assert.equal(res.status, 200);
  assert.equal(res.body.recoveryCodes.length, 10);
  assert.match(res.body.recoveryCodes[0], /^[a-z2-7]{5}-[a-z2-7]{5}$/);
  globalThis.recoveryCodes = res.body.recoveryCodes;
  const status = await call("GET", "/admin/2fa", { cookie: admin });
  assert.equal(status.body.enabled, true);
  assert.equal(status.body.recoveryLeft, 10);
  assert.equal((await call("POST", "/admin/2fa/setup", { cookie: admin, body: {} })).status, 400, "turn it off before a new setup");
});

test("with two-factor on, login needs an authenticator or recovery code", async () => {
  assert.equal((await login(dailyCode())).status, 401, "the daily code no longer works");
  // The code used for setup cannot be used again; the next step's code works.
  const next = await totpAt(secret, currentStep() + 1);
  assert.equal((await login(next, "wrong password")).status, 401);
  const ok = await login(next);
  assert.equal(ok.status, 200);
  assert.ok(ok.cookie.startsWith("session="));
  await db.collection("login_failures").deleteMany({});
  assert.equal((await login(next)).status, 401, "a code works only once");
  await db.collection("login_failures").deleteMany({});
  const recovery = globalThis.recoveryCodes[0].toUpperCase();
  assert.equal((await login(recovery)).status, 200, "recovery codes ignore case");
  await db.collection("login_failures").deleteMany({});
  assert.equal((await login(recovery)).status, 401, "a recovery code works only once");
  assert.equal((await call("GET", "/admin/2fa", { cookie: admin })).body.recoveryLeft, 9);
});

test("changing the admin password turns two-factor off", async () => {
  await db.collection("login_failures").deleteMany({});
  const saved = env.ADMIN_PASSWORD_HASH;
  env.ADMIN_PASSWORD_HASH = saved.replace(/.$/, saved.endsWith("A") ? "B" : "A");
  try {
    const status = await call("GET", "/admin/2fa", { cookie: await adminCookie() });
    assert.equal(status.body.enabled, false);
  } finally {
    env.ADMIN_PASSWORD_HASH = saved;
  }
});

test("turning two-factor off needs a current code", async () => {
  await db.collection("login_failures").deleteMany({});
  assert.equal((await call("POST", "/admin/2fa/disable", { cookie: admin, body: { code: "123456" } })).status, 400);
  const res = await call("POST", "/admin/2fa/disable", { cookie: admin, body: { code: globalThis.recoveryCodes[1] } });
  assert.equal(res.status, 200);
  assert.equal((await login(dailyCode())).status, 200, "back to the daily code");
});
