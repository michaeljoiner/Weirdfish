// SPDX-License-Identifier: MIT
// Room for Chromium's own dialogs (#70): shell/chromium-scale.mjs, and the managed policy file the image ships.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromiumScale, setDefaultZoom, DIALOG_DIP } from "../chromium-scale.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("the window gets 456 dip and pages keep their size", () => {
  for (const scale of [2.0, 2.4, 2.7, 3.0, 3.375]) {
    for (const text of [0.9, 1, 1.15, 1.3, 1.5, 1.8, 2]) {
      const w = 1080 / scale, s = chromiumScale(w, text);
      if (w / text >= DIALOG_DIP) {            // already wide enough: Chromium as it always ran
        assert.deepEqual(s.flags, [], `${scale} x ${text}`);
        assert.equal(s.zoomLevel, 0);
        continue;
      }
      assert.deepEqual(s.flags, [`--force-device-scale-factor=${s.k}`]);
      const dip = w / s.k;                      // the window's width for Chromium's own UI
      assert.ok(dip >= DIALOG_DIP && dip < DIALOG_DIP + 2, `${scale} x ${text}: ${dip} dip`);
      const zoom = 1.2 ** s.zoomLevel;          // pages: the same device px per CSS px as scale x text
      assert.ok(Math.abs(scale * s.k * zoom - scale * text) < 0.002, `${scale} x ${text}: page scale`);
      assert.ok(zoom >= 1 && zoom <= 5, "inside Chromium's zoom range");
    }
  }
});

test("the owner's phone on 2026-12-05: Display size 2.7, Text size 115%", () => {
  const s = chromiumScale(400, 1.15);
  assert.equal(s.k, 0.877);
  assert.equal(s.zoomLevel, 1.4864);
});

test("no numbers, no switch", () => {
  for (const [w, t] of [[0, 1], [400, 0], [NaN, 1], [400, undefined], [-5, 1]]) assert.deepEqual(chromiumScale(w, t).flags, []);
});

test("the default zoom goes into the profile's Preferences and comes out again", (t) => {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "czoom-"));
  t.after(() => fs.rmSync(prof, { recursive: true, force: true }));
  const file = path.join(prof, "Default/Preferences"), read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(setDefaultZoom(prof, 0), false, "nothing of ours to reset");
  assert.equal(fs.existsSync(file), false);
  assert.equal(setDefaultZoom(prof, 1.4864), true);                      // a profile that never ran
  assert.equal(read().partition.default_zoom_level.x, 1.4864);
  const prefs = read();
  prefs.profile = { name: "kept" }; prefs.partition.per_host_zoom_levels = { x: { "example.com": { zoom_level: 2 } } };
  fs.writeFileSync(file, JSON.stringify(prefs));
  assert.equal(setDefaultZoom(prof, 0.8439), true);
  assert.equal(read().partition.default_zoom_level.x, 0.8439);
  assert.equal(read().profile.name, "kept");
  assert.equal(read().partition.per_host_zoom_levels.x["example.com"].zoom_level, 2);
  assert.equal(setDefaultZoom(prof, 0), true, "our zoom is reset when nothing is forced any more");
  assert.equal(read().partition.default_zoom_level.x, 0);
  assert.equal(setDefaultZoom(prof, 0), false);
});

test("a zoom the owner set is not reset, a broken Preferences file is left alone", (t) => {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "czoom-"));
  t.after(() => fs.rmSync(prof, { recursive: true, force: true }));
  const file = path.join(prof, "Default/Preferences");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ partition: { default_zoom_level: { x: 2 } } }));
  assert.equal(setDefaultZoom(prof, 0), false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).partition.default_zoom_level.x, 2);
  fs.writeFileSync(file, "{ not json");
  assert.equal(setDefaultZoom(prof, 1), false);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("a running Chromium's profile is not written", (t) => {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "czoom-"));
  t.after(() => fs.rmSync(prof, { recursive: true, force: true }));
  try { fs.symlinkSync(`host-${process.pid}`, path.join(prof, "SingletonLock")); } catch { return t.skip("no symlinks here"); }
  assert.equal(setDefaultZoom(prof, 1.2), false);
  assert.equal(fs.existsSync(path.join(prof, "Default/Preferences")), false);
});

// The image's managed policies (rootfs/overlay, outside the seed: skipped where only the seed is installed).
test("the managed Chromium policy files parse and keep what #70 added", (t) => {
  const dir = path.resolve(HERE, "../../../rootfs/overlay/etc/chromium/policies/managed");
  if (!fs.existsSync(dir)) return t.skip("no rootfs overlay next to this seed");
  const all = {};
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) Object.assign(all, JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.equal(all.BrowserAddPersonEnabled, false);
  assert.equal(all.BrowserGuestModeEnabled, false);
  assert.equal(all.PromptForDownloadLocation, false);
});
