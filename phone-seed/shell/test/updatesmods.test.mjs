// The mods check where updates are shown (#278, docs/MODS-V2.md "What happens at update time"): shell/modscheck.mjs
// (the line, a check that ran after a restart, an agent turn that reached a patched file), a faked package install
// (shell/updates.mjs: result.mods now, and after a restart), and a faked shell update (shell/shell-update.mjs).
// node --test shell/test/updatesmods.test.mjs (temporary folders only; no systemd, no pacman).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "updmods-"));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods"), HOOKS = path.join(tmp, "hooks.json");
process.env.HOME = path.join(tmp, "home");
process.env.XDG_RUNTIME_DIR = path.join(tmp, "run");
process.env.PHONE_MODS_DIR = DIR;
process.env.PHONE_MODS_STOCK_DIR = STOCK;
process.env.PHONE_MODS_APPS_DIR = path.join(STOCK, "apps");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
process.env.PHONE_MODS_RUN_DIR = path.join(tmp, "run");
process.env.PHONE_MODS_HOOKS_FILE = HOOKS;
process.env.PHONE_MODS_UPDATE_SCREEN_MS = "150";
for (const d of ["home/.local/share/phone", "run", "phone/shell/ui", "phone/apps"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
fs.writeFileSync(path.join(STOCK, "shell/ui/app.js"), "// home\n");
const REG = JSON.parse(fs.readFileSync(new URL("../mods-hooks.json", import.meta.url), "utf8"));
fs.writeFileSync(HOOKS, JSON.stringify(REG));
const STATE = path.join(tmp, "home/.local/share/phone");

const C = await import("../modscheck.mjs");
const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
M.init({ notify: () => {} });
const U = await import("../updates.mjs");
const S = await import("../shell-update.mjs");
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

let n = 0;
async function makeMod(id, parts, files) {
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const at = new Date(Date.UTC(2026, 10, 21, 0, 0, n++)).toISOString();
  const man = { format: 2, id, name: id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()), enabled: true, created: at, updated: at, parts };
  if (parts.some((p) => p.kind !== "css")) man.approved = { hash: M.contentHash({ id, bundle: parts, css: files["mod.css"] || "" }), at, method: "passcode" };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(man));
}
const css = (id) => makeMod(id, [{ kind: "css", targets: ["home"] }], { "mod.css": '[data-part="dock"] { color: teal }' });
const battery = (id) => makeMod(id, [{ kind: "script", targets: ["home"], access: "sandbox", apiVersion: 1, permissions: ["read:battery"] }],
  { "mod.js": 'mod.part("dock").style({ opacity: 0.9 });\n' });
function clear() { for (const m of M.list().mods) M.remove(m.id); fs.writeFileSync(HOOKS, JSON.stringify(REG)); M.setStock(false); }

// ---- the line ----
test("modsLine: all still work, one turned off with its reason, several", () => {
  assert.equal(C.modsLine({ checked: 7, suspended: [] }), "All 7 mods still work");
  assert.equal(C.modsLine({ checked: 1, suspended: [] }), "Your mod still works");
  assert.equal(C.modsLine({ checked: 0, suspended: [] }), null);
  assert.equal(C.modsLine({ checked: 7, suspended: [{ id: "compact-shade", name: "Compact shade", reason: "The OS changed the same lines of the notification shade's code." }] }),
    "1 mod was turned off: Compact shade, because the OS changed the same lines of the notification shade's code.");
  assert.equal(C.modsLine({ checked: 7, suspended: [{ name: "A" }, { name: "B" }, { name: "C" }] }), "3 mods were turned off: A, B, and C.");
  assert.equal(C.modsLine({ checked: 9, suspended: ["A", "B", "C", "D", "E", "F"].map((x) => ({ name: x })) }), "6 mods were turned off: A, B, C, D, and 2 more.");
});
test("modsResult: none while the check waits for a restart", () => assert.equal(C.modsResult({ ok: true, pending: true, kind: "packages" }), null));
test("laterCheck: only a check of the right kind that ran after the update ended", () => {
  const res = { ok: true, at: Date.parse("2026-11-21T10:00:00Z") };
  const chk = { kind: "packages", at: "2026-11-21T10:01:00Z", checked: 3, suspended: [] };
  assert.equal(C.laterCheck(res, chk, ["packages", "undo"]).line, "All 3 mods still work");
  assert.equal(C.laterCheck(res, { ...chk, at: "2026-11-21T09:59:00Z" }, ["packages"]), null, "an older check is not this update's");
  assert.equal(C.laterCheck(res, { ...chk, kind: "shell" }, ["packages", "undo"]), null);
  assert.equal(C.laterCheck({ ...res, mods: { line: "x" } }, chk, ["packages"]), null, "a result that has its line keeps it");
  assert.equal(C.laterCheck({ ...res, undone: { at: Date.parse("2026-11-21T10:02:00Z") } }, chk, ["undo", "packages"]), null, "the undo came after that check");
});
test("turnTouchesPatch: a turn that changed a patched file, not other files, and a cut list", () => {
  const mods = [{ id: "a", files: [{ path: "shell/ui/notifications.js" }] }, { id: "b" }];
  const root = "/home/user/phone";
  assert.equal(C.turnTouchesPatch({ changes: { home: 2 }, paths: ["/home/user/phone/shell/ui/notifications.js", "/home/user/notes.txt"] }, mods, root), true);
  assert.equal(C.turnTouchesPatch({ changes: { home: 1 }, paths: ["/home/user/phone/shell/ui/app.js"] }, mods, root), false);
  assert.equal(C.turnTouchesPatch({ changes: { root: 150, home: 120 }, paths: new Array(200).fill("/etc/x") }, mods, root), true, "phone-snap kept only 200 paths");
  assert.equal(C.turnTouchesPatch({ changes: { home: 1 }, paths: ["/home/user/phone/shell/ui/notifications.js"] }, [{ id: "b" }], root), false, "no patch mods");
  assert.equal(C.turnTouchesPatch(null, mods, root), false);
});

// ---- a faked package install ----
test("package install: result.mods says the mods still work", async () => {
  clear();
  await css("teal-dock"); await css("big-clock");
  M.load();
  const r = await U.testing.finish({ exit: 0, upgraded: ["nano"], total: 1 }, { snapshot: 41 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.mods && { line: r.mods.line, checked: r.mods.checked, suspended: r.mods.suspended }, { line: "All 2 mods still work", checked: 2, suspended: [] });
  const v = await U.handle("/api/updates", "GET");
  assert.equal(v.result.mods.line, "All 2 mods still work", "GET and the cached result carry it");
});
test("package install: a mod the update broke is named with its reason", async () => {
  clear();
  await css("teal-dock"); await battery("battery-ring");
  M.load();
  const reg = structuredClone(REG); delete reg.permissions["read:battery"]; fs.writeFileSync(HOOKS, JSON.stringify(reg));
  const r = await U.testing.finish({ exit: 0, upgraded: ["nano", "tzdata"], total: 2 }, { snapshot: 42 });
  assert.equal(r.mods.line, "1 mod was turned off: Battery ring, because the update removed what it uses (read:battery).");
  assert.deepEqual(r.mods.suspended.map((s) => s.id), ["battery-ring"]);
});
test("package install that needs a restart: the check runs at the next start and GET shows it", async () => {
  clear();
  await css("teal-dock");
  M.load();
  const r = await U.testing.finish({ exit: 0, upgraded: ["glibc"], total: 1 }, { snapshot: 43 });
  assert.equal(r.reboot, true);
  assert.equal(r.mods, undefined, "nothing yet: the check waits for the restart");
  assert.ok(fs.existsSync(path.join(DIR, "pending-check.json")));
  await M.runPending();   // what load() does at the next server start
  const v = await U.handle("/api/updates", "GET");
  assert.equal(v.result.mods.line, "Your mod still works");
});

// ---- a faked shell update ----
test("shell update: result.mods once the tool is done, never an older check", async () => {
  clear();
  await css("teal-dock"); await css("big-clock"); await css("blue-bar");
  M.load();
  const LOG = path.join(STATE, "shell-update.log"), STARTED = path.join(STATE, "shell-update.started");
  // what start() leaves: the start time and the pending check; then the tool's log
  fs.writeFileSync(STARTED, String(Date.now()));
  await M.afterUpdate({ kind: "shell", restart: true });
  fs.writeFileSync(LOG, "state=installed\nfrom=abc1234\nto=def5678\nreboot=0\n");
  const v = await S.handle("/api/updates/shell", "GET");
  assert.equal(v.result.state, "installed");
  assert.equal(v.result.mods.line, "All 3 mods still work");
  // a later look reads the same check (lastUpdateCheck), and a check from before the update is not shown
  assert.equal((await S.handle("/api/updates/shell", "GET")).result.mods.line, "All 3 mods still work");
  fs.writeFileSync(STARTED, String(Date.now() + 60000));
  assert.equal((await S.handle("/api/updates/shell", "GET")).result.mods, undefined);
});
