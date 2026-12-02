// PaperHarvest PDF relay (Vercel Edge Function).
//
// Publishers do not let browsers download their PDFs from another website
// (no CORS headers), so the page asks this function to fetch an open access
// PDF and stream it back. It only relays real PDF files over http(s), refuses
// local or private addresses, and stops at MAX_BYTES.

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

export default async function handler(req) {
  const target = new URL(req.url).searchParams.get("url") || "";
  if (!isAllowedUrl(target)) return fail(400, "Not an allowed URL.");

  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { "User-Agent": UA, "Accept": "application/pdf,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    return fail(502, "Could not reach the publisher.");
  }
  if (!upstream.ok || !upstream.body) return fail(502, `Publisher answered ${upstream.status}.`);
  if (upstream.url && !isAllowedUrl(upstream.url)) return fail(400, "Redirected to a disallowed URL.");
  const declared = Number(upstream.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) return fail(413, "PDF is too large.");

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
    return fail(415, "Link did not return a PDF.");
  }

  let sent = first.length;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(first); },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      sent += value.length;
      if (sent > MAX_BYTES) {
        reader.cancel().catch(() => {});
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
      "Cache-Control": "public, max-age=86400, s-maxage=604800",
    },
  });
}
