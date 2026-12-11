// Shared helpers for the provider layer: errors, fetch with timeout,
// backoff, hashing and duplicate removal.
import { createHash } from "node:crypto";

export const APP_URL = "https://paperharvest.samfredrobotics.com";

// kind: "quota"   the source's allowance is used up (until resetSec)
//       "rate"    too many requests per second; retry after a short pause
//       "timeout" the source did not answer in time
//       "busy"    no shared request slot came free in time (lib/limiter.js)
//       "error"   anything else (bad response, 5xx, network)
export class ProviderError extends Error {
  constructor(kind, message, { status = 0, resetSec = 0, retryAfterSec = 0 } = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.resetSec = resetSec;
    this.retryAfterSec = retryAfterSec;
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function userAgent(env) {
  const mail = env.CONTACT_EMAIL ? `; mailto:${env.CONTACT_EMAIL}` : "";
  return `PaperHarvest/2.0 (${APP_URL}${mail})`;
}

// Fetch with a hard timeout. Throws ProviderError("timeout") or ("error").
export async function fetchWithTimeout(ctx, url, init = {}) {
  const ms = ctx.timeoutMs ?? 9000;
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new ProviderError("timeout", `No answer within ${ms / 1000}s`));
    }, ms);
  });
  try {
    return await Promise.race([ctx.fetch(url, { ...init, signal: ctrl.signal }), timeout]);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("error", `Network error: ${e.message || e}`);
  } finally {
    clearTimeout(timer);
  }
}

const QUOTA_WORDS = /quota|budget|credits|daily limit|limit exceeded|exceeded your|insufficient/i;

// Turn a failed HTTP response into a ProviderError.
export async function errorFromResponse(res) {
  let text = "";
  try { text = await res.text(); } catch {}
  let body = null;
  try { body = JSON.parse(text); } catch {}
  const status = res.status;
  const retryAfter = Number(res.headers.get("retry-after")) || 0;
  const reset = Number(res.headers.get("x-ratelimit-reset")) || 0;
  const remaining = res.headers.get("x-ratelimit-remaining");
  const reason = (body && (body.reason || body.error)) || "";
  const message = (body && (body.message || body.error)) || text.slice(0, 200) || `HTTP ${status}`;
  if (status === 402 || status === 409)
    return new ProviderError("quota", message, { status, resetSec: reset });
  if (status === 429) {
    if (reason === "daily_budget" || reason === "not_enough_credits" || remaining === "0" ||
        QUOTA_WORDS.test(message) && !/per second|slow down/i.test(message))
      return new ProviderError("quota", message, { status, resetSec: reset });
    return new ProviderError("rate", message, { status, retryAfterSec: retryAfter });
  }
  if (QUOTA_WORDS.test(message)) return new ProviderError("quota", message, { status, resetSec: reset });
  return new ProviderError("error", message, { status });
}

// Retry fn on per-second rate limits with exponential backoff and jitter,
// and once on a dropped connection.
export async function withBackoff(ctx, fn, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const network = e instanceof ProviderError && e.kind === "error" && !e.status;  // connection dropped
      if (network && attempt === 0) { await (ctx.sleep || sleep)(300); continue; }
      if (!(e instanceof ProviderError) || e.kind !== "rate" || attempt >= retries) throw e;
      const base = 500 * 2 ** attempt;
      const wait = Math.min(4000, Math.max(base, e.retryAfterSec * 1000)) + Math.random() * 300;
      await (ctx.sleep || sleep)(wait);
    }
  }
}

export async function getJson(ctx, url, init = {}) {
  const res = await withBackoff(ctx, async () => {
    const r = await fetchWithTimeout(ctx, url, init);
    if (!r.ok) throw await errorFromResponse(r);
    return r;
  });
  try {
    return { data: JSON.parse(await res.text()), headers: res.headers };
  } catch {
    throw new ProviderError("error", "Answer was not valid JSON");
  }
}

export function secondsToMidnightUTC(now = Date.now()) {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(60, Math.ceil((next - now) / 1000));
}

export const sha = (s, len = 16) => createHash("sha256").update(String(s)).digest("hex").slice(0, len);

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "\u2014", ndash: "\u2013",
  hellip: "\u2026", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c" };
export const decodeEntities = s => String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
               : ENTITIES[e.toLowerCase()] ?? m);
export const stripTags = s => decodeEntities(String(s || "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

// Tidies author lists: drops empty or "null" names and ORCID notes, turns
// "Last, First" into "First Last", and removes repeats of the same person.
export function cleanAuthors(list) {
  const out = [], seen = new Set();
  for (let a of list || []) {
    a = stripTags(a).replace(/;?\s*orcid:.*$/i, "").replace(/\bnull\b/gi, "").replace(/\s+/g, " ").trim();
    if (/^[^,]+,\s*[^,]+$/.test(a)) { const [last, first] = a.split(/,\s*/); a = `${first} ${last}`; }
    a = a.replace(/^[,\s]+|[,\s]+$/g, "");
    if (!a) continue;
    const key = a.toLowerCase().replace(/[^a-z]/g, "").split("").sort().join("");
    if (seen.has(key)) continue;
    seen.add(key); out.push(a);
  }
  return out;
}
export const normTitle = t => stripTags(t).toLowerCase().replace(/[^a-z0-9]/g, "");
export function normDoi(d) {
  if (!d) return null;
  const m = String(d).trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "").replace(/^doi:/, "");
  return /^10\.\d{4,9}\//.test(m) ? m : null;
}

// DOI prefixes of preprint servers and general repositories, whose records are
// not peer reviewed: arXiv, bioRxiv/medRxiv, SSRN, Research Square,
// Preprints.org, Zenodo, figshare and OSF.
const PREPRINT_DOI = /^10\.(48550|1101|2139|21203|20944|31219|31234|36227|5281|6084|17605)\//;
const PREPRINT_VENUE = /arxiv|biorxiv|medrxiv|ssrn|research square|preprints?\.org|techrxiv|chemrxiv|psyarxiv|osf preprints/i;
export const looksLikePreprint = (doi, venue) => PREPRINT_DOI.test(doi || "") || PREPRINT_VENUE.test(venue || "");

export function arxivPdfFromUrl(url) {
  const m = String(url || "").match(/arxiv\.org\/(?:abs|pdf)\/([\w.\/-]+?)(?:\.pdf)?$/);
  return m ? `https://arxiv.org/pdf/${m[1]}` : null;
}

export function makeResult(r) {
  const pdfUrls = [...new Set((r.pdfUrls || []).filter(u => /^https?:\/\//.test(u || "")))];
  const doi = normDoi(r.doi);
  return {
    title: stripTags(r.title),
    authors: cleanAuthors(r.authors).slice(0, 50),
    year: Number(r.year) || null,
    venue: stripTags(r.venue),
    doi,
    citations: Number.isFinite(r.citations) ? r.citations : null,
    isPeerReviewed: !!r.isPeerReviewed,
    pdfUrl: pdfUrls[0] || null,
    pdfUrls,
    landingUrl: r.landingUrl || (doi ? `https://doi.org/${doi}` : null),
    source: r.source,
  };
}

// Adds results into `into`, skipping duplicates by DOI, then by normalised title.
// When a duplicate carries extra PDF links they are added to the first copy.
export function mergeResults(into, items, index = buildIndex(into)) {
  let added = 0;
  for (const r of items) {
    if (!r || !r.title) continue;
    const t = normTitle(r.title);
    const existing = (r.doi && index.doi.get(r.doi)) || (t && index.title.get(t));
    if (existing) {
      for (const u of r.pdfUrls) if (!existing.pdfUrls.includes(u)) existing.pdfUrls.push(u);
      existing.pdfUrl = existing.pdfUrls[0] || null;
      if (!existing.doi && r.doi) { existing.doi = r.doi; index.doi.set(r.doi, existing); }
      continue;
    }
    into.push(r); added++;
    if (r.doi) index.doi.set(r.doi, r);
    if (t) index.title.set(t, r);
  }
  return added;
}

export function buildIndex(list) {
  const index = { doi: new Map(), title: new Map() };
  for (const r of list) {
    if (r.doi) index.doi.set(r.doi, r);
    index.title.set(normTitle(r.title), r);
  }
  return index;
}

// Words of the topic, without characters that would break a provider's query syntax.
export const queryWords = q => String(q).replace(/[^\p{L}\p{N}\s-]+/gu, " ").split(/\s+/).filter(Boolean).slice(0, 12);
