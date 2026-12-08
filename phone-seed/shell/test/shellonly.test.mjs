// #135: the "shell only" routes (passwords, automations) refuse every way an app page can reach them, with app
// origins on. server.mjs decides the caller with appport.shellCaller(req, peer) and passes "shell" or "other" to the
// routes; here the same decision runs against the requests an app can make, with the peer check (phone-shell's
// WebKit, by socket owner) answering yes every time: an app page runs in that same WebKit, so the peer check alone
// never tells it apart. node --test shell/test/shellonly.test.mjs   (Mac or phone)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "shellonly-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR, "phone-api-token"), "a".repeat(64) + "\n");
delete process.env.PHONE_APP_ORIGINS;     // the default: on

// A stand-in for phone-server: decides the caller like server.mjs and runs the real routes with it.
const peer = () => true;
let A;
const P = await import("../passwords.mjs");
const AU = await import("../automations.mjs");
const auth = { confirm: async () => ({ confirmed: true, method: "fingerprint", token: "t" }), consume: () => true };
P.init({ auth, kekFor: async () => null, isLocked: () => false, unlockedAt: () => 0, log: () => {}, now: () => 1e12,
  file: path.join(TMP, "vault.json") });
AU.init({ dir: path.join(TMP, "auto"), stateFile: path.join(TMP, "auto-state.json"), auth, isLocked: () => false, log: () => {},
  now: () => 1e12, sleep: async () => {}, read: async () => ({}), act: async () => ({ ok: true }) });
fs.mkdirSync(path.join(TMP, "auto"), { recursive: true });

const SPEC = { name: "Quiet", when: { time: "22:00" }, do: [{ dnd: true }] };
async function route(req, p) {
  const from = A.shellCaller(req, peer) ? "shell" : "other";
  if (p.startsWith("/api/passwords")) return { from, r: await P.handle(p, "POST", {}, null, { from }) };
  return { from, r: await AU.handle(p, "POST", { spec: SPEC }, null, { from }) };
}
const shellSrv = http.createServer((req, res) => {
  req.resume();
  req.on("end", async () => {
    if (A.enabled() && A.crossSiteNav(req)) { res.writeHead(403); return res.end(JSON.stringify({ ok: false, nav: true })); }
    if (req.url.startsWith("/api/messages")) { res.writeHead(200); return res.end(JSON.stringify({ app: A.appCaller(req), shell: A.shellCaller(req, peer) })); }
    const out = await route(req, req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => shellSrv.listen(0, "127.0.0.1", r));
process.env.PORT = String(shellSrv.address().port);     // appport reads the shell's port at import
const probe = http.createServer(); await new Promise((r) => probe.listen(0, "127.0.0.1", r));
process.env.PHONE_APP_PORT = String(probe.address().port); probe.close();
A = await import("../appport.mjs");
const AP = A;
const appSrv = AP.start({ fromShell: () => true });
await new Promise((r) => (appSrv.listening ? r() : appSrv.once("listening", r)));
test.after(() => { appSrv.close(); shellSrv.close(); setTimeout(() => process.exit(), 100); });

const SHELL_O = `http://127.0.0.1:${process.env.PORT}`;
const send = (port, host, p, headers = {}) => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, method: "POST", path: p, headers: { Host: host, "Content-Type": "application/json", ...headers } }, (res) => {
    const parts = []; res.on("data", (c) => parts.push(c));
    res.on("end", () => { const t = Buffer.concat(parts).toString(); let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ } resolve({ status: res.statusCode, json: j }); });
  });
  req.end("{}");
});
const ROUTES = ["/api/passwords/items", "/api/passwords/reveal", "/api/passwords/session", "/api/automations/save"];
const refused = (r) => r.status === 403 || (r.json && r.json.from === "other" && r.json.r && r.json.r.code === "caller");

test("on by default", () => { assert.equal(A.enabled(), true); });

test("the shell's own page is the shell (the control)", async () => {
  for (const p of ROUTES) {
    const r = await send(shellSrv.address().port, `127.0.0.1:${process.env.PORT}`, p, { Origin: SHELL_O, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors" });
    assert.equal(r.json.from, "shell", p);
  }
});

test("an app's fetch from its own origin straight to the shell's port is not the shell", async () => {
  for (const p of ROUTES) {
    const r = await send(shellSrv.address().port, `127.0.0.1:${process.env.PORT}`, p,
      { Origin: "http://calendar.localhost:7778", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors" });
    assert.ok(refused(r), p);
  }
});

test("an app frame navigated (or a form posted) onto the shell's port is refused, Origin or not", async () => {
  for (const p of ROUTES) for (const o of [{}, { Origin: "null" }, { Origin: "http://calendar.localhost:7778" }]) {
    const r = await send(shellSrv.address().port, `127.0.0.1:${process.env.PORT}`, p,
      { ...o, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" });
    assert.equal(r.status, 403, p + " " + JSON.stringify(o));
  }
  // the call itself, without the request-level gate: still not the shell
  assert.equal(A.shellCaller({ headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } }, peer), false);
  assert.equal(A.shellCaller({ headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "nested-navigate" } }, peer), false);
});

test("an app's request passed on by its own port carries X-Phone-App and is never the shell", async () => {
  // an agent-built app may declare any family in its manifest; give the check the worst case directly
  for (const p of ROUTES) {
    const r = await route({ headers: { "x-phone-app": "calendar", origin: undefined } }, p);
    assert.equal(r.from, "other", p);
    assert.equal(r.r.code, "caller", p);
  }
  // and a built-in app on its port: the family is not even passed on
  for (const p of ROUTES) {
    const r = await send(AP.APP_PORT, `calendar.localhost:${AP.APP_PORT}`, p, { Origin: `http://calendar.localhost:${AP.APP_PORT}`, "Sec-Fetch-Site": "same-origin" });
    assert.equal(r.status, 403, p);
    assert.equal(r.json.code, "app-api", p);
  }
});

test("a top-level load the owner opens (Sec-Fetch-Site none) and old clients without the headers still count", () => {
  assert.equal(A.shellCaller({ headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" } }, peer), true);
  assert.equal(A.shellCaller({ headers: {} }, peer), true);
  assert.equal(A.shellCaller({ headers: {} }, () => false), false);
  assert.equal(A.crossSiteNav({ headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" } }), false);   // Chromium's theme.css, the extension's fetches
});

test("the Messages app keeps its conversations on its own origin, by the port's key, not by X-Phone-App alone", async () => {
  const r = await send(AP.APP_PORT, `messages.localhost:${AP.APP_PORT}`, "/api/messages/threads", { Origin: `http://messages.localhost:${AP.APP_PORT}`, "Sec-Fetch-Site": "same-origin" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { app: "messages", shell: false });
  // a token holder (an agent, a script) naming the app, with a made-up key or none
  const spoof = await send(shellSrv.address().port, `127.0.0.1:${process.env.PORT}`, "/api/messages/threads", { "X-Phone-App": "messages", "X-Phone-App-Key": "0".repeat(48) });
  assert.deepEqual(spoof.json, { app: null, shell: false });
  assert.equal(A.appCaller({ headers: { "x-phone-app": "messages" } }), null);
  // another app never gets the Messages app's name: the port names the app from its own host
  const other = await send(AP.APP_PORT, `notes.localhost:${AP.APP_PORT}`, "/api/messages/threads", { Origin: `http://notes.localhost:${AP.APP_PORT}`, "Sec-Fetch-Site": "same-origin", "X-Phone-App": "messages" });
  assert.equal(other.status, 403);
});

test("Agents and Mods stay on the shell's origin; every other built-in in-page app gets its own", () => {
  for (const id of ["agents", "mods"]) assert.equal(A.pageApp(id), null, id);
  for (const id of ["calendar", "camera", "maps", "messages", "notes", "phone", "photos", "share", "weather"]) assert.ok(A.pageApp(id), id);
});
