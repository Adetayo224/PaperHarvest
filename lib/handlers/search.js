// GET /api/search?q=&from=&peer=1&order=relevance|cited|newest&limit=50&cursor=
// Optional header X-OpenAlex-Key: the visitor's own OpenAlex key (tried first).
// Testing switches: PH_FORCE_FAIL=openalex,semanticscholar (env), or
// ?ph_fail=openalex&ph_debug=<PH_DEBUG_KEY> on a single request.
import { runChain, PROVIDER_NAMES } from "../chain.js";
import { recordProviderReport } from "../stats.js";
import { sha } from "../util.js";
import { defaultDeps, json, rateLimit, tooMany } from "./common.js";

const DAY = 86400;
const ORDERS = new Set(["relevance", "cited", "newest"]);

export function forcedFailures(env, url) {
  const names = new Set();
  const add = list => String(list || "").split(",").map(s => s.trim().toLowerCase())
    .filter(n => n === "all" || PROVIDER_NAMES.includes(n)).forEach(n => names.add(n));
  add(env.PH_FORCE_FAIL);
  const key = url.searchParams.get("ph_debug");
  if (env.PH_DEBUG_KEY && key && key === env.PH_DEBUG_KEY) add(url.searchParams.get("ph_fail"));
  return names;
}

export async function handleSearch(request, deps = defaultDeps()) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim().replace(/\s+/g, " ");
  const thisYear = new Date(deps.now()).getUTCFullYear();
  const fromYear = Math.round(Number(url.searchParams.get("from")) || thisYear - 5);
  const order = ORDERS.has(url.searchParams.get("order")) ? url.searchParams.get("order") : "relevance";
  const peerReviewedOnly = url.searchParams.get("peer") !== "0";
  const limit = Math.min(50, Math.max(1, Math.round(Number(url.searchParams.get("limit")) || 50)));
  const cursor = (url.searchParams.get("cursor") || "").slice(0, 2000);
  const userKey = (request.headers.get("x-openalex-key") || "").trim().slice(0, 200) || null;

  if (!q || q.length > 300) return json({ error: "bad_request", message: "Please type a research topic (up to 300 characters)." }, 400);
  if (fromYear < 1900 || fromYear > thisYear) return json({ error: "bad_request", message: `Choose a year between 1900 and ${thisYear}.` }, 400);

  const forceFail = forcedFailures(deps.env, url);
  const testing = forceFail.size > 0;
  const params = { query: q, fromYear, limit, peerReviewedOnly, order, cursor };
  const cacheKey = `cache:search:${sha(JSON.stringify({ ...params, query: q.toLowerCase() }), 32)}`;

  if (!testing) {
    const hit = await deps.store.get(cacheKey);
    if (hit) {
      recordProviderReport(deps.store, [], { cached: true }, deps.now());
      return json({ ...hit, cached: true }, 200, cacheHeaders());
    }
  }

  const limitCheck = await rateLimit(request, deps, "search", 30, 600);
  if (!limitCheck.ok) return tooMany(limitCheck);

  const out = await runChain(params, {
    env: deps.env, store: deps.store, fetch: deps.fetch, now: deps.now, sleep: deps.sleep,
    userKey, forceFail, deadline: deps.now() + (deps.budgetMs ?? 30000),
  });
  await recordProviderReport(deps.store, out.report, {}, deps.now());

  const body = {
    results: out.results,
    cursor: out.cursor,
    providers: out.report.map(({ provider, label, status, count, detail }) => ({ provider, label, status, count, detail })),
    allFailed: out.allFailed,
  };
  const cacheable = !testing && !out.allFailed && out.results.length > 0;
  if (cacheable) await deps.store.set(cacheKey, body, DAY);
  return json(body, out.allFailed ? 503 : 200, cacheable ? cacheHeaders() : {});
}

// Browsers always ask again; Vercel's CDN keeps the answer for a day.
const cacheHeaders = () => ({ "Cache-Control": "public, max-age=0, s-maxage=86400, stale-while-revalidate=3600" });
