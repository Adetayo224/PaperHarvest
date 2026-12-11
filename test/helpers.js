// Test helpers: a fake fetch that routes by host, and canned API answers.
import { createMemoryStore } from "../lib/store.js";

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

// routes: { "api.openalex.org": handler(url, init) => Response | Promise }
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ host: u.hostname, url: u, init });
    const h = routes[u.hostname];
    if (!h) throw new Error(`unexpected call to ${u.hostname}`);
    return h(u, init, calls.filter(c => c.host === u.hostname).length);
  };
  fn.calls = calls;
  fn.count = host => calls.filter(c => c.host === host).length;
  return fn;
}

// A response that never arrives (until aborted), to test timeouts.
export const hang = (u, init) => new Promise((_, reject) => {
  init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
});

export function ctx(over = {}) {
  let t = Date.UTC(2026, 11, 11, 12, 0, 0);
  const clock = { now: () => t, advance: s => { t += s * 1000; } };
  return {
    env: {}, store: createMemoryStore({ now: clock.now }), now: clock.now, clock,
    sleep: async () => {}, timeoutMs: 50, slowTimeoutMs: 50, ...over,
  };
}

export const oaWork = (i, extra = {}) => ({
  id: `W${i}`, doi: `https://doi.org/10.1000/oa${i}`, display_name: `OpenAlex paper ${i}`,
  publication_year: 2023, cited_by_count: 10 + i, type: "article",
  authorships: [{ author: { display_name: "Ada Lovelace" } }],
  primary_location: { source: { display_name: "Journal of Tests" } },
  best_oa_location: { pdf_url: `https://example.org/oa${i}.pdf` }, locations: [], ...extra,
});
export const openalexPage = (n, start = 0) => json({ results: Array.from({ length: n }, (_, i) => oaWork(start + i)) },
  200, { "x-ratelimit-remaining": "5000", "x-ratelimit-reset": "40000" });

export const s2Paper = (i, extra = {}) => ({
  paperId: `p${i}`, title: `Semantic paper ${i}`, year: 2022, venue: "Robotics Journal",
  externalIds: { DOI: `10.2000/s2${i}` }, citationCount: i, publicationTypes: ["JournalArticle"],
  openAccessPdf: { url: `https://example.org/s2${i}.pdf`, status: "GOLD" },
  authors: [{ name: "Alan Turing" }], url: `https://www.semanticscholar.org/p/${i}`, ...extra,
});
export const s2Page = (papers, next) => json({ total: papers.length, offset: 0, next, data: papers });

export const coreWork = (i, extra = {}) => ({
  title: `Core paper ${i}`, yearPublished: 2021, doi: `10.3000/core${i}`, documentType: "research article",
  downloadUrl: `https://core.ac.uk/download/${i}.pdf`, authors: [{ name: "Grace Hopper" }],
  journals: [{ title: "Open Journal" }], links: [], ...extra,
});
export const corePage = (works, total = works.length) => json({ totalHits: total, limit: 50, offset: 0, results: works });

export const budget429 = () => json({ error: "Rate limit exceeded", reason: "daily_budget",
  message: "Today's budget is spent." }, 429, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3600" });
export const perSecond429 = () => json({ error: "Rate limit exceeded", reason: "requests_per_second",
  message: "Too many requests per second", retryAfter: 0.01 }, 429, { "retry-after": "1" });
