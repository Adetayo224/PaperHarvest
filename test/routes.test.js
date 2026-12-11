import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSearch, forcedFailures } from "../lib/handlers/search.js";
import { handleResolve } from "../lib/handlers/resolve.js";
import { handleEvent } from "../lib/handlers/event.js";
import { handleAdmin } from "../lib/handlers/admin.js";
import { recordPdf, readStats, cleanTopic } from "../lib/stats.js";
import { createMemoryStore } from "../lib/store.js";
import { fakeFetch, json, s2Page, s2Paper, corePage, coreWork, openalexPage } from "./helpers.js";

const IP = "203.0.113.77";
function deps(fetchImpl, env = {}) {
  let t = Date.UTC(2026, 11, 11, 12);
  return { env, fetch: fetchImpl, store: createMemoryStore({ now: () => t }), now: () => t,
           sleep: async () => {}, advance: s => { t += s * 1000; } };
}
const req = (path, init = {}) => new Request(`http://localhost${path}`,
  { ...init, headers: { "x-forwarded-for": IP, ...(init.headers || {}) } });
const quiet = { "api.crossref.org": () => json({ message: { items: [] } }),
  "www.ebi.ac.uk": () => json({ resultList: { result: [] } }) };

test("search route: answers, then serves the same search from cache without calling providers", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page([s2Paper(1), s2Paper(2)], null),
    "api.core.ac.uk": () => corePage([coreWork(1)]), ...quiet });
  const d = deps(f);
  const r1 = await handleSearch(req("/api/search?q=robots&from=2021&peer=1"), d);
  const b1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(b1.results.length, 3);
  assert.match(r1.headers.get("cache-control"), /s-maxage=86400/);
  const calls = f.calls.length;
  const r2 = await handleSearch(req("/api/search?q=ROBOTS&from=2021&peer=1"), d);
  assert.equal((await r2.json()).cached, true);
  assert.equal(f.calls.length, calls, "no provider calls for a cached search");
});

test("search route: per-visitor rate limit", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page([], null), "api.core.ac.uk": () => corePage([]), ...quiet });
  const d = deps(f);
  let last;
  for (let i = 0; i < 31; i++) last = await handleSearch(req(`/api/search?q=topic${i}&from=2021`), d);
  assert.equal(last.status, 429);
  assert.ok(last.headers.get("retry-after"));
  const other = await handleSearch(new Request("http://localhost/api/search?q=x&from=2021", { headers: { "x-forwarded-for": "198.51.100.1" } }), d);
  assert.notEqual(other.status, 429, "another visitor is not affected");
  d.advance(61);
  assert.notEqual((await handleSearch(req("/api/search?q=again&from=2021"), d)).status, 429);
});

test("search route: no IP address is stored in the store", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page([s2Paper(1)], null), "api.core.ac.uk": () => corePage([]), ...quiet });
  const d = deps(f);
  await handleSearch(req("/api/search?q=robots&from=2021"), d);
  await handleEvent(req("/api/event", { method: "POST", body: JSON.stringify({ type: "run", query: "robots", saved: 1, mode: "zip", sid: "0123456789abcdef0123" }) }), d);
  const dump = JSON.stringify([...d.store._data.entries()].map(([k, v]) => [k, v.v instanceof Set ? [...v.v] : v.v]));
  assert.ok(!dump.includes(IP), "raw IP must never be stored");
  assert.ok(!dump.includes("203.0.113"), "not even part of it");
});

test("search route: 503 with allFailed when every provider fails; never cached", async () => {
  const bad = () => json({ message: "Too Many Requests, daily quota exceeded" }, 429);
  const f = fakeFetch({ "api.semanticscholar.org": bad, "api.core.ac.uk": bad, "api.crossref.org": bad, "www.ebi.ac.uk": bad });
  const r = await handleSearch(req("/api/search?q=robots&from=2021"), deps(f));
  assert.equal(r.status, 503);
  const b = await r.json();
  assert.equal(b.allFailed, true);
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("debug switch: PH_FORCE_FAIL env and ?ph_fail with the right PH_DEBUG_KEY only", () => {
  const u = s => new URL(`http://x/api/search?q=a${s}`);
  assert.deepEqual([...forcedFailures({ PH_FORCE_FAIL: "openalex, nope" }, u(""))], ["openalex"]);
  assert.deepEqual([...forcedFailures({}, u("&ph_fail=openalex&ph_debug=x"))], [], "ignored without PH_DEBUG_KEY");
  assert.deepEqual([...forcedFailures({ PH_DEBUG_KEY: "s3cret" }, u("&ph_fail=openalex&ph_debug=wrong"))], []);
  assert.deepEqual([...forcedFailures({ PH_DEBUG_KEY: "s3cret" }, u("&ph_fail=openalex,core&ph_debug=s3cret"))], ["openalex", "core"]);
});

test("search route: forced OpenAlex failure falls back to the next provider and is not cached", async () => {
  const f = fakeFetch({ "api.openalex.org": () => openalexPage(50), "api.semanticscholar.org": () => s2Page([s2Paper(1)], null),
    "api.core.ac.uk": () => corePage([]), ...quiet });
  const d = deps(f, { OPENALEX_API_KEYS: "k", PH_FORCE_FAIL: "openalex" });
  const r = await handleSearch(req("/api/search?q=robots&from=2021"), d);
  const b = await r.json();
  assert.equal(b.providers[0].status, "forced");
  assert.equal(b.results[0].source, "Semantic Scholar");
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(f.count("api.openalex.org"), 0);
});

test("resolve route: Unpaywall PDF links, cached, email read from CONTACT_EMAIL", async () => {
  const f = fakeFetch({ "api.unpaywall.org": u => {
    assert.equal(u.searchParams.get("email"), "contact@example.org");
    return json({ is_oa: true, best_oa_location: { url_for_pdf: null },
      oa_locations: [{ url_for_pdf: "https://pmc.example/x.pdf" }, { url_for_pdf: null }] });
  } });
  const d = deps(f, { CONTACT_EMAIL: "contact@example.org" });
  const b = await (await handleResolve(req("/api/resolve?doi=https://doi.org/10.3390/ABC"), d)).json();
  assert.deepEqual(b.pdfUrls, ["https://pmc.example/x.pdf"]);
  assert.equal(b.doi, "10.3390/abc");
  await handleResolve(req("/api/resolve?doi=10.3390/abc"), d);
  assert.equal(f.count("api.unpaywall.org"), 1, "second lookup comes from cache");
  const none = await (await handleResolve(req("/api/resolve?doi=10.3390/abc"), deps(f, {}))).json();
  assert.equal(none.status, "not-configured");
});

test("events and stats: runs, topics, sessions, PDF sizes and failures", async () => {
  const d = deps(fakeFetch({}));
  const sid = "aaaaaaaaaaaaaaaaaaaa";
  const post = body => handleEvent(req("/api/event", { method: "POST", body: JSON.stringify(body) }), d);
  assert.equal((await post({ type: "visit", sid })).status, 204);
  await post({ type: "visit", sid: "bbbbbbbbbbbbbbbbbbbb" });
  await post({ type: "run", query: "Robots  RL contact me@mail.com", mode: "folder", saved: 7, skipped: 3,
               sources: { "Semantic Scholar": 5, CORE: 2 }, sid });
  await recordPdf(d.store, { ok: true, bytes: 1_500_000, source: "CORE" }, d.now());
  await recordPdf(d.store, { ok: false, reason: "not-a-pdf" }, d.now());
  assert.equal((await post({ type: "nonsense" })).status, 400);
  const s = await readStats(d.store, 3, d.now());
  assert.equal(s.total.searches, 1);
  assert.equal(s.total.papers_saved, 7);
  assert.equal(s.total.pdf_bytes, 1_500_000);
  assert.equal(s.total.pdf_failed, 1);
  assert.equal(s.daily[0].sessions, 2);
  assert.deepEqual(s.topicsAll, [["robots rl contact", 1]], "emails are removed from topics");
  assert.equal(s.provAll["saved:Semantic Scholar"], 5);
  assert.equal(s.failAll["not-a-pdf"], 1);
  assert.equal(cleanTopic("call 08012345678 now"), "call now");
});

test("admin stats page: locked without ADMIN_PASSWORD, asks for login, shows stats with the right password", async () => {
  const d = deps(fakeFetch({}));
  assert.equal((await handleAdmin(req("/admin/stats"), d)).status, 503);
  d.env.ADMIN_PASSWORD = "correct horse";
  const r401 = await handleAdmin(req("/admin/stats"), d);
  assert.equal(r401.status, 401);
  assert.match(r401.headers.get("www-authenticate"), /Basic/);
  const bad = await handleAdmin(req("/admin/stats", { headers: { authorization: "Basic " + btoa("admin:wrong") } }), d);
  assert.equal(bad.status, 401);
  await recordPdf(d.store, { ok: true, bytes: 2_000_000, source: "arXiv" }, d.now());
  const ok = await handleAdmin(req("/admin/stats", { headers: { authorization: "Basic " + btoa("admin:correct horse") } }), d);
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, /Data downloaded/);
  assert.match(html, /2\.0 MB/);
  assert.match(ok.headers.get("x-robots-tag"), /noindex/);
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "no emojis");
});
