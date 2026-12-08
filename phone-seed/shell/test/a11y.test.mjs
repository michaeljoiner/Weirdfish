// Checks for the screen reader's speech routes (shell/a11y.mjs, #200). node --test shell/test/a11y.test.mjs.
// HOME is a temporary folder, so no voice is installed: say answers with an error and spawns nothing.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const A = await import("../a11y.mjs");

test("labels are one line of at most 240 characters", () => {
  assert.equal(A.clean("  Wi-Fi,\n switch,\t on \x07"), "Wi-Fi, switch, on");
  assert.equal(A.clean("x".repeat(500)).length, 240);
  assert.equal(A.clean(null), "");
});

test("routes: GET reports nothing loaded; say without a voice is an error; empty text and stop are fine", async () => {
  const g = await A.handle("/api/a11y", "GET", {});
  assert.equal(g.ok, true); assert.equal(g.loaded, false);
  const s = await A.handle("/api/a11y/say", "POST", { text: "Settings, button" });
  assert.equal(s.ok, false); assert.ok(s.error);
  assert.deepEqual(await A.handle("/api/a11y/say", "POST", { text: "  " }), { ok: true, empty: true });
  assert.equal((await A.handle("/api/a11y/stop", "POST", {})).ok, true);
  assert.equal(await A.handle("/api/other", "GET", {}), undefined);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
