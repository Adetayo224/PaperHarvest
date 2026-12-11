// Shared pieces for the API routes: JSON responses, per-visitor rate limits.
import { getStore } from "../store.js";
import { sha } from "../util.js";
import { today } from "../stats.js";

export function defaultDeps() {
  return { env: process.env, store: getStore(process.env), fetch: globalThis.fetch, now: () => Date.now() };
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function clientIp(request) {
  const xff = request.headers.get("x-forwarded-for") || "";
  return xff.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
}

// Fixed-window rate limit per visitor. The IP is only used as a one-way hash
// that changes every day, inside counters that expire within a day; it is
// never stored or logged as is.
export function visitorHash(request, deps) {
  const salt = deps.env.RATE_LIMIT_SALT || "paperharvest";
  return sha(`${salt}|${today(deps.now())}|${clientIp(request)}`, 20);
}

export async function rateLimit(request, deps, bucket, perMinute, perDay) {
  const now = deps.now();
  const who = visitorHash(request, deps);
  const minute = Math.floor(now / 60000);
  const [m, d] = await Promise.all([
    deps.store.incr(`rl:${bucket}:m:${who}:${minute}`, 61),
    perDay ? deps.store.incr(`rl:${bucket}:d:${who}:${today(now)}`, 86400) : 0,
  ]);
  if (m > perMinute) return { ok: false, retryAfter: 60 - Math.floor((now / 1000) % 60), scope: "minute" };
  if (perDay && d > perDay) return { ok: false, retryAfter: 3600, scope: "day" };
  return { ok: true };
}

export function tooMany(limit) {
  const msg = limit.scope === "day"
    ? "You have reached today's search limit on PaperHarvest. Please try again tomorrow."
    : "Too many searches in a short time. Please wait a minute and try again.";
  return json({ error: "rate_limited", message: msg }, 429, { "Retry-After": String(limit.retryAfter) });
}
