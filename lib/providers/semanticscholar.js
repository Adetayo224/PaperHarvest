// Semantic Scholar Academic Graph API (https://api.semanticscholar.org/api-docs/graph).
// Works without a key (one pool shared by everyone, often busy) or with
// SEMANTIC_SCHOLAR_API_KEY (1 request per second).
// "Most relevant" uses /paper/search; "Most cited" and "Newest first" use
// /paper/search/bulk, which can sort but returns up to 1,000 papers per call.
import { getJson, makeResult, looksLikePreprint, userAgent } from "../util.js";

const BASE = "https://api.semanticscholar.org/graph/v1/paper";
const FIELDS = "title,year,venue,journal,externalIds,citationCount,openAccessPdf,publicationTypes,authors,url";
const PAGE = 100;            // /paper/search maximum
const MAX_RELEVANCE = 1000;  // /paper/search returns at most 1,000 results
const SLICE = 100;           // bulk pages are handed out 100 at a time
const SORTS = { cited: "citationCount:desc", newest: "publicationDate:desc" };
const PEER_TYPES = new Set(["JournalArticle", "Conference", "Review"]);
const bulkCache = new Map(); // bulk token -> results, so later slices need no new call
const KEY_GAP_MS = 1100;     // keyed limit is 1 request per second, cumulative

// With a key, space this instance's calls at least KEY_GAP_MS apart so we stay
// under the 1 request per second limit. Other instances are covered by backoff.
let nextSlot = 0;
async function throttle(ctx) {
  if (!ctx.env.SEMANTIC_SCHOLAR_API_KEY) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + KEY_GAP_MS;
  if (at > now) await (ctx.sleep || (ms => new Promise(r => setTimeout(r, ms))))(at - now);
}

function s2Json(ctx, url) {
  return throttle(ctx).then(() => getJson(ctx, url, { headers: headers(ctx) }));
}

export const name = "semanticscholar";
export const label = "Semantic Scholar";
export const configured = () => true;

export function normalise(p) {
  const ids = p.externalIds || {};
  const venue = p.journal?.name || p.venue || "";
  const doi = ids.DOI || null;
  const types = p.publicationTypes || [];
  const peer = !looksLikePreprint(doi, venue) && (types.some(t => PEER_TYPES.has(t)) || !!doi);
  const pdfUrls = [];
  if (p.openAccessPdf && p.openAccessPdf.url) pdfUrls.push(p.openAccessPdf.url);
  if (ids.ArXiv) pdfUrls.push(`https://arxiv.org/pdf/${ids.ArXiv}`);
  return makeResult({
    title: p.title,
    authors: (p.authors || []).map(a => a.name),
    year: p.year,
    venue,
    doi,
    citations: p.citationCount,
    isPeerReviewed: peer,
    pdfUrls,
    landingUrl: doi ? `https://doi.org/${doi}` : p.url,
    source: label,
  });
}

function headers(ctx) {
  const h = { "User-Agent": userAgent(ctx.env) };
  if (ctx.env.SEMANTIC_SCHOLAR_API_KEY) h["x-api-key"] = ctx.env.SEMANTIC_SCHOLAR_API_KEY;
  return h;
}

export async function search(p, ctx) {
  const common = new URLSearchParams({ query: p.query, year: `${p.fromYear}-`, fields: FIELDS });
  common.set("openAccessPdf", "");
  const keep = r => r.pdfUrls.length && (!p.peerReviewedOnly || r.isPeerReviewed);

  if (!SORTS[p.order]) {
    const offset = Number(p.cursor) || 0;
    common.set("offset", String(offset));
    common.set("limit", String(PAGE));
    const { data } = await s2Json(ctx, `${BASE}/search?${common}`);
    const results = (data.data || []).map(normalise).filter(keep);
    const next = data.next && data.next < MAX_RELEVANCE ? data.next : null;
    return { results, next };
  }

  // Bulk search: cursor is "token|skip" (token "" = first call).
  const [token = "", skipRaw = "0"] = String(p.cursor || "").split("|");
  const skip = Number(skipRaw) || 0;
  let page = bulkCache.get(`${p.query}|${p.order}|${p.fromYear}|${token}`);
  if (!page) {
    common.set("sort", SORTS[p.order]);
    if (token) common.set("token", token);
    const { data } = await s2Json(ctx, `${BASE}/search/bulk?${common}`);
    page = { items: (data.data || []).map(normalise), token: data.token || null };
    if (bulkCache.size > 50) bulkCache.clear();
    bulkCache.set(`${p.query}|${p.order}|${p.fromYear}|${token}`, page);
  }
  const results = page.items.slice(skip, skip + SLICE).filter(keep);
  const next = skip + SLICE < page.items.length ? `${token}|${skip + SLICE}`
             : page.token ? `${page.token}|0` : null;
  return { results, next };
}
