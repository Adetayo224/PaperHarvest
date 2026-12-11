// Usage statistics, stored as counters in the store (Upstash Redis when set).
// Never stores IP addresses, emails or other personal data: only counts,
// search topics (with anything that looks like an email removed) and an
// anonymous random session id per browser, counted with a HyperLogLog.
// No Node-only imports: the Edge PDF relay uses this file too.

const KEEP = 400 * 24 * 3600; // daily keys live about 13 months

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export function cleanTopic(q) {
  return String(q || "")
    .replace(/\S+@\S+/g, " ")          // drop anything that looks like an email
    .replace(/\b\d{7,}\b/g, " ")       // and long numbers (phone numbers, ids)
    .toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
}

const safeLabel = s => String(s || "unknown").replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 40) || "unknown";

async function add(store, field, by = 1, now = Date.now()) {
  if (!by) return;
  await Promise.all([
    store.hincr(`st:day:${today(now)}`, field, by, KEEP),
    store.hincr("st:total", field, by),
  ]);
}

const swallow = p => p.catch(e => console.warn("stats:", e.message));

export function recordVisit(store, sid, now = Date.now()) {
  const jobs = [add(store, "visits", 1, now)];
  if (/^[a-f0-9-]{16,64}$/i.test(String(sid || ""))) jobs.push(store.pfadd(`st:sess:${today(now)}`, sid, KEEP));
  return swallow(Promise.all(jobs));
}

// One finished run (one click on Search & download).
export function recordRun(store, ev, now = Date.now()) {
  const d = today(now);
  const jobs = [
    add(store, "searches", 1, now),
    add(store, `runs_${ev.mode === "folder" ? "folder" : "zip"}`, 1, now),
    add(store, "papers_saved", clampInt(ev.saved, 0, 1000), now),
    add(store, "papers_skipped", clampInt(ev.skipped, 0, 10000), now),
  ];
  if (ev.browserFallback) jobs.push(add(store, "browser_fallback_runs", 1, now));
  if (ev.limitHit) jobs.push(add(store, "limit_message_shown", 1, now));
  const topic = cleanTopic(ev.query);
  if (topic) jobs.push(store.zincr(`st:topics:${d}`, topic, 1, KEEP), store.zincr("st:topics:all", topic, 1));
  for (const [src, n] of Object.entries(ev.sources || {}).slice(0, 10)) {
    const k = clampInt(n, 0, 1000);
    if (k) jobs.push(store.hincr(`st:prov:${d}`, `saved:${safeLabel(src)}`, k, KEEP),
                     store.hincr("st:prov:all", `saved:${safeLabel(src)}`, k));
  }
  if (/^[a-f0-9-]{16,64}$/i.test(String(ev.sid || ""))) jobs.push(store.pfadd(`st:sess:${d}`, ev.sid, KEEP));
  return swallow(Promise.all(jobs));
}

// What each provider did for one /api/search call (ok, quota, rate, timeout, error...).
export function recordProviderReport(store, report, { cached = false } = {}, now = Date.now()) {
  const d = today(now);
  const jobs = [add(store, cached ? "search_batches_cached" : "search_batches", 1, now)];
  if (!cached) for (const r of report) {
    if (!r.status || r.status === "skipped") continue;
    jobs.push(store.hincr(`st:prov:${d}`, `${r.provider}:${r.status}`, 1, KEEP),
              store.hincr("st:prov:all", `${r.provider}:${r.status}`, 1));
    if (r.status === "ok" && r.count)
      jobs.push(store.hincr(`st:prov:${d}`, `${r.provider}:results`, r.count, KEEP),
                store.hincr("st:prov:all", `${r.provider}:results`, r.count));
  }
  return swallow(Promise.all(jobs));
}

// One PDF passed through /api/pdf (ok with its size) or a failed attempt with a reason.
export function recordPdf(store, { ok, bytes = 0, source, reason }, now = Date.now()) {
  const d = today(now);
  if (ok) return swallow(Promise.all([
    add(store, "pdf_ok", 1, now),
    add(store, "pdf_bytes", clampInt(bytes, 0, 1e9), now),
    store.hincr(`st:prov:${d}`, `pdf:${safeLabel(source)}`, 1, KEEP),
    store.hincr("st:prov:all", `pdf:${safeLabel(source)}`, 1),
  ]));
  return swallow(Promise.all([
    add(store, "pdf_failed", 1, now),
    store.hincr(`st:fail:${d}`, safeLabel(reason), 1, KEEP),
    store.hincr("st:fail:all", safeLabel(reason), 1),
  ]));
}

function clampInt(v, lo, hi) { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; }

// Everything the admin page shows.
export async function readStats(store, days = 14, now = Date.now()) {
  const dates = Array.from({ length: days }, (_, i) => today(now - i * 86400000));
  const daily = await Promise.all(dates.map(async d => ({
    date: d,
    ...(await store.hgetall(`st:day:${d}`)),
    sessions: await store.pfcount(`st:sess:${d}`),
  })));
  const [total, topicsAll, topicsToday, provAll, provToday, failAll, failToday] = await Promise.all([
    store.hgetall("st:total"),
    store.ztop("st:topics:all", 20),
    store.ztop(`st:topics:${dates[0]}`, 10),
    store.hgetall("st:prov:all"),
    store.hgetall(`st:prov:${dates[0]}`),
    store.hgetall("st:fail:all"),
    store.hgetall(`st:fail:${dates[0]}`),
  ]);
  const storeOk = store.ping ? await store.ping() : true;
  return { dates, daily, total, topicsAll, topicsToday, provAll, provToday, failAll, failToday, storeKind: store.kind, storeOk };
}
