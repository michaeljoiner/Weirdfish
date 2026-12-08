// #309: an app made on the phone asks the owner once before it uses private data; built-in apps never ask.
// app-access.mjs on its own, then through the app port (appport.mjs) with a stand-in shell server behind it.
// node --test shell/test/app-access.test.mjs   (Mac or phone)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "app-access-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
delete process.env.PHONE_USER_APPS_DIR; delete process.env.PHONE_APP_ORIGINS;
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR, "phone-api-token"), "a".repeat(64) + "\n");
// an owner-made app: Photos and Notes in its manifest, and weather (not private)
const APPDIR = path.join(process.env.HOME, ".local/share/phone/apps/s309");
fs.mkdirSync(APPDIR, { recursive: true });
fs.writeFileSync(path.join(APPDIR, "manifest.json"), JSON.stringify({ name: "Test 309", api: ["photos", "notes", "weather"] }));
fs.writeFileSync(path.join(APPDIR, "index.html"), "<!doctype html><p>s309</p>");

const util = await import("../util.mjs");
const events = [];
util.setBroadcast((e) => events.push(e));
const X = await import("../app-access.mjs");
const lastAsk = () => events.filter((e) => e.type === "app-access-ask" && e.ask).pop()?.ask;
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

test("one sheet names every private family the app declares; Allow covers them all", async () => {
  const p = X.check("u1", "photos", { name: "U1", declared: ["photos", "notes", "weather", "events"] });
  await tick();
  const a = lastAsk();
  assert.deepEqual(a.fams, ["photos", "notes"]);
  assert.deepEqual(a.labels, ["Photos", "Notes"]);
  assert.equal(a.name, "U1");
  assert.equal(X.answer(a.id, "allow").ok, true);
  assert.deepEqual(await p, { allowed: true, how: "allow" });
  const n = events.length;
  assert.equal((await X.check("u1", "notes", { declared: ["photos", "notes"] })).allowed, true);
  assert.equal(events.length, n, "no second sheet");
  assert.equal(X.allowedNow("u1", "photos"), true);
  assert.equal(X.allowedNow("u1", "weather"), true, "not private, never asked");
});

test("Don't allow is kept; a family added to the manifest later asks again, for itself only", async () => {
  const p = X.check("u2", "contacts", { declared: ["contacts"] });
  await tick();
  X.answer(lastAsk().id, "deny");
  assert.deepEqual(await p, { allowed: false, how: "deny" });
  assert.equal((await X.check("u2", "contacts")).allowed, false);
  const q = X.check("u2", "calls", { declared: ["contacts", "calls"] });
  await tick();
  assert.deepEqual(lastAsk().fams, ["calls"]);
  X.answer(lastAsk().id, "allow");
  assert.equal((await q).allowed, true);
  assert.equal(X.decide("u2", "contacts"), "deny");
});

test("two requests share one sheet; an unanswered sheet refuses and remembers nothing", async () => {
  const before = events.filter((e) => e.ask).length;
  const a = X.check("u3", "files", { declared: ["files"], timeoutMs: 40 });
  const b = X.check("u3", "files", { declared: ["files"], timeoutMs: 40 });
  assert.deepEqual(await a, { allowed: false, how: "timeout" });
  assert.deepEqual(await b, { allowed: false, how: "timeout" });
  assert.equal(events.filter((e) => e.ask).length, before + 1);
  assert.equal(X.decide("u3", "files"), "ask");
  assert.ok(events.some((e) => e.type === "app-access-ask" && e.done && e.choice === null));
});

test("Settings: list, switch one family, Ask again forgets; the answers are on disk", () => {
  const l = X.list();
  const u1 = l.apps.find((x) => x.id === "u1");
  assert.deepEqual(u1.fams.map((f) => [f.fam, f.access]), [["photos", "allow"], ["notes", "allow"]]);
  assert.equal(X.set("u1", { fam: "notes", access: "deny" }).ok, true);
  assert.equal(X.allowedNow("u1", "notes"), false);
  assert.equal(X.set("u1", { fam: "location", access: "allow" }).ok, false, "location has its own question");
  assert.equal(X.set("u1", { access: "maybe" }).ok, false);
  const disk = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".local/share/phone/app-access.json"), "utf8"));
  assert.equal(disk.apps.u1.fams.notes, "deny");
  assert.equal(X.set("u1", { access: "ask" }).ok, true);
  assert.equal(X.decide("u1", "photos"), "ask");
  assert.ok(!X.list().apps.some((x) => x.id === "u1"));
});

// ---- through the app port ----
const seen = [];
const shellSrv = http.createServer((req, res) => {
  seen.push({ url: req.url, app: req.headers["x-phone-app"] });
  req.resume();
  req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); });
});
await new Promise((r) => shellSrv.listen(0, "127.0.0.1", r));
process.env.PORT = String(shellSrv.address().port);
const probe = http.createServer(); await new Promise((r) => probe.listen(0, "127.0.0.1", r));
process.env.PHONE_APP_PORT = String(probe.address().port); probe.close();
const A = await import("../appport.mjs");
const appSrv = A.start({ fromShell: () => true });
await new Promise((r) => (appSrv.listening ? r() : appSrv.once("listening", r)));
test.after(() => { appSrv.close(); shellSrv.close(); setTimeout(() => process.exit(), 100); });

const get = (id, p) => new Promise((resolve) => {
  const o = `http://${id}.localhost:${A.APP_PORT}`;
  http.get({ host: "127.0.0.1", port: A.APP_PORT, path: p, headers: { Host: `${id}.localhost:${A.APP_PORT}`, Origin: o, "Sec-Fetch-Site": "same-origin" } }, (res) => {
    const parts = []; res.on("data", (c) => parts.push(c));
    res.on("end", () => { let j = null; try { j = JSON.parse(Buffer.concat(parts).toString()); } catch { /* not JSON */ } resolve({ status: res.statusCode, json: j }); });
  });
});

test("an owner-made app waits for the owner: Don't allow refuses, Allow passes it on", async () => {
  assert.ok(A.pageApp("s309"));
  const n = seen.length;
  const p = get("s309", "/api/photos/list");
  await tick(80);
  const a = lastAsk();
  assert.equal(a.app, "s309"); assert.equal(a.name, "Test 309"); assert.deepEqual(a.fams, ["photos", "notes"]);
  assert.equal(seen.length, n, "nothing reaches the server while the sheet is up");
  X.answer(a.id, "deny");
  const r = await p;
  assert.equal(r.status, 403); assert.equal(r.json.code, "app-permission");
  assert.equal((await get("s309", "/api/notes/list")).status, 403, "Don't allow covered Notes too");
  assert.equal((await get("s309", "/api/weather")).status, 200, "weather is not private");
  X.set("s309", { fam: "photos", access: "allow" });
  assert.equal((await get("s309", "/api/photos/list")).status, 200);
  assert.equal(seen.at(-1).app, "s309");
});

test("built-in apps are never asked", async () => {
  const n = events.filter((e) => e.ask).length;
  assert.equal((await get("photos", "/api/photos/list")).status, 200);
  assert.equal((await get("notes", "/api/notes/list")).status, 200);
  assert.equal(events.filter((e) => e.ask).length, n);
});

test("PHONE_APP_ACCESS=0 turns the asking off", async () => {
  X.set("s309", { access: "ask" });
  process.env.PHONE_APP_ACCESS = "0";
  try { assert.equal((await get("s309", "/api/notes/list")).status, 200); }
  finally { delete process.env.PHONE_APP_ACCESS; }
});
