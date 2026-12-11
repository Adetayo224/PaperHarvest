// arXiv API (https://info.arxiv.org/help/api/user-manual.html). Preprints only,
// so it is skipped when "Peer reviewed only" is on. arXiv asks for at most one
// request every three seconds, on a single connection.
import { ProviderError, fetchWithTimeout, errorFromResponse, makeResult, queryWords, userAgent, sleep } from "../util.js";

const API = "https://export.arxiv.org/api/query";
const PAGE = 50;
const MAX_START = 500;
const GAP_MS = 3100;
let nextSlot = 0; // per server instance

export const name = "arxiv";
export const label = "arXiv";
export const preprintOnly = true;
export const configured = () => true;

const decode = s => String(s || "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
const tag = (xml, t) => { const m = xml.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)); return m ? decode(m[1]) : ""; };

export function parseAtom(xml) {
  const entries = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const absUrl = tag(e, "id");
    const pdf = (e.match(/<link[^>]*title="pdf"[^>]*href="([^"]+)"/) || e.match(/<link[^>]*href="([^"]+)"[^>]*title="pdf"/) || [])[1];
    const journal = tag(e, "arxiv:journal_ref");
    entries.push(makeResult({
      title: tag(e, "title"),
      authors: [...e.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map(a => decode(a[1])),
      year: (tag(e, "published").match(/^\d{4}/) || [])[0],
      venue: journal || "arXiv",
      doi: tag(e, "arxiv:doi") || null,
      citations: null,
      isPeerReviewed: false,
      pdfUrls: pdf ? [pdf.replace(/^http:/, "https:")] : [],
      landingUrl: absUrl.replace(/^http:/, "https:"),
      source: label,
    }));
  }
  return entries;
}

export async function search(p, ctx) {
  const start = Number(p.cursor) || 0;
  const words = queryWords(p.query).map(w => `all:${w}`).join(" AND ");
  const params = new URLSearchParams({
    search_query: `${words} AND submittedDate:[${p.fromYear}01010000 TO ${new Date(ctx.now()).getUTCFullYear() + 1}12312359]`,
    start: String(start), max_results: String(PAGE),
    sortBy: p.order === "newest" ? "submittedDate" : "relevance", sortOrder: "descending",
  });
  // Space calls three seconds apart.
  const wait = nextSlot - ctx.now();
  nextSlot = Math.max(nextSlot, ctx.now()) + GAP_MS;
  if (wait > 0) await (ctx.sleep || sleep)(wait);
  const res = await fetchWithTimeout(ctx, `${API}?${params}`, { headers: { "User-Agent": userAgent(ctx.env) } });
  if (!res.ok) throw await errorFromResponse(res);
  const xml = await res.text();
  if (!xml.includes("<feed")) throw new ProviderError("error", "Answer was not an Atom feed");
  const results = parseAtom(xml);
  const total = Number(tag(xml, "opensearch:totalResults")) || 0;
  const more = results.length === PAGE && start + PAGE < Math.min(MAX_START, total);
  return { results, next: more ? start + PAGE : null };
}
