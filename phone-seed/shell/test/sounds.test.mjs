// Checks for the sound mode, ringer volume and ringtone (shell/sounds.mjs, board #75). node --test
// shell/test/sounds.test.mjs. HOME is a temporary folder (settings.json lands there).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "snd-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const S = await import("../sounds.mjs");
const post = (b) => S.handle("/api/sounds", "POST", b);
const saved = () => JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".local/share/phone/settings.json"), "utf8"));

test("defaults: ring, 80, the Classic ringtone the Phone app always used; the ringtones are listed", async () => {
  const v = await S.handle("/api/sounds", "GET", {});
  assert.equal(v.mode, "ring"); assert.equal(v.ringVolume, 80); assert.equal(v.ringtone, "classic");
  assert.deepEqual(v.ringtones.map((r) => r.id), ["classic", "ripple", "daybreak", "signal"]);
  assert.equal(S.ringMode(), "ring");
  assert.equal(S.ringtoneFile(), "/usr/share/sounds/freedesktop/stereo/phone-incoming-call.oga");
  assert.equal(S.ringGain(), "0.60");                 // what calls.mjs used before (0.6)
});

test("mode, volume and ringtone are checked and kept in settings.json", async () => {
  assert.equal((await post({ mode: "loud" })).ok, false);
  assert.equal((await post({ ringVolume: 120 })).ok, false);
  assert.equal((await post({ ringtone: "../../etc/passwd" })).ok, false);
  const r = await post({ mode: "vibrate", ringVolume: 40, ringtone: "daybreak" });
  assert.equal(r.ok, true); assert.equal(r.mode, "vibrate"); assert.equal(r.ringVolume, 40); assert.equal(r.ringtone, "daybreak");
  assert.deepEqual([saved().soundMode, saved().ringVolume, saved().ringtone], ["vibrate", 40, "daybreak"]);
  assert.equal(S.ringMode(), "vibrate");
  assert.match(S.ringtoneFile(), /theme\/sounds\/ring-daybreak\.wav$/);
  assert.equal(S.ringGain(), "0.30");
  await post({ mode: "silent" });
  assert.equal(S.ringMode(), "silent");
  assert.equal((await S.handle("/api/sounds/preview", "POST", { ringtone: "nope" })).ok, false);
});

test("#199: the notification level follows the ring until it is set, then stays its own", async () => {
  assert.equal((await S.handle("/api/sounds", "GET", {})).notifyVolume, S.ringVolume());
  assert.equal((await post({ notifyVolume: -1 })).ok, false);
  assert.equal((await post({ notifyVolume: "loud" })).ok, false);
  const r = await post({ notifyVolume: 25.4 });
  assert.equal(r.ok, true); assert.equal(r.notifyVolume, 25); assert.equal(saved().notifyVolume, 25);
  await post({ ringVolume: 90 });
  assert.equal(S.notifyVolume(), 25); assert.equal(S.ringVolume(), 90);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
