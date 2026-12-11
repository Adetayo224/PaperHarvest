// OpenAlex (https://help.openalex.org). Needs an API key on the server: keyless
// calls are limited per IP, and every Vercel function shares a few IPs.
// Keys come from the visitor (Advanced field) first, then OPENALEX_API_KEYS.
// A key that reports its daily budget spent (429 reason "daily_budget") is
// rested until X-RateLimit-Reset, which is midnight UTC.
import { ProviderError, fetchWithTimeout, errorFromResponse, withBackoff, makeResult,
         secondsToMidnightUTC, sha, arxivPdfFromUrl, userAgent } from "../util.js";

const API = "https://api.openalex.org/works";
const PER_PAGE = 50;
const MAX_PAGE = 40;
const SORTS = { cited: "cited_by_count:desc", newest: "publication_date:desc" };

export const name = "openalex";
export const label = "OpenAlex";
export const restsKeys = true; // keys are rested one by one, not the whole provider

export function keyList(ctx) {
  const env = (ctx.env.OPENALEX_API_KEYS || "").split(",").map(s => s.trim()).filter(Boolean);
  return [...new Set([ctx.userKey, ...env].filter(Boolean))];
}
export const configured = ctx => keyList(ctx).length > 0;

export function normalise(w) {
  const pdfUrls = [];
  for (const loc of [w.best_oa_location, ...(w.locations || [])])
    if (loc && loc.pdf_url) pdfUrls.push(loc.pdf_url);
  for (const loc of w.locations || []) {
    const a = arxivPdfFromUrl(loc && loc.landing_page_url);
    if (a) pdfUrls.push(a);
  }
  return makeResult({
    title: w.display_name || w.title,
    authors: (w.authorships || []).map(a => a.author && a.author.display_name),
    year: w.publication_year,
    venue: w.primary_location?.source?.display_name || "",
    doi: w.doi,
    citations: w.cited_by_count,
    isPeerReviewed: w.type !== "preprint",
    pdfUrls,
    landingUrl: w.doi || w.primary_location?.landing_page_url,
    source: label,
  });
}

export async function search(p, ctx) {
  const page = Number(p.cursor) || 1;
  const types = p.peerReviewedOnly ? "article|review" : "article|review|preprint";
  const params = new URLSearchParams({
    search: p.query,
    filter: `from_publication_date:${p.fromYear}-01-01,is_oa:true,type:${types}`,
    per_page: String(PER_PAGE), page: String(page),
    select: "id,doi,display_name,publication_year,cited_by_count,authorships," +
            "primary_location,best_oa_location,locations,type",
  });
  if (SORTS[p.order]) params.set("sort", SORTS[p.order]);

  let lastQuota = null;
  for (const key of keyList(ctx)) {
    const deadKey = `dead:openalex:${sha(key)}`;
    if (await ctx.store.get(deadKey)) continue;
    try {
      const res = await withBackoff(ctx, async () => {
        const r = await fetchWithTimeout(ctx, `${API}?${params}`, {
          headers: { Authorization: `Bearer ${key}`, "User-Agent": userAgent(ctx.env) } });
        if (!r.ok) throw await errorFromResponse(r);
        return r;
      });
      const data = await res.json();
      // Rest the key early when this answer used the last of its budget.
      if (res.headers.get("x-ratelimit-remaining") === "0")
        await ctx.store.set(deadKey, 1, Number(res.headers.get("x-ratelimit-reset")) || secondsToMidnightUTC(ctx.now()));
      const results = (data.results || []).map(normalise);
      const more = results.length === PER_PAGE && page < MAX_PAGE;
      return { results, next: more ? page + 1 : null };
    } catch (e) {
      if (e.kind === "quota") {
        await ctx.store.set(deadKey, 1, e.resetSec || secondsToMidnightUTC(ctx.now()));
        lastQuota = e;
        continue;
      }
      if (e.kind === "rate") { await ctx.store.set(deadKey, 1, 60); lastQuota = e; continue; }
      if (e.status === 401 || e.status === 403) { await ctx.store.set(deadKey, 1, 3600); continue; }
      throw e; // timeout or server error: the whole provider is having trouble
    }
  }
  throw new ProviderError("quota", lastQuota ? "Every OpenAlex key is used up for now" : "No usable OpenAlex key",
    { resetSec: secondsToMidnightUTC(ctx.now()) });
}
