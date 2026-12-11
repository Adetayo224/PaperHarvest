// GET /api/resolve?doi=10.xxxx/yyyy  ->  { doi, pdfUrls: [...] }
// Asks Unpaywall for legal open access PDF links for papers found without one.
import { resolveDoi } from "../unpaywall.js";
import { defaultDeps, json, rateLimit, tooMany } from "./common.js";

export async function handleResolve(request, deps = defaultDeps()) {
  const doi = new URL(request.url).searchParams.get("doi") || "";
  if (!doi || doi.length > 300) return json({ error: "bad_request", message: "Missing DOI." }, 400);
  const limit = await rateLimit(request, deps, "resolve", 150, 5000);
  if (!limit.ok) return tooMany(limit);
  const out = await resolveDoi(doi, { env: deps.env, store: deps.store, fetch: deps.fetch, now: deps.now });
  const good = out.status === "ok" || out.status === "not-found";
  return json(out, 200, good ? { "Cache-Control": "public, max-age=0, s-maxage=604800" } : {});
}
