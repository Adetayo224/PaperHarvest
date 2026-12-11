// Europe PMC REST API (https://europepmc.org/RestfulWebService). No key.
// Strongest for biomedical and life science topics. Searches title and
// abstract only (the default full text search matches too loosely).
// Searches are slow (often 10 to 20 seconds), so it gets a longer timeout.
// europepmc.org and PMC refuse automated PDF downloads, so those links are
// dropped and the PDF is found through Unpaywall from the DOI instead.
import { getJson, makeResult, queryWords, userAgent } from "../util.js";

const API = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
const PAGE = 50;
const MAX_PAGES = 10;
const SORTS = { cited: "CITED desc", newest: "P_PDATE_D desc" };

export const name = "europepmc";
export const label = "Europe PMC";
export const configured = () => true;

export function normalise(r) {
  const pdfUrls = (r.fullTextUrlList?.fullTextUrl || [])
    .filter(u => u.documentStyle === "pdf" && (u.availabilityCode === "OA" || u.availabilityCode === "F"))
    .map(u => u.url)
    .filter(u => !/(^|\.)(europepmc\.org|ncbi\.nlm\.nih\.gov)\//.test(u.replace(/^https?:\/\//, "")));
  const authors = (r.authorList?.author || []).map(a => a.fullName).filter(Boolean);
  return makeResult({
    title: String(r.title || "").replace(/\.$/, ""),
    authors: authors.length ? authors : String(r.authorString || "").replace(/\.$/, "").split(", "),
    year: r.pubYear,
    venue: r.journalInfo?.journal?.title || r.bookOrReportDetails?.publisher || (r.source === "PPR" ? "Preprint" : ""),
    doi: r.doi,
    citations: r.citedByCount,
    isPeerReviewed: r.source !== "PPR",
    pdfUrls,
    landingUrl: r.doi ? `https://doi.org/${r.doi}` : r.pmcid ? `https://europepmc.org/articles/${r.pmcid}` : null,
    source: label,
  });
}

export async function search(p, ctx) {
  const [mark = "*", pageRaw = "0"] = String(p.cursor || "").split("|");
  const pageNo = Number(pageRaw) || 0;
  const words = queryWords(p.query).join(" ");
  let query = `(TITLE:(${words}) OR ABSTRACT:(${words})) AND OPEN_ACCESS:y AND FIRST_PDATE:[${p.fromYear}-01-01 TO 3000-12-31]`;
  if (p.peerReviewedOnly) query += " NOT SRC:PPR";
  const params = new URLSearchParams({
    query, format: "json", resultType: "core", pageSize: String(PAGE), cursorMark: mark || "*" });
  if (SORTS[p.order]) params.set("sort", SORTS[p.order]);
  const slow = { ...ctx, timeoutMs: ctx.slowTimeoutMs ?? 20000 };
  const { data } = await getJson(slow, `${API}?${params}`, { headers: { "User-Agent": userAgent(ctx.env) } });
  const raw = data.resultList?.result || [];
  const results = raw.map(normalise).filter(r => r.pdfUrls.length || r.doi);
  const nextMark = data.nextCursorMark;
  const more = raw.length === PAGE && nextMark && nextMark !== mark && pageNo + 1 < MAX_PAGES;
  return { results, next: more ? `${nextMark}|${pageNo + 1}` : null };
}
