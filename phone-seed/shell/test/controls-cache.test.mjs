// #133 item 1: GET /api/controls shares one read of the system programs and keeps it 1.5 s; a change clears it.
// Fake nmcli, bluetoothctl, wpctl, playerctl and brightnessctl on PATH count their spawns. node --test shell/test/controls-cache.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "controls-"));
const BIN = path.join(TMP, "home", ".local", "bin"), LOG = path.join(TMP, "spawns");   // util.mjs's PATH has ~/.local/bin
fs.mkdirSync(BIN, { recursive: true });
const fake = { nmcli: 'case "$*" in "radio wifi") echo enabled;; *) echo "wifi:connected:Home";; esac', bluetoothctl: 'echo "Powered: no"',
  wpctl: 'echo "Volume: 0.40"', playerctl: "exit 1", brightnessctl: 'echo "backlight,device,1000,24%,4095"' };
for (const [n, body] of Object.entries(fake)) fs.writeFileSync(path.join(BIN, n), `#!/bin/sh\necho "${n} $*" >> "${LOG}"\nsleep 0.2\n${body}\n`, { mode: 0o755 });
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const C = await import("../controls.mjs");
test.after(() => setTimeout(() => process.exit(), 50));
// Each line is "<program> <args>". controls() also asks cellular.summary(), which on its first call (and every 30 s)
// starts a background cellular read with its own nmcli calls (con show, radio wwan); those are cellular's, not this
// cache's, so only the Wi-Fi reads (radio wifi, dev) count, and spawns() drops cellular's lines.
const cellularLine = (x) => /^nmcli (radio wwan|.*\bcon show\b)/.test(x);
const spawns = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n").filter((x) => x && !cellularLine(x)).map((x) => x.split(" ")[0]); } catch { return []; } };
const reset = () => { try { fs.unlinkSync(LOG); } catch { /* none yet */ } };
const nm = () => spawns().filter((x) => x === "nmcli").length;

test("callers at the same moment share one read", async () => {
  reset(); C.invalidate();
  const all = await Promise.all([1, 2, 3, 4, 5].map(() => C.controls()));
  assert.equal(nm(), 2);                                 // radio + dev, once for all five
  assert.equal(spawns().filter((x) => x === "wpctl").length, 1);
  for (const c of all) { assert.deepEqual(c.wifi, { on: true, ssid: "Home" }); assert.deepEqual(c.volume, { value: 40, muted: false }); }
});

test("a second poll within 1.5 s spawns nothing; after it, one read again", async () => {
  reset(); C.invalidate(); await C.controls();
  reset(); await C.controls();
  assert.equal(spawns().length, 0);
  await new Promise((r) => setTimeout(r, 1600));
  await C.controls();
  assert.equal(nm(), 2);
});

test("a change clears it, and a read that began before the change is not kept", async () => {
  reset(); C.invalidate(); await C.controls();
  C.invalidate(); reset(); await C.controls();
  assert.equal(nm(), 2);
  reset(); C.invalidate();
  const early = C.controls();
  await new Promise((r) => setTimeout(r, 50));
  C.invalidate();                                        // a setter ran while that read was out
  await early;
  await C.controls();
  assert.equal(nm(), 4);                                 // the early read, then a fresh one
});

test("a POST to a control route clears it", async () => {
  reset(); C.invalidate(); await C.controls();
  await C.handle("/api/controls/media-watch", "POST", { on: false });
  reset(); await C.controls();
  assert.equal(nm(), 2);
});
