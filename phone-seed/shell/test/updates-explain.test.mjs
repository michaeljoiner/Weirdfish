// Software update errors in plain words and progress across steps (2026-11-18: the owner saw only "Update failed").
// node --test shell/test/updates-explain.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "updx-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
for (const d of ["home", "run"]) fs.mkdirSync(path.join(TMP, d), { recursive: true });
const { explain, progressOf, parse, diskOk } = await import("../updates.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

// the phone's update.log of the failed run, 2026-11-18 12:26
const FAILED = `:: Starting full system upgrade...
warning: hyprland: ignoring package upgrade (0.56.2-7 => 0.57.2-1)
resolving dependencies...
looking for conflicting packages...
error: failed to prepare transaction (could not satisfy dependencies)
:: installing aquamarine (0.16.0-1) breaks dependency 'libaquamarine.so=14-64' required by hyprland
:: installing hyprgraphics (0.6.0-1) breaks dependency 'libhyprgraphics.so=4-64' required by hyprland
phone-update-exit 1`;

test("a held package broken by a library update is named, and nothing was installed", () => {
  const e = explain(FAILED);
  assert.match(e, /^Nothing was installed\./);
  assert.match(e, /aquamarine 0\.16\.0-1 and hyprgraphics 0\.6\.0-1/);
  assert.match(e, /would break hyprland/);
  assert.doesNotMatch(e, /phone-update-exit/);
});

test("a break of a package that is not held asks for the full update", () => {
  const e = explain(":: installing libplacebo (7.387.0-1) breaks dependency 'libplacebo.so=360-64' required by ffmpeg", { held: new Set(["hyprland"]) });
  assert.match(e, /would break ffmpeg, which is not part of this update/);
  assert.match(explain(FAILED, { held: new Set(["hyprland"]) }), /keeps at its own build/);
});

test("a run that stopped midway says how far it got and names the snapshot", () => {
  const e = explain("error: failed to commit transaction (conflicting files)\nfoo: /usr/lib/x.so exists in filesystem (owned by bar)", { done: 12, total: 200, snapshot: 818 });
  assert.match(e, /stopped after 12 of 200/);
  assert.match(e, /#818/);
  assert.match(e, /belongs to bar/);
});

test("other errors", () => {
  assert.match(explain("error: failed retrieving file 'x' from mirror"), /could not be downloaded/);
  assert.match(explain("error: failed to init transaction (unable to lock database)"), /Another install/);
  assert.match(explain("phone-sudo: refused: nope"), /safety guard refused it: nope/);
  assert.match(explain("error: something new"), /pacman said: something new/);
});

test("progress restarts at each step and counts downloads", () => {
  const p = progressOf(`phone-update-snapshot 9
phone-update-step keyring
Packages (1) archlinux-keyring-1
:: Retrieving packages...
 archlinux-keyring-1-any downloading...
upgrading archlinux-keyring...
phone-update-step upgrade
Packages (3) a-1 b-1 c-1
:: Retrieving packages...
 a-1-aarch64 downloading...
 b-1-aarch64 downloading...`);
  assert.equal(p.step, "upgrade");
  assert.equal(p.phase, "Downloading");
  assert.equal(p.total, 3);
  assert.equal(p.done, 2);
  assert.deepEqual(p.upgraded, ["archlinux-keyring"]);
});

test("pending list keeps held packages", () => {
  const u = parse("nano 9.2-1 -> 9.3-1\nhyprland 0.56.2-7 -> 0.57.2-1 [ignored]");
  assert.deepEqual(u.map((x) => [x.name, x.ignored]), [["nano", false], ["hyprland", true]]);
});

test("disk check", () => {
  assert.equal(diskOk(1).ok, true);
  const r = diskOk(2 ** 60);
  assert.equal(r.ok, false);
  assert.match(r.error, /GB is free/);
});
