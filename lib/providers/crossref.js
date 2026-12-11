// Crossref REST API (https://www.crossref.org/documentation/retrieve-metadata/rest-api/).
// No key. Sending CONTACT_EMAIL as mailto puts us in the polite pool
// (3 requests a second for queries). Metadata only: PDF links come later from
// Unpaywall. Crossref's text search is fuzzy, so sorting by citations or date
// mostly brings unrelated papers to the top; it always answers by relevance.
import { limitedJson } from "../limiter.js";
import { makeResult, looksLikePreprint, userAgent } from "../util.js";

const API = "https://api.crossref.org/works";
const PAGE = 50;
const MAX_OFFSET = 1000;

export const name = "crossref";
export const label = "Crossref";
export const configured = () => true;

export function normalise(w) {
  const venue = (w["container-title"] || [])[0] || "";
  const doi = w.DOI;
  return makeResult({
    title: (w.title || [])[0],
    authors: (w.author || []).map(a => [a.given, a.family].filter(Boolean).join(" ") || a.name),
    year: (w.issued?.["date-parts"]?.[0] || w.published?.["date-parts"]?.[0] || [])[0],
    venue,
    doi,
    citations: w["is-referenced-by-count"],
    isPeerReviewed: w.type !== "posted-content" && !looksLikePreprint(doi, venue),
    pdfUrls: [],
    landingUrl: doi ? `https://doi.org/${doi}` : w.URL,
    source: label,
  });
}

export async function search(p, ctx) {
  const offset = Number(p.cursor) || 0;
  const types = ["type:journal-article", "type:proceedings-article"];
  if (!p.peerReviewedOnly) types.push("type:posted-content");
  const params = new URLSearchParams({
    query: p.query,
    filter: [`from-pub-date:${p.fromYear}-01-01`, ...types].join(","),
    rows: String(PAGE), offset: String(offset),
    select: "DOI,title,author,issued,published,container-title,is-referenced-by-count,type,URL",
  });
  if (ctx.env.CONTACT_EMAIL) params.set("mailto", ctx.env.CONTACT_EMAIL);
  // Shared limiter (lib/limiter.js) keeps us under 3 requests per second overall.
  const { data } = await limitedJson(ctx, name, `${API}?${params}`, { headers: { "User-Agent": userAgent(ctx.env) } });
  const items = data.message?.items || [];
  const results = items.map(normalise).filter(r => r.doi && (!p.peerReviewedOnly || r.isPeerReviewed));
  const more = items.length === PAGE && offset + PAGE < MAX_OFFSET;
  return { results, next: more ? offset + PAGE : null };
}
