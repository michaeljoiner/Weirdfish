// #132 item 2: an install is refused on battery under 30% (unless charging), and pacman runs under a sleep inhibitor.
// node --test shell/test/updates-power.test.mjs. The power supply folder is a temporary copy.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "upd-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
process.env.PHONE_POWER_SUPPLY = path.join(TMP, "ps");
for (const d of ["home", "run", "ps/qcom-battmgr-bat", "ps/qcom-battmgr-usb"]) fs.mkdirSync(path.join(TMP, d), { recursive: true });
const set = (cap, status, usb) => {
  fs.writeFileSync(path.join(TMP, "ps/qcom-battmgr-bat/capacity"), cap + "\n");
  fs.writeFileSync(path.join(TMP, "ps/qcom-battmgr-bat/status"), status + "\n");
  fs.writeFileSync(path.join(TMP, "ps/qcom-battmgr-usb/online"), usb + "\n");
};
const { powerOk } = await import("../updates.mjs");
// updates.mjs keeps its daily-check timer and runtime-dir watch: end the process as the storage test does
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

test("under 30% on battery is refused, with the level in the message", () => {
  set(22, "Discharging", 0);
  const r = powerOk();
  assert.equal(r.ok, false);
  assert.match(r.error, /22%/);
  assert.match(r.error, /Plug in/);
  set(29, "Discharging", 0);
  assert.equal(powerOk().ok, false);
});
test("30% or more, the charger, or no reading at all is allowed", () => {
  set(30, "Discharging", 0); assert.equal(powerOk().ok, true);
  set(5, "Charging", 1); assert.equal(powerOk().ok, true);
  set(5, "Not charging", 1); assert.equal(powerOk().ok, true);   // plugged in with the 80% limit or too warm
  set(100, "Full", 0); assert.equal(powerOk().ok, true);
  fs.rmSync(path.join(TMP, "ps"), { recursive: true });
  assert.equal(powerOk().ok, true);
});
test("pacman runs under a sleep inhibitor (not idle: the screen may go off)", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../updates.mjs"), "utf8");
  assert.match(src, /"systemd-inhibit", "--what=sleep", [^\n]*"--mode=block",\n\s*"sh", "-c", `[^`]*\$\{body\}/);
  assert.match(src, /\$\{SUDO\} pacman \$\{st\.args\.join/);
  // the power check comes before the snapshot and the unit
  assert.ok(src.indexOf("const power = powerOk();") < src.indexOf('core("snapshot-update")'));
});

// #40: the owner's holds file and the after-update snapshot in the install unit
test("readHolds reads IgnorePkg lines and drops anything that is not a package name", async () => {
  const { readHolds } = await import("../updates.mjs");
  const f = path.join(TMP, "holds.conf");
  fs.writeFileSync(f, "# x\nIgnorePkg = mesa nano\nIgnorePkg=gtk4\nIgnorePkg = $(id)\nFoo = bar\n");
  assert.deepEqual(readHolds(f), ["mesa", "nano", "gtk4"]);
  assert.deepEqual(readHolds(path.join(TMP, "missing.conf")), []);
});
test("the install unit takes the after-update snapshot and keeps pacman's exit code", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("../updates.mjs", import.meta.url)), "utf8");
  assert.match(src, /\$\{body\}; rc=\$\?; \$\{SUDO\} snapshot-update-done \$\{snap\}[^`]*echo "phone-update-exit \$rc"/);
});
