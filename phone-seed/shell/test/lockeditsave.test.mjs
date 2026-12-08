// The lock screen editor's save (board #43): POST /api/appearance with every lock key at once is stored in
// settings.json (so it survives a reboot) and read back by GET. node --test shell/test/lockeditsave.test.mjs
// HOME is a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "le-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const A = await import("../appearance.mjs");
const U = await import("../util.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

const EDIT = {
  lockClock: "serif", lockLayout: "center", lockTint: "#FFD7A8", lockWeight: 300,
  lockWidgets: ["weather", "battery", "alarm"], lockCorners: { left: "flashlight", right: null },
};

test("a fresh phone has the stock lock look", async () => {
  const r = await A.handle("/api/appearance", "GET", {});
  assert.equal(r.lockTint, null);
  assert.equal(r.lockWeight, null);
  assert.deepEqual(r.lockWidgets, []);
  assert.deepEqual(r.lockCorners, { left: null, right: null });
});

test("one save carries the whole edit and it lands in settings.json", async () => {
  const r = await A.setAppearance({ ...EDIT, pin: "123456" });
  assert.notEqual(r.ok, false, JSON.stringify(r));
  assert.equal(r.lockTint, "#ffd7a8");
  assert.equal(r.lockWeight, 300);
  assert.deepEqual(r.lockWidgets, ["weather", "battery", "alarm"]);
  const file = path.join(U.STATE_DIR, "settings.json");
  await new Promise((ok) => setTimeout(ok, 50));
  const disk = JSON.parse(fs.readFileSync(file, "utf8")).appearance;
  assert.equal(disk.lockClock, "serif");
  assert.equal(disk.lockTint, "#ffd7a8");
  assert.deepEqual(disk.lockWidgets, ["weather", "battery", "alarm"]);
  assert.deepEqual(disk.lockCorners, { left: "flashlight", right: null });
  assert.equal(JSON.stringify(disk).includes("123456"), false, "the passcode is never stored");
});

test("auto puts tint and weight back; an empty row removes the widgets", async () => {
  const r = await A.setAppearance({ lockTint: "auto", lockWeight: null, lockWidgets: [] });
  assert.notEqual(r.ok, false, JSON.stringify(r));
  assert.equal(r.lockTint, null);
  assert.equal(r.lockWeight, null);
  assert.deepEqual(r.lockWidgets, []);
  assert.equal("lockTint" in U.settings.appearance, false);
});

test("a bad value is refused and the others still save", async () => {
  const r = await A.setAppearance({ lockTint: "wall", lockWidgets: ["stocks"] });
  assert.equal(r.ok, false);
  assert.match(r.error, /lockWidgets/);
  assert.equal(r.lockTint, "wall");
});
