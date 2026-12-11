// The admin area:
//   GET  /admin          sign-in form (goes straight to the stats when signed in)
//   POST /admin          checks the password, sets a signed session cookie
//   POST /admin/logout   clears the cookie
//   GET  /admin/stats    the stats page (needs a valid session)
import { readStats } from "../stats.js";
import { PROVIDERS } from "../chain.js";
import { defaultDeps } from "./common.js";
import { passwordMatches, configProblem, createSession, validSession, sessionCookie, clearCookie,
         sameOrigin, failedAttempts, recordFailure, MAX_FAILS } from "./admin-auth.js";

const page = (body, status = 200, extra = {}) => new Response(body, {
  status,
  headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
             "X-Robots-Tag": "noindex, nofollow", "X-Frame-Options": "DENY",
             "Referrer-Policy": "same-origin", ...extra },
});
const redirect = (to, extra = {}) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", ...extra } });

export async function handleLoginPage(request, deps = defaultDeps()) {
  if (validSession(request, deps.env, deps.now())) return redirect("/admin/stats");
  const problem = configProblem(deps.env);
  if (problem) return page(loginPage({ notice: `Sign-in is not set up yet: ${problem} Add it in Vercel and redeploy.` }), 503);
  return page(loginPage({}));
}

export async function handleLogin(request, deps = defaultDeps()) {
  if (!sameOrigin(request)) return page(loginPage({ error: "This form can only be sent from PaperHarvest itself." }), 403);
  const problem = configProblem(deps.env);
  if (problem) return page(loginPage({ notice: `Sign-in is not set up yet: ${problem} Add it in Vercel and redeploy.` }), 503);

  const fails = await failedAttempts(request, deps);
  if (fails.count >= MAX_FAILS) {
    const mins = Math.max(1, Math.ceil(fails.retryAfter / 60));
    return page(loginPage({ error: `Too many wrong attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.` }), 429,
                { "Retry-After": String(fails.retryAfter) });
  }
  let password = "";
  try {
    const text = await request.text();
    if (text.length <= 4096) password = new URLSearchParams(text).get("password") || "";
  } catch {}
  if (!password || !passwordMatches(password, deps.env.ADMIN_PASSWORD)) {
    const count = await recordFailure(request, deps);
    const left = MAX_FAILS - count;
    return page(loginPage({ error: left > 0 ? `Wrong password. ${left} attempt${left === 1 ? "" : "s"} left.`
                                            : "Wrong password. Too many wrong attempts; try again in 15 minutes." }), 401);
  }
  return redirect("/admin/stats", { "Set-Cookie": sessionCookie(createSession(deps.env, deps.now())) });
}

export async function handleLogout(request, deps = defaultDeps()) {
  if (request.method === "POST" && !sameOrigin(request)) return page(loginPage({ error: "Not allowed." }), 403);
  return redirect("/admin", { "Set-Cookie": clearCookie() });
}

export async function handleAdmin(request, deps = defaultDeps()) {
  if (!validSession(request, deps.env, deps.now())) return redirect("/admin");
  const s = await readStats(deps.store, 14, deps.now());
  return page(shell("PaperHarvest stats", render(s), { logout: true }));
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
  ${s.storeKind === "redis" && !s.storeOk ? `<div class="note">${icon("alert")}<span>Upstash Redis is configured but is not answering right now, so new numbers are kept in this server instance's memory only. Check the database in the Vercel Storage tab.</span></div>` : ""}
  ${s.storeKind !== "redis" ? `<div class="note">${icon("alert")}<span>Upstash Redis is not configured, so these numbers only cover this server instance since its last start. Connect Upstash for Redis in the Vercel Storage tab (it adds <code>KV_REST_API_URL</code> and <code>KV_REST_API_TOKEN</code>), or set <code>UPSTASH_REDIS_REST_URL</code> and <code>UPSTASH_REDIS_REST_TOKEN</code>, then redeploy.</span></div>` : ""}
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

const EYE = '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>';
const EYE_OFF = '<path d="M10.6 5.1A10.5 10.5 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.6 6.6C3.8 8.3 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5M3 3l18 18M9.9 9.9a3 3 0 0 0 4.2 4.2"/>';
const LOCK = '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>';
const svg = (paths, cls = "icon") => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;

function loginPage({ error = "", notice = "" }) {
  const body = `<div class="login">
    <a class="brand" href="/">${svg('<path d="M12 3v12m0 0-5-5m5 5 5-5M4 21h16"/>')}PaperHarvest</a>
    <form method="post" action="/admin" class="card" autocomplete="off">
      <h1>${svg(LOCK)}Admin sign in</h1>
      <p class="muted">Enter the admin password to see the usage stats.</p>
      ${notice ? `<p class="msg warn" role="alert">${svg(ICONS.alert)}<span>${esc(notice)}</span></p>` : ""}
      ${error ? `<p class="msg" role="alert">${svg(ICONS.alert)}<span>${esc(error)}</span></p>` : ""}
      <label for="password">Password</label>
      <div class="pw">
        <input id="password" name="password" type="password" required autofocus autocomplete="current-password"
               autocapitalize="off" autocorrect="off" spellcheck="false" ${notice ? "disabled" : ""}>
        <button type="button" id="toggle" aria-label="Show password" aria-pressed="false">${svg(EYE, "icon i-show")}${svg(EYE_OFF, "icon i-hide")}</button>
      </div>
      <button class="primary" type="submit" ${notice ? "disabled" : ""}>Sign in</button>
    </form>
  </div>
  <script>
    (function () {
      var b = document.getElementById("toggle"), i = document.getElementById("password");
      b.addEventListener("click", function () {
        var show = i.type === "password";
        i.type = show ? "text" : "password";
        b.setAttribute("aria-pressed", String(show));
        b.setAttribute("aria-label", show ? "Hide password" : "Show password");
        b.classList.toggle("on", show);
        i.focus();
      });
    })();
  </script>`;
  return shell("Admin sign in", body, { bare: true });
}

function shell(title, body, { logout = false, bare = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)} · PaperHarvest</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#000;--card:#0a0c0a;--field:#000;--ink:#fff;--muted:#9ba39b;--line:#1e241e;--accent:#39ff14;--accent-text:#39ff14;--accent-ink:#000;--warn:#ffb547;--bad:#ff6b6b;--bad-soft:rgba(255,107,107,.1);color-scheme:dark}
@media (prefers-color-scheme: light){:root{--bg:#fff;--card:#fff;--field:#f6f8f6;--ink:#0a0a0a;--muted:#5a625a;--line:#e2e6e2;--accent:#39ff14;--accent-text:#0d8a00;--accent-ink:#000;--warn:#b45309;--bad:#b42318;--bad-soft:#fef3f2;color-scheme:light}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:1100px;margin:0 auto;padding:28px 16px 60px}h1{font:700 26px "Space Grotesk",Inter,sans-serif;margin:0 0 20px;display:flex;align-items:center;gap:10px}
h2{font:700 17px "Space Grotesk",Inter,sans-serif;margin:28px 0 10px}h3{font-size:13px;margin:12px 0 8px;color:var(--muted);font-weight:600}
.muted{color:var(--muted)}.small{font-size:12px}code{font:12px ui-monospace,monospace}
.icon{width:22px;height:22px;flex:none;fill:none;stroke:var(--accent-text);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.ghost{display:inline-flex;align-items:center;gap:8px;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--ink);font:500 14px Inter,sans-serif;cursor:pointer}
.ghost:hover{border-color:var(--accent-text);color:var(--accent-text)}.ghost .icon{width:18px;height:18px;stroke:currentColor}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.tile{display:flex;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px}
.label{color:var(--muted);font-size:12px}.value{font-size:24px;font-weight:700}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:20px}
.bar-row{display:grid;grid-template-columns:42px 1fr 70px;gap:8px;align-items:center;margin:3px 0}
.bar{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.bar div{height:100%;background:var(--accent)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);white-space:nowrap}th{color:var(--muted);font-weight:600}
.topics{margin:0;padding-left:22px}.topics li{padding:3px 0}.topics li span:first-child{margin-right:10px}
.note{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--warn);border-radius:12px;padding:12px;margin-bottom:16px}.note .icon{stroke:var(--warn)}
.login{max-width:400px;margin:8vh auto 0}.brand{display:flex;align-items:center;gap:10px;color:var(--accent-text);font:700 16px "Space Grotesk",Inter,sans-serif;text-decoration:none;margin-bottom:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:24px}.card h1{font-size:22px;margin-bottom:6px}.card p{margin:0 0 16px}
label{display:block;font-size:13px;font-weight:500;margin:4px 0 6px}
.pw{position:relative}.pw input{width:100%;padding:12px 46px 12px 12px;border:1px solid var(--line);border-radius:11px;background:var(--field);color:var(--ink);font:inherit;font-size:15px}
.pw button{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;padding:6px;cursor:pointer;color:var(--muted);border-radius:8px;display:flex}
.pw button .icon{stroke:currentColor;width:20px;height:20px}.pw .i-hide{display:none}.pw button.on .i-hide{display:block}.pw button.on .i-show{display:none}
.primary{width:100%;margin-top:16px;padding:12px;border:0;border-radius:11px;background:var(--accent);color:var(--accent-ink);font:600 15px Inter,sans-serif;cursor:pointer}
.primary:disabled,input:disabled{opacity:.5;cursor:not-allowed}
input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.msg{display:flex;gap:8px;align-items:flex-start;border:1px solid var(--bad);background:var(--bad-soft);color:var(--bad);border-radius:11px;padding:10px 12px;font-weight:500}
.msg .icon{stroke:var(--bad);width:18px;height:18px;margin-top:1px}.msg.warn{border-color:var(--warn);color:var(--warn);background:transparent}.msg.warn .icon{stroke:var(--warn)}
</style></head><body><main>${bare ? "" : `<div class="top"><h1>${esc(title)}</h1>${logout ? `<form method="post" action="/admin/logout"><button class="ghost" type="submit">${svg('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>')}Log out</button></form>` : ""}</div>`}${body}</main></body></html>`;
}
