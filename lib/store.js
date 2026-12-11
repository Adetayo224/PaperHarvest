// Small key/value store for caches, exhausted keys, rate limits and stats.
//
// Uses Upstash Redis (REST API) when UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN are set (KV_REST_API_URL / KV_REST_API_TOKEN from the
// Vercel marketplace integration also work). Otherwise everything lives in the
// memory of the running server instance, which is enough for the app to work but
// is not shared between Vercel instances and is lost on a cold start.

export function createMemoryStore({ now = () => Date.now() } = {}) {
  const data = new Map(); // key -> { v, exp }
  const live = k => {
    const e = data.get(k);
    if (!e) return undefined;
    if (e.exp && e.exp <= now()) { data.delete(k); return undefined; }
    return e;
  };
  const put = (k, v, ttl, keepTtl = false) => {
    const old = live(k);
    data.set(k, { v, exp: ttl ? now() + ttl * 1000 : keepTtl && old ? old.exp : 0 });
  };
  return {
    kind: "memory",
    async get(k) { return live(k)?.v ?? null; },
    async set(k, v, ttl) { if (data.size > 20000) data.clear(); put(k, v, ttl); },
    async del(k) { data.delete(k); },
    async incr(k, ttl) {
      const e = live(k);
      const v = (e ? e.v : 0) + 1;
      data.set(k, { v, exp: e ? e.exp : (ttl ? now() + ttl * 1000 : 0) });
      return v;
    },
    async hincr(k, field, by, ttl) {
      const e = live(k);
      const h = e ? e.v : {};
      h[field] = (h[field] || 0) + by;
      data.set(k, { v: h, exp: e ? e.exp : (ttl ? now() + ttl * 1000 : 0) });
    },
    async hgetall(k) { return { ...(live(k)?.v || {}) }; },
    async zincr(k, member, by, ttl) { return this.hincr(k, member, by, ttl); },
    async ztop(k, n) {
      return Object.entries(live(k)?.v || {}).sort((a, b) => b[1] - a[1]).slice(0, n);
    },
    async pfadd(k, member, ttl) {
      const e = live(k);
      const set = e ? e.v : new Set();
      set.add(member);
      data.set(k, { v: set, exp: e ? e.exp : (ttl ? now() + ttl * 1000 : 0) });
    },
    async pfcount(k) { return live(k)?.v?.size || 0; },
    // Atomically claim slotKey for gapMs if it is free. Also reports how long
    // pauseKey (a global pause) still has to run. Times are in milliseconds.
    async takeSlot(slotKey, gapMs, pauseKey) {
      const ttl = k => { const e = live(k); return e ? (e.exp ? e.exp - now() : -1) : -2; };
      const pausedMs = Math.max(0, ttl(pauseKey));
      const taken = !live(slotKey);
      if (taken) data.set(slotKey, { v: 1, exp: now() + gapMs });
      return { taken, waitMs: taken ? 0 : Math.max(1, ttl(slotKey)), pausedMs };
    },
    async ping() { return true; },
    async keys() { return [...data.keys()].filter(k => live(k)); },
    _data: data,
  };
}

export function createRedisStore({ url, token, fetchImpl = fetch }) {
  const base = url.replace(/\/$/, "");
  async function pipeline(cmds) {
    const res = await fetchImpl(`${base}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmds),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`Redis answered ${res.status}`);
    const out = await res.json();
    return out.map(x => { if (x.error) throw new Error(x.error); return x.result; });
  }
  const ex = (k, ttl) => (ttl ? [["EXPIRE", k, Math.ceil(ttl), "NX"]] : []);
  return {
    kind: "redis",
    async get(k) {
      const [v] = await pipeline([["GET", k]]);
      if (v == null) return null;
      try { return JSON.parse(v); } catch { return v; }
    },
    async set(k, v, ttl) {
      const cmd = ["SET", k, JSON.stringify(v)];
      if (ttl) cmd.push("EX", Math.ceil(ttl));
      await pipeline([cmd]);
    },
    async del(k) { await pipeline([["DEL", k]]); },
    async incr(k, ttl) { const [v] = await pipeline([["INCR", k], ...ex(k, ttl)]); return Number(v); },
    async hincr(k, field, by, ttl) { await pipeline([["HINCRBY", k, field, by], ...ex(k, ttl)]); },
    async hgetall(k) {
      const [arr] = await pipeline([["HGETALL", k]]);
      const out = {};
      for (let i = 0; i < (arr || []).length; i += 2) out[arr[i]] = Number(arr[i + 1]);
      return out;
    },
    async zincr(k, member, by, ttl) { await pipeline([["ZINCRBY", k, by, member], ...ex(k, ttl)]); },
    async pfadd(k, member, ttl) { await pipeline([["PFADD", k, member], ...ex(k, ttl)]); },
    async pfcount(k) { const [v] = await pipeline([["PFCOUNT", k]]); return Number(v) || 0; },
    async takeSlot(slotKey, gapMs, pauseKey) {
      // SET NX PX is atomic, so only one caller across all instances wins each slot.
      const [pause, ok, ttl] = await pipeline([
        ["PTTL", pauseKey], ["SET", slotKey, "1", "NX", "PX", Math.ceil(gapMs)], ["PTTL", slotKey]]);
      const taken = ok === "OK";
      return { taken, waitMs: taken ? 0 : Math.max(1, Number(ttl) || 1), pausedMs: Math.max(0, Number(pause) || 0) };
    },
    async ping() { const [v] = await pipeline([["PING"]]); return v === "PONG"; },
    async ztop(k, n) {
      const [arr] = await pipeline([["ZRANGE", k, 0, n - 1, "REV", "WITHSCORES"]]);
      const out = [];
      for (let i = 0; i < (arr || []).length; i += 2) out.push([arr[i], Number(arr[i + 1])]);
      return out;
    },
  };
}

// Wraps the Redis store so a Redis outage falls back to memory instead of failing requests.
function withFallback(primary, backup) {
  const wrapped = { kind: primary.kind };
  // Health is checked on Redis itself: the memory fallback must not hide a broken connection.
  const health = async () => { try { return await primary.ping(); } catch { return false; } };
  for (const name of Object.keys(backup)) {
    if (typeof backup[name] !== "function") continue;
    wrapped[name] = async (...args) => {
      if (name === "ping") return health();
      if (!primary[name]) return backup[name](...args);
      try { return await primary[name](...args); }
      catch (e) { console.warn(`store.${name} fell back to memory: ${e.message}`); return backup[name](...args); }
    };
  }
  return wrapped;
}

let shared = null;
export function resetStore() { shared = null; } // for tests

// Reads either the Upstash names or the names the Vercel Storage tab adds.
export function redisConfig(env = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  return url && token ? { url, token } : null;
}

export function getStore(env = process.env) {
  if (shared) return shared;
  const cfg = redisConfig(env);
  const memory = createMemoryStore();
  shared = cfg ? withFallback(createRedisStore(cfg), memory) : memory;
  return shared;
}
