// PaperHarvest PDF relay (Vercel Edge Function).
//
// Publishers do not let browsers download their PDFs from another website
// (no CORS headers), so the page asks this function to fetch an open access
// PDF and stream it back. It only relays real PDF files over http(s), refuses
// local or private addresses, and stops at MAX_BYTES.
//
// Each relay is counted for /admin/stats (size in bytes, the source that found
// the paper, the date, or the reason it failed). No IP or personal data is kept.

import { getStore } from "../lib/store.js";
import { recordPdf } from "../lib/stats.js";

export const config = { runtime: "edge" };

const MAX_BYTES = 60 * 1024 * 1024;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function fail(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function isAllowedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || !host.includes(".") && !host.includes(":")) return false;
  // Refuse private, loopback and link-local IP literals.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224 ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  if (host.includes(":")) return false; // IPv6 literals: no legitimate need
  return true;
}

// PDFs are cached only in the visitor's browser (not on Vercel's CDN), so every
// relay reaches this function and is counted. arXiv's terms ask apps not to
// store and serve its e-prints, so arXiv PDFs are not cached at all.
const isArxiv = u => { try { return /(^|\.)arxiv\.org$/i.test(new URL(u).hostname); } catch { return false; } };

function log(entry) {
  try { return recordPdf(getStore(process.env), entry); } catch { return Promise.resolve(); }
}

export default async function handler(req) {
  const params = new URL(req.url).searchParams;
  const target = params.get("url") || "";
  const source = (params.get("src") || "unknown").slice(0, 40);
  const failed = async (status, message, reason) => { await log({ ok: false, reason }); return fail(status, message); };
  if (!isAllowedUrl(target)) return failed(400, "Not an allowed URL.", "bad-url");

  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { "User-Agent": UA, "Accept": "application/pdf,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    return failed(502, "Could not reach the publisher.", "unreachable");
  }
  if (!upstream.ok || !upstream.body) return failed(502, `Publisher answered ${upstream.status}.`, `publisher-${upstream.status}`);
  if (upstream.url && !isAllowedUrl(upstream.url)) return failed(400, "Redirected to a disallowed URL.", "bad-redirect");
  const declared = Number(upstream.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) return failed(413, "PDF is too large.", "too-large");

  // Read just enough to confirm this really is a PDF, then stream the rest.
  const reader = upstream.body.getReader();
  const head = [];
  let headLen = 0;
  while (headLen < 5) {
    const { value, done } = await reader.read();
    if (done) break;
    head.push(value);
    headLen += value.length;
  }
  const first = new Uint8Array(headLen);
  let off = 0;
  for (const c of head) { first.set(c, off); off += c.length; }
  if (headLen < 5 || new TextDecoder().decode(first.slice(0, 5)) !== "%PDF-") {
    reader.cancel().catch(() => {});
    return failed(415, "Link did not return a PDF.", "not-a-pdf");
  }

  let sent = first.length;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(first); },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        await log({ ok: true, bytes: sent, source });
        return controller.close();
      }
      sent += value.length;
      if (sent > MAX_BYTES) {
        reader.cancel().catch(() => {});
        await log({ ok: false, reason: "too-large" });
        return controller.error(new Error("too large"));
      }
      controller.enqueue(value);
    },
    cancel() { reader.cancel().catch(() => {}); },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Cache-Control": isArxiv(target) || isArxiv(upstream.url) ? "no-store" : "private, max-age=86400",
    },
  });
}
