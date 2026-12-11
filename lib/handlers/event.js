// POST /api/event  { type: "visit" | "run", ... }
// Anonymous usage events from the page. Only the fields listed here are kept;
// nothing that identifies a person is stored (see lib/stats.js).
import { recordVisit, recordRun } from "../stats.js";
import { defaultDeps, json, rateLimit, tooMany } from "./common.js";

export async function handleEvent(request, deps = defaultDeps()) {
  const limit = await rateLimit(request, deps, "event", 30, 1000);
  if (!limit.ok) return tooMany(limit);
  let ev;
  try {
    const text = await request.text();
    if (text.length > 4000) return json({ error: "too_large" }, 413);
    ev = JSON.parse(text);
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (!ev || typeof ev !== "object") return json({ error: "bad_request" }, 400);
  const now = deps.now();
  if (ev.type === "visit") await recordVisit(deps.store, ev.sid, now);
  else if (ev.type === "run") {
    await recordRun(deps.store, {
      query: typeof ev.query === "string" ? ev.query.slice(0, 300) : "",
      mode: ev.mode === "folder" ? "folder" : "zip",
      saved: ev.saved, skipped: ev.skipped,
      sources: ev.sources && typeof ev.sources === "object" ? ev.sources : {},
      browserFallback: !!ev.browserFallback, limitHit: !!ev.limitHit,
      sid: ev.sid,
    }, now);
  } else return json({ error: "bad_request" }, 400);
  return new Response(null, { status: 204 });
}
