// Request and response helpers shared by every portal module (api.js,
// cases.js, inbox.js, ...): errors, JSON bodies, the logged-in person and
// coercion of request values. A request value never reaches a query without
// passing through one of the coercers here (or String(), or a fixed list).

import { ALLOWED_ORIGINS } from "./config.js";
import { currentUser, readToken } from "./auth.js";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 5;

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function headers(origin) {
  const h = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
  };
  if (ALLOWED_ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export function reply(body, status, origin, cookie) {
  const h = headers(origin);
  if (cookie) h["Set-Cookie"] = cookie;
  return new Response(JSON.stringify(body), { status, headers: h });
}

// Request bodies are parsed here and nowhere else. Besides size, this refuses
// any key MongoDB could read as an operator or a path ("$gt", "$where",
// "a.b") and prototype keys, at any depth, so a body can never smuggle a
// query operator into a filter or update even if a route forgot to coerce a
// value. Routes still coerce every value to the type they expect.
function checkJson(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new HttpError(400, "Invalid request.");
  if (Array.isArray(value)) return value.forEach((v) => checkJson(v, depth + 1));
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (key.startsWith("$") || key.includes(".") || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new HttpError(400, "Invalid request.");
      }
      checkJson(value[key], depth + 1);
    }
  }
}

export async function readJson(request) {
  if (!(request.headers.get("Content-Type") || "").startsWith("application/json")) {
    throw new HttpError(415, "Expected JSON");
  }
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  let text;
  try {
    text = await request.text();
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Invalid request.");
  checkJson(body);
  return body;
}

export function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "local";
}

export async function requireUser(db, request, env, role, options) {
  const user = await currentUser(db, request, env, options);
  if (!user) {
    // A session cookie that no longer matches a live session means it timed
    // out (IDLE_MINUTES without activity, or its hard limit). The pages send
    // the person to login.html?expired=1 when they see this code.
    if (readToken(request)) throw new HttpError(401, "Your session has expired. Please log in again.", "session_expired");
    throw new HttpError(401, "Please log in.");
  }
  if (role && user.role !== role) throw new HttpError(403, "You do not have access to this page.");
  return user;
}

// ---------- Coercing request values ----------

// An ObjectId from a URL or body value, or a 404 with the given message.
export function toId(ObjectId, value, missing = "Not found.") {
  const s = String(value ?? "");
  if (!/^[a-f0-9]{24}$/i.test(s) || !ObjectId.isValid(s)) throw new HttpError(404, missing);
  return new ObjectId(s);
}

// Trimmed text up to max characters. Empty gives "" unless required.
export function toText(value, max, label, { required = false } = {}) {
  if (value == null) value = "";
  if (typeof value !== "string") throw new HttpError(400, `Please check the ${label}.`);
  const text = value.trim();
  if (required && !text) throw new HttpError(400, `Please enter the ${label}.`);
  if (text.length > max) throw new HttpError(400, `The ${label} can be up to ${max} characters.`);
  return text;
}

export function toChoice(value, choices, label) {
  if (!choices.includes(value)) throw new HttpError(400, `Unknown ${label}.`);
  return value;
}

export function toBool(value, label) {
  if (typeof value !== "boolean") throw new HttpError(400, `Please check the ${label}.`);
  return value;
}

// A plain calendar date, "YYYY-MM-DD", stored as text so it means the same
// day in every time zone. Empty or null gives null.
export function toDay(value, label = "date") {
  if (value == null || value === "") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  if (!date || date.getUTCMonth() !== +match[2] - 1 || +match[1] < 2000 || +match[1] > 2100) {
    throw new HttpError(400, `Please choose a valid ${label}.`);
  }
  return match[0];
}

// A whole number in [min, max], or the fallback when the value is missing.
export function toInt(value, min, max, fallback) {
  if (value == null || value === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

// Text safe to put inside a RegExp (for case-insensitive search).
export function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Today's date in Los Angeles, where Garo is, as "YYYY-MM-DD".
export function laDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return date.toISOString().slice(0, 10);
}
