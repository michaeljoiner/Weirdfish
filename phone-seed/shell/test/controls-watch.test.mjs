// #170: with the watchers running, a poll of GET /api/controls spawns nothing; a watcher's line makes only its piece read
// again; a dead watcher falls back to a read every time. Fake nmcli, bluetoothctl, wpctl, playerctl, pactl and gdbus on
// PATH count their spawns; their monitor modes follow an event file (tail -f). node --test shell/test/controls-watch.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "controls-w-"));
const BIN = path.join(TMP, "home", ".local", "bin"), LOG = path.join(TMP, "spawns");
fs.mkdirSync(BIN, { recursive: true });
const ev = (n) => path.join(TMP, "ev-" + n);
const follow = (n) => `exec tail -n0 -F "${ev(n)}"`;
const fake = {
  nmcli: `case "$*" in monitor) ${follow("nmcli")};; "radio wifi") echo enabled;; *) echo "wifi:connected:Home";; esac`,
  bluetoothctl: 'echo "Powered: no"',
  wpctl: 'echo "Volume: 0.40"',
  playerctl: "exit 1",
  pactl: `case "$1" in subscribe) ${follow("pactl")};; esac`,
  gdbus: `case "$*" in *org.bluez*) ${follow("bluez")};; *) ${follow("systemd")};; esac`,
  "dbus-monitor": follow("mpris"),
  systemctl: "echo inactive",
};
for (const [n, body] of Object.entries(fake)) {
  fs.writeFileSync(ev(n === "gdbus" ? "bluez" : n), "");
  fs.writeFileSync(path.join(BIN, n), `#!/bin/sh\ncase "$*" in monitor*|subscribe*|*--system*|*--session*) ;; *) echo ${n} >> "${LOG}";; esac\n${body}\n`, { mode: 0o755 });
}
for (const n of ["systemd", "mpris", "nmcli", "pactl"]) fs.writeFileSync(ev(n), "");
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const C = await import("../controls.mjs");
test.after(() => { C.watchState(false); setTimeout(() => process.exit(), 50); });
const spawns = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const reset = () => { try { fs.unlinkSync(LOG); } catch { /* none yet */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const later = () => sleep(1600);            // past the 1.5 s keep

test("with the watchers up, a poll spawns nothing", async () => {
  C.watchState(true);
  await sleep(700);
  const w = C.watchers();
  for (const n of ["wifi", "bluetooth", "volume", "media", "night"]) assert.equal(w[n].live, true, n);
  await C.controls();                 // the first read after the start reads everything
  await later(); reset();
  const c = await C.controls();
  assert.deepEqual(spawns(), []);
  assert.deepEqual(c.wifi, { on: true, ssid: "Home" });
});

test("a watcher's line reads only its piece again", async () => {
  await later(); reset();
  fs.appendFileSync(ev("nmcli"), "wlan0: disconnected\n");
  await sleep(300);
  await C.controls();
  assert.deepEqual(spawns().sort(), ["nmcli", "nmcli"]);
  await later(); reset();
  fs.appendFileSync(ev("pactl"), "Event 'change' on sink-input #12\n");      // not a sink: ignored
  await sleep(300);
  await C.controls();
  assert.deepEqual(spawns(), []);
  await later(); reset();
  fs.appendFileSync(ev("pactl"), "Event 'change' on sink #48\n");
  await sleep(300);
  await C.controls();
  assert.deepEqual(spawns(), ["wpctl"]);
});

test("a change through the server reads everything again", async () => {
  await later(); reset();
  C.invalidate();
  await C.controls();
  for (const n of ["nmcli", "bluetoothctl", "wpctl", "systemctl"]) assert.ok(spawns().includes(n), n);
});

test("a dead watcher falls back to a read every time", async () => {
  C.watchState(false);
  await later(); await C.controls(); await later(); reset();
  await C.controls();
  assert.equal(spawns().filter((x) => x === "nmcli").length, 2);
});
