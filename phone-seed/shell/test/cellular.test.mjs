// Checks for shell/cellular.mjs (modem2, 2026-11-18): parsing ModemManager's JSON (the no-SIM shape is the real one
// from this phone), the routes' commands with a fake run(), and that a SIM PIN never reaches a command line.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as C from "../cellular.mjs";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cell-"));      // apn.json and the status bar file land here, not in the real state folders

const NOSIM = { generic: { state: "failed", "state-failed-reason": "sim-missing", sim: "--", "unlock-required": "--", "unlock-retries": [],
  "access-technologies": [], "signal-quality": { recent: "yes", value: "0" }, "current-capabilities": ["gsm-umts, lte, 5gnr"],
  "current-modes": "allowed: 2g, 3g, 4g, 5g; preferred: 5g",
  "supported-modes": ["allowed: 2g; preferred: none", "allowed: 3g; preferred: none", "allowed: 4g; preferred: none", "allowed: 2g, 3g, 4g, 5g; preferred: 5g"] },
  "3gpp": { "operator-name": "--", "registration-state": "--" } };
const LIVE = { generic: { state: "connected", sim: "/org/freedesktop/ModemManager1/SIM/0", "unlock-required": "--", "unlock-retries": ["sim-pin (3)", "sim-puk (10)"],
  "access-technologies": ["lte", "5gnr"], "signal-quality": { value: "62" }, "current-capabilities": ["gsm-umts, lte, 5gnr"],
  "current-modes": "allowed: 2g, 3g, 4g, 5g; preferred: 5g", "supported-modes": NOSIM.generic["supported-modes"] },
  "3gpp": { "operator-name": "Carrier", "registration-state": "roaming" } };

test("no SIM: the state this phone reports", () => {
  const s = C.parse(NOSIM, { autoconnect: true }, true);
  assert.equal(s.sim, "missing");
  assert.equal(s.bars, 0);
  assert.equal(s.tech, null);
  assert.equal(s.voice, false);
  assert.deepEqual(s.supportedModes, ["5g", "4g", "3g", "2g"]);
  assert.deepEqual(s.modes, { allowed: ["2g", "3g", "4g", "5g"], preferred: "5g" });
});
test("no ModemManager", () => assert.equal(C.parse(null).sim, "unknown"));
test("registered on 5G NSA, roaming, PIN tries", () => {
  const s = C.parse(LIVE, { autoconnect: true, homeOnly: false, connected: true }, true);
  assert.equal(s.sim, "ready");
  assert.equal(s.tech, "5G");
  assert.equal(s.bars, 3);
  assert.equal(s.roaming, true);
  assert.equal(s.data.connected, true);
  assert.equal(s.data.roaming, true);
  assert.equal(s.retries["sim-pin"], 3);
  assert.equal(s.voice, true);
});
test("locked SIM", () => {
  const m = structuredClone(NOSIM);
  Object.assign(m.generic, { state: "locked", "state-failed-reason": "--", "unlock-required": "sim-pin", sim: "/x" });
  assert.equal(C.parse(m).sim, "pin");
  m.generic["unlock-required"] = "sim-puk";
  assert.equal(C.parse(m).sim, "puk");
});
test("tech names", () => {
  assert.equal(C.techName(["lte"]), "LTE");
  assert.equal(C.techName(["umts", "hspa"]), "3G");
  assert.equal(C.techName(["gsm"]), "2G");
  assert.equal(C.techName([]), null);
});

function fakeRun(modem) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    if (cmd === "mmcli" && args[0] === "-L") return { ok: true, out: JSON.stringify({ "modem-list": ["/org/freedesktop/ModemManager1/Modem/0"] }) };
    if (cmd === "mmcli" && args[0] === "-m" && args[2] === "-J") return { ok: true, out: JSON.stringify({ modem }) };
    if (cmd === "nmcli" && args.includes("NAME")) return { ok: true, out: "mobile\nhome-wifi" };
    if (cmd === "nmcli" && args[0] === "radio") return { ok: true, out: "enabled" };
    if (cmd === "python3") return { ok: true, out: "ok" };
    return { ok: true, out: "" };
  };
  return { run, calls };
}
test("PIN goes on stdin only, never in argv; last try refused", async () => {
  const m = structuredClone(LIVE);
  Object.assign(m.generic, { state: "locked", "unlock-required": "sim-pin" });
  const f = fakeRun(m);
  C.init({ run: f.run, broadcast: () => {}, calls: null, stateDir: TMP, runDir: TMP });
  const r = await C.handle("/api/cellular/pin", "POST", { pin: "4711" });
  assert.equal(r.ok, true);
  for (const c of f.calls) assert.ok(!c.args.join(" ").includes("4711"), "PIN in argv: " + c.cmd);
  assert.ok(f.calls.some((c) => c.cmd === "python3" && c.input.includes("4711")));
  m.generic["unlock-retries"] = ["sim-pin (1)"];
  const r2 = await C.handle("/api/cellular/pin", "POST", { pin: "4711" });
  assert.equal(r2.code, "last-try");
  assert.equal((await C.handle("/api/cellular/pin", "POST", { pin: "12" })).ok, false);
});
test("APN, roaming, data and mode commands", async () => {
  const f = fakeRun(LIVE);
  C.init({ run: f.run, broadcast: () => {}, calls: null, stateDir: TMP, runDir: TMP });
  assert.equal((await C.handle("/api/cellular/apn", "POST", { apn: "fast.t-mobile.com" })).ok, true);
  assert.ok(f.calls.some((c) => c.cmd === "nmcli" && c.args.includes("fast.t-mobile.com") && c.args.includes("gsm.auto-config")));
  assert.equal((await C.handle("/api/cellular/apn", "POST", { apn: "bad apn;" })).ok, false);
  await C.handle("/api/cellular/roaming", "POST", { on: true });
  assert.ok(f.calls.some((c) => c.args.join(" ") === "con modify mobile gsm.home-only no"));
  await C.handle("/api/cellular/data", "POST", { on: false });
  assert.ok(f.calls.some((c) => c.args.join(" ") === "con modify mobile connection.autoconnect no"));
  await C.handle("/api/cellular/mode", "POST", { mode: "4g" });
  assert.ok(f.calls.some((c) => c.cmd === "mmcli" && c.args.includes("--set-allowed-modes=2g|3g|4g") && c.args.includes("--set-preferred-mode=4g")));
  assert.equal((await C.handle("/api/cellular/mode", "POST", { mode: "6g" })).ok, false);
});
