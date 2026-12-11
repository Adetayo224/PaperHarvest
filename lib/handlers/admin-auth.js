// Admin sign-in for /admin/stats: a login form, a signed session cookie and
// a limit on failed attempts. No password or IP address is ever logged or stored.
//
// ADMIN_PASSWORD        the password (a trailing newline in the stored value is ignored)
// ADMIN_SESSION_SECRET  random text (32+ characters) used to sign the session cookie
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { visitorHash } from "./common.js";

export const COOKIE = "ph_admin";
export const SESSION_SECONDS = 7 * 24 * 3600;
export const MAX_FAILS = 5;
export const WINDOW_SECONDS = 15 * 60;

const sha = s => createHash("sha256").update(String(s), "utf8").digest();
// Unicode is compared in one form (NFC) so the same characters typed on any device match.
const normaliseInput = s => String(s ?? "").normalize("NFC");
// Vercel CLI pipes and copy-paste often leave a newline at the end of the stored value.
export const normaliseStored = s => String(s ?? "").replace(/[\r\n]+$/, "").normalize("NFC");

export function passwordMatches(input, stored) {
  const expected = normaliseStored(stored);
  if (!expected) return false;
  // Hashing first gives equal-length buffers, so the comparison is constant time.
  return timingSafeEqual(sha(normaliseInput(input)), sha(expected));
}

export function configProblem(env) {
  if (!normaliseStored(env.ADMIN_PASSWORD)) return "ADMIN_PASSWORD is not set.";
  if (String(env.ADMIN_SESSION_SECRET || "").length < 32) return "ADMIN_SESSION_SECRET is not set (it needs at least 32 characters).";
  return null;
}

const b64url = buf => Buffer.from(buf).toString("base64url");
const sign = (secret, data) => createHmac("sha256", secret).update(data).digest();
// Ties sessions to the current password: changing ADMIN_PASSWORD signs everyone out.
const passwordTag = env => b64url(sha(`ph-admin|${normaliseStored(env.ADMIN_PASSWORD)}`)).slice(0, 16);

export function createSession(env, now) {
  const payload = b64url(JSON.stringify({ exp: Math.floor(now / 1000) + SESSION_SECONDS, pw: passwordTag(env) }));
  return `${payload}.${b64url(sign(env.ADMIN_SESSION_SECRET, payload))}`;
}

export function readCookie(request, name = COOKIE) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function validSession(request, env, now) {
  if (configProblem(env)) return false;
  const token = readCookie(request);
  if (!token || token.length > 500) return false;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = sign(env.ADMIN_SESSION_SECRET, payload);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return data.exp * 1000 > now && data.pw === passwordTag(env);
  } catch { return false; }
}

export const sessionCookie = value =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`;
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

// Refuse form posts that come from another website. Browsers send Origin on
// form posts; when it is "null" (strict referrer settings), fall back to the
// browser's own Sec-Fetch-Site report.
export function sameOrigin(request) {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (!origin) return !site || site === "same-origin" || site === "none";
  if (origin === "null") return site === "same-origin";
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || new URL(request.url).host;
  try { return new URL(origin).host === host; } catch { return false; }
}

// Failed sign-in attempts per visitor (hashed IP) in a fixed 15 minute window.
function failKey(request, deps) {
  const window = Math.floor(deps.now() / (WINDOW_SECONDS * 1000));
  return { key: `rl:login:${visitorHash(request, deps)}:${window}`, retryAfter: WINDOW_SECONDS - Math.floor(deps.now() / 1000) % WINDOW_SECONDS };
}
export async function failedAttempts(request, deps) {
  const { key, retryAfter } = failKey(request, deps);
  return { count: Number(await deps.store.get(key)) || 0, retryAfter };
}
export async function recordFailure(request, deps) {
  const { key } = failKey(request, deps);
  return deps.store.incr(key, WINDOW_SECONDS + 5);
}
