// CORE API v3 (https://api.core.ac.uk/docs/v3). Open access full text from
// repositories. Keyless: 100 tokens a day, 10 a minute. With a free key
// (CORE_API_KEY): 1,000 a day, 25 a minute. CORE has no useful sort by
// citations or date, so it always answers in relevance order.
import { ProviderError, fetchWithTimeout, errorFromResponse, makeResult, looksLikePreprint,
         queryWords, userAgent } from "../util.js";

const API = "https://api.core.ac.uk/v3/search/works/";
const PAGE = 50;
const MAX_OFFSET = 500;
const PEER_TYPES = /journal article|research article|conference paper|conference object|review|article/i;
const NOT_PAPERS = /dataset|software|image|slides|presentation|lecture|video|sound/i;

export const name = "core";
export const label = "CORE";
export const configured = () => true;

export function normalise(w) {
  const doi = w.doi || null;
  const venue = (w.journals || []).map(j => j && j.title).find(Boolean) || w.publisher || "";
  const types = [].concat(w.documentType || []).join(" ");
  const peer = PEER_TYPES.test(types) ? !looksLikePreprint(doi, venue)
             : !!doi && !looksLikePreprint(doi, venue) && !/thesis|preprint|working paper/i.test(types);
  const pdfUrls = [];
  if (w.downloadUrl) pdfUrls.push(w.downloadUrl);
  for (const l of w.links || []) if (l.type === "download" && l.url) pdfUrls.push(l.url);
  const display = (w.links || []).find(l => l.type === "display");
  return makeResult({
    title: w.title,
    authors: (w.authors || []).map(a => a.name),
    year: w.yearPublished,
    venue,
    doi,
    citations: Number.isFinite(w.citationCount) && w.citationCount > 0 ? w.citationCount : null,
    isPeerReviewed: peer,
    pdfUrls,
    landingUrl: doi ? `https://doi.org/${doi}` : display && display.url,
    source: label,
  });
}

export async function search(p, ctx) {
  const offset = Number(p.cursor) || 0;
  const q = `${queryWords(p.query).join(" AND ")} AND yearPublished>=${p.fromYear}`;
  const params = new URLSearchParams({ q, limit: String(PAGE), offset: String(offset) });
  const headers = { "User-Agent": userAgent(ctx.env) };
  if (ctx.env.CORE_API_KEY) headers.Authorization = `Bearer ${ctx.env.CORE_API_KEY}`;
  const res = await fetchWithTimeout(ctx, `${API}?${params}`, { headers });
  if (!res.ok) {
    const err = await errorFromResponse(res);
    if (res.status === 429) {
      // CORE's X-RateLimit-Retry-After is a date, e.g. 2026-12-11T15:40:40+0000.
      const at = Date.parse(String(res.headers.get("x-ratelimit-retry-after") || "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
      const resetSec = at ? Math.max(60, Math.ceil((at - ctx.now()) / 1000)) : 3600;
      throw new ProviderError("quota", err.message, { status: 429, resetSec });
    }
    throw err;
  }
  let data;
  try { data = JSON.parse(await res.text()); }
  catch { throw new ProviderError("error", "Answer was not valid JSON"); }
  if (!Array.isArray(data.results)) throw new ProviderError("error", data.message || "Unexpected answer");
  const raw = data.results;
  const results = raw
    .filter(w => !NOT_PAPERS.test([].concat(w.documentType || []).join(" ")))
    .map(normalise)
    .filter(r => (r.pdfUrls.length || r.doi) && (!p.peerReviewedOnly || r.isPeerReviewed));
  const more = raw.length === PAGE && offset + PAGE < Math.min(MAX_OFFSET, data.totalHits || 0);
  return { results, next: more ? offset + PAGE : null };
}
