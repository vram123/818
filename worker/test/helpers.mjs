// Test helpers: calls the Worker's request handler directly (no wrangler)
// against a throwaway local MongoDB. Start one with
//   docker run -d --rm --name mongo-818-test -p 127.0.0.1:27017:27017 mongo:8.0
// The tests wipe their database, so they refuse to run unless it is on this
// computer and its name ends in _test.

import { MongoClient, ObjectId } from "mongodb";
import { handleApi } from "../src/api.js";
import { adminKey, createSession } from "../src/auth.js";
import { ensureIndexes } from "../src/db.js";

const URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017";
const DB_NAME = process.env.TEST_MONGODB_DB || "accounting_app_test";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function guard() {
  let url;
  try {
    url = new URL(URI);
  } catch {
    throw new Error("TEST_MONGODB_URI is not a valid connection string.");
  }
  if (url.protocol !== "mongodb:" || !LOCAL_HOSTS.includes(url.hostname)) {
    throw new Error("Refusing to run: tests only run against a MongoDB on this computer (mongodb://127.0.0.1:27017).");
  }
  if (!DB_NAME.endsWith("_test")) throw new Error("Refusing to run: the test database name must end in _test.");
}
guard();

export const ORIGIN = "http://localhost:8000";

// A low iteration count keeps the tests fast; the format is the real one.
async function quickHash(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
  const b64 = (b) => Buffer.from(b).toString("base64");
  return `pbkdf2-sha256:1000:${b64(salt)}:${b64(bits)}`;
}

export const ADMIN_PASSWORD = "correct horse battery staple";

export const env = {
  MONGODB_URI: URI,
  MONGODB_DB: DB_NAME,
  ADMIN_PASSWORD_HASH: await quickHash(ADMIN_PASSWORD),
  RESEND_API_KEY: "re_test_key",
  EMAIL_FROM: "818 Accounting Serve <notifications@example.com>",
  PORTAL_URL: "https://818accountingserve.com/pages/dashboard.html",
};

// Emails "sent" to Resend during a test, instead of the network.
export const sentEmails = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.resend.com/")) {
    sentEmails.push({ url: String(url), ...JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  }
  return realFetch(url, init);
};

let client;
export async function db() {
  client ||= await new MongoClient(URI).connect();
  return client.db(DB_NAME);
}

export async function reset() {
  guard();
  const d = await db();
  await d.dropDatabase();
  await ensureIndexes(d);
  sentEmails.length = 0;
  return d;
}

export async function close() {
  if (client) await client.close();
  client = null;
}

// Calls the API like the website does. Returns { status, body, cookie }.
export async function call(method, path, { body, cookie, origin = ORIGIN, headers = {} } = {}) {
  const init = { method, headers: { Origin: origin, ...headers } };
  if (cookie) init.headers.Cookie = cookie;
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const res = await handleApi(new Request("http://localhost:8787" + path, init), env, ctx);
  await Promise.all(pending);
  const setCookie = res.headers.get("Set-Cookie");
  return { status: res.status, body: await res.json(), cookie: setCookie ? setCookie.split(";")[0] : null };
}

export async function adminCookie() {
  const token = await createSession(await db(), null, { admin: await adminKey(env) });
  return "session=" + token;
}

let clientCount = 0;
// A client account with a session, made directly in the database.
export async function makeClient(fields = {}) {
  const d = await db();
  clientCount++;
  const user = {
    name: fields.name || `Client ${clientCount}`,
    email: fields.email || `client${clientCount}@mail.test`,
    passwordHash: await quickHash("client password 123"),
    role: "client",
    createdAt: new Date(),
    ...fields,
  };
  const { insertedId } = await d.collection("users").insertOne(user);
  user._id = insertedId;
  const token = await createSession(d, insertedId);
  return { user, id: insertedId.toString(), cookie: "session=" + token };
}

export const INTAKE = {
  taxYear: new Date().getUTCFullYear() - 1,
  filingStatus: "Single",
  dependents: 0,
  incomeSources: ["W-2 job"],
  caResident: "All year",
  multiState: "No",
  homeowner: "No",
  letters: "No",
  services: ["Tax preparation"],
  notes: "",
};

export const CONSULTATION = {
  filing: "Single",
  work: "Employee",
  income: 85000,
  help: ["Tax planning"],
  plans: ["Buying a home"],
  phone: "310-555-0100",
  notes: "",
};

export { ObjectId };
