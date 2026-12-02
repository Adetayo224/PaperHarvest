#!/usr/bin/env python3
"""
PaperHarvest, local version: the same app as the website, on your own computer.

    python3 paperharvest.py

A page opens in your browser. Type your topic and click Search & download.
Searching happens in the browser through the free OpenAlex index; this small
server only shows the page and relays open access PDFs (publishers do not
let browsers download them from another site directly).

No installs needed: only the Python standard library.
"""

import ipaddress
import os
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PAPERHARVEST_PORT", "8765"))
MAX_BYTES = 60 * 1024 * 1024
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/sw.js": ("sw.js", "text/javascript; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/icons/icon.svg": ("icons/icon.svg", "image/svg+xml"),
    "/icons/icon-192.png": ("icons/icon-192.png", "image/png"),
    "/icons/icon-512.png": ("icons/icon-512.png", "image/png"),
    "/icons/icon-maskable-512.png": ("icons/icon-maskable-512.png", "image/png"),
    "/icons/apple-touch-icon.png": ("icons/apple-touch-icon.png", "image/png"),
}
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")


def allowed(url):
    """Same rules as api/pdf.js: public http(s) addresses only."""
    try:
        u = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        return False
    host = u.hostname.lower()
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        return False
    try:
        ip = ipaddress.ip_address(host)
        return ip.version == 4 and ip.is_global
    except ValueError:
        return "." in host


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path in STATIC:
            name, ctype = STATIC[path]
            with open(os.path.join(HERE, name), "rb") as f:
                self.reply(200, f.read(), ctype)
        elif path == "/api/pdf":
            self.relay_pdf(urllib.parse.parse_qs(query).get("url", [""])[0])
        else:
            self.reply(404, '{"error": "Not found"}')

    def relay_pdf(self, url):
        if not allowed(url):
            return self.reply(400, '{"error": "Not an allowed URL."}')
        req = urllib.request.Request(url, headers={"User-Agent": UA,
                                                   "Accept": "application/pdf,*/*"})
        try:
            with urllib.request.urlopen(req, timeout=45) as r:
                if not allowed(r.geturl()):
                    return self.reply(400, '{"error": "Redirected to a disallowed URL."}')
                data = r.read(MAX_BYTES + 1)
        except (urllib.error.URLError, OSError, ValueError):
            return self.reply(502, '{"error": "Could not reach the publisher."}')
        if len(data) > MAX_BYTES:
            return self.reply(413, '{"error": "PDF is too large."}')
        if data[:5] != b"%PDF-":
            return self.reply(415, '{"error": "Link did not return a PDF."}')
        self.reply(200, data, "application/pdf")


def main():
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        sys.exit(f"Port {PORT} is busy. Run: PAPERHARVEST_PORT=8800 python3 paperharvest.py")
    url = f"http://127.0.0.1:{PORT}"
    print(f"PaperHarvest is running at {url}")
    print("Press Ctrl+C to quit.")
    threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
