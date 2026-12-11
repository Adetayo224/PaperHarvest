import { test } from "node:test";
import assert from "node:assert/strict";
import { runChain, decodeCursor } from "../lib/chain.js";
import { mergeResults, makeResult } from "../lib/util.js";
import { parseAtom } from "../lib/providers/arxiv.js";
import { fakeFetch, hang, ctx, json, openalexPage, s2Page, s2Paper, corePage, coreWork,
         budget429, perSecond429 } from "./helpers.js";

const P = { query: "robots reinforcement learning", fromYear: 2021, limit: 10, peerReviewedOnly: true, order: "relevance" };
const statusOf = (out, name) => out.report.find(r => r.provider === name)?.status;
const sources = out => [...new Set(out.results.map(r => r.source))];

const crossrefEmpty = () => json({ message: { items: [] } });
const epmcEmpty = () => json({ hitCount: 0, resultList: { result: [] } });
const arxivEmpty = () => new Response('<feed xmlns="http://www.w3.org/2005/Atom"><opensearch:totalResults>0</opensearch:totalResults></feed>');
const quiet = { "api.crossref.org": crossrefEmpty, "www.ebi.ac.uk": epmcEmpty, "export.arxiv.org": arxivEmpty };

test("OpenAlex success: answers alone, key sent as a Bearer header", async () => {
  const f = fakeFetch({ "api.openalex.org": () => openalexPage(50) });
  const c = ctx({ fetch: f, env: { OPENALEX_API_KEYS: "k1,k2" } });
  const out = await runChain(P, c);
  assert.equal(out.results.length, 50);
  assert.deepEqual(sources(out), ["OpenAlex"]);
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer k1");
  assert.ok(!f.calls[0].url.search.includes("k1"), "key must not be in the URL");
  assert.equal(decodeCursor(out.cursor).p, 0, "cursor continues with OpenAlex page 2");
  assert.equal(decodeCursor(out.cursor).c, 2);
});

test("OpenAlex 429 daily budget on key 1: rotates to key 2 and rests key 1 until reset", async () => {
  const f = fakeFetch({ "api.openalex.org": (u, init) =>
    init.headers.Authorization === "Bearer k1" ? budget429() : openalexPage(50) });
  const c = ctx({ fetch: f, env: { OPENALEX_API_KEYS: "k1,k2" } });
  const out = await runChain(P, c);
  assert.equal(out.results.length, 50);
  assert.equal(f.count("api.openalex.org"), 2);
  // Next request skips the dead key without calling it.
  await runChain(P, c);
  assert.equal(f.count("api.openalex.org"), 3);
  assert.equal(f.calls.at(-1).init.headers.Authorization, "Bearer k2");
  // After the reset time (3600 s from the header) key 1 is tried again.
  c.clock.advance(3601);
  const before = f.calls.length;
  await runChain(P, c);
  assert.equal(f.calls[before].init.headers.Authorization, "Bearer k1");
});

test("visitor's own OpenAlex key is tried before the server keys", async () => {
  const f = fakeFetch({ "api.openalex.org": () => openalexPage(50) });
  await runChain(P, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "server" }, userKey: "mine" }));
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer mine");
});

test("all OpenAlex keys exhausted (429 budget): falls through to Semantic Scholar", async () => {
  const f = fakeFetch({ "api.openalex.org": () => budget429(),
    "api.semanticscholar.org": () => s2Page(Array.from({ length: 12 }, (_, i) => s2Paper(i)), 12) });
  const out = await runChain(P, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "a,b,c" } }));
  assert.equal(f.count("api.openalex.org"), 3);
  assert.equal(statusOf(out, "openalex"), "quota");
  assert.equal(statusOf(out, "semanticscholar"), "ok");
  assert.deepEqual(sources(out), ["Semantic Scholar"]);
});

test("OpenAlex 409 counts as exhausted and falls through", async () => {
  const f = fakeFetch({ "api.openalex.org": () => json({ message: "conflict" }, 409),
    "api.semanticscholar.org": () => s2Page([s2Paper(1)], null), "api.core.ac.uk": () => corePage([coreWork(1)]), ...quiet });
  const out = await runChain(P, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "a" } }));
  assert.equal(statusOf(out, "openalex"), "quota");
  assert.deepEqual(sources(out), ["Semantic Scholar", "CORE"]);
});

test("per-second 429 is retried with backoff, then succeeds without changing provider", async () => {
  const waits = [];
  const f = fakeFetch({ "api.openalex.org": (u, i, n) => n === 1 ? perSecond429() : openalexPage(50) });
  const out = await runChain(P, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "a" }, sleep: async ms => { waits.push(ms); } }));
  assert.equal(statusOf(out, "openalex"), "ok");
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1000 && waits[0] <= 4300, `backoff honours Retry-After with jitter (${waits[0]})`);
});

test("providers without a shared limiter keep in-request backoff (Europe PMC: 3 tries, growing waits)", async () => {
  const waits = [];
  const f = fakeFetch({ "api.semanticscholar.org": () => s2Page([], null), "api.core.ac.uk": () => corePage([]),
    "www.ebi.ac.uk": () => json({ message: "Too Many Requests" }, 429), "api.crossref.org": crossrefEmpty });
  const out = await runChain(P, ctx({ fetch: f, sleep: async ms => { waits.push(ms); } }));
  assert.equal(statusOf(out, "europepmc"), "rate");
  assert.equal(f.count("www.ebi.ac.uk"), 3, "first try plus two retries");
  const backoff = waits.filter(w => w >= 500);
  assert.ok(backoff[0] < 800 && backoff[1] >= 1000 && backoff[1] < 1300, String(waits));
});

test("timeout: provider is skipped, rested, and the next one answers", async () => {
  const f = fakeFetch({ "api.semanticscholar.org": hang, "api.core.ac.uk": () => corePage([coreWork(1), coreWork(2)]), ...quiet });
  const c = ctx({ fetch: f });
  const out = await runChain(P, c);
  assert.equal(statusOf(out, "semanticscholar"), "timeout");
  assert.deepEqual(sources(out), ["CORE"]);
  const again = await runChain(P, c);
  assert.equal(statusOf(again, "semanticscholar"), "resting");
  assert.equal(f.count("api.semanticscholar.org"), 1, "a resting provider is not called");
});

test("falls through the whole chain in order: OpenAlex, S2, CORE, Crossref, Europe PMC, arXiv", async () => {
  const order = [];
  const fail = host => () => { order.push(host); return json({ message: "daily quota exceeded" }, 429); };
  const f = fakeFetch({
    "api.openalex.org": fail("openalex"), "api.semanticscholar.org": fail("s2"), "api.core.ac.uk": fail("core"),
    "api.crossref.org": fail("crossref"), "www.ebi.ac.uk": fail("epmc"),
    "export.arxiv.org": () => { order.push("arxiv"); return new Response(atom(3)); },
  });
  const out = await runChain({ ...P, peerReviewedOnly: false }, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "a" } }));
  assert.deepEqual(order, ["openalex", "s2", "core", "crossref", "epmc", "arxiv"]);
  assert.deepEqual(sources(out), ["arXiv"]);
  assert.equal(out.allFailed, false);
});

test("every provider failing sets allFailed", async () => {
  const bad = () => json({ message: "Service unavailable" }, 503);
  const f = fakeFetch({ "api.semanticscholar.org": bad, "api.core.ac.uk": bad, "api.crossref.org": bad, "www.ebi.ac.uk": bad });
  const out = await runChain(P, ctx({ fetch: f }));
  assert.equal(out.allFailed, true);
  assert.equal(out.results.length, 0);
  assert.equal(statusOf(out, "openalex"), "skipped", "no OpenAlex key on the server");
  assert.equal(statusOf(out, "arxiv"), "skipped", "arXiv is skipped for peer reviewed only");
});

test("peer reviewed only skips arXiv and drops preprints from other sources", async () => {
  const f = fakeFetch({
    "api.semanticscholar.org": () => s2Page([s2Paper(1), s2Paper(2, { venue: "arXiv.org", publicationTypes: null, externalIds: { ArXiv: "2101.00001" } })], null),
    "api.core.ac.uk": () => corePage([]), ...quiet });
  const out = await runChain(P, ctx({ fetch: f }));
  assert.deepEqual(out.results.map(r => r.title), ["Semantic paper 1"]);
  assert.equal(f.count("export.arxiv.org"), 0);
  const all = await runChain({ ...P, peerReviewedOnly: false }, ctx({ fetch: f }));
  assert.ok(all.results.some(r => r.title === "Semantic paper 2"));
});

test("merges providers when one returns fewer than requested, removing duplicates by DOI then title", async () => {
  const f = fakeFetch({
    "api.semanticscholar.org": () => s2Page([s2Paper(1), s2Paper(2), s2Paper(3)], null),
    "api.core.ac.uk": () => corePage([
      coreWork(9, { doi: "10.2000/S21", title: "Different title same DOI" }),   // dup of S2 #1 by DOI (case-insensitive)
      coreWork(8, { doi: null, title: "Semantic   Paper 2!" }),                  // dup of S2 #2 by title
      coreWork(7),
    ]),
    "api.crossref.org": () => json({ message: { items: [{ DOI: "10.4000/x1", title: ["Crossref only"], type: "journal-article",
      issued: { "date-parts": [[2022]] }, author: [{ given: "Kate", family: "Bush" }], "container-title": ["J"] }] } }),
    "www.ebi.ac.uk": epmcEmpty,
  });
  const out = await runChain(P, ctx({ fetch: f }));
  assert.deepEqual(out.results.map(r => r.title), ["Semantic paper 1", "Semantic paper 2", "Semantic paper 3", "Core paper 7", "Crossref only"]);
  assert.deepEqual(sources(out), ["Semantic Scholar", "CORE", "Crossref"]);
  const first = out.results[0];
  assert.ok(first.pdfUrls.includes("https://core.ac.uk/download/9.pdf"), "PDF link from the duplicate is kept");
  assert.equal(out.cursor, null);
});

test("forced failure (debug switch) skips the named provider", async () => {
  const f = fakeFetch({ "api.openalex.org": () => openalexPage(50), "api.semanticscholar.org": () => s2Page([s2Paper(1)], null),
    "api.core.ac.uk": () => corePage([]), ...quiet });
  const out = await runChain(P, ctx({ fetch: f, env: { OPENALEX_API_KEYS: "a" }, forceFail: new Set(["openalex"]) }));
  assert.equal(statusOf(out, "openalex"), "forced");
  assert.equal(f.count("api.openalex.org"), 0);
  assert.deepEqual(sources(out), ["Semantic Scholar"]);
});

test("normalised result shape", () => {
  const r = makeResult({ title: "<i>X</i>", authors: ["A"], year: "2022", doi: "https://doi.org/10.1234/ABC", citations: 3,
    isPeerReviewed: true, pdfUrls: ["https://a/1.pdf", "https://a/1.pdf", "ftp://no"], source: "Test" });
  assert.deepEqual(Object.keys(r).sort(), ["authors", "citations", "doi", "isPeerReviewed", "landingUrl", "pdfUrl", "pdfUrls", "source", "title", "venue", "year"].sort());
  assert.equal(r.title, "X"); assert.equal(r.doi, "10.1234/abc"); assert.equal(r.year, 2022);
  assert.deepEqual(r.pdfUrls, ["https://a/1.pdf"]); assert.equal(r.pdfUrl, "https://a/1.pdf");
  const list = [];
  assert.equal(mergeResults(list, [r, { ...r, pdfUrls: [] }]), 1);
});

test("titles and author names are tidied", () => {
  const r = makeResult({ title: "Robots&mdash;A Review &amp; More", source: "T",
    authors: ["null null", "Kiwon Yeom", "Reinke, Chris", "Chris Reinke", "Lee, Dongheui; orcid: 0000-0002", ""] });
  assert.equal(r.title, "Robots\u2014A Review & More");
  assert.deepEqual(r.authors, ["Kiwon Yeom", "Chris Reinke", "Dongheui Lee"]);
});

test("repository deposits and datasets are not treated as peer reviewed papers", async () => {
  const { fakeFetch: ff } = await import("./helpers.js");
  const f = ff({ "api.core.ac.uk": () => corePage([
      coreWork(1, { doi: "10.5281/zenodo.123", documentType: "text", downloadUrl: "" }),
      coreWork(2, { documentType: "dataset" }),
      coreWork(3) ]),
    "api.semanticscholar.org": () => s2Page([], null), ...quiet });
  const out = await runChain(P, ctx({ fetch: f }));
  assert.deepEqual(out.results.map(r => r.title), ["Core paper 3"]);
});

test("arXiv Atom parsing", () => {
  const [e] = parseAtom(atom(1));
  assert.equal(e.title, "Robot paper 0 & friends");
  assert.deepEqual(e.authors, ["A. Author", "B. Author"]);
  assert.equal(e.year, 2023);
  assert.equal(e.pdfUrl, "https://arxiv.org/pdf/2301.00000v1");
  assert.equal(e.isPeerReviewed, false);
});

function atom(n) {
  const entries = Array.from({ length: n }, (_, i) => `<entry><id>http://arxiv.org/abs/2301.0000${i}v1</id>
    <published>2023-01-0${i + 1}T00:00:00Z</published><title>Robot paper ${i} &amp; friends</title>
    <author><name>A. Author</name></author><author><name>B. Author</name></author>
    <link href="https://arxiv.org/abs/2301.0000${i}v1" rel="alternate" type="text/html"/>
    <link title="pdf" href="https://arxiv.org/pdf/2301.0000${i}v1" rel="related" type="application/pdf"/></entry>`).join("");
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><opensearch:totalResults>${n}</opensearch:totalResults>${entries}</feed>`;
}
