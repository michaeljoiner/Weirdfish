// Manual APN editor, metered flag, IP type and the no-SIM states of shell/cellular.mjs (task #224, 2026-11-18).
// HOME points at a temp folder before the module loads, so the MMS file never lands in a real state folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cell-apn-"));
process.env.HOME = home;
const C = await import("../cellular.mjs");

const NOSIM = { generic: { state: "failed", "state-failed-reason": "sim-missing", sim: "--", "unlock-required": "--", "unlock-retries": [],
  "access-technologies": [], "signal-quality": { value: "0" }, "current-capabilities": ["gsm-umts, lte, 5gnr"],
  "current-modes": "allowed: 2g, 3g, 4g, 5g; preferred: 5g",
  "supported-modes": ["allowed: 2g; preferred: none", "allowed: 3g; preferred: none", "allowed: 4g; preferred: none", "allowed: 2g, 3g, 4g, 5g; preferred: 5g"] },
  "3gpp": { "operator-name": "--", "registration-state": "--" } };

// A fake nmcli that remembers `con modify` the way NetworkManager would, and answers the field list the module asks for.
function fake(modem) {
  const con = { "connection.autoconnect": "yes", "connection.metered": "yes", "gsm.apn": "", "gsm.username": "", "gsm.auto-config": "yes",
    "gsm.home-only": "yes", "ipv4.method": "auto", "ipv6.method": "auto", "ppp.refuse-pap": "no", "ppp.refuse-chap": "no", "gsm.password": "" };
  const calls = [];
  const run = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "mmcli" && args[0] === "-L") return { ok: true, out: JSON.stringify({ "modem-list": ["/org/freedesktop/ModemManager1/Modem/0"] }) };
    if (cmd === "mmcli" && args[0] === "-m" && args[2] === "-J") return { ok: true, out: JSON.stringify({ modem }) };
    if (cmd === "mmcli") return { ok: false, out: "", err: "error: modem is in failed state" };
    if (cmd !== "nmcli") return { ok: true, out: "" };
    if (args.includes("NAME")) return { ok: true, out: "mobile" };
    if (args[0] === "radio") return { ok: true, out: "enabled" };
    if (args[0] === "-s") return { ok: true, out: con["gsm.password"] };
    if (args[0] === "-t" && args.includes("--active")) return { ok: false, out: "" };
    if (args[0] === "-t") return { ok: true, out: Object.entries(con).filter(([k]) => k !== "gsm.password").map(([k, v]) => `${k}:${v}`).join("\n") };
    if (args[0] === "con" && args[1] === "modify") {
      // NetworkManager's quirks (seen on the phone): an empty gsm.password is ignored unless the same call sets the flags to 4,
      // and gsm.auto-config yes is dropped while a password is still saved.
      const kv = {}; for (let i = 3; i < args.length; i += 2) kv[args[i]] = args[i + 1];
      for (const [k, v] of Object.entries(kv)) {
        if (k === "gsm.password" && v === "" && kv["gsm.password-flags"] !== "4") continue;
        if (k === "gsm.auto-config" && v === "yes" && (kv["gsm.password"] ?? con["gsm.password"]) !== "") continue;
        con[k] = v;
      }
      return { ok: true, out: "" };
    }
    return { ok: true, out: "" };
  };
  return { run, calls, con };
}
const setup = (modem = NOSIM) => { const f = fake(modem); C.init({ run: f.run, broadcast: () => {}, calls: null, runDir: home }); return f; };

test("no SIM: defaults read back as IPv4+IPv6, metered, no roaming, automatic APN", async () => {
  setup();
  const s = await C.refresh();
  assert.equal(s.sim, "missing");
  assert.equal(s.data.ipType, "ipv4v6");
  assert.equal(s.data.metered, true);
  assert.equal(s.data.roaming, false);
  assert.equal(s.data.autoApn, true);
  assert.equal(s.data.auth, "auto");
  assert.equal(s.data.hasPassword, false);
});
test("manual APN: fields, auth, password kept when left out, MMS stored", async () => {
  const f = setup();
  const r = await C.handle("/api/cellular/apn", "POST", { apn: "wholesale", user: "me", password: "s3cret", auth: "pap", ipType: "ipv4",
    mms: { mmsc: "http://mms.example.com/mms", proxy: "192.0.2.1", port: "8080" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(f.con["gsm.apn"], "wholesale");
  assert.equal(f.con["gsm.auto-config"], "no");
  assert.equal(f.con["gsm.username"], "me");
  assert.equal(f.con["gsm.password"], "s3cret");
  assert.equal(f.con["ppp.refuse-chap"], "yes");
  assert.equal(f.con["ppp.refuse-pap"], "no");
  assert.equal(f.con["ipv6.method"], "disabled");
  const s = r.state;
  assert.equal(s.data.auth, "pap");
  assert.equal(s.data.ipType, "ipv4");
  assert.equal(s.data.hasPassword, true);
  assert.equal(s.data.user, "me");
  assert.deepEqual(s.data.mms, { mmsc: "http://mms.example.com/mms", proxy: "192.0.2.1", port: "8080" });
  assert.equal(JSON.stringify(s).includes("s3cret"), false, "the password never goes out in the state");
  // a second save without a password keeps the saved one
  await C.handle("/api/cellular/apn", "POST", { apn: "wholesale", user: "me2" });
  assert.equal(f.con["gsm.password"], "s3cret");
  assert.equal(f.con["gsm.username"], "me2");
  // Automatic clears the manual values and the auth choice
  const a = await C.handle("/api/cellular/apn", "POST", { auto: true });
  assert.equal(a.ok, true);
  assert.equal(a.state.data.autoApn, true, "auto-config really went back on");
  assert.equal(a.state.data.hasPassword, false);
  assert.equal(f.con["gsm.password-flags"], "0");
  assert.equal(f.con["gsm.auto-config"], "yes");
  assert.equal(f.con["gsm.username"], "");
  assert.equal(f.con["gsm.password"], "");
  assert.equal(f.con["ppp.refuse-chap"], "no");
});
test("manual APN: bad values refused before nmcli runs", async () => {
  const f = setup();
  const before = () => f.calls.filter((c) => c.args[1] === "modify").length;
  for (const b of [{ apn: "bad apn;" }, { apn: "" }, { apn: "ok", auth: "eap" }, { apn: "ok", ipType: "ipv9" },
    { apn: "ok", mms: { mmsc: "ftp://x" } }, { apn: "ok", mms: { port: "70000" } }, { apn: "ok", mms: { proxy: "a b" } }, { apn: "ok", user: "x".repeat(65) }]) {
    assert.equal((await C.handle("/api/cellular/apn", "POST", b)).ok, false, JSON.stringify(b));
  }
  assert.equal(before(), 0);
});
test("metered, IP type and roaming commands, with no SIM", async () => {
  const f = setup();
  assert.equal((await C.handle("/api/cellular/metered", "POST", { on: false })).state.data.metered, false);
  assert.equal(f.con["connection.metered"], "no");
  assert.equal((await C.handle("/api/cellular/metered", "POST", { on: true })).state.data.metered, true);
  assert.equal((await C.handle("/api/cellular/iptype", "POST", { type: "ipv6" })).state.data.ipType, "ipv6");
  assert.equal(f.con["ipv4.method"], "disabled");
  assert.equal((await C.handle("/api/cellular/iptype", "POST", { type: "ipv4v6" })).state.data.ipType, "ipv4v6");
  assert.equal(f.con["ipv4.method"] + f.con["ipv6.method"], "autoauto");
  assert.equal((await C.handle("/api/cellular/iptype", "POST", { type: "both" })).ok, false);
  assert.equal((await C.handle("/api/cellular/roaming", "POST", { on: true })).state.data.roaming, true);
  assert.equal(f.con["gsm.home-only"], "no");
  assert.equal((await C.handle("/api/cellular/roaming", "POST", { on: false })).state.data.roaming, false);
});
test("preferred network type with no SIM: the mmcli call is made, the refusal reaches the page", async () => {
  const f = setup();
  const r = await C.handle("/api/cellular/mode", "POST", { mode: "4g" });
  assert.ok(f.calls.some((c) => c.cmd === "mmcli" && c.args.includes("--set-allowed-modes=2g|3g|4g") && c.args.includes("--set-preferred-mode=4g")));
  assert.equal(r.ok, false);
  assert.ok(r.error.length > 0);
});
