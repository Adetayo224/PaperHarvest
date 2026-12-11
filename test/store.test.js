import { test } from "node:test";
import assert from "node:assert/strict";
import { getStore, resetStore, redisConfig, createRedisStore } from "../lib/store.js";
import { handleHealth } from "../lib/handlers/health.js";
import { readStats } from "../lib/stats.js";

test("Redis settings are read from Vercel Storage names (KV_*) or Upstash names", () => {
  assert.deepEqual(redisConfig({ KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t1" }), { url: "https://kv.example", token: "t1" });
  assert.deepEqual(redisConfig({ UPSTASH_REDIS_REST_URL: "https://up.example", UPSTASH_REDIS_REST_TOKEN: "t2" }), { url: "https://up.example", token: "t2" });
  assert.equal(redisConfig({ KV_URL: "redis://x", REDIS_URL: "redis://y" }), null, "TCP URLs alone are not used");
  assert.equal(redisConfig({ KV_REST_API_URL: "https://kv.example" }), null, "needs a token too");
  resetStore();
  assert.equal(getStore({ KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" }).kind, "redis");
  resetStore();
  assert.equal(getStore({}).kind, "memory");
  resetStore();
});

// A tiny fake of the Upstash REST pipeline endpoint.
function fakeUpstash() {
  const data = new Map(), sent = [];
  const run = ([cmd, ...a]) => {
    switch (cmd) {
      case "PING": return "PONG";
      case "SET": data.set(a[0], a[1]); return "OK";
      case "GET": return data.get(a[0]) ?? null;
      case "INCR": { const v = Number(data.get(a[0]) || 0) + 1; data.set(a[0], v); return v; }
      case "EXPIRE": return 1;
      case "HINCRBY": { const h = data.get(a[0]) || {}; h[a[1]] = (h[a[1]] || 0) + Number(a[2]); data.set(a[0], h); return h[a[1]]; }
      case "HGETALL": return Object.entries(data.get(a[0]) || {}).flat().map(String);
      case "ZINCRBY": { const z = data.get(a[0]) || {}; z[a[2]] = (z[a[2]] || 0) + Number(a[1]); data.set(a[0], z); return z[a[2]]; }
      case "ZRANGE": return Object.entries(data.get(a[0]) || {}).sort((x, y) => y[1] - x[1]).slice(0, a[2] + 1).flat().map(String);
      case "PFADD": { const s = data.get(a[0]) || new Set(); s.add(a[1]); data.set(a[0], s); return 1; }
      case "PFCOUNT": return (data.get(a[0]) || new Set()).size;
      case "DEL": data.delete(a[0]); return 1;
      default: return { error: `unknown ${cmd}` };
    }
  };
  const fetchImpl = async (url, init) => {
    assert.match(url, /\/pipeline$/);
    assert.equal(init.headers.Authorization, "Bearer tok");
    const cmds = JSON.parse(init.body);
    sent.push(...cmds);
    return new Response(JSON.stringify(cmds.map(c => ({ result: run(c) }))), { status: 200 });
  };
  return { fetchImpl, sent };
}

test("Redis store sends the documented Upstash commands and reads answers back", async () => {
  const up = fakeUpstash();
  const s = createRedisStore({ url: "https://kv.example/", token: "tok", fetchImpl: up.fetchImpl });
  assert.equal(await s.ping(), true);
  await s.set("k", { a: 1 }, 60);
  assert.deepEqual(await s.get("k"), { a: 1 });
  assert.equal(await s.incr("n", 60), 1);
  await s.hincr("h", "searches", 2, 60);
  assert.deepEqual(await s.hgetall("h"), { searches: 2 });
  await s.zincr("z", "robots", 3); await s.zincr("z", "drones", 1);
  assert.deepEqual(await s.ztop("z", 5), [["robots", 3], ["drones", 1]]);
  await s.pfadd("p", "aaaaaaaaaaaaaaaaaaaa"); await s.pfadd("p", "bbbbbbbbbbbbbbbbbbbb");
  assert.equal(await s.pfcount("p"), 2);
  assert.ok(up.sent.some(c => c[0] === "EXPIRE" && c[3] === "NX"), "TTL is set once, not extended");
});

test("a broken Redis connection is reported, not hidden by the memory fallback", async () => {
  resetStore();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("connection refused"); };
  const warn = console.warn; console.warn = () => {};
  try {
    const store = getStore({ KV_REST_API_URL: "https://down.example", KV_REST_API_TOKEN: "t" });
    await store.hincr("st:total", "searches", 1);            // falls back to memory, does not throw
    assert.deepEqual(await store.hgetall("st:total"), { searches: 1 });
    assert.equal(await store.ping(), false);
    const s = await readStats(store, 1);
    assert.equal(s.storeKind, "redis");
    assert.equal(s.storeOk, false);
    const res = await handleHealth(new Request("http://x/api/health"), { env: {}, store, now: () => Date.now() });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { storage: "redis", ok: false });
  } finally {
    globalThis.fetch = realFetch; console.warn = warn; resetStore();
  }
});

test("/api/health reports memory storage as ok and nothing else", async () => {
  resetStore();
  const store = getStore({});
  const res = await handleHealth(new Request("http://x/api/health"), { env: {}, store, now: () => Date.now() });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { storage: "memory", ok: true });
  resetStore();
});
