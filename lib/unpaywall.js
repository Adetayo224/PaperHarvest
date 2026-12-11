// Unpaywall (https://unpaywall.org/products/api): finds a legal open access PDF
// for a DOI. Needs a contact email (CONTACT_EMAIL); answers are cached 7 days.
import { fetchWithTimeout, normDoi, userAgent } from "./util.js";

const WEEK = 7 * 24 * 3600;

export async function resolveDoi(rawDoi, ctx) {
  const doi = normDoi(rawDoi);
  if (!doi) return { doi: null, pdfUrls: [], status: "bad-doi" };
  if (!ctx.env.CONTACT_EMAIL) return { doi, pdfUrls: [], status: "not-configured" };
  const key = `unpaywall:${doi}`;
  const cached = await ctx.store.get(key);
  if (cached) return { ...cached, cached: true };
  if (await ctx.store.get("dead:unpaywall")) return { doi, pdfUrls: [], status: "resting" };

  let res;
  try {
    res = await fetchWithTimeout({ ...ctx, timeoutMs: 8000 },
      `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(ctx.env.CONTACT_EMAIL)}`,
      { headers: { "User-Agent": userAgent(ctx.env) } });
  } catch {
    return { doi, pdfUrls: [], status: "timeout" };
  }
  if (res.status === 404) {
    const out = { doi, pdfUrls: [], status: "not-found" };
    await ctx.store.set(key, out, WEEK);
    return out;
  }
  if (res.status === 429) {
    await ctx.store.set("dead:unpaywall", 1, 3600);
    return { doi, pdfUrls: [], status: "limited" };
  }
  if (!res.ok) return { doi, pdfUrls: [], status: `error-${res.status}` };
  const d = await res.json();
  const locs = [d.best_oa_location, ...(d.oa_locations || [])].filter(Boolean);
  const pdfUrls = [...new Set(locs.map(l => l.url_for_pdf).filter(Boolean))];
  const out = { doi, pdfUrls, isOa: !!d.is_oa, status: "ok" };
  await ctx.store.set(key, out, WEEK);
  return out;
}
