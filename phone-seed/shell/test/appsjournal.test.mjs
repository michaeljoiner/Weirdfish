// Undo of an agent turn takes away the apps it made and puts back the ones it changed (board #75): USER_APPS_DIR
// (~/.local/share/phone/apps) is outside the snapshots, so shell/appsjournal.mjs keeps them.
// node --test shell/test/appsjournal.test.mjs   HOME is a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aj-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
delete process.env.PHONE_USER_APPS_DIR;
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const U = await import("../util.mjs");
const J = await import("../appsjournal.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

const APPS = U.USER_APPS_DIR;
const removed = [];
J.setRemover(async (id) => { removed.push(id); fs.rmSync(path.join(APPS, id), { recursive: true, force: true }); return { ok: true }; });
function makeApp(id, files = {}) {
  const dir = path.join(APPS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id, name: id }));
  for (const [f, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); }
}
const read = (id, f) => fs.readFileSync(path.join(APPS, id, f), "utf8");
const has = (id, f = "manifest.json") => fs.existsSync(path.join(APPS, id, f));

test("an app the turn built is removed on undo; the owner's other apps stay", async () => {
  makeApp("notes-plus", { "index.html": "<p>mine</p>" });
  J.pre("t20261206-100000-1");
  makeApp("focus-timer", { "index.html": "<p>timer</p>", "app.js": "1", "icons/icon.svg": "<svg/>" });
  assert.deepEqual(J.post("t20261206-100000-1"), ["focus-timer"]);
  assert.deepEqual(J.names("t20261206-100000-1"), ["focus-timer"]);
  const r = await J.undo("t20261206-100000-1");
  assert.deepEqual(r, { removed: ["focus-timer"], restored: [], kept: [] });
  assert.deepEqual(removed, ["focus-timer"]);
  assert.equal(has("focus-timer"), false);
  assert.equal(read("notes-plus", "index.html"), "<p>mine</p>");
  assert.deepEqual(J.names("t20261206-100000-1"), [], "undone: nothing left to list");
  assert.deepEqual(await J.undo("t20261206-100000-1"), { removed: [], restored: [], kept: [] }, "a second undo does nothing");
});

test("an app the turn edited comes back byte for byte: changed, added and deleted files", async () => {
  makeApp("weather2", { "index.html": "old", "style.css": "a{}", "data/keep.json": "[1]" });
  J.pre("t20261206-100100-1");
  fs.writeFileSync(path.join(APPS, "weather2", "index.html"), "new");
  fs.writeFileSync(path.join(APPS, "weather2", "extra.js"), "x");
  fs.rmSync(path.join(APPS, "weather2", "style.css"));
  assert.deepEqual(J.post("t20261206-100100-1"), ["weather2"]);
  const r = await J.undo("t20261206-100100-1");
  assert.deepEqual(r, { removed: [], restored: ["weather2"], kept: [] });
  assert.equal(read("weather2", "index.html"), "old");
  assert.equal(read("weather2", "style.css"), "a{}");
  assert.equal(read("weather2", "data/keep.json"), "[1]");
  assert.equal(has("weather2", "extra.js"), false);
});

test("an app the turn deleted comes back", async () => {
  makeApp("sketch", { "index.html": "draw" });
  J.pre("t20261206-100200-1");
  fs.rmSync(path.join(APPS, "sketch"), { recursive: true });
  assert.deepEqual(J.post("t20261206-100200-1"), ["sketch"]);
  assert.deepEqual((await J.undo("t20261206-100200-1")).restored, ["sketch"]);
  assert.equal(read("sketch", "index.html"), "draw");
});

test("an app changed again after the turn is kept and reported", async () => {
  J.pre("t20261206-100300-1");
  makeApp("todo", { "index.html": "v1" });
  J.post("t20261206-100300-1");
  fs.writeFileSync(path.join(APPS, "todo", "index.html"), "owner edit");   // later, by the owner
  const r = await J.undo("t20261206-100300-1");
  assert.deepEqual(r, { removed: [], restored: [], kept: ["todo"] });
  assert.equal(read("todo", "index.html"), "owner edit");
});

test("a turn that touched no app leaves no journal; node_modules does not count", async () => {
  makeApp("big", { "index.html": "x" });
  J.pre("t20261206-100400-1");
  fs.mkdirSync(path.join(APPS, "big", "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(APPS, "big", "node_modules", "dep", "i.js"), "1");
  fs.writeFileSync(path.join(APPS, "loose.json"), "{}");   // a per-app data file at the top, not an app
  assert.deepEqual(J.post("t20261206-100400-1"), []);
  assert.deepEqual(J.names("t20261206-100400-1"), []);
  assert.equal(fs.existsSync(path.join(U.STATE_DIR, "turn-apps", "t20261206-100400-1")), false);
});

test("the copies of untouched apps are dropped at the end of the turn", () => {
  J.pre("t20261206-100500-1");
  const before = path.join(U.STATE_DIR, "turn-apps", "t20261206-100500-1", "before");
  assert.ok(fs.existsSync(path.join(before, "notes-plus", "index.html")), "copied aside at the start");
  makeApp("clock2", { "index.html": "c" });
  J.post("t20261206-100500-1");
  assert.deepEqual(fs.readdirSync(before), [], "only apps the turn changed keep a copy (clock2 is new: nothing to copy)");
});

test("the journal survives a server restart mid-turn (pre.json on disk)", async () => {
  J.pre("t20261206-100600-1");
  const J2 = await import("../appsjournal.mjs?restart");   // a fresh module, as after a restart
  makeApp("pomodoro", { "index.html": "p" });
  assert.deepEqual(J2.post("t20261206-100600-1"), ["pomodoro"]);
  assert.deepEqual(J.names("t20261206-100600-1"), ["pomodoro"]);
});

test("bad turn ids are refused", async () => {
  assert.equal(J.pre("../x"), 0);
  assert.deepEqual(J.post("../x"), []);
  assert.deepEqual(J.names("../x"), []);
  assert.deepEqual(await J.undo("../x"), { removed: [], restored: [], kept: [] });
});
