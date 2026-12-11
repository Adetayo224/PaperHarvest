// PaperHarvest front end. Searches through /api/search (which tries OpenAlex,
// Semantic Scholar, CORE, Crossref, Europe PMC and arXiv in turn), downloads
// PDFs through /api/pdf and saves them into a chosen folder or a ZIP.
// Last resort: if the server cannot search (every source failed, or the local
// Python version has no /api/search), the browser asks OpenAlex directly,
// which uses the visitor's own free allowance.
const $ = id => document.getElementById(id);
const OPENALEX = "https://api.openalex.org/works";
const CONCURRENCY = 3;
const MIN_PDF_BYTES = 50_000;
const canPickFolder = "showDirectoryPicker" in window;
const KEY_PAGE = "https://openalex.org/settings/api";

// ---------- setup
$("year").value = new Date().getFullYear() - 5;
try { $("key").value = localStorage.getItem("ph_key") || ""; } catch (e) {}
if (!canPickFolder) {
  $("mode-folder").classList.add("off");
  $("mode-folder").querySelector("input").disabled = true;
  $("folder-note").textContent = "Needs Chrome or Edge on a computer.";
}
document.querySelector(`input[name=mode][value=${canPickFolder ? "folder" : "zip"}]`).checked = true;

// Anonymous random id for counting unique sessions on /admin/stats. Not linked to any person.
function sessionId() {
  try {
    let id = localStorage.getItem("ph_sid");
    if (!id) { id = (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("")); localStorage.setItem("ph_sid", id); }
    return id;
  } catch (e) { return null; }
}
const SID = sessionId();
function sendEvent(ev) {
  try {
    fetch("/api/event", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...ev, sid: SID }) }).catch(() => {});
  } catch (e) {}
}
sendEvent({ type: "visit" });

// Testing switch, passed through to the server: ?ph_fail=openalex&ph_debug=<PH_DEBUG_KEY>
const pageParams = new URLSearchParams(location.search);
const DEBUG = ["ph_fail", "ph_debug"].filter(k => pageParams.get(k)).map(k => [k, pageParams.get(k)]);

// ---------- helpers
const cleanName = (t, limit = 110) =>
  (t || "Untitled").replace(/<[^>]+>/g, "").replace(/[^A-Za-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, limit).trim() || "Untitled";
const norm = t => (t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const stripTags = s => String(s || "").replace(/<[^>]+>/g, "");
const normDoi = d => (d || "").toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "") || null;

class LimitError extends Error {}
class NoServer extends Error {}

// Same shape as the server's results (see lib/util.js makeResult).
function fromOpenAlex(w) {
  const pdfUrls = [];
  for (const loc of [w.best_oa_location, ...(w.locations || [])])
    if (loc && loc.pdf_url && !pdfUrls.includes(loc.pdf_url)) pdfUrls.push(loc.pdf_url);
  for (const loc of w.locations || []) {
    const m = ((loc || {}).landing_page_url || "").match(/arxiv\.org\/abs\/([\w./]+)/);
    if (m && !pdfUrls.includes(`https://arxiv.org/pdf/${m[1]}`)) pdfUrls.push(`https://arxiv.org/pdf/${m[1]}`);
  }
  return {
    title: stripTags(w.display_name), year: w.publication_year,
    authors: (w.authorships || []).map(a => a.author?.display_name).filter(Boolean),
    venue: w.primary_location?.source?.display_name || "", doi: normDoi(w.doi),
    citations: w.cited_by_count, isPeerReviewed: w.type !== "preprint",
    pdfUrls, landingUrl: w.doi || null, source: "OpenAlex",
  };
}

// The server route. Returns { results, cursor, providers, allFailed } or throws NoServer.
async function serverBatch(opts, cursor, signal) {
  const p = new URLSearchParams({ q: opts.topic, from: opts.year, peer: opts.peer ? "1" : "0",
                                  order: opts.order, limit: 50 });
  if (cursor) p.set("cursor", cursor);
  for (const [k, v] of DEBUG) p.set(k, v);
  let res;
  try {
    res = await fetch(`/api/search?${p}`, { signal, headers: opts.key ? { "X-OpenAlex-Key": opts.key } : {} });
  } catch (e) {
    if (signal.aborted) throw e;
    throw new NoServer("network");
  }
  if (res.status === 404 || res.status === 405) throw new NoServer("missing");
  let body = null;
  try { body = await res.json(); } catch (e) {}
  if (res.status === 429 && body) throw new NoServer(body.message || "busy");
  if (!body || !Array.isArray(body.results)) throw new NoServer(`status ${res.status}`);
  return body;
}

// Last resort: OpenAlex straight from the browser, using the visitor's own allowance.
async function browserOpenAlex(opts, page, signal) {
  const types = opts.peer ? "article|review" : "article|review|preprint";
  const sort = { cited: "cited_by_count:desc", newest: "publication_date:desc" }[opts.order];
  const p = new URLSearchParams({
    search: opts.topic,
    filter: `from_publication_date:${opts.year}-01-01,is_oa:true,type:${types}`,
    per_page: 50, page,
    select: "id,doi,display_name,publication_year,cited_by_count,authorships," +
            "primary_location,best_oa_location,locations,type",
  });
  if (sort) p.set("sort", sort);
  if (opts.key) p.set("api_key", opts.key);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${OPENALEX}?${p}`, { signal });
    if (res.status === 429 || res.status === 402) throw new LimitError();
    if (res.ok) return ((await res.json()).results || []).map(fromOpenAlex);
    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
  }
  throw new Error("OpenAlex did not answer. Check your connection and try again.");
}

async function resolveDoi(doi, signal) {
  try {
    const res = await fetch(`/api/resolve?doi=${encodeURIComponent(doi)}`, { signal });
    if (!res.ok) return [];
    return (await res.json()).pdfUrls || [];
  } catch (e) {
    if (signal.aborted) throw e;
    return [];
  }
}

async function fetchPdf(url, source, signal) {
  try {
    const res = await fetch(`/api/pdf?url=${encodeURIComponent(url)}&src=${encodeURIComponent(source || "")}`, {
      signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : signal });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const head = String.fromCharCode(...bytes.slice(0, 5));
    return head === "%PDF-" && bytes.length > MIN_PDF_BYTES ? bytes : null;
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

function toCsv(rows) {
  const cols = Object.keys(rows[0]);
  const cell = v => /[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? "");
  return "﻿" + [cols.join(","), ...rows.map(r => cols.map(c => cell(r[c])).join(","))].join("\r\n");
}

function toBib(works) {
  const used = new Set();
  return works.map(({ w }) => {
    const authors = w.authors || [];
    const last = norm((authors[0] || "anon").split(" ").pop()) || "anon";
    const word = norm(cleanName(w.title).split(" ").find(x => x.length > 3) || "paper");
    let key = `${last}${w.year || ""}${word}`, i = 1;
    while (used.has(key)) key = `${last}${w.year || ""}${word}${++i}`;
    used.add(key);
    const b = s => String(s).replace(/[{}\\]/g, "");
    const f = [`  title = {${b(stripTags(w.title))}}`,
               `  author = {${b(authors.join(" and "))}}`,
               `  year = {${w.year || ""}}`];
    if (w.venue) f.push(`  journal = {${b(w.venue)}}`);
    if (w.doi) f.push(`  doi = {${w.doi}}`);
    return `@${w.isPeerReviewed ? "article" : "misc"}{${key},\n${f.join(",\n")}\n}`;
  }).join("\n\n") + "\n";
}

// ---------- where files go
async function folderSink(topicName) {
  const root = await window.showDirectoryPicker({ id: "paperharvest", mode: "readwrite" });
  const papers = await root.getDirectoryHandle("Papers", { create: true });
  const dir = await papers.getDirectoryHandle(topicName, { create: true });
  const write = async (name, data) => {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data); await w.close();
  };
  return { write, label: `${root.name}/Papers/${topicName}`, finish: async () => null };
}

let jszipLoading = null;
function loadJSZip() {
  if (window.JSZip) return Promise.resolve();
  return jszipLoading ||= new Promise((ok, bad) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js";
    s.onload = ok; s.onerror = () => bad(new Error("Could not load the ZIP helper. Check your connection."));
    document.head.appendChild(s);
  });
}

async function zipSink(topicName) {
  await loadJSZip();
  const zip = new JSZip(), dir = zip.folder(topicName);
  return {
    write: async (name, data) => { dir.file(name, data); },
    label: "your Downloads folder (as a ZIP)",
    finish: async () => {
      const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
      const url = URL.createObjectURL(blob);
      const save = () => { const a = document.createElement("a");
        a.href = url; a.download = `${topicName}.zip`; document.body.appendChild(a); a.click(); a.remove(); };
      save();
      return save;
    },
  };
}

// ---------- the run
let current = null;

$("f").addEventListener("submit", async e => {
  e.preventDefault();
  if (current) return;
  $("err").textContent = "";
  const opts = {
    topic: $("topic").value.trim(),
    count: Math.round(+$("count").value),
    year: Math.round(+$("year").value),
    order: $("sort").value || "relevance", peer: $("peer").checked,
    key: $("key").value.trim(),
    mode: document.querySelector("input[name=mode]:checked").value,
  };
  const thisYear = new Date().getFullYear();
  if (!opts.topic) return fail("Please type a research topic.");
  const maxCount = opts.mode === "zip" ? 200 : 500;
  if (!(opts.count >= 1 && opts.count <= maxCount))
    return fail(`Choose between 1 and ${maxCount} papers${opts.mode === "zip" ? " for a ZIP (use a folder for more)" : ""}.`);
  if (!(opts.year >= 1900 && opts.year <= thisYear)) return fail(`Choose a year between 1900 and ${thisYear}.`);
  try { localStorage.setItem("ph_key", opts.key); } catch (e) {}

  const topicName = cleanName(opts.topic, 60);
  let sink;
  try {
    // The folder picker must open straight from the click, before any other waiting.
    sink = opts.mode === "folder" ? await folderSink(topicName) : await zipSink(topicName);
  } catch (err) {
    if (err.name === "AbortError") return;     // user closed the folder picker
    return fail(err.message || "Could not prepare the download.");
  }
  run(opts, topicName, sink);
});

$("stop").addEventListener("click", () => { if (current) { current.stopped = true; current.ctrl.abort(); } });
function fail(msg) { $("err").textContent = msg; }

async function run(opts, topicName, sink) {
  const job = current = { ctrl: new AbortController(), stopped: false };
  const signal = job.ctrl.signal;
  const saved = [];
  let done = 0, checked = 0, skipped = 0, exhausted = false, filling = null, limitHit = false;
  const seenDoi = new Set(), seenTitle = new Set(), queue = [];
  // Where results come from: the server chain first, then OpenAlex in the browser.
  const src = { cursor: "", serverDone: false, serverAnswered: false, serverOpenAlex: false,
                serverAvailable: true, browserPage: 1, browserDone: false, usedBrowser: false };

  $("progress").style.display = "block";
  $("papers").innerHTML = ""; $("banner").style.display = "none"; $("again").hidden = true;
  $("go").disabled = true; $("stop").hidden = false; $("go-text").textContent = "Working…";
  $("target").textContent = opts.count;
  const render = (status) => {
    $("done").textContent = done;
    $("checked").textContent = checked ? `${checked} checked · ${skipped} without a downloadable PDF` : "";
    $("fill").style.width = (100 * done / opts.count) + "%";
    if (status) $("status").textContent = status;
  };
  render(`Searching for “${opts.topic}”. Saving to ${sink.label}.`);

  function add(results) {
    for (const w of results) {
      const t = norm(w.title), d = normDoi(w.doi);
      if (!w.title || seenTitle.has(t) || (d && seenDoi.has(d))) continue;
      seenTitle.add(t); if (d) seenDoi.add(d);
      queue.push(w);
    }
  }

  async function fill() {
    if (!src.serverDone) {
      try {
        const r = await serverBatch(opts, src.cursor, signal);
        if (r.providers.some(p => p.provider === "openalex" && p.status === "ok")) src.serverOpenAlex = true;
        if (!r.allFailed) src.serverAnswered = true;
        add(r.results);
        src.cursor = r.cursor;
        if (!r.cursor || r.allFailed) src.serverDone = true;
        if (r.results.length || !src.serverDone) return;
      } catch (e) {
        if (signal.aborted) throw e;
        src.serverDone = true;
        if (e.message === "missing") src.serverAvailable = false;
      }
    }
    // Last resort, unless the server already searched OpenAlex with a key.
    if (src.serverOpenAlex || src.browserDone) { exhausted = true; return; }
    src.usedBrowser = true;
    try {
      const results = await browserOpenAlex(opts, src.browserPage++, signal);
      if (!results.length || src.browserPage > 40) src.browserDone = true;
      add(results);
    } catch (e) {
      if (signal.aborted) throw e;
      src.browserDone = true; exhausted = true;
      if (e instanceof LimitError) limitHit = true;
      else throw e;
    }
  }
  async function next() {
    while (!queue.length && !exhausted && !signal.aborted) {
      filling ||= fill().finally(() => { filling = null; });
      await filling;
    }
    return queue.shift();
  }
  async function worker() {
    while (!signal.aborted && done < opts.count) {
      const w = await next();
      if (!w) return;
      checked++; render();
      // Direct links first; if none works and the paper has a DOI, ask Unpaywall.
      const tried = new Set();
      let ok = false, resolved = false, links = w.pdfUrls || [];
      while (!ok) {
        for (const url of links) {
          if (signal.aborted || done >= opts.count) return;
          if (tried.has(url)) continue;
          tried.add(url);
          const bytes = await fetchPdf(url, w.source, signal);
          if (!bytes || done >= opts.count) continue;
          const n = ++done;
          const file = `${String(n).padStart(3, "0")} ${w.year || "n.d."} ${cleanName(w.title)}.pdf`;
          await sink.write(file, bytes);
          saved.push({ n, w, file }); ok = true;
          addPaper(n, w);
          render(`Saving to ${sink.label}.`);
          break;
        }
        if (ok || resolved || !w.doi || !src.serverAvailable) break;
        resolved = true;
        links = await resolveDoi(w.doi, signal);
      }
      if (!ok) { skipped++; render(); }
    }
  }

  let error = null;
  // Every worker finishes (or is aborted) before the lists and ZIP are written.
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker().catch(err => {
    if (!signal.aborted && !error) error = err;
    job.ctrl.abort();
  })));
  job.ctrl.abort();

  saved.sort((a, b) => a.n - b.n);
  let again = null;
  if (saved.length) {
    render("Writing the paper list and BibTeX file…");
    const rows = saved.map(({ n, w, file }) => ({
      No: n, Title: stripTags(w.title),
      Authors: (w.authors || []).slice(0, 6).join(", "),
      Year: w.year || "", Venue: w.venue || "",
      "Peer reviewed": w.isPeerReviewed ? "Yes" : "No",
      Citations: w.citations ?? "", DOI: w.doi ? `https://doi.org/${w.doi}` : "",
      Source: w.source || "", File: file,
    }));
    try {
      await sink.write("Paper List.csv", toCsv(rows));
      await sink.write("references.bib", toBib(saved));
      again = await sink.finish();
    } catch (err) { error = err; }
  }

  const sources = {};
  for (const { w } of saved) sources[w.source] = (sources[w.source] || 0) + 1;
  sendEvent({ type: "run", query: opts.topic, mode: opts.mode, saved: done, skipped,
              sources, browserFallback: src.usedBrowser, limitHit });

  let msg = `${job.stopped ? "Stopped" : "Finished"}. ${done} of ${opts.count} papers saved to ${sink.label}.`;
  let warn = false, keyLink = false;
  const everythingFailed = limitHit && !src.serverAnswered;
  if (everythingFailed && !job.stopped && done < opts.count) {
    warn = true; keyLink = true;
    msg += " Every free search source is busy or has reached its daily limit right now. Add your own free OpenAlex key under Advanced, or try again later.";
  } else if (error) { warn = true; msg += " " + (error.message || "Something went wrong."); }
  else if (!job.stopped && done < opts.count) { warn = !done; msg += " No more open access PDFs matched; try broader keywords or an earlier year."; }
  render(""); $("status").textContent = "";
  $("banner-text").textContent = msg;
  if (keyLink) {
    const a = document.createElement("a");
    a.href = KEY_PAGE; a.target = "_blank"; a.rel = "noopener"; a.textContent = "Get a free key at openalex.org/settings/api";
    $("banner-text").append(" ", a, ".");
  }
  $("banner").className = "banner" + (warn ? " warn" : "");
  $("banner").style.display = "flex";
  if (again) { $("again").hidden = false; $("again").onclick = again; }
  $("go").disabled = false; $("stop").hidden = true; $("go-text").textContent = "Search & download";
  current = null;
}

function addPaper(n, w) {
  const authors = (w.authors || []).slice(0, 3);
  const more = (w.authors || []).length > 3 ? " et al." : "";
  const link = w.doi ? `https://doi.org/${w.doi}` : w.landingUrl;
  const li = document.createElement("li");
  li.innerHTML = `<span class="n">${String(n).padStart(3, "0")}</span><div>
    <div class="t">${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(stripTags(w.title))}</a>` : esc(stripTags(w.title))}</div>
    <div class="m">${esc(authors.join(", ") + more)} · ${esc(w.year || "n.d.")}${w.venue ? " · " + esc(w.venue) : ""}${w.citations != null ? ` · ${w.citations} citations` : ""}</div>
    <div class="via">via ${esc(w.source || "OpenAlex")}</div></div>`;
  $("papers").prepend(li);
}

// ---------- theme, install, offline
$("theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  document.querySelector('meta[name="theme-color"]').content = next === "light" ? "#ffffff" : "#000000";
  try { localStorage.setItem("ph_theme", next); } catch (e) {}
});
if (document.documentElement.dataset.theme === "light")
  document.querySelector('meta[name="theme-color"]').content = "#ffffff";

let installPrompt = null;
window.addEventListener("beforeinstallprompt", e => {
  e.preventDefault(); installPrompt = e; $("install").hidden = false;
});
$("install").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null; $("install").hidden = true;
});
window.addEventListener("appinstalled", () => { $("install").hidden = true; });

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
