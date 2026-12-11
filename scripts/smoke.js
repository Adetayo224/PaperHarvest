// Live check: asks every provider (and Unpaywall) once, with real network calls.
//   node scripts/smoke.js "robots reinforcement learning"
import fs from "node:fs";
import { PROVIDERS } from "../lib/chain.js";
import { resolveDoi } from "../lib/unpaywall.js";
import { createMemoryStore } from "../lib/store.js";

if (fs.existsSync(".env") && process.loadEnvFile) process.loadEnvFile(".env");
const query = process.argv[2] || "robots reinforcement learning";
const ctx = { env: process.env, store: createMemoryStore(), fetch, now: () => Date.now(), timeoutMs: 15000 };
const params = { query, fromYear: 2021, limit: 10, peerReviewedOnly: false, order: "relevance", cursor: null };

let firstDoi = null;
for (const p of PROVIDERS) {
  if (!p.configured(ctx)) { console.log(`${p.label.padEnd(17)} skipped (no API key set)`); continue; }
  const t = Date.now();
  try {
    const out = await p.search(params, ctx);
    const withPdf = out.results.filter(r => r.pdfUrls.length).length;
    console.log(`${p.label.padEnd(17)} ok   ${String(out.results.length).padStart(3)} results, ${withPdf} with PDF link  (${Date.now() - t} ms)`);
    if (out.results[0]) console.log(`${"".padEnd(17)}      e.g. "${out.results[0].title.slice(0, 70)}" ${out.results[0].year}`);
    firstDoi ||= out.results.find(r => r.doi && !r.pdfUrls.length)?.doi;
  } catch (e) {
    console.log(`${p.label.padEnd(17)} FAIL ${e.kind || "error"}: ${String(e.message).slice(0, 100)}`);
  }
}
if (firstDoi) {
  const r = await resolveDoi(firstDoi, ctx);
  console.log(`${"Unpaywall".padEnd(17)} ${r.status} for ${firstDoi}: ${r.pdfUrls.length} PDF link(s)`);
}
