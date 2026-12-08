// The mods check after an update (#276, docs/MODS-V2.md "What happens at update time"): mods.afterUpdate() checks every
// enabled mod again, rebases the patch parts, runs the staged update watch, and runs at the next start when the update
// restarted the server. node --test shell/test/modsupdate.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsupdate-test-"));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods"), HOOKS = path.join(tmp, "hooks.json");
process.env.PHONE_MODS_DIR = DIR;
process.env.PHONE_MODS_STOCK_DIR = STOCK;
process.env.PHONE_MODS_APPS_DIR = path.join(STOCK, "apps");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
process.env.PHONE_MODS_RUN_DIR = path.join(tmp, "run");
process.env.PHONE_MODS_HOOKS_FILE = HOOKS;
process.env.PHONE_MODS_UPDATE_SCREEN_MS = "150";
fs.mkdirSync(path.join(tmp, "run"), { recursive: true });
const REG = JSON.parse(fs.readFileSync(new URL("../mods-hooks.json", import.meta.url), "utf8"));
fs.writeFileSync(HOOKS, JSON.stringify(REG));

const lines = (...a) => a.join("\n") + "\n";
// at least one untouched line between any two edits: git merge-file calls adjacent edits a conflict
const APP = lines("// home", "const a = 1;", "const s1 = 0;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;",
  "const e = 5;", "const f = 6;", "const s2 = 0;", "const g = 7;", "export { draw };");
const put = (rel, text) => { const f = path.join(STOCK, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); const t = new Date(Date.now() + Math.random() * 1e5); fs.utimesSync(f, t, t); };
put("shell/ui/app.js", APP);
put("apps/notes/index.html", "<!doctype html>");

const M = await import("../mods.mjs");
const MP = await import("../modpatch.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
const notes = [];
M.init({ notify: (n) => notes.push(n) });
const sub = (s, a, b) => { assert.ok(s.includes(a), a); return s.replace(a, b); };
let n = 0;
const when = () => new Date(Date.UTC(2026, 10, 21, 0, 0, n++)).toISOString();   // oldest first, in the order made

// A mod on disk with the owner's OK, as the save paths and the OK sheet leave it.
async function makeMod(id, parts, files = {}, patch = null) {
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
  if (patch) assert.ok((await MP.writePart(dir, patch)).ok);
  const at = when();
  const man = { format: 2, id, name: id.replace(/-/g, " "), enabled: true, created: at, updated: at, parts };
  if (parts.some((p) => p.kind !== "css")) man.approved = { hash: M.contentHash({ id, bundle: parts, css: files["mod.css"] || "" }), at, method: "passcode" };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(man));
}
const css = (id, rule, targets = ["home"]) => makeMod(id, [{ kind: "css", targets }], { "mod.css": rule });
const script = (id, access, perms = []) => makeMod(id, [{ kind: "script", targets: ["home"], access, apiVersion: 1, permissions: perms }], { "mod.js": `mod.part("dock").style({ opacity: 0.9 });\n` });
const patchMod = (id, a, b) => makeMod(id, [{ kind: "patch" }], {}, { "shell/ui/app.js": { base: APP, changed: sub(APP, a, b) } });
function clear() { for (const m of M.list().mods) M.remove(m.id); notes.length = 0; put("shell/ui/app.js", APP); fs.writeFileSync(HOOKS, JSON.stringify(REG)); M.setStock(false); }
const on = (id) => M.get(id).mod.enabled;

test("each result: kept, rebased, absorbed, suspended (static and rebase), hooks marked, one notification", async () => {
  await css("teal-dock", '[data-part="dock"] { color: teal }');
  await css("old-hook", '[data-part="status-clock"] { color: red }');
  await script("reads-battery", "sandbox", ["read:battery"]);
  await patchMod("keep", "const f = 6;", "const f = 60;");
  await patchMod("fit", "const b = 2;", "const b = 20;");
  await patchMod("took", "const d = 4;", "const d = 40;");
  await patchMod("clash", "const g = 7;", "const g = 70;");
  M.load();
  await M.patchesBuilt();
  assert.ok(["teal-dock", "old-hook", "reads-battery", "keep", "fit", "took", "clash"].every(on));
  // the update: new stock (other lines, the very change of "took", a clash with "clash") and a new registry
  // (status-clock gone, read:battery gone)
  put("shell/ui/app.js", sub(sub(sub(APP, "const a = 1;", "const a = 10;"), "const d = 4;", "const d = 40;"), "const g = 7;", "const g = 8;"));
  const reg = structuredClone(REG);
  delete reg.parts["status-clock"];
  delete reg.permissions["read:battery"];
  fs.writeFileSync(HOOKS, JSON.stringify(reg));
  notes.length = 0;
  const r = await M.afterUpdate({ kind: "shell", from: "abc", to: "def" });
  assert.equal(r.checked, 7);
  assert.equal(r.rebased, 2, "fit and keep are fitted to the new stock (their lines are untouched)");
  assert.equal(r.absorbed, 1);
  assert.equal(r.kept, 2, "teal-dock and old-hook");
  assert.deepEqual(r.suspended.map((s) => s.id).sort(), ["clash", "reads-battery"]);
  assert.equal(r.suspended.find((s) => s.id === "reads-battery").reason, "The update removed what it uses (read:battery).");
  assert.match(r.suspended.find((s) => s.id === "clash").reason, /^The OS update changed the same lines of .*app\.js/);
  assert.deepEqual(r.marked, [{ id: "old-hook", name: "old hook", hooks: ["status-clock"] }]);
  assert.deepEqual(M.get("old-hook").mod.hooksGone, ["status-clock"]);
  assert.equal(on("old-hook"), true, "a gone hook is marked, not switched off");
  assert.equal(on("took"), false);
  assert.equal(M.get("took").mod.suspended.absorbed, true);
  assert.equal(r.line, "2 mods were turned off: reads battery, clash. Open Mods");
  assert.equal(notes.length, 1, "one notification for the whole check");
  assert.match(notes[0].title, /2 mods were turned off after the update/);
  assert.match(String((await M.patched("shell/ui/app.js")).body), /const a = 10;[\s\S]*const b = 20;[\s\S]*const f = 60;[\s\S]*const g = 8;/);
  assert.deepEqual(M.lastUpdateCheck().suspended.length, 2);
  // the Mods app's view (#281): each mod's history, the line on top of the list, a patch's reach and its changes
  const what = (id) => (M.get(id).mod.history || []).map((h) => h.what + (h.update ? ":" + h.update : ""));
  assert.deepEqual(what("fit"), ["fitted:shell"]);
  assert.deepEqual(what("took"), ["absorbed:shell"]);
  assert.deepEqual(what("teal-dock"), ["kept:shell"]);
  assert.deepEqual(what("clash"), ["off:shell"]);
  assert.match(M.get("clash").mod.history[0].reason, /same lines/);
  const L = M.list();
  assert.equal(L.update.line, r.line);
  assert.equal(L.update.kind, "shell");
  assert.deepEqual(L.update.suspended.map((x) => x.id).sort(), ["clash", "reads-battery"]);
  const fit = L.mods.find((m) => m.id === "fit");
  assert.deepEqual(fit.files.map((f) => [f.path, f.level]), [["shell/ui/app.js", "A"]]);
  assert.match(fit.files[0].name, /app\.js/);
  assert.deepEqual(L.mods.find((m) => m.id === "reads-battery").parts, ["dock"], "a script's parts count as what it reaches");
  const ch = await M.changesOf("fit");
  assert.equal(ch.files.length, 1);
  assert.match(ch.files[0].diff, /^-const b = 2;$/m);
  assert.match(ch.files[0].diff, /^\+const b = 20;$/m);
  assert.equal(ch.files[0].added, 1);
  assert.equal(ch.files[0].removed, 1);
  assert.deepEqual((await M.changesOf("teal-dock")).files, []);
  assert.equal((await M.changesOf("nope")).code, 404);
  // a clean update: every mod still works, nothing posted
  notes.length = 0;
  const r2 = await M.afterUpdate({ kind: "packages" });
  assert.equal(r2.line, "All 4 mods still work");
  assert.equal(notes.length, 0);
  clear();
});

test("the update watch switches off by stage: patches, page scripts, sandboxed scripts, then css", async () => {
  await css("c-dock", '[data-part="dock"] { color: teal }');
  await script("s-box", "sandbox");
  await script("s-page", "page");
  await patchMod("p-home", "const b = 2;", "const b = 20;");
  await css("c-shade", '[data-part="dock"] { color: red }', ["overlay"]);
  M.load();
  await M.patchesBuilt();
  const r = await M.afterUpdate({ kind: "packages" });
  assert.equal(r.suspended.length, 0);
  assert.deepEqual(M.watchInfo().update.pages.sort(), ["home", "overlay"]);
  const fail = () => M.health({ page: "home", ok: false, v: M.list().v, problems: ["dock hidden"] });
  const order = [];
  for (const want of [["p-home"], ["s-page"], ["s-box"], ["c-dock"]]) {
    await M.patchesBuilt();
    fail();
    const off = ["p-home", "s-page", "s-box", "c-dock"].filter((id) => !on(id) && !order.flat().includes(id));
    order.push(off);
    assert.deepEqual(off, want);
  }
  assert.equal(on("c-shade"), true, "the shade's mod is not on the failing page");
  assert.equal(M.list().stock, false, "no stock look: the mods were named");
  assert.match(M.get("p-home").mod.suspended.reason, /^Parts of the home screen disappeared after the update\.$/);
  assert.deepEqual(M.lastUpdateCheck().suspended.map((s) => s.stage), ["patches", "page scripts and services", "sandboxed scripts", "css"]);
  assert.ok(M.watchInfo() && M.watchInfo().update, "the watch goes on over the rest");
  clear();
});

test("the watch ends on one good check per page, or on screen-on time", async () => {
  await css("c-home", '[data-part="dock"] { color: teal }');
  await css("c-lock", '[data-part="dock"] { color: teal }', ["lock"]);
  M.load();
  await M.afterUpdate({ kind: "undo" });
  M.health({ page: "home", ok: true, v: M.list().v });
  assert.ok(M.watchInfo(), "lock has not reported yet");
  M.health({ page: "lock", ok: true, v: M.list().v });
  assert.equal(M.watchInfo(), null);
  assert.equal(M.lastUpdateCheck().watch, "passed");
  await M.afterUpdate({ kind: "packages" });
  fs.writeFileSync(path.join(tmp, "run", "phone-screen"), "off");
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(await M.watchTick(), "screen-off time does not count");
  fs.writeFileSync(path.join(tmp, "run", "phone-screen"), "on");
  await M.watchTick();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await M.watchTick(), null, "ten minutes of screen time (150 ms here)");
  assert.equal(M.lastUpdateCheck().watch, "passed");
  clear();
});

test("across a restart: pending-check.json, then the check at the next start before a patched file is served", async () => {
  await patchMod("clash", "const g = 7;", "const g = 70;");
  await patchMod("fit", "const b = 2;", "const b = 20;");
  M.load();
  await M.patchesBuilt();
  const r = await M.afterUpdate({ kind: "packages", restart: true });
  assert.deepEqual(r, { ok: true, pending: true, kind: "packages" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, "pending-check.json"), "utf8")).kind, "packages");
  // the update lands and the server restarts
  put("shell/ui/app.js", sub(APP, "const g = 7;", "const g = 8;"));
  notes.length = 0;
  M.load();
  const served = await M.patched("shell/ui/app.js");     // waits for the check
  assert.match(String(served.body), /const b = 20;[\s\S]*const g = 8;/);
  assert.equal(on("clash"), false);
  const c = M.lastUpdateCheck();
  assert.equal(c.afterRestart, true);
  assert.deepEqual(c.suspended.map((s) => s.id), ["clash"]);
  assert.equal(c.rebased, 1);
  assert.equal(fs.existsSync(path.join(DIR, "pending-check.json")), false);
  assert.equal(notes.length, 1);
  assert.equal(await M.updateChecked(), null, "nothing pending now");
  // a shell update that restarted only the pages: shell-update.mjs runs the pending check once the tool is done
  await M.afterUpdate({ kind: "shell", restart: true });
  const p2 = await M.runPending();
  assert.equal(p2.kind, "shell");
  assert.equal(fs.existsSync(path.join(DIR, "pending-check.json")), false);
  assert.equal(await M.runPending(), null);
  // the route the update code in another process calls
  assert.equal((await M.handle("/api/mods/after-update", "POST", { kind: "turn" })).ok, true);
  assert.equal((await M.handle("/api/mods/update-check", "GET", {})).check.kind, "turn");
  clear();
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
