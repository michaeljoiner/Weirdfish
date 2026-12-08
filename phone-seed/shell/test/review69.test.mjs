// Checks for the ui lane's security review #68 fixes (board #69): the power menu's key and nonce (issue #1015), Wi-Fi
// sharing and the locked phone (#1014), reminders while locked (#1012). Calendar feeds: calendar.test.mjs.
// node --test shell/test/review69.test.mjs. HOME, XDG_RUNTIME_DIR and PHONE_PIN_SOCK point at a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "r69-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
process.env.PHONE_PIN_SOCK = path.join(TMP, "pin.sock");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const LOCK = path.join(process.env.XDG_RUNTIME_DIR, "phone-locked");
const PM = await import("../powermenu.mjs");
const W = await import("../wifiplus.mjs");
const R = await import("../reminders.mjs");

test("power key: a uinput device named pmic_pwrkey does not count", () => {
  const root = path.join(TMP, "sys/class/input");
  fs.mkdirSync(root, { recursive: true });
  const mk = (real, ev) => { fs.mkdirSync(path.join(TMP, real, "device"), { recursive: true }); fs.writeFileSync(path.join(TMP, real, "device/name"), "pmic_pwrkey\n"); fs.symlinkSync(path.join(TMP, real), path.join(root, ev)); };
  mk("sys/devices/virtual/input/input40/event9", "event9");
  assert.equal(PM.keyDevice(root), null);
  mk("sys/devices/platform/soc@0/c440000.spmi/spmi-0/0-00/pm8350-pon/input/input0/event0", "event0");
  assert.equal(PM.keyDevice(root), "/dev/input/event0");
});

test("power menu: no nonce on the event stream, handed out once, only to the phone's pages when the caller is known", async () => {
  assert.equal((await PM.handle("/api/system/power-menu/nonce", "POST", {})).ok, false);         // not open
  PM._test.open();
  const a = await PM.handle("/api/system/power-menu/nonce", "POST", {});
  assert.ok(a.ok && /^[0-9a-f]{32}$/.test(a.nonce));
  assert.equal((await PM.handle("/api/system/power-menu/nonce", "POST", {})).ok, false);         // a second asker gets nothing
  PM._test.open();
  assert.equal((await PM.handle("/api/system/power-menu/nonce", "POST", {}, null, { from: "other" })).ok, false);
  const b = await PM.handle("/api/system/power-menu/nonce", "POST", {}, null, { from: "overlay" });
  assert.ok(b.ok && b.nonce);
  assert.equal((await PM.handle("/api/system/power", "POST", { action: "poweroff", nonce: "wrong" })).ok, false);
  PM._test.close();
  assert.equal((await PM.handle("/api/system/power", "POST", { action: "poweroff", nonce: b.nonce })).ok, false);   // closed: gone
  // opening without the physical key held: refused (no evtest or no key on this machine)
  assert.equal((await PM.handle("/api/system/power-menu", "POST", {})).ok, false);
});

// a stand-in for phone-pin: answers status and verify as configured
let pin = null;
function pinServer(answer) {
  return new Promise((ok) => {
    fs.rmSync(process.env.PHONE_PIN_SOCK, { force: true });
    pin = net.createServer((s) => { let buf = ""; s.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { s.end(JSON.stringify(answer(JSON.parse(buf.slice(0, i)))) + "\n"); } }); });
    pin.listen(process.env.PHONE_PIN_SOCK, ok);
  });
}
const stopPin = () => new Promise((ok) => (pin ? pin.close(() => ok()) : ok()));

test("Wi-Fi share: phone-pin decides, not the flag file", async () => {
  // a passcode is set (phone-pin says so) though no flag file exists: no passcode in the request means no password
  await pinServer((q) => (q.op === "status" ? { ok: true, pinSet: true, len: 6, kind: "digits" } : q.pin === "123456" ? { ok: true } : { ok: false, code: "pin" }));
  try {
    assert.equal((await W.handle("/api/wifi/share", "POST", {})).error, "pin");
    assert.equal((await W.handle("/api/wifi/share", "POST", { pin: "000000" })).error, "pin");
    const r = await W.handle("/api/wifi/share", "POST", { pin: "123456" });
    assert.notEqual(r.error, "pin");                     // through to nmcli (not on the Mac: "Not connected ...")
  } finally { await stopPin(); }
  await pinServer(() => ({ ok: false, code: "wait", retryMs: 30000 }));
  try { const r = await W.handle("/api/wifi/share", "POST", { pin: "1" }); assert.equal(r.error, "wait"); assert.equal(r.retryMs, 30000); }
  finally { await stopPin(); }
  await pinServer(() => ({ ok: true, pinSet: false }));
  try { assert.notEqual((await W.handle("/api/wifi/share", "POST", {})).error, "pin"); } finally { await stopPin(); }
});

test("Wi-Fi: every change is refused while locked; names that look like options are refused", async () => {
  fs.writeFileSync(LOCK, "");
  try {
    for (const [p, b] of [["/api/wifi/portal/open", {}], ["/api/wifi/share", { pin: "123456" }], ["/api/wifi/hidden", { ssid: "x" }], ["/api/wifi/join", { qr: "WIFI:S:x;T:WPA;P:12345678;;" }]])
      assert.equal((await W.handle(p, "POST", b)).code, "locked", p);
    assert.equal((await W.handle("/api/wifi/portal", "GET", {})).ok, true);
  } finally { fs.rmSync(LOCK, { force: true }); }
  assert.match((await W.handle("/api/wifi/hidden", "POST", { ssid: "--help" })).error, /cannot be joined/);
  assert.match((await W.handle("/api/wifi/join", "POST", { qr: "WIFI:S:-x;T:nopass;;" })).error, /cannot be joined/);
});

test("Reminders: changes are refused while locked, reading is not", async () => {
  fs.writeFileSync(LOCK, "");
  try {
    for (const p of ["/api/reminders/item", "/api/reminders/item/done", "/api/reminders/item/delete", "/api/reminders/list"])
      assert.equal((await R.handle(p, "POST", { title: "x", id: "x", action: "add", name: "x" })).code, "locked", p);
    assert.equal((await R.handle("/api/reminders", "GET", {})).ok, true);
  } finally { fs.rmSync(LOCK, { force: true }); }
  const r = await R.handle("/api/reminders/item", "POST", { title: "Buy stamps" });
  assert.equal(r.ok, true);
  assert.ok(fs.readFileSync(path.join(process.env.HOME, ".local/share/phone/reminders.json"), "utf8").includes("Buy stamps"));
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
