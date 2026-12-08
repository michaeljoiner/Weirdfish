// What a SIM brings, driven through the fake modem (shell/fakemodem.mjs) with NetworkManager stubbed: the SIM's home
// network and emergency numbers (never its IMSI or ICCID), the phone's automatic APN written to the connection, the
// PIN and PUK, the "SIM card locked" notice, the status bar file, calls through the call framework, dialling only when
// the owner allows it, emergency numbers, and texts through the Messages provider. (cellular, 2026-11-26)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cell-sim-"));
process.env.HOME = home;                                  // util.mjs settings and state land here
const C = await import("../cellular.mjs");
const M = await import("../messages.mjs");
// No voice path unless a test gives one, so the results do not depend on the host (the phone has the real image).
(await import("../callaudio.mjs")).init({ run: async () => ({ ok: false, out: "" }), exists: () => false });
const run = path.join(home, "run");
fs.mkdirSync(run);
const DBX = path.join(home, "sp.xml");
fs.writeFileSync(DBX, `<serviceproviders format="2.0"><country code="us">
<provider><name>AweSIM</name><gsm><network-id mcc="310" mnc="260"/><apn value="wrong.mvno"><usage type="internet"/></apn></gsm></provider>
<provider><name>T-Mobile</name><gsm><network-id mcc="310" mnc="260"/><apn value="fast.t-mobile.com"><usage type="internet"/></apn></gsm></provider>
</country></serviceproviders>`);

// NetworkManager's "mobile" connection, in memory.
function nmStub() {
  const con = { "connection.autoconnect": "yes", "connection.metered": "yes", "gsm.apn": "", "gsm.username": "", "gsm.auto-config": "yes",
    "gsm.home-only": "yes", "ipv4.method": "auto", "ipv6.method": "auto", "ppp.refuse-pap": "no", "ppp.refuse-chap": "no", "gsm.password": "" };
  const calls = [];
  const runFn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== "nmcli") return { ok: false, out: "", err: "not stubbed: " + cmd };
    if (args[0] === "radio") return { ok: true, out: "enabled\n" };
    if (args.includes("--active")) return { ok: false, out: "" };
    if (args[0] === "-s") return { ok: true, out: con["gsm.password"] + "\n" };
    if (args[0] === "-t" && args[1] === "-f" && args[1 + 1].includes("NAME")) return { ok: true, out: "mobile\n" };
    if (args[0] === "-t") return { ok: true, out: args[2].split(",").map((k) => k + ":" + (con[k] ?? "")).join("\n") + "\n" };
    if (args[0] === "con" && args[1] === "modify") { for (let i = 3; i + 1 < args.length; i += 2) if (args[i] !== "gsm.password-flags") con[args[i]] = args[i + 1]; return { ok: true, out: "" }; }
    if (args[0] === "con") return { ok: true, out: "" };
    return { ok: false, out: "" };
  };
  return { con, calls, run: runFn };
}
// The call framework, as far as cellular.mjs uses it.
function callsStub() {
  const c = { providers: new Map(), reports: [], tells: 0 };
  c.addProvider = (p) => { c.providers.set(p.id, p); c.tells++; };
  c.removeProvider = (id) => { c.providers.delete(id); };
  c.report = (b) => { c.reports.push(b); };
  return c;
}
const wait = async (f, ms = 1500) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20)); return f(); };
function setup() {
  const nm = nmStub(), calls = callsStub(), notes = [], dismissed = [];
  try { fs.unlinkSync(path.join(home, ".local/share/phone/apn.json")); } catch { /* none */ }
  C.init({ run: nm.run, broadcast: () => {}, calls, runDir: run, stateDir: path.join(home, ".local/share/phone"), apnDb: DBX,
    notify: (n) => notes.push(n), dismiss: (t) => dismissed.push(t), receiveSms: null });
  return { nm, calls, notes, dismissed };
}
const fakeOn = async (scenario) => { fs.writeFileSync(path.join(run, "phone-fake-modem"), ""); return C.handle("/api/cellular/fake", "POST", { on: true, scenario }); };
const ev = (b) => C.handle("/api/cellular/fake", "POST", b);
fs.mkdirSync(path.join(home, ".local/share/phone"), { recursive: true });

test("simOf keeps the home network, the name and the emergency numbers, never the IMSI or ICCID", () => {
  const s = C.simOf({ sim: { properties: { "operator-code": "310260", "operator-name": "Mint Mobile", imsi: "310260123456789", iccid: "8901260000000000000", "emergency-numbers": ["911", "112", "x"] } } });
  assert.deepEqual(s, { simId: "310260", spn: "Mint Mobile", ecc: ["911", "112"] });
  assert.doesNotMatch(JSON.stringify(s), /123456789|8901260/);
  assert.deepEqual(C.simOf({ sim: { properties: { "operator-code": "--", "operator-name": "--", "emergency-numbers": "999, 112" } } }), { simId: null, spn: null, ecc: ["999", "112"] });
  assert.deepEqual(C.simOf(null), { simId: null, spn: null, ecc: [] });
});

test("emergency numbers: refused whatever the formatting; codes, full numbers and others are not", () => {
  for (const n of ["911", "112", "999", "000", "(911)", "9-1-1", "110", "08"]) assert.ok(C.isEmergency(n, []), n);
  for (const n of ["+1911", "*911#", "5551212", "4155550100", "1", "", "911911911"]) assert.ok(!C.isEmergency(n, []), n);
  assert.ok(C.isEmergency("1234", ["1234"]));                    // the SIM's own list (EF_ECC)
  assert.match(C.emergencyWhy({ sim: false, simState: "missing" }), /no SIM card/);
  assert.match(C.emergencyWhy({ sim: true, simState: "ready" }), /aren't supported on this phone/);
  assert.match(C.emergencyWhy({ sim: true, simState: "pin" }), /aren't supported on this phone/);
});

test("the fake modem is off without its flag file", async () => {
  setup();
  try { fs.unlinkSync(path.join(run, "phone-fake-modem")); } catch { /* none */ }
  const r = await C.handle("/api/cellular/fake", "POST", { on: true });
  assert.equal(r.ok, false);
  assert.equal(C.fakeActive(), false);
});

test("a ready SIM: state, status bar file, automatic APN by the SIM's name, written once", async () => {
  const { nm } = setup();
  const r = await fakeOn("ready");
  assert.equal(r.ok, true);
  const s = r.state;
  assert.equal(s.fake, true);
  assert.equal(s.sim, "ready"); assert.equal(s.operator, "T-Mobile"); assert.equal(s.tech, "5G"); assert.equal(s.bars, 4);
  assert.equal(s.home, "310260"); assert.equal(s.spn, "T-Mobile"); assert.deepEqual(s.ecc, ["911", "112"]);
  assert.equal(s._apn, undefined);                                  // internal, never sent
  assert.deepEqual(s.data.autoPick, { apn: "fast.t-mobile.com", provider: "T-Mobile", by: "sim", nm: "wrong.mvno" });
  assert.ok(await wait(() => nm.con["gsm.apn"] === "fast.t-mobile.com"), "the APN is written");
  assert.equal(nm.con["gsm.auto-config"], "no");
  const f = JSON.parse(fs.readFileSync(path.join(home, ".local/share/phone/apn.json"), "utf8"));
  assert.equal(f.mode, "auto"); assert.equal(f.applied.apn, "fast.t-mobile.com"); assert.equal(f.applied.by, "sim");
  const bar = JSON.parse(fs.readFileSync(path.join(run, "phone-cellular"), "utf8"));
  assert.deepEqual(bar, { on: true, sim: "ready", bars: 4, tech: "5G", roaming: false, fake: true });
  const modifies = () => nm.calls.filter((c) => c[1] === "con" && c[2] === "modify" && c.includes("gsm.apn")).length;
  const n = modifies();
  await C.refresh(); await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(modifies(), n, "nothing written again for the same SIM and choice");
  // A manual APN is left alone.
  await C.handle("/api/cellular/apn", "POST", { apn: "my.apn" });
  await C.refresh(); await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(nm.con["gsm.apn"], "my.apn");
  assert.equal((await C.refresh()).data.autoApn, false);
  // Back to Automatic: the phone's choice again.
  await C.handle("/api/cellular/apn", "POST", { auto: true });
  assert.ok(await wait(() => nm.con["gsm.apn"] === "fast.t-mobile.com"));
  // Off: the connection goes back to NetworkManager's own lookup, the flag file goes.
  await ev({ on: false });
  assert.equal(C.fakeActive(), false);
  assert.equal(nm.con["gsm.auto-config"], "yes"); assert.equal(nm.con["gsm.apn"], "");
  assert.ok(!fs.existsSync(path.join(run, "phone-fake-modem")));
});

test("roaming: the SIM's home APN, not the visited network's", async () => {
  const { nm } = setup();
  const r = await fakeOn("roaming");
  assert.equal(r.state.roaming, true); assert.equal(r.state.operator, "Vodafone UK");
  assert.equal(r.state.data.autoPick.apn, "fast.t-mobile.com"); assert.equal(r.state.data.autoPick.by, "sim");
  assert.ok(await wait(() => nm.con["gsm.apn"] === "fast.t-mobile.com"));
  await ev({ on: false });
});

test("PIN: a notice, wrong then right, the notice goes; the last try is never spent here; PUK", async () => {
  const { notes, dismissed } = setup();
  let s = (await fakeOn("pin")).state;
  assert.equal(s.sim, "pin"); assert.equal(s.retries["sim-pin"], 3);
  assert.equal(notes.length, 1); assert.equal(notes[0].tag, "sim-locked"); assert.deepEqual(notes[0].navigate, { view: "settings", section: "mobile" });
  let r = await C.handle("/api/cellular/pin", "POST", { pin: "0000" });
  assert.equal(r.ok, false); assert.equal(r.code, "wrong"); assert.equal(r.state.retries["sim-pin"], 2);
  r = await C.handle("/api/cellular/pin", "POST", { pin: "1234" });
  assert.equal(r.ok, true); assert.equal(r.state.sim, "ready");
  assert.deepEqual(dismissed, ["sim-locked"]);
  // One try left: refused before it reaches the SIM.
  await ev({ scenario: "pin" });
  await C.handle("/api/cellular/pin", "POST", { pin: "0000" });
  await C.handle("/api/cellular/pin", "POST", { pin: "0000" });
  r = await C.handle("/api/cellular/pin", "POST", { pin: "0000" });
  assert.equal(r.code, "last-try"); assert.equal(r.state.retries["sim-pin"], 1);
  // PUK
  s = (await ev({ scenario: "puk" })).state;
  assert.equal(s.sim, "puk");
  assert.equal(notes.at(-1).title, "SIM card blocked");
  r = await C.handle("/api/cellular/pin", "POST", { puk: "12345678", pin: "4321" });
  assert.equal(r.ok, true); assert.equal(r.state.sim, "ready");
  await ev({ on: false });
});

test("calls: ring, answer, keypad, end; dialling only when allowed; no SIM, no provider", async () => {
  const { calls } = setup();
  await fakeOn("ready");
  const p = calls.providers.get("cellular");
  assert.ok(p, "the cellular provider joins with a ready SIM");
  assert.equal(p.canDial(), false, "not offered for dialling by default");
  await ev({ call: "in", number: "+15550102020" });
  let last = calls.reports.at(-1);
  assert.equal(last.state, "ringing"); assert.equal(last.number, "+15550102020"); assert.equal(last.direction, "in");
  assert.equal(last.caps.answer, true); assert.equal(last.caps.mute, false);
  assert.deepEqual(await p.act({ key: last.callId }, "answer"), { ok: true });
  await C.refresh();
  last = calls.reports.at(-1);
  assert.equal(last.state, "active"); assert.equal(last.caps.dtmf, true);
  assert.deepEqual(await p.act({ key: last.callId }, "dtmf", "12#"), { ok: true });
  assert.deepEqual(await p.act({ key: last.callId }, "hangup"), { ok: true });
  await C.refresh();
  assert.equal(calls.reports.at(-1).state, "ended");
  // Dialling: switched on by the owner, then a call goes out and the far end answers.
  const t = calls.tells;
  const r = await C.handle("/api/cellular/calls", "POST", { on: true });
  assert.equal(r.state.dial, true); assert.equal(p.canDial(), true);
  assert.ok(calls.tells > t, "the framework is told canDial changed");
  const d = await p.dial("+15550103030");
  assert.equal(d.ok, true); assert.match(d.key, /\/Call\/\d+$/);
  await C.refresh();
  assert.equal(calls.reports.at(-1).state, "dialing");
  await ev({ call: "answer" });
  assert.equal(calls.reports.at(-1).state, "active");
  await ev({ call: "end" });
  assert.equal(calls.reports.at(-1).state, "ended");
  await C.handle("/api/cellular/calls", "POST", { on: false });
  assert.equal(p.canDial(), false);
  // The SIM goes: the provider goes.
  await ev({ scenario: "missing" });
  assert.equal(calls.providers.has("cellular"), false);
  await ev({ on: false });
});

test("call sound follows the call: on when active (loopback with the fake), off when it ends; mobile calls on by default", async () => {
  const CA = await import("../callaudio.mjs");
  const sets = [];
  const run = async (cmd, args) => {
    if (cmd === "pactl") return { ok: true, out: args[2] === "sinks" ? "1\talsa_output.platform-sound.HiFi__Speaker__sink\tx\n" : "2\talsa_input.platform-sound.HiFi__Mic__source\tx\n" };
    if (cmd === "amixer" && args.includes("cget")) return { ok: true, out: ": values=" + (sets.filter((x) => x.startsWith("Voice Call Switch")).at(-1) === "Voice Call Switch 1" ? "on" : "off") + "\n" };
    if (cmd === "amixer") { sets.push(args.find((x) => x.startsWith("name=")).slice(5) + " " + args.at(-1)); return { ok: true, out: "" }; }
    return { ok: false, out: "" };
  };
  CA._reset();
  CA.init({ run, spawn: () => { const e = new EventEmitter(); e.kill = () => {}; return e; }, exists: () => true });
  delete (await import("../util.mjs")).settings.cellularCalls;   // the owner never chose: the default applies
  const { calls } = setup();
  let s = (await fakeOn("ready")).state;
  assert.equal(s.callAudio, "ready"); assert.equal(s.audio, "off");
  assert.equal(s.dial, true, "with the call sound path, mobile calls are on unless the owner turned them off");
  assert.match(C.emergencyWhy(), /aren't supported on this phone/);
  const answer = async () => {
    const ring = calls.reports.filter((x) => x.state === "ringing").at(-1);
    await calls.providers.get("cellular").act({ key: ring.callId }, "answer");
    await C.refresh();
  };
  // Without "audio loopback" the fake never touches the voice path.
  await ev({ call: "in" });
  await answer();
  assert.equal(calls.reports.at(-1).state, "active");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sets.length, 0, "no voice path for a plain fake call");
  await ev({ call: "end" });
  // With it: the real sequence, with the loopback VSID.
  await ev({ audio: "loopback" });
  await ev({ call: "in" });
  await answer();
  assert.ok(await wait(() => sets.includes("Voice Call Switch 1")), "switched on when the call went active");
  assert.ok(sets.includes("Voice VSID " + 0x12006000), "loopback VSID with the fake");
  assert.equal((await C.refresh()).audio, "on");
  await ev({ call: "end" });
  assert.ok(await wait(() => sets.at(-1) === "Voice Call Switch 0"), "off when the call ended");
  s = await C.refresh();
  assert.equal(s.audio, "off");
  await ev({ on: false });
  CA._reset();
});

test("texts through the Messages provider with the fake in front", async () => {
  setup();
  await fakeOn("ready");
  const prov = M.modemProvider({ run: C.fakeable(async () => ({ ok: false, out: "" })) });
  assert.deepEqual(await prov.status(), { ready: true, why: "", number: undefined });
  const s = await prov.send("+15550102020", "Hi 'there'\nline two");
  assert.equal(s.ok, true);
  const v = (await ev({ sms: "in", from: "+15550104040", text: "Reply text" })).fake;
  assert.deepEqual(v.sent.at(-1), { number: "+15550102020", text: "Hi 'there'\nline two" });
  const got = await prov.list();
  assert.equal(got.length, 1); assert.equal(got[0].address, "+15550104040"); assert.equal(got[0].body, "Reply text");
  assert.equal((await prov.remove(got[0].ref)).ok, true);
  assert.equal((await prov.list()).length, 0);
  const f = await prov.send("+15550102020", "please fail");
  assert.equal(f.ok, false);
  await ev({ scenario: "missing" });
  assert.equal((await prov.status()).why, "No SIM card");
  await ev({ on: false });
});
