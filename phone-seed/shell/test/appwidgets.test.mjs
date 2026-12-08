// An app's home widget survives a save (board #118). node --test shell/test/appwidgets.test.mjs
// The save used to keep only {type, size}, so an app widget lost its app and widget ids, failed the check on the next
// read and the home page showed the weather widget again. HOME is a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "aw-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const A = await import("../appearance.mjs");
const U = await import("../util.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });   // the imported modules keep timers and watchers open

const saved = () => U.settings.appearance.widgets;
const WEATHER = [{ type: "weather", size: "wide" }];

test("an app widget is saved with its app and widget ids and read back", async () => {
  const w = [{ type: "app", app: "habits", widget: "today", size: "small" }];
  const r = await A.setAppearance({ widgets: w });
  assert.notEqual(r.ok, false, JSON.stringify(r));
  assert.deepEqual(saved(), w);
  assert.deepEqual(r.widgets, w, "the answer carries the app widget, not the weather fallback");
});

test("an app widget next to a built-in one, both small", async () => {
  const w = [{ type: "clock", size: "small" }, { type: "app", app: "habits", widget: "today", size: "small" }];
  const r = await A.setAppearance({ widgets: w });
  assert.deepEqual(r.widgets, w);
  assert.deepEqual(Object.keys(saved()[0]).sort(), ["size", "type"], "a built-in widget keeps only type and size");
});

test("extra keys are not stored", async () => {
  await A.setAppearance({ widgets: WEATHER });
  const r = await A.setAppearance({ widgets: [{ type: "app", app: "habits", widget: "today", size: "wide", page: "http://x/" }] });
  assert.equal(r.ok, false);
  assert.deepEqual(saved(), WEATHER, "a refused save leaves the last good value");
});

test("bad ids, the same widget twice and three widgets are refused", async () => {
  await A.setAppearance({ widgets: WEATHER });
  const one = { type: "app", app: "habits", widget: "today", size: "small" };
  for (const w of [
    [{ type: "app", app: "../etc", widget: "today", size: "small" }],
    [{ type: "app", app: "habits", widget: "a/b", size: "small" }],
    [{ type: "app", app: "habits", size: "small" }],
    [one, { ...one }],
    [one, { type: "clock", size: "small" }, { type: "battery", size: "small" }],
    [one, { type: "weather", size: "wide" }],
  ]) {
    const r = await A.setAppearance({ widgets: w });
    assert.equal(r.ok, false, JSON.stringify(w));
    assert.deepEqual(saved(), WEATHER);
  }
});
