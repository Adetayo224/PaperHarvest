// Local development server: serves the site and runs the api/ routes the same
// way Vercel does, so the whole app (search chain, PDF relay, stats) can be
// tested on your computer.
//
//   node dev-server.js            (reads .env if present; port 3000, or PORT)
//
// Needs Node.js 20 or newer. No packages to install.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
if (fs.existsSync(path.join(ROOT, ".env")) && process.loadEnvFile) process.loadEnvFile(path.join(ROOT, ".env"));
const PORT = Number(process.env.PORT) || 3000;

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json",
  ".webmanifest": "application/manifest+json" };
const ROUTES = { "/api/search": "api/search.js", "/api/resolve": "api/resolve.js", "/api/event": "api/event.js",
  "/api/pdf": "api/pdf.js", "/api/admin-stats": "api/admin-stats.js", "/admin/stats": "api/admin-stats.js",
  "/admin": "api/admin-login.js", "/api/admin-login": "api/admin-login.js",
  "/admin/logout": "api/admin-logout.js", "/api/admin-logout": "api/admin-logout.js",
  "/api/health": "api/health.js" };
const PUBLIC = /^\/(index\.html|app\.js|sw\.js|manifest\.webmanifest|icons\/[\w.-]+)$/;

async function toWebRequest(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  headers.set("x-forwarded-for", req.socket.remoteAddress || "127.0.0.1");
  return new Request(`http://localhost:${PORT}${req.url}`, {
    method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
}

async function sendWebResponse(res, response) {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  if (!response.body) return res.end();
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch { /* stream errors end the response */ }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://x").pathname;
  try {
    if (ROUTES[pathname]) {
      const mod = await import(pathToFileURL(path.join(ROOT, ROUTES[pathname])).href);
      const handler = mod.config?.runtime === "edge" ? mod.default : mod[req.method];
      if (!handler) { res.statusCode = 405; return res.end(); }
      return await sendWebResponse(res, await handler(await toWebRequest(req)));
    }
    const file = pathname === "/" ? "/index.html" : pathname;
    if (!PUBLIC.test(file)) { res.statusCode = 404; return res.end("Not found"); }
    const data = fs.readFileSync(path.join(ROOT, file));
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(data);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { res.statusCode = 500; res.end("Server error"); }
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`PaperHarvest dev server: http://127.0.0.1:${PORT}`));
