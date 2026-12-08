// #135: in-page apps on their own origins (shell/appport.mjs). node --test shell/test/appport.test.mjs
// The listener runs on a free port here; the shell peer check is a stand-in (the real one reads /proc on the phone).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "appport-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR, "phone-api-token"), "a".repeat(64) + "\n");
// An in-page app of this test's own that asks for the maps API family, for the gzip relay test (#319). The test stood on
// the real apps/maps, which the phone no longer has as an in-page app since Google Maps replaced it (2026-11-25).
process.env.PHONE_USER_APPS_DIR = path.join(TMP, "apps");
fs.mkdirSync(path.join(TMP, "apps", "gzfixture"), { recursive: true });
fs.writeFileSync(path.join(TMP, "apps", "gzfixture", "manifest.json"), JSON.stringify({ name: "Gzip fixture", api: ["maps"] }));
fs.writeFileSync(path.join(TMP, "apps", "gzfixture", "index.html"), "<!doctype html><title>gz</title>\n");

// a stand-in for phone-server on 7777's place: answers every /api call with what it got
let seen = [];
const shell = http.createServer((req, res) => {
  const parts = [];
  req.on("data", (c) => parts.push(c));
  req.on("end", () => {
    seen.push({ url: req.url, method: req.method, app: req.headers["x-phone-app"], token: req.headers["x-phone-token"], cookie: req.headers.cookie, body: Buffer.concat(parts).toString() });
    if (req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const ev of [{ type: "turn", text: "secret chat" }, { type: "calendar" }, { type: "photos" }, { type: "reload", path: "apps/calendar/app.js" },
        { type: "reload", path: "apps/photos/app.js" }, { type: "appearance" }, { type: "notification", title: "a message" }]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      res.write(": ping\n\n");
      return res.end();
    }
    if (req.url.startsWith("/api/maps/v/")) {             // #319: vector tiles go out gzipped
      const gz = zlib.gzipSync(Buffer.from("tile bytes"));
      res.writeHead(200, { "Content-Type": "application/x-protobuf", "Content-Encoding": "gzip", "Content-Length": gz.length });
      return res.end(gz);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise((r) => shell.listen(0, "127.0.0.1", r));
process.env.PORT = String(shell.address().port);
const probe = http.createServer(); await new Promise((r) => probe.listen(0, "127.0.0.1", r));
process.env.PHONE_APP_PORT = String(probe.address().port); probe.close();
process.env.PHONE_APP_ORIGINS = "1";
const A = await import("../appport.mjs");
let shellPeer = true;
const srv = A.start({ fromShell: () => shellPeer });
await new Promise((r) => (srv.listening ? r() : srv.once("listening", r)));
const PORT = A.APP_PORT;
test.after(() => { srv.close(); shell.close(); setTimeout(() => process.exit(), 100); });

const ask = (host, p, { method = "GET", headers = {}, body } = {}) => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port: PORT, method, path: p, headers: { Host: host, ...headers } }, (res) => {
    const parts = []; res.on("data", (c) => parts.push(c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
  });
  req.end(body);
});
const CAL = `calendar.localhost:${PORT}`, CAL_O = `http://calendar.localhost:${PORT}`;

test("which hosts are apps: in-page apps only, on this port", () => {
  assert.equal(A.appOfHost(CAL), "calendar");
  assert.equal(A.appOfHost(`Photos.localhost:${PORT}`), "photos");
  assert.equal(A.appOfHost(`agents.localhost:${PORT}`), null);            // the shell's own chat stays on the shell
  assert.equal(A.appOfHost(`nosuchapp.localhost:${PORT}`), null);
  assert.equal(A.appOfHost(`youtube.localhost:${PORT}`), null);           // a browser web app, not an in-page one
  assert.equal(A.appOfHost(`calendar.localhost:${PORT + 1}`), null);
  assert.equal(A.appOfHost("127.0.0.1:7777"), null);
  assert.equal(A.appOfHost(`../calendar.localhost:${PORT}`), null);
});

test("the page: the app's own files, the bridge added, framed only by the shell", async () => {
  const r = await ask(CAL, "/apps/calendar/index.html");
  assert.equal(r.status, 200);
  assert.match(r.text, /<script src="\/theme\/app-bridge\.js" data-shell="http:\/\/127\.0\.0\.1:\d+"><\/script><\/head>/);
  assert.match(r.headers["content-security-policy"], /^frame-ancestors http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal((await ask(CAL, "/theme/app-kit.js")).status, 200);
  for (const p of ["/apps/photos/index.html", "/apps/calendar/../photos/index.html", "/apps/calendar/../../shell/server.mjs", "/shell/ui/app.js", "/index.html", "/apps/calendar/manifest.json/../../agents/index.html"])
    assert.equal((await ask(CAL, p)).status, 404, p);
});

test("only the phone's own screen, and only from the app's own origin", async () => {
  shellPeer = false;
  assert.equal((await ask(CAL, "/apps/calendar/index.html")).status, 403);
  shellPeer = true;
  assert.equal((await ask(CAL, "/api/calendar/events", { headers: { Origin: `http://photos.localhost:${PORT}` } })).status, 403);
  assert.equal((await ask(CAL, "/api/calendar/events", { headers: { Origin: "http://127.0.0.1:7777" } })).status, 403);
  assert.equal((await ask(CAL, "/api/calendar/event", { method: "POST", headers: { "Sec-Fetch-Site": "same-site", "Content-Type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await ask(CAL, "/api/calendar/events", { headers: { Origin: CAL_O, "Sec-Fetch-Site": "same-origin" } })).status, 200);
  assert.equal((await ask("evil.example:80", "/")).status, 421);
});

test("the shell opening the app in its frame: a cross-site page navigation into an iframe, nothing else", async () => {
  const nav = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" };
  assert.equal((await ask(CAL, "/apps/calendar/index.html", { headers: nav })).status, 200);
  assert.equal((await ask(CAL, "/apps/calendar/index.html", { headers: { ...nav, "Sec-Fetch-Dest": "document" } })).status, 403);
  assert.equal((await ask(CAL, "/apps/calendar/index.html", { headers: { ...nav, Origin: "http://127.0.0.1:7777" } })).status, 403);
  assert.equal((await ask(CAL, "/apps/calendar/index.html", { method: "POST", headers: nav, body: "" })).status, 403);
  seen = [];
  assert.equal((await ask(CAL, "/api/calendar/events", { headers: nav })).status, 403);
  assert.equal(seen.length, 0);
});

test("the app-level API: declared families pass on with the token and the app's name, never as the shell", async () => {
  seen = [];
  const ok = await ask(CAL, "/api/calendar/event", { method: "POST", headers: { Origin: CAL_O, "Content-Type": "application/json", Cookie: "phone_token=" + "b".repeat(64) }, body: '{"title":"x"}' });
  assert.equal(ok.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].app, "calendar");
  assert.equal(seen[0].token, "a".repeat(64));
  assert.equal(seen[0].cookie, undefined);                 // a cookie the app sends never goes on
  assert.equal(seen[0].body, '{"title":"x"}');
  for (const p of ["/api/photos/library", "/api/passwords/list", "/api/automations", "/api/messages/threads", "/api/settings"]) {
    const r = await ask(CAL, p, { headers: { Origin: CAL_O } });
    assert.equal(r.status, 403, p);
    assert.match(r.text, /app-api/);
  }
  assert.equal(seen.length, 1);
});

test("mods for apps (#267): only its own sheet, and its own ready check rebuilt", async () => {
  seen = [];
  const sheet = await ask(CAL, "/mods/app/calendar.css?v=abc", { headers: { Origin: CAL_O } });
  assert.equal(sheet.status, 200);
  assert.equal(seen.at(-1).url, "/mods/app/calendar.css?v=abc");
  for (const p of ["/mods/app/photos.css", "/mods/home.css", "/mods/home.js", "/mods/x/assets/a.png"]) assert.equal((await ask(CAL, p, { headers: { Origin: CAL_O } })).status, 404, p);
  assert.equal((await ask(CAL, "/mods/app/calendar.css", { method: "POST", headers: { Origin: CAL_O } })).status, 405);
  seen = [];
  const h = await ask(CAL, "/api/mods/health", { method: "POST", headers: { Origin: CAL_O },
    body: JSON.stringify({ page: "app:photos", v: "v1", ok: false, problems: ["app-header hidden", "y".repeat(200)] }) });
  assert.equal(h.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].app, "calendar");
  assert.deepEqual(JSON.parse(seen[0].body), { page: "app:calendar", v: "v1", ok: false, problems: ["app-header hidden", "y".repeat(60)] });
  // a script's fault (#284): {mod, error} on its own page; the server counts it only for a mod that runs in this app
  seen = [];
  await ask(CAL, "/api/mods/health", { method: "POST", headers: { Origin: CAL_O }, body: JSON.stringify({ page: "home", mod: "notes-title", error: "e".repeat(400) }) });
  assert.deepEqual(JSON.parse(seen[0].body), { page: "app:calendar", mod: "notes-title", error: "e".repeat(300) });
  // script mods (#284): its own bundle, the bridge with the page forced to its own, the runtime and the frame
  seen = [];
  assert.equal((await ask(CAL, "/mods/app/calendar.js?level=sandbox", { headers: { Origin: CAL_O } })).status, 200);
  assert.equal(seen.at(-1).url, "/mods/app/calendar.js?level=sandbox");
  assert.equal((await ask(CAL, "/mods/app/photos.js", { headers: { Origin: CAL_O } })).status, 404);
  seen = [];
  const br = await ask(CAL, "/api/mods/bridge", { method: "POST", headers: { Origin: CAL_O }, body: JSON.stringify({ mod: "m", page: "home", get: "battery" }) });
  assert.equal(br.status, 200);
  assert.deepEqual(JSON.parse(seen[0].body), { mod: "m", page: "app:calendar", get: "battery" });
  assert.equal((await ask(CAL, "/api/mods/bridge", { headers: { Origin: CAL_O } })).status, 405);
  const rt = await ask(CAL, "/mods.js", { headers: { Origin: CAL_O } });
  assert.equal(rt.status, 200);
  assert.match(rt.text, /__phoneModsReload/);
  const fr = await ask(CAL, "/mods-frame.html", { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" } });
  assert.equal(fr.status, 200);
  assert.equal(fr.headers["content-security-policy"], `frame-ancestors http://127.0.0.1:${process.env.PORT || 7777} ${CAL_O}`);
  assert.doesNotMatch(fr.text, /app-bridge\.js/, "the frame is served as it is");
  // the rest of /api/mods stays closed to apps
  for (const p of ["/api/mods", "/api/mods/notes-title/options", "/api/mods/x/enable"]) assert.equal((await ask(CAL, p, { method: "POST", headers: { Origin: CAL_O }, body: "{}" })).status, 403, p);
  // from another origin: refused before anything
  assert.equal((await ask(CAL, "/api/mods/health", { method: "POST", headers: { Origin: `http://photos.localhost:${PORT}` }, body: "{}" })).status, 403);
});

test("the base families are narrowed: no appearance change, home or back only, web links only", async () => {
  const post = (p, b) => ask(CAL, p, { method: "POST", headers: { Origin: CAL_O, "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await post("/api/appearance", { theme: "x" })).status, 403);
  assert.equal((await ask(CAL, "/api/appearance", { headers: { Origin: CAL_O } })).status, 200);
  assert.equal((await post("/api/navigate", { view: "settings", section: "security" })).status, 403);
  assert.equal((await post("/api/navigate", { view: "home" })).status, 200);
  // its own Location and Notifications pages in Settings, not another app's
  assert.equal((await post("/api/navigate", { view: "settings", section: "location", app: "calendar" })).status, 200);
  assert.equal((await post("/api/navigate", { view: "settings", section: "notifications", app: "phone-calendar" })).status, 200);
  assert.equal((await post("/api/navigate", { view: "settings", section: "location", app: "weather" })).status, 403);
  assert.equal((await post("/api/navigate", { view: "settings", section: "notifications", app: "phone-messages" })).status, 403);
  assert.equal((await post("/api/open", { url: "file:///etc/passwd" })).status, 403);
  assert.equal((await post("/api/open", { url: "https://example.com" })).status, 200);
});

test("hand-offs: Phone opens Messages with a number only, Phone and Messages open Settings > Cellular; cellular is read-only", async () => {
  const PH = `phone.localhost:${PORT}`, PH_O = `http://phone.localhost:${PORT}`;
  const post = (host, origin, p, b) => ask(host, p, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(b) });
  const ph = (p, b) => post(PH, PH_O, p, b);
  assert.equal((await ph("/api/navigate", { view: "app", app: "messages", link: "to=%2B15550102020" })).status, 200);
  assert.equal((await ph("/api/navigate", { view: "app", app: "messages", link: "to=55512" })).status, 200);
  for (const link of ["to=%2B1555&body=hi", "thread=t123", "to=x", "", "to=%2B1555;send"]) assert.equal((await ph("/api/navigate", { view: "app", app: "messages", link })).status, 403, link);
  assert.equal((await ph("/api/navigate", { view: "app", app: "messages", link: "to=5551212", thread: "t1" })).status, 403);
  assert.equal((await ph("/api/navigate", { view: "app", app: "agents", link: "to=5551212" })).status, 403);
  assert.equal((await post(CAL, CAL_O, "/api/navigate", { view: "app", app: "messages", link: "to=5551212" })).status, 403);   // only Phone
  assert.equal((await ph("/api/navigate", { view: "settings", section: "mobile" })).status, 200);
  assert.equal((await ph("/api/navigate", { view: "settings", section: "security" })).status, 403);
  assert.equal((await post(CAL, CAL_O, "/api/navigate", { view: "settings", section: "mobile" })).status, 403);
  // the cellular family: GET only
  assert.equal((await ask(PH, "/api/cellular", { headers: { Origin: PH_O } })).status, 200);
  for (const p of ["/api/cellular/radio", "/api/cellular/fake", "/api/cellular/calls"]) assert.equal((await ph(p, { on: false })).status, 403, p);
  assert.equal(A.filterEvent({ type: "cellular" }, "phone", A.families({ api: ["cellular"] })), true);
  assert.equal(A.filterEvent({ type: "cellular" }, "calendar", A.families({ api: ["calendar"] })), false);
});

test("events: the app sees its own families, its reloads and the appearance, not the chat or notifications", async () => {
  const r = await ask(CAL, "/api/events", { headers: { Origin: CAL_O } });
  const evs = r.text.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)));
  assert.deepEqual(evs.map((e) => e.type + (e.path ? ":" + e.path : "")), ["calendar", "reload:apps/calendar/app.js", "appearance"]);
  assert.match(r.text, /: ping/);
  assert.equal(A.filterEvent({ type: "photos" }, "photos", A.families({ api: ["photos"] })), true);
  assert.equal(A.filterEvent({ type: "turn" }, "photos", A.families({ api: ["photos"] })), false);
});

test("manifests: each built-in in-page app lists the families its code calls", () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "apps");
  for (const id of fs.readdirSync(root)) {
    const m = A.pageApp(id);
    if (!m) continue;
    const used = new Set();
    for (const f of fs.readdirSync(path.join(root, id)).filter((f) => /\.(js|html)$/.test(f)))
      for (const x of fs.readFileSync(path.join(root, id, f), "utf8").matchAll(/\/api\/([a-z0-9-]+)/g)) used.add(x[1]);
    const fams = A.families(m);
    for (const u of used) assert.ok(fams.has(u), `${id} calls /api/${u} but its manifest does not list it`);
  }
});

test("storage: what the shell hands an app on its first open (its prefix, its tab, its manifest's extras)", () => {
  assert.deepEqual(A.storageOf("weather"), ["weather.", "pk.tab./apps/weather/", "reduceMotion"]);
  assert.deepEqual(A.storageOf("calendar"), ["calendar.", "pk.tab./apps/calendar/", "cal."]);
  assert.deepEqual(A.storageOf("notes"), ["notes.", "pk.tab./apps/notes/", "notes2."]);
  assert.deepEqual(A.storageOf("agents"), []);
  assert.deepEqual(A.storageOf("youtube"), []);
});

test("a gzipped answer keeps its Content-Encoding through the app origin (#319 Maps tiles)", async () => {
  const MAPS = `gzfixture.localhost:${PORT}`;   // any in-page app with the maps family
  const r = await new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port: PORT, path: "/api/maps/v/14/2610/6316.pbf",
      headers: { Host: MAPS, Origin: `http://${MAPS}`, "Sec-Fetch-Site": "same-origin" } }, (res) => {
      const parts = []; res.on("data", (c) => parts.push(c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-encoding"], "gzip");
  assert.equal(zlib.gunzipSync(r.body).toString(), "tile bytes");
});
