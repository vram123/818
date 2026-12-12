// Two-factor login for Garo: TOTP (RFC 6238, the 6-digit codes of
// authenticator apps such as Google Authenticator or 1Password) plus
// one-time recovery codes.
//
// Stored in the adminSecurity collection, one document (_id "garo"). The
// TOTP secret is encrypted with AES-GCM under a key derived from the
// ADMIN_PASSWORD_HASH Worker secret, so the database alone cannot reveal it.
// Changing the admin password therefore also resets two-factor (the old
// secret can no longer be read) and login goes back to the daily admin code
// until Garo sets it up again. Recovery codes are stored only as SHA-256.

import { sha256 } from "./auth.js";

const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW = 1; // accept the code before and after, for clock drift
const RECOVERY_COUNT = 10;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DOC_ID = "garo";
export const ISSUER = "818 Accounting Serve";

export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const i = BASE32.indexOf(ch);
    if (i === -1) throw new Error("Bad base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function hotp(secret, counter) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 255;
    c = Math.floor(c / 256);
  }
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const offset = mac[mac.length - 1] & 15;
  const num = ((mac[offset] & 127) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(num % 10 ** DIGITS).padStart(DIGITS, "0");
}

export function currentStep(now = Date.now()) {
  return Math.floor(now / 1000 / STEP_SECONDS);
}

export function totpAt(secret, step) {
  return hotp(secret, step);
}

// The time step the code matches (within WINDOW), or null. A step at or
// before lastStep is refused, so a code works only once.
export async function verifyTotp(secret, code, lastStep = -1, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return null;
  const step = currentStep(now);
  for (let s = step - WINDOW; s <= step + WINDOW; s++) {
    if (s <= lastStep) continue;
    if ((await hotp(secret, s)) === code) return s;
  }
  return null;
}

// ---------- Encrypting the secret ----------

async function keyFor(env) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("818-admin-totp\n" + env.ADMIN_PASSWORD_HASH));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(env, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFor(env), bytes));
  return { iv: base32Encode(iv), data: base32Encode(data) };
}

async function open(env, box) {
  if (!box || !env.ADMIN_PASSWORD_HASH) return null;
  try {
    const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base32Decode(box.iv) }, await keyFor(env), base32Decode(box.data));
    return new Uint8Array(bytes);
  } catch {
    return null; // sealed under an older password: two-factor is off
  }
}

// ---------- Stored state ----------

export function securityDoc(db) {
  return db.collection("adminSecurity").findOne({ _id: DOC_ID });
}

// The active secret, or null when two-factor is off.
export async function activeSecret(env, doc) {
  return doc && doc.totp ? open(env, doc.totp) : null;
}

export async function startSetup(db, env) {
  const secret = crypto.getRandomValues(new Uint8Array(20));
  await db.collection("adminSecurity").updateOne(
    { _id: DOC_ID },
    { $set: { pending: { ...(await seal(env, secret)), createdAt: new Date() } } },
    { upsert: true },
  );
  const text = base32Encode(secret);
  const uri = `otpauth://totp/${encodeURIComponent(ISSUER + ":Garo")}?secret=${text}&issuer=${encodeURIComponent(ISSUER)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
  return { secret: text, uri };
}

export function pendingSecret(env, doc) {
  // A setup left unfinished expires after 30 minutes.
  if (!doc || !doc.pending || Date.now() - new Date(doc.pending.createdAt).getTime() > 30 * 60000) return null;
  return open(env, doc.pending);
}

function newRecoveryCode() {
  const text = base32Encode(crypto.getRandomValues(new Uint8Array(7))).slice(0, 10).toLowerCase();
  return text.slice(0, 5) + "-" + text.slice(5);
}

function normalizeRecovery(code) {
  return code.toLowerCase().replace(/[^a-z2-7]/g, "");
}

export async function newRecoveryCodes() {
  const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
  const stored = await Promise.all(codes.map(async (c) => ({ hash: await sha256("818-recovery\n" + normalizeRecovery(c)) })));
  return { codes, stored };
}

export async function enable(db, env, secret, step) {
  const { codes, stored } = await newRecoveryCodes();
  await db.collection("adminSecurity").updateOne(
    { _id: DOC_ID },
    { $set: { totp: await seal(env, secret), enabledAt: new Date(), lastStep: step, recovery: stored }, $unset: { pending: "" } },
    { upsert: true },
  );
  return codes;
}

export async function disable(db) {
  await db.collection("adminSecurity").updateOne({ _id: DOC_ID }, { $unset: { totp: "", enabledAt: "", lastStep: "", recovery: "", pending: "" } });
}

// Checks a code at login (or to change settings): a 6-digit TOTP code, or
// an unused recovery code, which is then used up. Returns "totp",
// "recovery" or null.
export async function checkSecondFactor(db, env, doc, code) {
  const secret = await activeSecret(env, doc);
  if (!secret) return null;
  if (/^\d{6}$/.test(code)) {
    const step = await verifyTotp(secret, code, doc.lastStep ?? -1);
    if (step == null) return null;
    // Only one request can move lastStep past this step, so a code cannot be replayed.
    const res = await db.collection("adminSecurity").updateOne({ _id: DOC_ID, $or: [{ lastStep: { $lt: step } }, { lastStep: { $exists: false } }] }, { $set: { lastStep: step } });
    return res.modifiedCount ? "totp" : null;
  }
  const normal = normalizeRecovery(code);
  if (normal.length !== 10) return null;
  const hash = await sha256("818-recovery\n" + normal);
  const res = await db.collection("adminSecurity").updateOne(
    { _id: DOC_ID, recovery: { $elemMatch: { hash, usedAt: { $exists: false } } } },
    { $set: { "recovery.$.usedAt": new Date() } },
  );
  return res.modifiedCount ? "recovery" : null;
}

export function recoveryLeft(doc) {
  return doc && doc.recovery ? doc.recovery.filter((r) => !r.usedAt).length : 0;
}
