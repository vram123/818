// Passwords (PBKDF2 via Web Crypto) and cookie sessions.

// OWASP's recommendation for PBKDF2-HMAC-SHA256. Each stored hash records its
// own iteration count, so raising this later only affects new hashes.
const ITERATIONS = 600000;
const CLIENT_SESSION_HOURS = 7 * 24;
const ADMIN_SESSION_HOURS = 12;
// A session ends after this many minutes with no requests. Every request
// pushes expiresAt forward again, up to the hard limit above (maxExpiresAt).
// Keep in sync with IDLE_MINUTES in src/js/portal.js.
export const IDLE_MINUTES = 10;
const COOKIE = "session";

// Garo is the only admin. He is not a row in the users collection: an admin
// session comes only from POST /auth/admin-login, which checks his password
// against the ADMIN_PASSWORD_HASH Worker secret, plus his daily admin code
// (rule in the gitignored admin-code.js).
export const ADMIN = { name: "Garo", email: null, role: "admin" };

const enc = new TextEncoder();

function b64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}
function unb64(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}
function b64url(bytes) {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Format: pbkdf2-sha256:<iterations>:<salt>:<hash>, base64. Colons, not $,
// because `wrangler dev --env-file` expands $name inside .env values (even in
// quotes), which corrupts a hash kept there. Older hashes used $ and still verify.
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, ITERATIONS);
  return `pbkdf2-sha256:${ITERATIONS}:${b64(salt)}:${b64(hash)}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, iterations, salt, hash] = String(stored).split(/[:$]/);
  if (scheme !== "pbkdf2-sha256") return false;
  const actual = await pbkdf2(password, unb64(salt), Number(iterations));
  return sameBytes(actual, unb64(hash));
}

// Used when the email is unknown, so a failed login takes as long either way.
let dummyHash;
export async function dummyVerify(password) {
  dummyHash ||= await hashPassword(crypto.randomUUID());
  await verifyPassword(password, dummyHash);
  return false;
}

export async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Admin sessions record a fingerprint of the ADMIN_PASSWORD_HASH secret, and
// only count while it still matches. So someone who can write to the database
// cannot forge an admin session (they do not know the secret), and changing
// the password logs Garo out everywhere.
export async function adminKey(env) {
  if (!env.ADMIN_PASSWORD_HASH) return null;
  return sha256("818-admin-session\n" + env.ADMIN_PASSWORD_HASH);
}

// The cookie holds a random token; the database stores only its SHA-256, so a
// leaked sessions collection cannot be used to log in. Client sessions carry
// the user's id; Garo's is createSession(db, null, { admin: await adminKey(env) }).
export async function createSession(db, userId, { admin = null } = {}) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = new Date();
  await db.collection("sessions").insertOne({
    _id: await sha256(token),
    userId,
    admin: Boolean(admin),
    ...(admin ? { adminKey: admin } : {}),
    createdAt: now,
    expiresAt: new Date(now.getTime() + IDLE_MINUTES * 60000),
    maxExpiresAt: new Date(now.getTime() + (admin ? ADMIN_SESSION_HOURS : CLIENT_SESSION_HOURS) * 3600000),
  });
  return token;
}

export function readToken(request) {
  const cookies = request.headers.get("Cookie") || "";
  const match = cookies.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return match ? match[1] : null;
}

// With touch: false the session is only checked, not extended. The live
// message sockets use that, so a page left open and idle (which reconnects
// and catches up on its own) still times out after IDLE_MINUTES.
export async function currentUser(db, request, env, { touch = true } = {}) {
  const token = readToken(request);
  if (!token) return null;
  // Finding a live session also extends it: IDLE_MINUTES from now, but never
  // past maxExpiresAt. ($min skips a missing maxExpiresAt on older sessions.)
  const now = new Date();
  const filter = { _id: await sha256(token), expiresAt: { $gt: now } };
  const session = touch
    ? await db.collection("sessions").findOneAndUpdate(
      filter,
      [{ $set: { expiresAt: { $min: [new Date(now.getTime() + IDLE_MINUTES * 60000), "$maxExpiresAt"] } } }],
    )
    : await db.collection("sessions").findOne(filter);
  if (!session) return null;
  if (session.admin === true) {
    const key = await adminKey(env);
    return key && typeof session.adminKey === "string" && sameBytes(enc.encode(session.adminKey), enc.encode(key)) ? ADMIN : null;
  }
  // Website accounts are always clients, whatever a database row says. A
  // client Garo has blocked or archived has no session at all.
  const user = await db.collection("users").findOne({ _id: session.userId }, { projection: { passwordHash: 0 } });
  return user && !user.blocked && !user.deletedAt ? { ...user, role: "client" } : null;
}

export async function deleteSession(db, request) {
  const token = readToken(request);
  if (token) await db.collection("sessions").deleteOne({ _id: await sha256(token) });
}

// Secure is left off only for http://localhost during development.
export function sessionCookie(request, token, admin = false) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const maxAge = token ? (admin ? ADMIN_SESSION_HOURS : CLIENT_SESSION_HOURS) * 3600 : 0;
  return `${COOKIE}=${token || ""}; HttpOnly${secure}; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
