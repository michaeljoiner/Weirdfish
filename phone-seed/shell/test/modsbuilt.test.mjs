// Patch mods served (#272): shell/mods.mjs builds the enabled patch mods onto stock and the file handlers ask
// mods.patched(path) before the stock file. node --test shell/test/modsbuilt.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsbuilt-test-"));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_DIR = DIR;
process.env.PHONE_MODS_STOCK_DIR = STOCK;
process.env.PHONE_MODS_APPS_DIR = path.join(STOCK, "apps");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
process.env.PHONE_MODS_RESTART_MS = "50";
const lines = (...a) => a.join("\n") + "\n";
const APP = lines("// home", "const a = 1;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;", "const e = 5;", "export { draw };");
const put = (rel, text) => { const f = path.join(STOCK, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
put("shell/ui/app.js", APP);
put("shell/ui/overlay.js", "const shade = 1;\n");
put("shell/updates.mjs", "export const u = 1;\n");
put("shell/weather.mjs", "export const w = 1;\n");
put("shell/motion.py", "SPEED = 1\n");
put("shell/btpair.py", "IDLE = 1\n");
put("shell/audio_probe.py", "PROBE = 1\n");
put("hypr/hyprland.lua", "hl.env(\"A\", \"1\")\n");
put("apps/notes/index.html", "<!doctype html>");
put("apps/notes/app.js", "const notes = 1;\n");

const M = await import("../mods.mjs");
const MP = await import("../modpatch.mjs");
const events = [];
(await import("../util.mjs")).setBroadcast((ev) => events.push(ev));
const sub = (s, a, b) => { assert.ok(s.includes(a), a); return s.replace(a, b); };

// A patch mod as `phone-mod make patch` will leave it, approved by the owner.
async function makePatch(id, files, { created = "2026-11-21T00:00:00.000Z", approve = true, enabled = true } = {}) {
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const w = await MP.writePart(dir, files);
  assert.ok(w.ok, w.error);
  const man = { format: 2, id, name: id, enabled, created, updated: created, parts: [{ kind: "patch" }] };
  if (approve) man.approved = { hash: M.contentHash({ id, bundle: man.parts, css: "" }), at: created, method: "tap" };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(man));
}
const bump = (rel, text) => { put(rel, text); const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(STOCK, rel), t, t); };

test("a patch on page files is served in place of stock; other paths and the stock look get stock", async () => {
  const changed = sub(APP, "const b = 2;", "const b = 20;");
  await makePatch("bigger-b", { "shell/ui/app.js": { base: APP, changed } });
  M.load();
  await M.patchesBuilt();
  assert.equal(M.get("bigger-b").mod.enabled, true);
  const p = await M.patched("shell/ui/app.js");
  assert.equal(p.body.toString(), changed);
  assert.match(p.etag, /^"p-[0-9a-f]{12}-\S+"$/);
  assert.deepEqual(p.ids, ["bigger-b"]);
  assert.equal(fs.readFileSync(path.join(DIR, ".built", "shell/ui/app.js"), "utf8"), changed);
  assert.equal(fs.readFileSync(path.join(STOCK, "shell/ui/app.js"), "utf8"), APP, "stock is never written");
  for (const rel of ["shell/ui/overlay.js", "shell/updates.mjs", "shell/ui/../ui/app.js", "/shell/ui/app.js", ""]) assert.equal(await M.patched(rel), null, rel);
  M.setStock(true);
  await M.patchesBuilt();
  assert.equal(await M.patched("shell/ui/app.js"), null);
  assert.ok(events.some((e) => e.type === "reload" && e.path === "shell/ui/app.js"), "the page reloads into stock");
  M.setStock(false);
  await M.patchesBuilt();
  assert.equal((await M.patched("shell/ui/app.js")).body.toString(), changed);
  fs.writeFileSync(path.join(DIR, "STOCK"), "");
  assert.equal(await M.patched("shell/ui/app.js"), null, "the STOCK file wins at once");
  fs.rmSync(path.join(DIR, "STOCK"));
  // switched off: stock again, and the page is told
  events.length = 0;
  M.setEnabled("bigger-b", false);
  await M.patchesBuilt();
  assert.equal(await M.patched("shell/ui/app.js"), null);
  assert.deepEqual(events.filter((e) => e.type === "reload").map((e) => e.path), ["shell/ui/app.js"]);
  // a patch mod is changed through phone-mod make patch, not saved or copied here
  assert.equal((await M.save({ id: "bigger-b", css: "a {}" })).ok, false);
  assert.equal((await M.duplicate("bigger-b")).ok, false);
  M.remove("bigger-b");
});

test("stale stock: a changed stock file is built again before it is served (fitted, OK kept) or the mod goes off", async () => {
  put("shell/ui/app.js", APP);
  await makePatch("fit", { "shell/ui/app.js": { base: APP, changed: sub(APP, "const b = 2;", "const b = 20;") } });
  M.load();
  await M.patchesBuilt();
  assert.match((await M.patched("shell/ui/app.js")).body.toString(), /const b = 20;/);
  // the OS changes other lines (an update, phone-push): the next serve has both
  const os1 = sub(APP, "const e = 5;", "const e = 50;");
  bump("shell/ui/app.js", os1);
  events.length = 0;
  const p = await M.patched("shell/ui/app.js");
  assert.equal(p.body.toString(), sub(os1, "const b = 2;", "const b = 20;"));
  const m = M.get("fit").mod;
  assert.equal(m.enabled, true);
  assert.ok(m.fitted && m.fitted.at);
  assert.equal(m.needsOk, false, "a clean rebase keeps the owner's OK");
  assert.equal(MP.readPart(path.join(DIR, "fit")).files["shell/ui/app.js"].base, os1);
  assert.ok(events.some((e) => e.type === "reload" && e.path === "shell/ui/app.js"));
  // the OS changes the mod's own line: switched off with the reason, stock served
  bump("shell/ui/app.js", sub(os1, "const b = 2;", "const b = 3;"));
  assert.equal(await M.patched("shell/ui/app.js"), null);
  await M.patchesBuilt();
  const off = M.get("fit").mod;
  assert.equal(off.enabled, false);
  assert.match(off.suspended.reason, /^The OS update changed the same lines of the home screen's code \(app\.js\) that this mod changes\.$/);
  // the OS takes the very change: switched off as absorbed, no warning
  put("shell/ui/app.js", APP);
  M.remove("fit");
  await makePatch("took", { "shell/ui/app.js": { base: APP, changed: sub(APP, "const c = 3;", "const c = 30;") } });
  M.load();
  await M.patchesBuilt();
  bump("shell/ui/app.js", sub(APP, "const c = 3;", "const c = 30;"));
  assert.equal(await M.patched("shell/ui/app.js"), null);
  await M.patchesBuilt();
  assert.equal(M.get("took").mod.enabled, false);
  assert.equal(M.get("took").mod.suspended.reason, "The OS now includes this change");
  M.remove("took");
  put("shell/ui/app.js", APP);
});

test("page and server files run, native ones not yet; no OK, no build; apps files are served on the app port's lookup", async () => {
  // level C on a program that bin/phone-launch doesn't start yet (#275): listed, not applied
  await makePatch("server", { "shell/btpair.py": { base: "IDLE = 1\n", changed: "IDLE = 2\n" } });
  await makePatch("unasked", { "shell/ui/overlay.js": { base: "const shade = 1;\n", changed: "const shade = 2;\n" } }, { approve: false });
  await makePatch("notes", { "apps/notes/app.js": { base: "const notes = 1;\n", changed: "const notes = 2;\n" } });
  M.load();
  await M.patchesBuilt();
  const l = M.list().mods;
  assert.deepEqual(l.find((m) => m.id === "server").unsupported, ["patch"]);
  assert.equal(l.find((m) => m.id === "server").enabled, false);
  assert.equal(l.find((m) => m.id === "unasked").enabled, false);
  assert.equal(M.setEnabled("unasked", true).code, "needs-ok");
  assert.equal(await M.patched("shell/ui/overlay.js"), null);
  assert.equal((await M.patched("apps/notes/app.js")).body.toString(), "const notes = 2;\n");
  for (const id of ["server", "unasked", "notes"]) M.remove(id);
});

test("a server patch (level B) is built with its manifest for the loader and asks for one restart", async () => {
  const restarts = [];
  M.serverDeps.restart = (why) => restarts.push(why);
  await makePatch("srv", { "shell/weather.mjs": { base: "export const w = 1;\n", changed: "export const w = 2;\n" } });
  M.load();
  await M.patchesBuilt();
  assert.equal(await M.patched("shell/weather.mjs"), null, "never served over HTTP");
  const man = JSON.parse(fs.readFileSync(path.join(DIR, ".built/.manifest.json"), "utf8"));
  const e = man.files["shell/weather.mjs"];
  const st = fs.statSync(path.join(STOCK, "shell/weather.mjs"));
  assert.equal(e.size, st.size); assert.equal(e.mtimeMs, st.mtimeMs); assert.deepEqual(e.ids, ["srv"]);
  assert.equal(fs.readFileSync(path.join(DIR, ".built/shell/weather.mjs"), "utf8"), "export const w = 2;\n");
  assert.equal(M.list().server.restart, "server patches from srv");
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(restarts, ["server patches from srv"]);
  // the loader runs it now: nothing more to restart
  globalThis.__phoneModsLoader = { loaded: { "shell/weather.mjs": e.sha }, ids: ["srv"], why: "" };
  M.load();
  await M.patchesBuilt();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(restarts.length, 1);
  assert.deepEqual(M.list().server.loaded, ["shell/weather.mjs"]);
  // the start guard left it out: switched off with the reason, the fallback cleared from boot.json
  fs.writeFileSync(path.join(DIR, "boot.json"), JSON.stringify({ key: "k", fails: 0, fallback: { ids: ["srv"], reason: "the phone's server did not start with it" } }));
  globalThis.__phoneModsLoader = { loaded: {}, ids: [], why: "start guard", fallback: { ids: ["srv"], reason: "the phone's server did not start with it" } };
  M.load();
  assert.equal(M.get("srv").mod.enabled, false);
  assert.match(M.get("srv").mod.suspended.reason, /server did not start with it/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, "boot.json"), "utf8")).fallback, undefined);
  await M.patchesBuilt();
  await new Promise((r) => setTimeout(r, 150));
  delete globalThis.__phoneModsLoader;
  M.serverDeps.restart = null;
  M.remove("srv");
  await M.patchesBuilt();
});

test("a launched program's patch (level C) is built for bin/phone-launch, restarts its unit once, and the start guard turns it off", async () => {
  const restarts = [];
  M.launchDeps.restart = (unit, why) => restarts.push([unit, why]);
  await makePatch("faster", { "shell/motion.py": { base: "SPEED = 1\n", changed: "SPEED = 2\n" } });
  M.load();
  await M.patchesBuilt();
  assert.equal(M.get("faster").mod.enabled, true);
  assert.equal(await M.patched("shell/motion.py"), null, "never served over HTTP");
  const man = JSON.parse(fs.readFileSync(path.join(DIR, ".built/.manifest.json"), "utf8"));
  assert.deepEqual(man.files["shell/motion.py"].ids, ["faster"]);
  assert.equal(fs.readFileSync(path.join(DIR, ".built/shell/motion.py"), "utf8"), "SPEED = 2\n");
  assert.deepEqual(M.list().server.launchRestart, ["phone-shell.service"]);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(restarts, [["phone-shell.service", "the home screen: patches from faster changed"]]);
  // the same build again (a server start): nothing to restart
  M.load();
  await M.patchesBuilt();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(restarts.length, 1);
  // the launcher's start guard left it out: switched off with the program's name, the fallback cleared
  const f = path.join(DIR, "boot-c", "shell__phone-shell.py.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ key: "k", fails: 0, path: "shell/phone-shell.py", fallback: { ids: ["faster"], path: "shell/phone-shell.py", reason: "x" } }));
  M.launchGuard();
  assert.equal(M.get("faster").mod.enabled, false);
  assert.equal(M.get("faster").mod.suspended.reason, "the home screen did not start with it");
  assert.equal(M.get("faster").mod.suspended.by, "start guard");
  assert.equal(M.get("faster").mod.suspended.program, "the home screen");
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).fallback, undefined);
  // off: the next build drops it and restarts the shell into stock
  await M.patchesBuilt();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(restarts.at(-1), ["phone-shell.service", "the home screen: patches from faster changed"]);
  M.launchDeps.restart = null;
  M.remove("faster");
  await M.patchesBuilt();
});

test("a module two daemons import restarts both; hyprland.lua reloads instead of restarting (#287)", async () => {
  const restarts = [];
  M.launchDeps.restart = (unit, why) => restarts.push([unit, why]);
  await makePatch("probe", { "shell/audio_probe.py": { base: "PROBE = 1\n", changed: "PROBE = 2\n" } });
  await makePatch("wm", { "hypr/hyprland.lua": { base: 'hl.env("A", "1")\n', changed: 'hl.env("A", "2")\n' } }, { created: "2026-11-21T00:00:01.000Z" });
  M.load();
  await M.patchesBuilt();
  assert.equal(M.get("probe").mod.enabled, true);
  assert.equal(M.get("wm").mod.enabled, true);
  assert.deepEqual(M.list().server.launchRestart.sort(), ["hyprctl", "phone-idled.service", "phone-memd.service"]);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(restarts.sort(), [["hyprctl", "the window manager: patches from wm changed"],
    ["phone-idled.service", "the screen timeout and battery saver: patches from probe changed"], ["phone-memd.service", "the memory manager: patches from probe changed"]]);
  // the config's own fallback (bin/phone-launch --config-failed) turns the mod off by name
  const f = path.join(DIR, "boot-c", "hypr__hyprland.lua.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ key: "k", fails: 1, path: "hypr/hyprland.lua", fallback: { ids: ["wm"], path: "hypr/hyprland.lua", reason: "x" } }));
  M.launchGuard();
  assert.equal(M.get("wm").mod.enabled, false);
  assert.equal(M.get("wm").mod.suspended.program, "the window manager");
  assert.equal(M.get("wm").mod.suspended.reason, "the window manager did not load with it");
  M.launchDeps.restart = null;
  M.remove("probe"); M.remove("wm");
  await M.patchesBuilt();
});

test("safe mode: a failed page or app check switches off the patch mods on its files first", async () => {
  await makePatch("p-home", { "shell/ui/app.js": { base: APP, changed: sub(APP, "const b = 2;", "const b = 20;") } });
  await makePatch("p-notes", { "apps/notes/app.js": { base: "const notes = 1;\n", changed: "const notes = 2;\n" } }, { created: "2026-11-21T00:00:01.000Z" });
  M.load();
  const css = await M.save({ name: "Teal dock", css: '[data-part="dock"] { color: teal }', targets: ["home"] });
  await M.patchesBuilt();
  const v = M.list().v;
  M.health({ page: "home", ok: false, v, problems: ["dock hidden"] });
  assert.equal(M.get("p-home").mod.enabled, false);
  assert.equal(M.get(css.mod.id).mod.enabled, true, "css stays on while a patch mod could be named");
  assert.equal(M.get("p-notes").mod.enabled, true);
  assert.equal(M.list().stock, false);
  M.health({ page: "app:notes", ok: false, problems: ["app-header hidden"] });
  assert.equal(M.get("p-notes").mod.enabled, false);
  assert.equal(M.get(css.mod.id).mod.enabled, true);
  // a page that starts uncleanly twice with a patch mod on its files: that mod goes off
  await makePatch("p-shade", { "shell/ui/overlay.js": { base: "const shade = 1;\n", changed: "const shade = 2;\n" } });
  M.load();
  M.health({ page: "overlay", boot: true, unclean: true });
  assert.equal(M.get("p-shade").mod.enabled, true);
  M.health({ page: "overlay", boot: true, unclean: true });
  assert.equal(M.get("p-shade").mod.enabled, false);
  assert.match(M.get("p-shade").mod.suspended.reason, /notification shade kept restarting/);
  await M.patchesBuilt();
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
