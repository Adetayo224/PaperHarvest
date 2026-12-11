// Shared rate limiters for the providers with strict per-second limits.
//
// Each provider has its own slot key in the store (Upstash Redis when set up,
// so the limit holds across every Vercel instance). A caller claims the slot
// with an atomic SET NX PX; the slot then stays taken for gapMs, so at most one
// request per gap goes out, whichever instance sends it.
//
// - No slot within maxWaitMs: throws ProviderError("busy"). The chain skips the
//   provider for this request and moves on, without resting it.
// - A 429: pauses the provider for everyone. Each 429 within 10 minutes doubles
//   the pause (5 s, 10 s, 20 s ... up to 5 minutes).
//
// OpenAlex, CORE and Europe PMC are not listed here and keep their own handling.
import { ProviderError, fetchWithTimeout, errorFromResponse, sleep } from "./util.js";

export const LIMITS = {
  semanticscholar: { gapMs: 1100, maxWaitMs: 3000 }, // keyed limit: 1 request per second
  arxiv:           { gapMs: 3000, maxWaitMs: 4000 }, // arXiv asks for 1 request every 3 seconds
  crossref:        { gapMs: 340,  maxWaitMs: 3000 }, // polite pool: 3 requests per second
};

const PAUSE_BASE_SEC = 5;
const PAUSE_MAX_SEC = 300;
const STRIKE_WINDOW_SEC = 600;
const MAX_TRIES = 25; // guard so a stuck clock can never loop forever

const slotKey = name => `rl:slot:${name}`;
const pauseKey = name => `rl:pause:${name}`;
const strikeKey = name => `rl:strikes:${name}`;

// Wait for this provider's next free slot, or throw "busy" if it would take too long.
export async function acquire(ctx, name) {
  const cfg = LIMITS[name];
  if (!cfg) return;
  const now = ctx.now || (() => Date.now());
  const wait = ctx.sleep || sleep;
  const start = now();
  for (let i = 0; i < MAX_TRIES; i++) {
    const { taken, waitMs, pausedMs } = await ctx.store.takeSlot(slotKey(name), cfg.gapMs, pauseKey(name));
    if (pausedMs > 0)
      throw new ProviderError("busy", `Paused after a 429, ${Math.ceil(pausedMs / 1000)}s left`);
    if (taken) return;
    const pause = waitMs + Math.floor(Math.random() * 30);
    if (now() - start + pause > cfg.maxWaitMs) break;
    await wait(pause);
  }
  throw new ProviderError("busy", `No free request slot within ${cfg.maxWaitMs / 1000}s`);
}

// Record a 429: pause the provider for everyone, longer on each repeat.
export async function penalize(ctx, name, retryAfterSec = 0) {
  const strikes = await ctx.store.incr(strikeKey(name), STRIKE_WINDOW_SEC);
  const sec = Math.min(PAUSE_MAX_SEC, Math.max(retryAfterSec, PAUSE_BASE_SEC * 2 ** (strikes - 1)));
  await ctx.store.set(pauseKey(name), 1, sec);
  return sec;
}

// fetch through the provider's limiter. Retries once on a dropped connection
// (taking a new slot); a 429 pauses the provider and is not retried here.
export async function limitedFetch(ctx, name, url, init = {}) {
  for (let attempt = 0; ; attempt++) {
    await acquire(ctx, name);
    let res;
    try {
      res = await fetchWithTimeout(ctx, url, init);
    } catch (e) {
      const dropped = e instanceof ProviderError && e.kind === "error" && !e.status;
      if (dropped && attempt === 0) continue;
      throw e;
    }
    if (res.ok) return res;
    const err = await errorFromResponse(res);
    if (res.status === 429) {
      const sec = await penalize(ctx, name, err.retryAfterSec);
      err.kind = err.kind === "quota" ? "quota" : "rate";
      err.message = `${err.message} (paused ${sec}s for all instances)`;
      err.rested = err.kind === "rate"; // the limiter's pause replaces the chain's rest
    }
    throw err;
  }
}

export async function limitedJson(ctx, name, url, init = {}) {
  const res = await limitedFetch(ctx, name, url, init);
  try {
    return { data: JSON.parse(await res.text()), headers: res.headers };
  } catch {
    throw new ProviderError("error", "Answer was not valid JSON");
  }
}
