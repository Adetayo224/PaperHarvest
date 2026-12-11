// The fallback chain: asks each provider in order until a batch is full.
//
// Order: OpenAlex, Semantic Scholar, CORE, Crossref, Europe PMC, arXiv.
// - A provider that fails with a quota, rate limit or timeout is rested in the
//   store (until its reset time) so later requests skip it straight away.
// - When a provider runs out of results, the next one fills the rest of the batch.
// - Duplicates are removed by DOI, then by normalised title.
// The cursor returned to the browser says which provider and page to continue from.
import * as openalex from "./providers/openalex.js";
import * as semanticscholar from "./providers/semanticscholar.js";
import * as core from "./providers/core.js";
import * as crossref from "./providers/crossref.js";
import * as europepmc from "./providers/europepmc.js";
import * as arxiv from "./providers/arxiv.js";
import { ProviderError, mergeResults, buildIndex, secondsToMidnightUTC, sleep } from "./util.js";

export const PROVIDERS = [openalex, semanticscholar, core, crossref, europepmc, arxiv];
export const PROVIDER_NAMES = PROVIDERS.map(p => p.name);

const MAX_CALLS_PER_PROVIDER = 3;

// How long to rest a provider after each kind of failure, in seconds.
function restSeconds(provider, err, now) {
  if (err.kind === "quota") return err.resetSec || (provider.name === "openalex" ? secondsToMidnightUTC(now) : 3600);
  if (err.kind === "rate") return Math.max(60, err.retryAfterSec || 0);
  if (err.kind === "timeout") return 120;
  return 60; // server errors
}

export function encodeCursor(c) { return Buffer.from(JSON.stringify(c)).toString("base64url"); }
export function decodeCursor(s) {
  if (!s) return { p: 0, c: null };
  try {
    const c = JSON.parse(Buffer.from(String(s), "base64url").toString());
    if (Number.isInteger(c.p) && c.p >= 0 && c.p <= PROVIDERS.length) return { p: c.p, c: c.c ?? null };
  } catch {}
  return { p: 0, c: null };
}

// params: { query, fromYear, limit, peerReviewedOnly, order, cursor }
// ctx:    { env, store, fetch, userKey, forceFail:Set, now(), sleep, deadline, providers? }
// Returns { results, cursor, report, allFailed }
export async function runChain(params, ctx) {
  const providers = ctx.providers || PROVIDERS;
  const now = ctx.now || (() => Date.now());
  const c = { ...ctx, now, sleep: ctx.sleep || sleep };
  const deadline = ctx.deadline ?? now() + 30000;
  const results = [];
  const index = buildIndex(results);
  const report = [];
  let answered = false;
  let { p: i, c: cur } = decodeCursor(params.cursor);

  for (; i < providers.length; i++, cur = null) {
    const prov = providers[i];
    const entry = { provider: prov.name, label: prov.label, status: "", count: 0 };
    report.push(entry);
    if (prov.preprintOnly && params.peerReviewedOnly) { entry.status = "skipped"; entry.detail = "preprints only"; continue; }
    if (!prov.configured(c)) { entry.status = "skipped"; entry.detail = "no API key set"; continue; }
    if (c.forceFail && (c.forceFail.has(prov.name) || c.forceFail.has("all"))) {
      entry.status = "forced"; entry.detail = "failure forced for testing"; continue;
    }
    if (await c.store.get(`dead:${prov.name}`)) { entry.status = "resting"; entry.detail = "limit reached earlier"; continue; }

    for (let calls = 0; calls < MAX_CALLS_PER_PROVIDER; calls++) {
      if (now() > deadline) {
        entry.status ||= "deferred";
        return finish({ p: i, c: cur });
      }
      try {
        const need = params.limit - results.length;
        const out = await prov.search({ ...params, cursor: cur, limit: need }, c);
        answered = true;
        entry.status = "ok";
        entry.count += mergeResults(results, out.results, index);
        cur = out.next;
        if (cur == null) break;                        // this provider has nothing more
        if (results.length >= params.limit) return finish({ p: i, c: cur });
      } catch (e) {
        const err = e instanceof ProviderError ? e : new ProviderError("error", e.message || String(e));
        entry.status = err.kind;
        entry.detail = String(err.message).slice(0, 160);
        // "busy": no shared request slot came free in time; just move on this once.
        // err.rested: the shared limiter already paused this provider after a 429.
        // OpenAlex rests each key on its own, so a visitor's new key is still tried.
        if (err.kind !== "busy" && !err.rested && !(prov.restsKeys && err.kind === "quota"))
          await c.store.set(`dead:${prov.name}`, 1, restSeconds(prov, err, now()));
        cur = null;
        break;
      }
    }
    if (cur != null) return finish({ p: i, c: cur });  // more pages here; continue next time
    if (results.length >= params.limit) return finish({ p: i + 1, c: null });
  }
  return finish(null);

  function finish(next) {
    const done = !next || next.p >= providers.length;
    return {
      results,
      cursor: done ? null : encodeCursor(next),
      report,
      allFailed: !answered && results.length === 0 && report.every(r => r.status !== "ok"),
    };
  }
}
