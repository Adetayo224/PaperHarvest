import { test } from "node:test";
import assert from "node:assert/strict";
import { runChain } from "../lib/chain.js";
import { acquire, penalize, LIMITS } from "../lib/limiter.js";
import { createMemoryStore, createRedisStore } from "../lib/store.js";
import { ProviderError } from "../lib/util.js";
import { fakeFetch, ctx, json, s2Page, s2Paper, corePage, coreWork } from "./helpers.js";

const P = { query: "robots", fromYear: 2021, limit: 10, peerReviewedOnly: true, order: "relevance" };
const statusOf = (out, name) => out.report.find(r => r.provider === name)?.status;

// A context whose sleep moves the fake clock forward, so waits are real in test time.
function timed(over = {}) {
  const c = ctx(over);
  c.slept = [];
  c.sleep = async ms => { c.slept.push(ms); c.clock.advance(ms / 1000); };
  return c;
}

test("limits: Semantic Scholar 1.1 s, arXiv 3 s, Crossref 3 per second", () => {
  assert.equal(LIMITS.semanticscholar.gapMs, 1100);
  assert.equal(LIMITS.arxiv.gapMs, 3000);
  assert.ok(1000 / LIMITS.crossref.gapMs <= 3);
  for (const n of ["openalex", "core", "europepmc"]) assert.equal(LIMITS[n], undefined, `${n} is not limited here`);
});

test("acquire: back to back calls are spaced at least 1.1 s apart", async () => {
  const c = timed();
  const times = [];
  for (let i = 0; i < 3; i++) { await acquire(c, "semanticscholar"); times.push(c.now()); }
  assert.ok(times[1] - times[0] >= 1100 && times[2] - times[1] >= 1100, String(times));
});

test("acquire: two instances sharing one store never get the same slot", async () => {
  const store = createMemoryStore({ now: () => t });
  let t = 0;
  const a = { store, now: () => t, sleep: async ms => { t += ms; } };
  const b = { store, now: () => t, sleep: async ms => { t += ms; } };
  await acquire(a, "semanticscholar");
  const first = t;
  await acquire(b, "semanticscholar");
  assert.ok(t - first >= 1100, "second instance waited for the next slot");
});

test("acquire: throws busy instead of waiting longer than maxWaitMs", async () => {
  const c = timed();
  await c.store.set("rl:slot:semanticscholar", 1, 10); // slot held for 10 s
  await assert.rejects(acquire(c, "semanticscholar"), e => e instanceof ProviderError && e.kind === "busy");
  assert.ok(c.now() - Date.UTC(2026, 11, 11, 12) <= LIMITS.semanticscholar.maxWaitMs);
});

test("limiters are separate: a busy Semantic Scholar does not slow Crossref or arXiv", async () => {
  const c = timed();
  await c.store.set("rl:slot:semanticscholar", 1, 10);
  const t0 = c.now();
  await acquire(c, "crossref");
  await acquire(c, "arxiv");
  assert.equal(c.now(), t0, "no waiting for other providers");
});

test("penalize: each 429 doubles the global pause, capped at 5 minutes", async () => {
  const c = timed();
  const secs = [];
  for (let i = 0; i < 8; i++) secs.push(await penalize(c, "semanticscholar"));
  assert.deepEqual(secs, [5, 10, 20, 40, 80, 160, 300, 300]);
  await assert.rejects(acquire(c, "semanticscholar"), e => e.kind === "busy" && /Paused/.test(e.message));
});

test("chain: a 429 from Semantic Scholar pauses it globally (no retry), and the next provider answers", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => json({ message: "Too Many Requests" }, 429),
    "api.core.ac.uk": () => corePage([coreWork(1)]),
    "api.crossref.org": () => json({ message: { items: [] } }),
    "www.ebi.ac.uk": () => json({ hitCount: 0, resultList: { result: [] } }) });
  const c = timed({ fetch: f });
  const out = await runChain(P, c);
  assert.equal(statusOf(out, "semanticscholar"), "rate");
  assert.equal(f.count("api.semanticscholar.org"), 1, "no immediate retry after a 429");
  assert.equal(await c.store.get("dead:semanticscholar"), null, "the limiter pause replaces the 60 s rest");
  // Another request during the pause skips Semantic Scholar without calling it.
  const again = await runChain(P, c);
  assert.equal(statusOf(again, "semanticscholar"), "busy");
  assert.equal(f.count("api.semanticscholar.org"), 1);
  // After the 5 s pause it is tried again.
  c.clock.advance(6);
  await runChain(P, c);
  assert.equal(f.count("api.semanticscholar.org"), 2);
});

test("chain: no free Semantic Scholar slot means skip to CORE, not a rest", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page([s2Paper(1)], null),
    "api.core.ac.uk": () => corePage(Array.from({ length: 10 }, (_, i) => coreWork(i))) });
  const c = timed({ fetch: f });
  await c.store.set("rl:slot:semanticscholar", 1, 30);
  const out = await runChain(P, c);
  assert.equal(statusOf(out, "semanticscholar"), "busy");
  assert.equal(statusOf(out, "core"), "ok");
  assert.equal(f.count("api.semanticscholar.org"), 0);
  assert.equal(await c.store.get("dead:semanticscholar"), null);
});

test("chain: the Semantic Scholar key is sent as x-api-key", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page(Array.from({ length: 10 }, (_, i) => s2Paper(i)), null) });
  await runChain(P, timed({ fetch: f, env: { SEMANTIC_SCHOLAR_API_KEY: "test-key" } }));
  assert.equal(f.calls[0].init.headers["x-api-key"], "test-key");
  assert.ok(!f.calls[0].url.search.includes("test-key"));
});

test("Redis store: takeSlot sends PTTL, SET NX PX and PTTL in one pipeline", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return json([{ result: -2 }, { result: sent.length === 1 ? "OK" : null }, { result: sent.length === 1 ? 1100 : 640 }]);
  };
  const store = createRedisStore({ url: "https://redis.example", token: "t", fetchImpl });
  assert.deepEqual(await store.takeSlot("rl:slot:x", 1100, "rl:pause:x"), { taken: true, waitMs: 0, pausedMs: 0 });
  assert.deepEqual(await store.takeSlot("rl:slot:x", 1100, "rl:pause:x"), { taken: false, waitMs: 640, pausedMs: 0 });
  assert.deepEqual(sent[0], [["PTTL", "rl:pause:x"], ["SET", "rl:slot:x", "1", "NX", "PX", 1100], ["PTTL", "rl:slot:x"]]);
});
