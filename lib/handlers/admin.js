// GET /admin/stats (rewritten to /api/admin-stats). Protected by HTTP Basic
// auth: any user name, password = ADMIN_PASSWORD. Without ADMIN_PASSWORD the
// page stays locked.
import { createHash, timingSafeEqual } from "node:crypto";
import { readStats } from "../stats.js";
import { PROVIDERS } from "../chain.js";
import { defaultDeps, rateLimit } from "./common.js";

const digest = s => createHash("sha256").update(String(s)).digest();

function authorised(request, password) {
  const h = request.headers.get("authorization") || "";
  if (!h.startsWith("Basic ")) return false;
  let given = "";
  try { given = Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":"); } catch { return false; }
  return timingSafeEqual(digest(given), digest(password));
}

const page = (body, status = 200, extra = {}) => new Response(body, {
  status,
  headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
             "X-Robots-Tag": "noindex, nofollow", ...extra },
});

export async function handleAdmin(request, deps = defaultDeps()) {
  const password = deps.env.ADMIN_PASSWORD;
  if (!password) return page(shell("Stats locked", `<p class="muted">Set the <code>ADMIN_PASSWORD</code> environment variable in Vercel, then redeploy.</p>`), 503);
  if (!authorised(request, password)) {
    const limit = await rateLimit(request, deps, "admin", 10, 100);
    if (!limit.ok) return page(shell("Too many attempts", `<p class="muted">Try again later.</p>`), 429);
    return page(shell("Sign in", `<p class="muted">Enter the admin password (any user name).</p>`), 401,
      { "WWW-Authenticate": 'Basic realm="PaperHarvest stats", charset="UTF-8"' });
  }
  const s = await readStats(deps.store, 14, deps.now());
  return page(shell("PaperHarvest stats", render(s)));
}

const esc = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const num = v => Number(v || 0).toLocaleString("en-US");
function size(bytes) {
  const b = Number(bytes || 0);
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  return `${(b / 1e6).toFixed(1)} MB`;
}
const sizeBoth = b => `${(Number(b || 0) / 1e6).toFixed(1)} MB <span class="muted">(${(Number(b || 0) / 1e9).toFixed(3)} GB)</span>`;

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  download: '<path d="M12 3v12m0 0-5-5m5 5 5-5M4 21h16"/>',
  data: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  users: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M16 4a4 4 0 0 1 0 8M22 21c0-3-1.5-5-4-5.7"/>',
  alert: '<path d="M12 3 2 21h20L12 3zM12 10v5M12 18h.01"/>',
};
const icon = n => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;

function tile(name, label, value, sub) {
  return `<div class="tile">${icon(name)}<div><div class="label">${esc(label)}</div><div class="value">${value}</div><div class="muted small">${sub}</div></div></div>`;
}

function bars(rows, key, fmt = num) {
  const max = Math.max(1, ...rows.map(r => Number(r[key] || 0)));
  return rows.map(r => {
    const v = Number(r[key] || 0);
    return `<div class="bar-row"><span class="muted small">${esc(r.date.slice(5))}</span><div class="bar"><div style="width:${(100 * v / max).toFixed(1)}%"></div></div><span class="small">${fmt(v)}</span></div>`;
  }).join("");
}

function render(s) {
  const t = s.total, d0 = s.daily[0];
  const labels = Object.fromEntries(PROVIDERS.map(p => [p.name, p.label]));
  const provRows = (h) => {
    const names = [...new Set(Object.keys(h).map(k => k.split(":")[0]).filter(n => labels[n]))];
    const statuses = ["ok", "quota", "rate", "timeout", "error", "forced", "resting", "deferred"];
    if (!names.length) return `<tr><td colspan="10" class="muted">No provider calls yet.</td></tr>`;
    return names.map(n => `<tr><td>${esc(labels[n])}</td><td>${num(h[`${n}:results`])}</td>${statuses.map(st => `<td>${num(h[`${n}:${st}`])}</td>`).join("")}</tr>`).join("");
  };
  const savedRows = (h) => {
    const srcs = [...new Set(Object.keys(h).filter(k => k.startsWith("saved:") || k.startsWith("pdf:")).map(k => k.split(":").slice(1).join(":")))];
    if (!srcs.length) return `<tr><td colspan="3" class="muted">No downloads yet.</td></tr>`;
    return srcs.sort((a, b) => (h[`saved:${b}`] || 0) - (h[`saved:${a}`] || 0))
      .map(src => `<tr><td>${esc(src)}</td><td>${num(h[`saved:${src}`])}</td><td>${num(h[`pdf:${src}`])}</td></tr>`).join("");
  };
  const failRows = (h) => {
    const e = Object.entries(h).sort((a, b) => b[1] - a[1]);
    return e.length ? e.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${num(v)}</td></tr>`).join("") : `<tr><td colspan="2" class="muted">None.</td></tr>`;
  };
  const topics = list => list.length
    ? `<ol class="topics">${list.map(([q, n]) => `<li><span>${esc(q)}</span><span class="muted">${num(n)}</span></li>`).join("")}</ol>`
    : `<p class="muted">No searches yet.</p>`;
  const daily = s.daily.map(r => `<tr><td>${esc(r.date)}</td><td>${num(r.searches)}</td><td>${num(r.sessions)}</td><td>${num(r.visits)}</td><td>${num(r.papers_saved)}</td><td>${num(r.pdf_ok)}</td><td>${size(r.pdf_bytes)}</td><td>${num(r.pdf_failed)}</td><td>${num(r.papers_skipped)}</td><td>${num(r.runs_folder)} / ${num(r.runs_zip)}</td><td>${num(r.browser_fallback_runs)}</td></tr>`).join("");

  return `
  ${s.storeKind !== "redis" ? `<div class="note">${icon("alert")}<span>Upstash Redis is not configured, so these numbers only cover this server instance since its last start. Add <code>UPSTASH_REDIS_REST_URL</code> and <code>UPSTASH_REDIS_REST_TOKEN</code> in Vercel to keep them.</span></div>` : ""}
  <div class="tiles">
    ${tile("download", "Papers downloaded", `${num(t.papers_saved)}`, `today ${num(d0.papers_saved)} · PDFs relayed ${num(t.pdf_ok)}`)}
    ${tile("data", "Data downloaded", size(t.pdf_bytes), `today ${size(d0.pdf_bytes)}`)}
    ${tile("search", "Searches", num(t.searches), `today ${num(d0.searches)}`)}
    ${tile("users", "Sessions today", num(d0.sessions), `visits today ${num(d0.visits)}`)}
    ${tile("alert", "Failed downloads", num(t.pdf_failed), `today ${num(d0.pdf_failed)} · no PDF found ${num(t.papers_skipped)}`)}
  </div>
  <p class="muted small">Total data downloaded: ${sizeBoth(t.pdf_bytes)}. Today: ${sizeBoth(d0.pdf_bytes)}.</p>

  <section><h2>Last 14 days</h2>
    <div class="cols">
      <div><h3>Searches</h3>${bars(s.daily, "searches")}</div>
      <div><h3>Papers downloaded</h3>${bars(s.daily, "papers_saved")}</div>
      <div><h3>Data downloaded</h3>${bars(s.daily, "pdf_bytes", size)}</div>
      <div><h3>Unique sessions</h3>${bars(s.daily, "sessions")}</div>
    </div>
    <div class="scroll"><table><thead><tr><th>Date (UTC)</th><th>Searches</th><th>Sessions</th><th>Visits</th><th>Papers saved</th><th>PDFs relayed</th><th>Data</th><th>Failed downloads</th><th>No PDF found</th><th>Folder / ZIP</th><th>Browser fallback</th></tr></thead><tbody>${daily}</tbody></table></div>
  </section>

  <section class="cols">
    <div><h2>Top topics, all time</h2>${topics(s.topicsAll)}</div>
    <div><h2>Top topics, today</h2>${topics(s.topicsToday)}</div>
  </section>

  <section><h2>Provider usage, all time</h2>
    <p class="muted small">Results: papers each source returned. The other columns count calls by outcome: ok, quota (daily allowance used up), rate (too many requests), timeout, error, forced (debug switch), resting (skipped because of an earlier limit), deferred (time ran out).</p>
    <div class="scroll"><table><thead><tr><th>Source</th><th>Results</th><th>ok</th><th>quota</th><th>rate</th><th>timeout</th><th>error</th><th>forced</th><th>resting</th><th>deferred</th></tr></thead><tbody>${provRows(s.provAll)}</tbody></table></div>
    <h2>Provider usage, today</h2>
    <div class="scroll"><table><thead><tr><th>Source</th><th>Results</th><th>ok</th><th>quota</th><th>rate</th><th>timeout</th><th>error</th><th>forced</th><th>resting</th><th>deferred</th></tr></thead><tbody>${provRows(s.provToday)}</tbody></table></div>
  </section>

  <section class="cols">
    <div><h2>Papers saved by source</h2><table><thead><tr><th>Source</th><th>Saved</th><th>PDFs relayed</th></tr></thead><tbody>${savedRows(s.provAll)}</tbody></table></div>
    <div><h2>Failed downloads by reason</h2><table><thead><tr><th>Reason</th><th>All time</th></tr></thead><tbody>${failRows(s.failAll)}</tbody></table>
      <h3>Today</h3><table><tbody>${failRows(s.failToday)}</tbody></table></div>
  </section>`;
}

function shell(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title><style>
:root{--bg:#000;--card:#0a0c0a;--ink:#fff;--muted:#9ba39b;--line:#1e241e;--accent:#39ff14;--warn:#ffb547;color-scheme:dark}
@media (prefers-color-scheme: light){:root{--bg:#fff;--card:#f6f8f6;--ink:#0a0a0a;--muted:#5a625a;--line:#e2e6e2;--accent:#0d8a00;--warn:#b45309;color-scheme:light}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 Inter,system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:28px 16px 60px}h1{font-size:26px;margin:0 0 20px}h2{font-size:17px;margin:28px 0 10px}h3{font-size:13px;margin:12px 0 8px;color:var(--muted);font-weight:600}
.muted{color:var(--muted)}.small{font-size:12px}code{font:12px ui-monospace,monospace}
.icon{width:22px;height:22px;flex:none;fill:none;stroke:var(--accent);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.tile{display:flex;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px}
.label{color:var(--muted);font-size:12px}.value{font-size:24px;font-weight:700}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:20px}
.bar-row{display:grid;grid-template-columns:42px 1fr 70px;gap:8px;align-items:center;margin:3px 0}
.bar{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.bar div{height:100%;background:var(--accent)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);white-space:nowrap}th{color:var(--muted);font-weight:600}
.topics{margin:0;padding-left:22px}.topics li{padding:3px 0}.topics li span:first-child{margin-right:10px}
.note{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--warn);border-radius:12px;padding:12px;margin-bottom:16px}.note .icon{stroke:var(--warn)}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}
