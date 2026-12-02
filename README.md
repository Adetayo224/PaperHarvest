# PaperHarvest

Search any research topic and download recent open access papers as PDFs, straight to your computer or phone, with a paper list (CSV) and a BibTeX file for your reference manager.

**Use it online: [paperharvest.vercel.app](https://paperharvest.vercel.app)**. Nothing to install, no sign up.

Type your topic and click **Search & download**. PaperHarvest searches the free [OpenAlex](https://openalex.org) index (which covers IEEE, Elsevier, Springer, MDPI, Wiley, arXiv and many more), picks papers that have a legal open access PDF, and saves them for you.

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
* Live progress and a list of saved papers, with a Stop button that still keeps what was downloaded
* Files named clearly, for example `001 2024 Deep Reinforcement Learning for UAV Navigation.pdf`
* `Paper List.csv` with title, authors, year, venue, citations and DOI, useful for PRISMA reviews
* `references.bib` ready for Zotero, Mendeley, EndNote or LaTeX

## Install it as an app

* **Android (Chrome):** open the site and tap **Install app** at the top, or use the browser menu and choose **Install app** / **Add to Home screen**.
* **iPhone / iPad (Safari):** tap the Share button, then **Add to Home Screen**.
* **Computer (Chrome / Edge):** click **Install app** at the top, or the install icon in the address bar.

## How it works

```
your browser ──search──▶ OpenAlex API (free index of papers)
your browser ──/api/pdf?url=…──▶ small relay function ──▶ publisher PDF
your browser ──saves──▶ chosen folder or ZIP in Downloads
```

Searching runs in your browser, so each visitor uses their own free OpenAlex allowance. Publishers do not let a website download their PDFs directly from the browser, so a small relay (`api/pdf.js`) fetches the open access PDF and passes it through. It only relays real PDF files from public web addresses.

OpenAlex gives every network a small free daily allowance. If you hit the limit, get a free key at [openalex.org/settings/api](https://openalex.org/settings/api) and paste it under **Advanced** on the page. The key stays in your browser.

## Project layout

| File | Purpose |
|---|---|
| `index.html`, `app.js` | The web page and its logic |
| `api/pdf.js` | Vercel Edge Function that relays open access PDFs |
| `manifest.webmanifest`, `sw.js`, `icons/` | Makes it an installable app (PWA) |
| `paperharvest.py` | Optional: run the same app on your own computer |
| `vercel.json` | Vercel settings |

## Deploy your own copy on Vercel

1. Fork or push this repository to your GitHub account.
2. Go to [vercel.com/new](https://vercel.com/new), sign in with GitHub and import the repository.
3. Leave every setting at its default (Framework preset: **Other**, no build command) and click **Deploy**.
4. To get a nicer address, open the project's **Settings → Domains** and set it to, for example, `paperharvest.vercel.app` (if that name is free).

Every push to `main` then redeploys automatically.

## Run it on your own computer (optional)

You need Python 3.8 or newer and nothing else.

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
