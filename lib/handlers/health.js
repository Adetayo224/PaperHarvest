// GET /api/health -> { storage: "redis" | "memory", ok: true | false }
// Says only which store is in use and whether it answers. No stats, no secrets.
import { defaultDeps, json, rateLimit, tooMany } from "./common.js";

export async function handleHealth(request, deps = defaultDeps()) {
  const limit = await rateLimit(request, deps, "health", 20, 500);
  if (!limit.ok) return tooMany(limit);
  const ok = deps.store.ping ? await deps.store.ping() : true;
  return json({ storage: deps.store.kind, ok }, ok ? 200 : 503);
}
