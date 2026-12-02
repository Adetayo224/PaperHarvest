// PaperHarvest front end: searches OpenAlex from the browser, downloads PDFs
// through /api/pdf and saves them into a chosen folder or a ZIP.
const $ = id => document.getElementById(id);
const API = "https://api.openalex.org/works";
const CONCURRENCY = 3;
const MIN_PDF_BYTES = 50_000;
const canPickFolder = "showDirectoryPicker" in window;

// ---------- setup
$("year").value = new Date().getFullYear() - 5;
try { $("key").value = localStorage.getItem("ph_key") || ""; } catch (e) {}
if (!canPickFolder) {
  $("mode-folder").classList.add("off");
  $("mode-folder").querySelector("input").disabled = true;
  $("folder-note").textContent = "Needs Chrome or Edge on a computer.";
}
document.querySelector(`input[name=mode][value=${canPickFolder ? "folder" : "zip"}]`).checked = true;

// ---------- helpers
const cleanName = (t, limit = 110) =>
  (t || "Untitled").replace(/<[^>]+>/g, "").replace(/[^A-Za-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, limit).trim() || "Untitled";
const norm = t => (t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const stripTags = s => String(s || "").replace(/<[^>]+>/g, "");

function pdfLinks(w) {
  const links = [];
  for (const loc of [w.best_oa_location, ...(w.locations || [])])
    if (loc && loc.pdf_url && !links.includes(loc.pdf_url)) links.push(loc.pdf_url);
  for (const loc of w.locations || []) {
    const m = ((loc || {}).landing_page_url || "").match(/arxiv\.org\/abs\/([\w./]+)/);
    if (m && !links.includes(`https://arxiv.org/pdf/${m[1]}`)) links.push(`https://arxiv.org/pdf/${m[1]}`);
  }
  return links;
}

class LimitError extends Error {}

async function searchPage(opts, page, signal) {
  const types = opts.peer ? "article|review" : "article|review|preprint";
  const p = new URLSearchParams({
    search: opts.topic,
    filter: `from_publication_date:${opts.year}-01-01,is_oa:true,type:${types}`,
    per_page: 50, page,
    select: "id,doi,display_name,publication_year,cited_by_count,authorships," +
            "primary_location,best_oa_location,locations,type",
  });
  if (opts.sort) p.set("sort", opts.sort);
  if (opts.key) p.set("api_key", opts.key);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${API}?${p}`, { signal });
    if (res.status === 429 || res.status === 402) throw new LimitError();
    if (res.ok) return (await res.json()).results || [];
    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
  }
  throw new Error("OpenAlex did not answer. Check your connection and try again.");
}

async function fetchPdf(url, signal) {
  try {
    const res = await fetch(`/api/pdf?url=${encodeURIComponent(url)}`, {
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
    const authors = (w.authorships || []).map(a => a.author?.display_name).filter(Boolean);
    const last = norm((authors[0] || "anon").split(" ").pop()) || "anon";
    const word = norm(cleanName(w.display_name).split(" ").find(x => x.length > 3) || "paper");
    let key = `${last}${w.publication_year || ""}${word}`, i = 1;
    while (used.has(key)) key = `${last}${w.publication_year || ""}${word}${++i}`;
    used.add(key);
    const venue = w.primary_location?.source?.display_name || "";
    const b = s => String(s).replace(/[{}\\]/g, "");
    const f = [`  title = {${b(stripTags(w.display_name))}}`,
               `  author = {${b(authors.join(" and "))}}`,
               `  year = {${w.publication_year || ""}}`];
    if (venue) f.push(`  journal = {${b(venue)}}`);
    if (w.doi) f.push(`  doi = {${w.doi.replace("https://doi.org/", "")}}`);
    return `@${w.type === "preprint" ? "misc" : "article"}{${key},\n${f.join(",\n")}\n}`;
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
    sort: $("sort").value, peer: $("peer").checked,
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
  let done = 0, checked = 0, skipped = 0, page = 1, exhausted = false, filling = null, limitHit = false;
  const seen = new Set(), queue = [];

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
  render(`Searching OpenAlex for “${opts.topic}”. Saving to ${sink.label}.`);

  async function fill() {
    if (page > 40) { exhausted = true; return; }
    const results = await searchPage(opts, page++, signal);
    if (!results.length) exhausted = true;
    for (const w of results) {
      const k = norm(w.display_name);
      if (w.display_name && !seen.has(k)) { seen.add(k); queue.push(w); }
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
      let ok = false;
      for (const url of pdfLinks(w)) {
        if (signal.aborted || done >= opts.count) return;
        const bytes = await fetchPdf(url, signal);
        if (!bytes || done >= opts.count) continue;
        const n = ++done;
        const file = `${String(n).padStart(3, "0")} ${w.publication_year} ${cleanName(w.display_name)}.pdf`;
        await sink.write(file, bytes);
        saved.push({ n, w, file }); ok = true;
        addPaper(n, w);
        render(`Saving to ${sink.label}.`);
        break;
      }
      if (!ok) { skipped++; render(); }
    }
  }

  let error = null;
  // Every worker finishes (or is aborted) before the lists and ZIP are written.
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker().catch(err => {
    if (err instanceof LimitError) limitHit = true;
    else if (!signal.aborted && !error) error = err;
    job.ctrl.abort();
  })));
  job.ctrl.abort();

  saved.sort((a, b) => a.n - b.n);
  let again = null;
  if (saved.length) {
    render("Writing the paper list and BibTeX file…");
    const rows = saved.map(({ n, w, file }) => ({
      No: n, Title: stripTags(w.display_name),
      Authors: (w.authorships || []).slice(0, 6).map(a => a.author?.display_name).join(", "),
      Year: w.publication_year, Venue: w.primary_location?.source?.display_name || "",
      Type: w.type, Citations: w.cited_by_count, DOI: w.doi || "", File: file,
    }));
    try {
      await sink.write("Paper List.csv", toCsv(rows));
      await sink.write("references.bib", toBib(saved));
      again = await sink.finish();
    } catch (err) { error = err; }
  }

  let msg = `${job.stopped ? "Stopped" : "Finished"}. ${done} of ${opts.count} papers saved to ${sink.label}.`;
  let warn = false;
  if (limitHit) { warn = true; msg += " OpenAlex's free daily limit for your network was reached. Add a free API key under Advanced, or try again tomorrow."; }
  else if (error) { warn = true; msg += " " + (error.message || "Something went wrong."); }
  else if (!job.stopped && done < opts.count) { warn = !done; msg += " No more open access PDFs matched; try broader keywords or an earlier year."; }
  render(""); $("status").textContent = "";
  $("banner-text").textContent = msg;
  $("banner").className = "banner" + (warn ? " warn" : "");
  $("banner").style.display = "flex";
  if (again) { $("again").hidden = false; $("again").onclick = again; }
  $("go").disabled = false; $("stop").hidden = true; $("go-text").textContent = "Search & download";
  current = null;
}

function addPaper(n, w) {
  const venue = w.primary_location?.source?.display_name;
  const authors = (w.authorships || []).slice(0, 3).map(a => a.author?.display_name).filter(Boolean);
  const more = (w.authorships || []).length > 3 ? " et al." : "";
  const li = document.createElement("li");
  li.innerHTML = `<span class="n">${String(n).padStart(3, "0")}</span><div>
    <div class="t">${w.doi ? `<a href="${esc(w.doi)}" target="_blank" rel="noopener">${esc(stripTags(w.display_name))}</a>` : esc(stripTags(w.display_name))}</div>
    <div class="m">${esc(authors.join(", ") + more)} · ${esc(w.publication_year)}${venue ? " · " + esc(venue) : ""} · ${w.cited_by_count ?? 0} citations</div></div>`;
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
