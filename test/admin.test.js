import { test } from "node:test";
import assert from "node:assert/strict";
import { handleLoginPage, handleLogin, handleLogout, handleAdmin } from "../lib/handlers/admin.js";
import { passwordMatches, normaliseStored } from "../lib/handlers/admin-auth.js";
import { recordPdf } from "../lib/stats.js";
import { createMemoryStore } from "../lib/store.js";

const PASSWORD = "Tr1cky: p@ss%word\\n with spaces and é";   // colon, %, backslash, spaces, accent
const SECRET = "x".repeat(40);
const ORIGIN = "https://paperharvest.samfredrobotics.com";

function deps(env = {}) {
  let t = Date.UTC(2026, 11, 11, 12);
  return { env: { ADMIN_PASSWORD: PASSWORD, ADMIN_SESSION_SECRET: SECRET, ...env },
           store: createMemoryStore({ now: () => t }), now: () => t, advance: s => { t += s * 1000; } };
}
const get = (path, headers = {}) => new Request(`${ORIGIN}${path}`, { headers: { "x-forwarded-for": "203.0.113.5", ...headers } });
const login = (password, headers = {}) => new Request(`${ORIGIN}/admin`, {
  method: "POST", body: new URLSearchParams({ password }).toString(),
  headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN, host: "paperharvest.samfredrobotics.com",
             "x-forwarded-for": "203.0.113.5", ...headers } });
const cookieOf = res => (res.headers.get("set-cookie") || "").split(";")[0];

test("GET /admin shows the sign-in form with a password field and show/hide toggle", async () => {
  const res = await handleLoginPage(get("/admin"), deps());
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<form method="post" action="\/admin"/);
  assert.match(html, /type="password"/);
  assert.match(html, /id="toggle"[^>]*aria-label="Show password"/);
  assert.doesNotMatch(html, /name="(user|username)"/, "password field only");
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "no emojis");
  assert.equal(res.headers.get("www-authenticate"), null, "no Basic Auth popup any more");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("wrong password shows a clear message and no cookie", async () => {
  const res = await handleLogin(login("nope"), deps());
  assert.equal(res.status, 401);
  assert.match(await res.text(), /Wrong password\. 4 attempts left\./);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("right password sets a signed HttpOnly, Secure, SameSite=Strict cookie for 7 days and goes to /admin/stats", async () => {
  const d = deps();
  const res = await handleLogin(login(PASSWORD), d);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/admin/stats");
  const c = res.headers.get("set-cookie");
  for (const part of ["ph_admin=", "HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=604800"]) assert.ok(c.includes(part), part);
  assert.ok(!c.includes(PASSWORD) && !c.includes(encodeURIComponent(PASSWORD)), "password is not in the cookie");
  await recordPdf(d.store, { ok: true, bytes: 3_000_000, source: "CORE" }, d.now());
  const stats = await handleAdmin(get("/admin/stats", { cookie: cookieOf(res) }), d);
  assert.equal(stats.status, 200);
  const html = await stats.text();
  assert.match(html, /3\.0 MB/);
  assert.match(html, /<form method="post" action="\/admin\/logout">[\s\S]*Log out/);
  // Already signed in: /admin goes straight to the stats.
  assert.equal((await handleLoginPage(get("/admin", { cookie: cookieOf(res) }), d)).headers.get("location"), "/admin/stats");
});

test("stats need a valid session: missing, tampered, expired or old-password cookies are sent to /admin", async () => {
  const d = deps();
  const good = cookieOf(await handleLogin(login(PASSWORD), d));
  const no = await handleAdmin(get("/admin/stats"), d);
  assert.equal(no.status, 303); assert.equal(no.headers.get("location"), "/admin");
  const [payload, sig] = good.slice("ph_admin=".length).split(".");
  const forged = Buffer.from(JSON.stringify({ exp: 9999999999, pw: "x" })).toString("base64url");
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: `ph_admin=${forged}.${sig}` }), d)).status, 303, "forged payload");
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: `ph_admin=${payload}.AAAA` }), d)).status, 303, "bad signature");
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: good }), { ...d, env: { ...d.env, ADMIN_SESSION_SECRET: "y".repeat(40) } })).status, 303, "other secret");
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: good }), { ...d, env: { ...d.env, ADMIN_PASSWORD: "new one" } })).status, 303, "password changed");
  d.advance(7 * 24 * 3600 - 10);
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: good }), d)).status, 200, "still valid before 7 days");
  d.advance(20);
  assert.equal((await handleAdmin(get("/admin/stats", { cookie: good }), d)).status, 303, "expired after 7 days");
});

test("5 wrong attempts per 15 minutes per visitor, then locked even for the right password", async () => {
  const d = deps();
  for (let i = 0; i < 5; i++) assert.equal((await handleLogin(login("wrong"), d)).status, 401);
  const locked = await handleLogin(login(PASSWORD), d);
  assert.equal(locked.status, 429);
  assert.match(await locked.text(), /Too many wrong attempts\. Try again in \d+ minutes?\./);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  const other = await handleLogin(login(PASSWORD, { "x-forwarded-for": "198.51.100.9" }), d);
  assert.equal(other.status, 303, "another visitor is not locked out");
  d.advance(15 * 60);
  assert.equal((await handleLogin(login(PASSWORD), d)).status, 303, "unlocked after the window");
  const dump = JSON.stringify([...d.store._data.keys()]);
  assert.ok(!dump.includes("203.0.113.5"), "IP is only stored hashed");
});

test("form posts from another website are refused", async () => {
  const res = await handleLogin(login(PASSWORD, { Origin: "https://evil.example" }), deps());
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal((await handleLogin(login(PASSWORD, { Origin: "null", "Sec-Fetch-Site": "cross-site" }), deps())).status, 403);
  assert.equal((await handleLogin(login(PASSWORD, { Origin: "null", "Sec-Fetch-Site": "same-origin" }), deps())).status, 303,
    "Origin null from our own page is accepted");
});

test("log out clears the cookie and returns to /admin", async () => {
  const res = await handleLogout(new Request(`${ORIGIN}/admin/logout`, { method: "POST",
    headers: { Origin: ORIGIN, host: "paperharvest.samfredrobotics.com" } }), deps());
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/admin");
  assert.match(res.headers.get("set-cookie"), /ph_admin=;.*Max-Age=0/);
});

test("sign-in stays off until ADMIN_PASSWORD and a long enough ADMIN_SESSION_SECRET are set", async () => {
  const noSecret = await handleLogin(login(PASSWORD), deps({ ADMIN_SESSION_SECRET: "" }));
  assert.equal(noSecret.status, 503);
  assert.match(await noSecret.text(), /ADMIN_SESSION_SECRET is not set/);
  assert.equal((await handleLogin(login(PASSWORD), deps({ ADMIN_SESSION_SECRET: "short" }))).status, 503);
  const noPw = await handleLoginPage(get("/admin"), deps({ ADMIN_PASSWORD: "" }));
  assert.equal(noPw.status, 503);
  assert.match(await noPw.text(), /ADMIN_PASSWORD is not set/);
});

test("password comparison: exact, Unicode normalised, ignores a stored trailing newline only", () => {
  assert.ok(passwordMatches(PASSWORD, PASSWORD));
  assert.ok(passwordMatches(PASSWORD, PASSWORD + "\n"), "stored value with trailing newline");
  assert.ok(passwordMatches(PASSWORD, PASSWORD + "\r\n"));
  assert.ok(passwordMatches("café", "café"), "composed and decomposed accents match");
  assert.ok(!passwordMatches(PASSWORD + " ", PASSWORD), "a typed trailing space still counts");
  assert.ok(!passwordMatches("", ""), "empty password never matches");
  assert.ok(!passwordMatches(PASSWORD.toUpperCase(), PASSWORD), "case sensitive");
  assert.equal(normaliseStored("abc\n"), "abc");
});
