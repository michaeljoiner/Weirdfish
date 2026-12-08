// Checks for airplane mode (shell/controls.mjs, board #73). node --test shell/test/airplane.test.mjs
// Stand-in nmcli and bluetoothctl in ~/.local/bin (HOME is a temporary folder) keep their radio state in files and log
// every call, so the test sees what was switched and what came back.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "air-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
const BIN = path.join(process.env.HOME, ".local/bin");
fs.mkdirSync(BIN, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const ST = path.join(TMP, "radio"), LOG = path.join(TMP, "log");
fs.mkdirSync(ST);
const put = (k, v) => fs.writeFileSync(path.join(ST, k), v);
const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : []);
fs.writeFileSync(path.join(BIN, "nmcli"), `#!/bin/sh
echo "nmcli $*" >> ${LOG}
if [ "$1" = radio ] && [ "$2" = wifi ] && [ -z "$3" ]; then cat ${ST}/wifi; exit 0; fi
if [ "$1" = radio ] && [ "$2" = wifi ]; then [ "$3" = on ] && echo enabled > ${ST}/wifi || echo disabled > ${ST}/wifi; exit 0; fi
if [ "$1" = -t ]; then echo "wifi:connected:Home"; exit 0; fi
exit 0
`, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "bluetoothctl"), `#!/bin/sh
echo "bluetoothctl $*" >> ${LOG}
if [ "$1" = show ]; then echo "Powered: $(cat ${ST}/bt)"; exit 0; fi
if [ "$1" = power ]; then [ "$2" = on ] && echo yes > ${ST}/bt || echo no > ${ST}/bt; exit 0; fi
exit 0
`, { mode: 0o755 });
const C = await import("../controls.mjs");
const air = (on) => C.handle("/api/controls/airplane", "POST", { on });

test("on switches off what was on; off brings back only that", async () => {
  put("wifi", "enabled\n"); put("bt", "no\n"); fs.rmSync(LOG, { force: true });
  assert.deepEqual(await air(true), { ok: true, on: true });
  assert.equal(fs.readFileSync(path.join(ST, "wifi"), "utf8").trim(), "disabled");
  assert.ok(log().includes("nmcli radio wifi off"));
  assert.ok(!log().some((l) => /bluetoothctl power/.test(l)));            // Bluetooth was off: left alone
  assert.ok(!log().some((l) => /radio all/.test(l)));                     // WWAN untouched
  assert.equal((await C.controls()).airplane, true);
  assert.deepEqual(await air(true), { ok: true, on: true });                // again: nothing to do
  fs.rmSync(LOG, { force: true });
  assert.deepEqual(await air(false), { ok: true, on: false });
  assert.equal(fs.readFileSync(path.join(ST, "wifi"), "utf8").trim(), "enabled");
  assert.ok(!log().some((l) => /bluetoothctl power on/.test(l)));
  assert.equal((await C.controls()).airplane, false);
});

test("Bluetooth that was on comes back; the state is kept in settings.json", async () => {
  put("wifi", "enabled\n"); put("bt", "yes\n"); fs.rmSync(LOG, { force: true });
  await air(true);
  assert.equal(fs.readFileSync(path.join(ST, "bt"), "utf8").trim(), "no");
  await air(false);
  assert.equal(fs.readFileSync(path.join(ST, "bt"), "utf8").trim(), "yes");
  assert.equal(fs.readFileSync(path.join(ST, "wifi"), "utf8").trim(), "enabled");
  // kept in settings.json, so a server restart still knows it is on
  await air(true);
  const s = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".local/share/phone/settings.json"), "utf8"));
  assert.equal(s.airplane.on, true);
  assert.deepEqual(s.airplane.prev, { wifi: true, bluetooth: true, cellular: false });
  await air(false);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
