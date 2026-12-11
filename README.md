# PaperHarvest

Search any research topic and download recent open access papers as PDFs, straight to your computer or phone, with a paper list (CSV) and a BibTeX file for your reference manager.

**Use it online: [paperharvest.samfredrobotics.com](https://paperharvest.samfredrobotics.com)**. Nothing to install, no sign up.

Type your topic and click **Search & download**. PaperHarvest searches free scholarly indexes ([OpenAlex](https://openalex.org), [Semantic Scholar](https://www.semanticscholar.org), [CORE](https://core.ac.uk), [Crossref](https://www.crossref.org), [Europe PMC](https://europepmc.org) and [arXiv](https://arxiv.org), covering IEEE, Elsevier, Springer, MDPI, Wiley and many more), picks papers that have a legal open access PDF, and saves them for you. When one source reaches its daily limit, the next one takes over automatically.

It was first built to collect 100 recent papers for a UAV systems literature review, and it works for any field.

![PaperHarvest interface](screenshot.png)

## Features

* Works in any browser on Windows, macOS, Linux, Android and iPhone
* Installable as an app on your phone or desktop (PWA)
* Dark theme with an electric green accent, plus a light theme
* Choose the number of papers, the starting year and the order (most relevant, most cited, newest)
* Option to keep only peer reviewed papers and skip preprints
* Two ways to save:
  * **Save into a folder** (Chrome or Edge on a computer): pick a folder and the PDFs appear in it one by one
  * **Download as ZIP** (every browser, including phones): one ZIP lands in your Downloads when the search finishes
* Live progress and a list of saved papers (each marked with the source that found it), with a Stop button that still keeps what was downloaded
* Files named clearly, for example `001 2024 Deep Reinforcement Learning for UAV Navigation.pdf`
* `Paper List.csv` with title, authors, year, venue, peer review status, citations, DOI and source, useful for PRISMA reviews
* `references.bib` ready for Zotero, Mendeley, EndNote or LaTeX

## Install it as an app

* **Android (Chrome):** open the site and tap **Install app** at the top, or use the browser menu and choose **Install app** / **Add to Home screen**.
* **iPhone / iPad (Safari):** tap the Share button, then **Add to Home Screen**.
* **Computer (Chrome / Edge):** click **Install app** at the top, or the install icon in the address bar.

## How it works

```
your browser ──/api/search──▶ fallback chain on the server ──▶ OpenAlex, Semantic Scholar, CORE, ...
your browser ──/api/resolve──▶ Unpaywall (finds a legal PDF from a DOI)
your browser ──/api/pdf?url=…──▶ small relay function ──▶ publisher PDF
your browser ──saves──▶ chosen folder or ZIP in Downloads
```

### The fallback chain

Every search goes to `/api/search`, a Vercel Function that asks the sources in this order and moves on whenever one cannot help:

| Order | Source | Key | Notes |
|---|---|---|---|
| 1 | OpenAlex | Needed on the server | Your own key from **Advanced** is tried first, then each key in `OPENALEX_API_KEYS` |
| 2 | Semantic Scholar | Optional | Uses the `openAccessPdf` link |
| 3 | CORE | Optional (free) | Open access full text from repositories |
| 4 | Crossref | None (contact email) | Metadata only; PDFs come from Unpaywall |
| 5 | Europe PMC | None | Strong for biomedical topics; PDFs come from Unpaywall |
| 6 | arXiv | None | Preprints only, skipped when **Peer reviewed only** is on |
| last | OpenAlex from your browser | None | Runs only if the server cannot search; uses your own network's free allowance |

* **Limits:** a 409, a 429 that reports a spent daily budget, or a quota message marks that key (or source) as used up until its reset time. OpenAlex resets at midnight UTC, read from `X-RateLimit-Reset`. A 429 for too many requests per second is retried after a short exponential backoff with jitter. A timeout rests the source for two minutes. Rested sources are skipped straight away.
* **Shared rate limits:** Semantic Scholar (1 request every 1.1 s), arXiv (1 every 3 s) and Crossref (3 per second) each have their own limiter in Redis, shared by every server instance (`lib/limiter.js`). If no slot frees up within a few seconds, that source is skipped for the request and the next one answers. A 429 from one of them pauses it for everyone, starting at 5 seconds and doubling on each repeat up to 5 minutes. OpenAlex, CORE and Europe PMC keep the backoff described above.
* **Merging:** if one source returns fewer papers than needed, the next one fills the rest. Duplicates are removed by DOI, then by normalised title.
* **PDFs:** for a paper with a DOI but no PDF link, or whose links fail, Unpaywall is asked for a legal open access copy.
* **Caching:** each search answer is kept for 24 hours (Vercel's CDN plus the optional Redis store), so repeated searches cost no credits.
* **Fair use:** each visitor can run 30 search requests a minute and 600 a day.
* **Friendly errors:** a limit message appears only if every source, including the browser fallback, has failed. It then links to [openalex.org/settings/api](https://openalex.org/settings/api) for a free key.

All keys stay on the server. A key you type under **Advanced** is saved in your browser and sent only to PaperHarvest's own server.

### Free keys to get

| Variable | Where to get it |
|---|---|
| `OPENALEX_API_KEYS` | [openalex.org/settings/api](https://openalex.org/settings/api). Free, $1 of credit a day (about 1,000 searches) per key. Comma separate several keys |
| `SEMANTIC_SCHOLAR_API_KEY` | [semanticscholar.org/product/api](https://www.semanticscholar.org/product/api#api-key-form) (request form) |
| `CORE_API_KEY` | [core.ac.uk/services/api](https://core.ac.uk/services/api) (free registration) |
| `CONTACT_EMAIL` | Your own email; required by Unpaywall and used for Crossref's polite pool |
| `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET` | Your choice; see **Usage statistics** below |

See [`.env.example`](.env.example) for every variable.

### Testing the fallback on the live site

Set `PH_DEBUG_KEY` to any secret text in Vercel, redeploy, then open
`https://paperharvest.samfredrobotics.com/?ph_fail=openalex&ph_debug=<your PH_DEBUG_KEY>`.
Searches from that page pretend OpenAlex failed. Use `ph_fail=openalex,semanticscholar` to skip more sources, or `ph_fail=all` to test the browser fallback. Forced searches are never cached. You can also set `PH_FORCE_FAIL=openalex` in Vercel to force it for everyone until you remove it.

### Usage statistics

* **Admin page:** sign in at `/admin` to open `/admin/stats`. It shows daily and total searches, papers and data downloaded (MB and GB), unique sessions, top search topics, provider usage and failed downloads.
* **Sign-in:** a password-only form.
  * It needs two variables: `ADMIN_PASSWORD`, and `ADMIN_SESSION_SECRET` (random text, at least 32 characters, used to sign the session cookie).
  * A successful sign-in sets a signed, HttpOnly, Secure, SameSite=Strict cookie that lasts 7 days.
  * Changing `ADMIN_PASSWORD` signs everyone out.
  * After 5 wrong attempts in 15 minutes, that visitor (by hashed IP) must wait.
  * To set the secret without seeing it: `openssl rand -base64 48 | tr -d '\n' | vercel env add ADMIN_SESSION_SECRET production`, then redeploy.
* **What is recorded:**
  * `/api/search` records each source's outcome.
  * `/api/pdf` records each PDF's size and source, or why it failed.
  * The page sends one anonymous event per visit and per finished run.
* **No personal data:** no IP addresses, emails or other personal data are stored. Sessions are counted from a random id saved in the browser. Search topics have anything that looks like an email or phone number removed.
* **Storage:** stats are kept in Upstash Redis when it is configured: either connect **Upstash for Redis** in the Vercel Storage tab (it adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`) or set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Without it, numbers are per server instance and reset on a cold start. `/api/health` shows which store is in use and whether it answers, and the stats page warns if Redis stops answering.
* **Vercel analytics:** Web Analytics and Speed Insights are loaded with Vercel's script tags, because this site has no build step. Turn both on in the Vercel dashboard (project, **Analytics** and **Speed Insights** tabs).

## Project layout

| File | Purpose |
|---|---|
| `index.html`, `app.js` | The web page and its logic |
| `api/search.js`, `lib/chain.js`, `lib/providers/` | Search route and the fallback chain, one file per source |
| `api/resolve.js`, `lib/unpaywall.js` | Finds open access PDFs from a DOI |
| `api/pdf.js` | Vercel Edge Function that relays open access PDFs |
| `api/event.js`, `api/admin-stats.js`, `lib/stats.js` | Anonymous usage stats and the `/admin/stats` page |
| `lib/limiter.js` | Shared per-source rate limiters and 429 pauses (Semantic Scholar, arXiv, Crossref) |
| `lib/store.js` | Cache and counters: Upstash Redis when configured, memory otherwise |
| `dev-server.js` | Runs the whole app locally, the same way Vercel does |
| `test/` | Tests (`npm test`) |
| `manifest.webmanifest`, `sw.js`, `icons/` | Makes it an installable app (PWA) |
| `paperharvest.py` | Optional: run the same app on your own computer |
| `vercel.json` | Vercel settings |

## Deploy your own copy on Vercel

1. Fork or push this repository to your GitHub account.
2. Go to [vercel.com/new](https://vercel.com/new), sign in with GitHub and import the repository.
3. Leave every setting at its default (Framework preset: **Other**, no build command).
4. Under **Environment Variables**, add the variables from [`.env.example`](.env.example) that you need. At least `CONTACT_EMAIL` and `ADMIN_PASSWORD`, plus any free keys you have. Then click **Deploy**.
5. Optional: in **Storage** (or the Vercel Marketplace), add **Upstash for Redis** on the free plan and connect it to the project. It adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`, which PaperHarvest reads automatically. Or create a database at [upstash.com](https://upstash.com) and set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` yourself.
6. To use your own address, open the project's **Settings → Domains**.

Every push to `main` then redeploys automatically.

## Run it on your own computer (optional)

**Full version (Node.js 20 or newer):** runs the search chain, PDF relay and stats exactly like the website.

```bash
git clone https://github.com/Adetayo224/PaperHarvest.git
cd PaperHarvest
cp .env.example .env           # then fill in CONTACT_EMAIL and any keys
node dev-server.js             # open http://127.0.0.1:3000
npm test                       # run the tests
```

**Simple version (Python only):** you need Python 3.8 or newer and nothing else. It has no server-side search, so the page searches OpenAlex directly from your browser, using your own free allowance (or your key from **Advanced**).

```bash
git clone https://github.com/Adetayo224/PaperHarvest.git
cd PaperHarvest
python3 paperharvest.py        # on Windows: python paperharvest.py  (or: py paperharvest.py)
```

Your browser opens at `http://127.0.0.1:8765` with the same app. If port 8765 is busy:

| System | Command |
|---|---|
| Linux / macOS | `PAPERHARVEST_PORT=8800 python3 paperharvest.py` |
| Windows (Command Prompt) | `set PAPERHARVEST_PORT=8800 && python paperharvest.py` |
| Windows (PowerShell) | `$env:PAPERHARVEST_PORT=8800; python paperharvest.py` |

If Python is missing, download it from [python.org/downloads](https://www.python.org/downloads/) (on Windows, tick **"Add Python to PATH"** during setup), or on Ubuntu/Debian run `sudo apt install python3`.

## Tips for better results

* Use focused keywords, for example `federated learning UAV` instead of a full sentence.
* Run several searches, one for each section of your review. Each topic gets its own folder.
* If fewer papers arrive than you asked for, try broader keywords or an earlier start year.
* A ZIP holds up to 200 papers; use **Save into a folder** for bigger batches (up to 500).

## Limitations

PaperHarvest downloads **only open access papers**. It does not bypass paywalls. Papers behind subscriptions (many IEEE Xplore or ScienceDirect articles) are skipped, so get those through your library or institution.

## Contributing

Issues and pull requests are welcome.

## Author

Saka Adetayo Muhammed, Samfred Robotics, Ogbomoso, Nigeria
[Portfolio](https://adetayosaka.vercel.app/) · [YouTube](https://www.youtube.com/@samfred_robotics)

## License

MIT
