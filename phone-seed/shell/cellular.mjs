// Cellular (modem2 lane, 2026-11-18; docs/MODEM.md): the mobile network for the status bar, the control center, Settings >
// Mobile network and the call framework. ModemManager and NetworkManager do the work; this module reads them and changes
// them as the phone user (polkit allows the phone-server process: it runs in the owner's display session, checked with pkcheck
// 2026-11-18), so nothing here needs sudo.
//
// At boot phone-cellular.service boots the modem parked and starts ModemManager. With no SIM, ModemManager's modem sits
// in failed/sim-missing and nothing here polls: the state comes from `gdbus monitor` on ModemManager (it says nothing
// while nothing changes), read again 1 s after each signal. NetworkManager's "mobile" connection (autoconnect, APN from
// mobile-broadband-provider-info) brings data up by itself when a usable SIM is there.
//
// Routes (POST ones need an unlocked phone, server.mjs LOCK_GUARD):
//   GET  /api/cellular                 state (below); never an IMEI, IMSI, ICCID or the own number
//   POST /api/cellular/radio {on}      the WWAN radio (nmcli radio wwan): off parks the modem, airplane mode uses it
//   POST /api/cellular/data {on}       mobile data: autoconnect of "mobile" and up/down
//   POST /api/cellular/roaming {on}    data while roaming (gsm.home-only)
//   POST /api/cellular/apn {auto} | {apn, user?, password?, auth?, ipType?, mms?}
//        auth auto|pap|chap, ipType ipv4v6|ipv4|ipv6, mms {mmsc, proxy, port}; a password left out is kept
//   POST /api/cellular/metered {on}    the connection's metered flag (apps and updates go easy on a metered link)
//   POST /api/cellular/iptype {type}   ipv4v6 (the default) | ipv4 | ipv6, without touching the rest of the APN
//   POST /api/cellular/mode {mode}     5g | 4g | 3g | 2g: the best network type allowed (5g allows all)
//   POST /api/cellular/pin {pin} | {puk, pin}   unlock the SIM (sent to ModemManager on stdin, never logged)
// Event: `cellular` with the same shape as GET.
//
// Calls: when the modem has a SIM, a "cellular" provider joins the call framework (shell/calls.mjs) through
// ModemManager's Voice interface. Call control only: this SoC has no modem to codec voice path on mainline yet, so a
// cellular call has no sound (docs/MODEM.md "Call audio"). It never becomes the default for dialling while that holds.
// UNVERIFIED with a SIM (none in this phone): every path past "sim-missing" is written from ModemManager's documented
// D-Bus API and mmcli's JSON keys.

import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { run, broadcast, STATE_DIR, RUN_DIR, readJSON, writeJSON, settings, saveSettings } from "./util.mjs";
import * as apndb from "./apndb.mjs";
import * as fakemodem from "./fakemodem.mjs";
import * as callaudio from "./callaudio.mjs";                         // the ADSP voice path, on while a mobile call is

const MM = "org.freedesktop.ModemManager1";
const CON = "mobile";
const log = (...a) => console.log("cellular:", ...a);

// deps.run is the real run(); every command goes through cmd(), which asks the fake modem first while it is on.
let deps = { run, broadcast, spawn, calls: null, notify: null, receiveSms: null, runDir: RUN_DIR, stateDir: STATE_DIR, apnDb: apndb.DB };
let last = null;            // the last state sent
let modemPath = null;

// ---- the fake modem (shell/fakemodem.mjs, bin/phone-fake-modem) -----------------------------------------------------
let fake = null;
const FAKE_FLAG = () => path.join(deps.runDir, "phone-fake-modem");
const cmd = (c, args, opts) => (fake && fake.run(c, args, opts)) || deps.run(c, args, opts);
export const fakeActive = () => !!fake;
// For other modules that talk to ModemManager (the Messages provider): their own runner, with the fake first.
export const fakeable = (realRun) => (c, args, ...rest) => (fake && fake.run(c, args, typeof rest[0] === "object" ? rest[0] : {})) || realRun(c, args, ...rest);

// ---- reading ------------------------------------------------------------------------------------------------------

const dash = (v) => (v == null || v === "--" || v === "" ? null : v);
const modesOf = (s) => {     // "allowed: 2g, 3g, 4g, 5g; preferred: 5g" -> {allowed: [...], preferred}
  const m = /allowed:\s*([^;]*)(?:;\s*preferred:\s*(\S+))?/.exec(String(s || ""));
  return m ? { allowed: m[1].split(/,\s*/).filter(Boolean), preferred: m[2] && m[2] !== "none" ? m[2] : null } : null;
};
// Access technologies to the short name a status bar shows. 5G NSA reports lte and 5gnr together.
export function techName(list) {
  const t = new Set(list || []);
  if (t.has("5gnr")) return "5G";
  if (t.has("lte")) return "LTE";
  if (["hspa-plus", "hspa", "hsdpa", "hsupa", "umts", "evdo0", "evdoa", "evdob"].some((x) => t.has(x))) return "3G";
  if (t.has("edge")) return "E";
  if (["gsm", "gsm-compact", "gprs", "1xrtt"].some((x) => t.has(x))) return "2G";
  return null;
}
export const barsOf = (q) => (q == null ? 0 : q >= 70 ? 4 : q >= 45 ? 3 : q >= 25 ? 2 : q > 5 ? 1 : 0);

// The state from mmcli -m X -J (the modem object, or null), NetworkManager's view, the radio switch and the SIM's own
// answers (mmcli -i X -J: {simId: MCC+MNC from the IMSI, spn, ecc: [emergency numbers]}; never the IMSI or ICCID).
export function parse(modem, nm = {}, radio = true, sim = null) {
  const s = { ok: true, radio, modem: !!modem, state: null, reason: null, sim: "none", unlock: null, retries: {},
    operator: null, operatorCode: null, registration: null, roaming: false, tech: null, signal: null, bars: 0, voice: false,
    home: sim && sim.simId || null, spn: sim && sim.spn || null, ecc: (sim && sim.ecc) || [], dial: false, fake: !!nm.fake,
    callAudio: nm.callAudio || "none", audio: nm.audio || "off",
    modes: null, supportedModes: [], data: { enabled: nm.autoconnect !== false, connected: false, roaming: nm.homeOnly === false,
      apn: nm.apn || null, autoApn: nm.autoApn !== false, autoPick: null, ip4: nm.ip4 || null, ip6: nm.ip6 || null, metered: nm.metered !== false,
      user: nm.user || null, hasPassword: !!nm.hasPassword, auth: nm.auth || "auto", ipType: nm.ipType || "ipv4v6", mms: nm.mms || { mmsc: "", proxy: "", port: "" } } };
  if (!modem) { s.sim = "unknown"; return s; }
  const g = modem.generic || {}, p3 = modem["3gpp"] || {};
  s.state = dash(g.state);
  s.reason = dash(g["state-failed-reason"]);
  const unlock = dash(g["unlock-required"]);
  s.unlock = unlock;
  for (const r of g["unlock-retries"] || []) { const m = /^(\S+)\s*\((\d+)\)/.exec(r); if (m) s.retries[m[1]] = Number(m[2]); }
  if (s.state === "failed" && /sim-missing/.test(s.reason || "")) s.sim = "missing";
  else if (s.state === "failed" && /sim-error/.test(s.reason || "")) s.sim = "error";
  else if (s.state === "locked" || (unlock && unlock !== "sim-pin2")) s.sim = unlock === "sim-puk" ? "puk" : "pin";
  else if (dash(g.sim)) s.sim = "ready";
  s.operator = dash(p3["operator-name"]);
  s.operatorCode = dash(p3["operator-code"]);
  s.registration = dash(p3["registration-state"]);
  s.roaming = s.registration === "roaming";
  const registered = s.registration === "home" || s.registration === "roaming";
  s.tech = registered ? techName(g["access-technologies"]) : null;
  const q = Number((g["signal-quality"] || {}).value);
  s.signal = registered && Number.isFinite(q) ? q : null;
  s.bars = registered ? barsOf(s.signal) : 0;
  s.voice = (g["current-capabilities"] || []).length > 0 && s.sim === "ready";
  // Placing calls over the network: whenever this phone has the call sound path (docs/MODEM.md "Call audio"). The Phone
  // app dials only over the SIM since 2026-11-27, so Settings has no switch for it any more; settings.cellularCalls
  // (POST /api/cellular/calls) stays for tests and the fake modem. Incoming calls ring either way.
  s.dial = s.voice && registered && (settings.cellularCalls ?? nm.callAudio === "ready") === true;
  s.modes = modesOf(g["current-modes"]);
  const best = ["5g", "4g", "3g", "2g"];
  s.supportedModes = best.filter((m) => (g["supported-modes"] || []).some((x) => (modesOf(x) || { allowed: [] }).allowed.includes(m)));
  s.data.connected = s.state === "connected" || !!nm.connected;
  return s;
}

async function readModem() {
  const l = await cmd("mmcli", ["-L", "-J"], { timeout: 6000 });
  let list = [];
  try { list = JSON.parse(l.out)["modem-list"] || []; } catch { /* ModemManager not running */ }
  modemPath = list[0] || null;
  if (!modemPath) return null;
  const r = await cmd("mmcli", ["-m", modemPath.split("/").pop(), "-J"], { timeout: 6000 });
  try { return JSON.parse(r.out).modem || null; } catch { return null; }
}
// The SIM's home network (MCC+MNC of the IMSI), its service provider name and its emergency numbers. mmcli also prints
// the IMSI and ICCID: they are read past and never kept. Cached per SIM object once the card has answered.
let simCache = { path: null, v: null };
export function simOf(j) {
  const p = (j && j.sim && j.sim.properties) || {};
  const id = String(dash(p["operator-code"]) || "").replace(/\D/g, "");
  const ecc = (Array.isArray(p["emergency-numbers"]) ? p["emergency-numbers"] : String(dash(p["emergency-numbers"]) || "").split(/[,\s]+/))
    .map((x) => String(x).replace(/\D/g, "")).filter((x) => /^\d{2,6}$/.test(x));
  return { simId: /^\d{5,6}$/.test(id) ? id : null, spn: dash(p["operator-name"]) ? String(p["operator-name"]).trim().slice(0, 40) : null, ecc: [...new Set(ecc)] };
}
async function readSim(modem) {
  const sp = modem && dash((modem.generic || {}).sim);
  if (!sp || sp === "/") return null;
  if (simCache.path === sp && simCache.v && simCache.v.simId) return simCache.v;
  const r = await cmd("mmcli", ["-i", sp.split("/").pop(), "-J"], { timeout: 6000 });
  let v = null;
  try { v = simOf(JSON.parse(r.out)); } catch { v = null; }
  simCache = { path: sp, v };
  return v;
}
// Automatic or manual APN (Settings > Cellular > Access point). "auto" means the phone chooses (apndb.auto, applyAuto);
// before this file existed it meant NetworkManager's gsm.auto-config, which is how a missing file is read.
const APN_FILE = () => path.join(deps.stateDir, "apn.json");
const apnMode = (nm) => { const f = readJSON(APN_FILE(), null); return f && (f.mode === "auto" || f.mode === "manual") ? f : { mode: nm.autoApn === false ? "manual" : "auto", applied: null }; };
async function readNm() {
  const r = await cmd("nmcli", ["-t", "-f", "connection.autoconnect,connection.metered,gsm.apn,gsm.username,gsm.auto-config,gsm.home-only,ipv4.method,ipv6.method,ppp.refuse-pap,ppp.refuse-chap", "con", "show", CON], { timeout: 5000 });
  const nm = { exists: r.ok, fake: !!fake };
  for (const line of r.out.split("\n")) {
    const i = line.indexOf(":"); if (i < 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 1).replace(/\\:/g, ":");
    if (k === "connection.autoconnect") nm.autoconnect = v === "yes";
    else if (k === "gsm.apn") nm.apn = v || null;
    else if (k === "gsm.auto-config") nm.autoApn = v === "yes";
    else if (k === "gsm.home-only") nm.homeOnly = v === "yes";
    else if (k === "gsm.username") nm.user = v || null;
    else if (k === "connection.metered") nm.metered = v !== "no";            // yes, guess and unknown count as metered
    else if (k === "ipv4.method") nm.m4 = v;
    else if (k === "ipv6.method") nm.m6 = v;
    else if (k === "ppp.refuse-pap") nm.noPap = v === "yes";
    else if (k === "ppp.refuse-chap") nm.noChap = v === "yes";
  }
  nm.ipType = nm.m4 === "disabled" ? "ipv6" : nm.m6 === "disabled" || nm.m6 === "ignore" ? "ipv4" : "ipv4v6";
  nm.auth = nm.noChap && !nm.noPap ? "pap" : nm.noPap && !nm.noChap ? "chap" : "auto";
  nm.mms = readMms();
  nm.nmAuto = nm.autoApn !== false;                  // NetworkManager's own gsm.auto-config
  nm.apnFile = apnMode(nm);
  nm.autoApn = nm.apnFile.mode === "auto";
  if (r.ok) {      // only whether a password is saved: the secret itself stays on this side of nmcli
    const w = await cmd("nmcli", ["-s", "-g", "gsm.password", "con", "show", CON], { timeout: 5000 });
    nm.hasPassword = w.ok && w.out.trim() !== "";
  }
  const a = await cmd("nmcli", ["-t", "-f", "GENERAL.STATE,IP4.ADDRESS,IP6.ADDRESS", "con", "show", "--active", CON], { timeout: 5000 });
  if (a.ok && a.out) {
    nm.connected = /GENERAL.STATE:activated/.test(a.out);
    nm.ip4 = (/IP4.ADDRESS\[1\]:([^\n]+)/.exec(a.out) || [])[1] || null;
    nm.ip6 = (/IP6.ADDRESS\[1\]:([^\n]+)/.exec(a.out) || [])[1]?.replace(/\\:/g, ":") || null;
  }
  return nm;
}
async function readRadio() {
  const r = await cmd("nmcli", ["radio", "wwan"], { timeout: 4000 });
  const v = r.ok ? r.out.trim() : "";
  return v === "enabled" ? true : v === "disabled" ? false : null;      // null: unknown (no NetworkManager)
}

export async function read() {
  const [modem, nm, radio] = await Promise.all([readModem(), readNm(), readRadio()]);
  const sim = modem ? await readSim(modem) : null;
  // Call sound: "ready" (the voice path and its image are on this phone) or "none" (a call would have no sound).
  const ca = await callaudio.probe(), cs = callaudio.state();
  nm.callAudio = ca.ready ? "ready" : "none";
  nm.audio = cs.on ? "on" : audioFailed ? "failed" : "off";
  const s = parse(modem, nm, radio, sim);
  if (s.sim === "ready" && (s.home || s.operatorCode)) {
    const a = apndb.auto({ simId: s.home, spn: s.spn, netId: s.operatorCode, network: s.operator }, deps.apnDb);
    s.data.autoPick = { apn: a.apn, provider: a.provider, by: a.by, nm: a.nm };
  }
  s._apn = { file: nm.apnFile, nmAuto: nm.nmAuto, user: nm.user || "", auth: nm.auth || "auto", apn: nm.apn || "" };   // for applyAuto; not sent
  return s;
}

// "Automatic" APN, chosen by the phone (apndb.auto: the SIM's home network and name, IMS APNs skipped, the network's
// default when nothing is listed) and written to the connection as an explicit APN, once per SIM and choice. Until a
// SIM has answered, NetworkManager's gsm.auto-config stays on as the fallback. Never runs in manual mode.
let applying = null;
export async function applyAuto(s) {
  const k = s && s._apn;
  if (!k || k.file.mode !== "auto" || s.sim !== "ready" || !s.data.autoPick || !s.home && !s.operatorCode) return false;
  const p = apndb.auto({ simId: s.home, spn: s.spn, netId: s.operatorCode, network: s.operator }, deps.apnDb);
  const key = (s.home || s.operatorCode) + "/" + p.apn;
  const done = k.file.applied && k.file.applied.key === key && !k.nmAuto && k.apn === p.apn;
  if (done || applying) return false;
  applying = (async () => {
    const auth = p.auth === "pap" ? "pap" : p.auth === "chap" ? "chap" : "auto";
    const c = p.password ? { ok: true } : await clearPassword();
    if (!c.ok) return false;
    const r = await nmcli(["con", "modify", CON, "gsm.auto-config", "no", "gsm.apn", p.apn, "gsm.username", p.username || "",
      ...(p.password ? ["gsm.password", p.password, "gsm.password-flags", "0"] : []), ...authArgs(auth)]);
    if (!r.ok) { log("automatic APN not written:", (r.err || "").slice(0, 120)); return false; }
    writeJSON(APN_FILE(), { mode: "auto", applied: { key, apn: p.apn, by: p.by, at: Date.now() } });
    log(`automatic APN: ${p.apn || "(network default)"} from ${p.by === "default" ? "the network" : (p.provider || "?") + " (" + p.why + ", by " + p.by + ")"}${p.nm != null && p.nm !== p.apn ? "; NetworkManager would have used " + p.nm : ""}`);
    await reconnect();
    return true;
  })().finally(() => { applying = null; });
  return applying;
}
// Back to NetworkManager's own lookup (no SIM information): the state before any SIM, and after the fake modem.
async function apnBaseline() {
  const c = await clearPassword();
  if (!c.ok) return c;
  const r = await nmcli(["con", "modify", CON, "gsm.auto-config", "yes", "gsm.apn", "", "gsm.username", "", ...authArgs("auto")]);
  if (r.ok) writeJSON(APN_FILE(), { mode: "auto", applied: null });
  return r;
}
let reading = null;
export async function refresh() {
  if (reading) return reading;
  reading = (async () => {
    const full = await read();
    const { _apn, ...s } = full;
    const key = JSON.stringify(s);
    if (key !== JSON.stringify(last)) {
      const before = JSON.stringify(summary());
      const was = last;
      last = s;
      deps.broadcast({ type: "cellular", ...s });
      if (JSON.stringify(summary()) !== before) { writeBarFile(); if (deps.onChange) deps.onChange(summary()); }    // control center, status bars
      simNotice(was, s);
    }
    syncCalls(s).catch(() => {});
    applyAuto(full).catch((e) => log("automatic APN:", e.message));
    return s;
  })().finally(() => { reading = null; });
  return reading;
}
// The native status bar over apps (shell/phone-shell.py StatusBar) draws the bars from this file; it watches it with a
// file monitor, so nothing polls. Written only when the short form changes.
const BAR_FILE = () => path.join(deps.runDir, "phone-cellular");
function writeBarFile() {
  const c = summary(true);
  try { fs.writeFileSync(BAR_FILE() + ".tmp", JSON.stringify({ on: !!c.on, sim: c.simState || "unknown", bars: c.bars | 0, tech: c.tech || null, roaming: !!c.roaming, fake: !!c.fake })); fs.renameSync(BAR_FILE() + ".tmp", BAR_FILE()); }
  catch (e) { log("bar file:", e.message); }
}
// A SIM that asks for its PIN (at boot, or after it was put in) gets a notification that opens Settings > Cellular,
// as Android does; it goes away once the card is unlocked or taken out.
function simNotice(was, s) {
  const lockedNow = s.sim === "pin" || s.sim === "puk";
  const lockedBefore = was && (was.sim === "pin" || was.sim === "puk");
  if (!deps.notify) return;
  if (lockedNow && (!lockedBefore || was.sim !== s.sim)) {
    const puk = s.sim === "puk";
    Promise.resolve(deps.notify({ app: "Settings", appId: "settings", tag: "sim-locked", title: puk ? "SIM card blocked" : "SIM card locked",
      body: puk ? "Enter the PUK from the SIM's card to use calls, texts and mobile data." : "Enter the SIM PIN to use calls, texts and mobile data.",
      navigate: { view: "settings", section: "mobile" } })).catch(() => {});
  } else if (!lockedNow && lockedBefore && deps.dismiss) Promise.resolve(deps.dismiss("sim-locked")).catch(() => {});
}
// The short form the control center and the status bars use. A read older than 30 s starts a fresh one in the
// background (NetworkManager's radio switch and NetworkManager-only changes send no ModemManager signal).
let lastAt = 0;
export function summary(quiet) {
  if (!quiet && Date.now() - lastAt > 30e3) { lastAt = Date.now(); refresh().catch(() => {}); }
  const s = last;
  if (!s) return { on: false, sim: false, bars: 0 };
  return { on: s.radio && s.modem && s.sim !== "missing" && s.sim !== "unknown", radio: s.radio, sim: s.sim === "ready" || s.sim === "pin" || s.sim === "puk",
    simState: s.sim, bars: s.bars, tech: s.tech, operator: s.operator, roaming: s.roaming, data: s.data.connected, fake: s.fake || undefined };
}

// ---- emergency numbers -------------------------------------------------------------------------------------------
// No emergency call can work from this phone: a cellular call has no sound (docs/MODEM.md "Call audio") and Google
// Voice does not connect them. So a dial to one of these numbers is refused, through every provider, with a plain
// message, instead of a call that seems to go through and carries no voice (shell/calls.mjs dial). The list: the
// numbers every GSM phone treats as emergency (3GPP TS 22.101: 112, 911; with a SIM also 000, 08, 110, 118, 119, 999),
// common national ones, and whatever the SIM lists (EF_ECC, the `ecc` above).
const ECC = ["112", "911", "000", "08", "110", "118", "119", "999", "100", "101", "102", "103", "108", "15", "17", "18", "113", "115", "117", "122", "123", "190", "192", "193", "997", "998", "061", "062", "091", "092"];
export function isEmergency(number, extra = (last && last.ecc) || []) {
  const raw = String(number || "").trim();
  if (!raw || /[*#+]/.test(raw)) return false;               // codes and full international numbers are not
  const d = raw.replace(/[\s().-]/g, "");
  if (!/^\d{2,6}$/.test(d)) return false;
  return ECC.includes(d) || extra.includes(d);
}
// What the Emergency screen and the Phone app say, true for the SIM state it is said in.
export function emergencyWhy(c = summary(true)) {
  if (c && c.sim) return "Emergency calls aren't supported on this phone. Use another phone to call 911 or your local emergency number.";
  return "This phone has no SIM card, so it cannot call 911 or any emergency number.";
}

// ---- watching -----------------------------------------------------------------------------------------------------

let watcher = null, soon = null;
const later = () => { clearTimeout(soon); soon = setTimeout(() => refresh().catch(() => {}), 1000); soon.unref?.(); };
export function start() {
  if (watcher) return;
  let child = null, wait = 5000, t0 = 0, stopped = false, timer = null;
  const go = () => {
    if (stopped) return;
    t0 = Date.now();
    child = deps.spawn("gdbus", ["monitor", "--system", "--dest", MM]);
    child.stdout.on("data", (d) => { if (/PropertiesChanged|StateChanged|CallAdded|CallDeleted|InterfacesAdded|InterfacesRemoved|ModemManager1 /.test(String(d))) later(); });
    child.on("exit", () => {
      child = null;
      if (stopped) return;
      wait = Date.now() - t0 > 60e3 ? 5000 : Math.min(wait * 2, 300e3);
      timer = setTimeout(go, wait); timer.unref?.();
      later();
    });
    later();
  };
  go();
  watcher = { stop() { stopped = true; clearTimeout(timer); if (child) child.kill(); watcher = null; } };
}
export const stop = () => { if (watcher) watcher.stop(); };

// ---- changes ------------------------------------------------------------------------------------------------------

const NO = (error) => ({ ok: false, error });
const nmcli = (args, timeout = 20000) => cmd("nmcli", args, { timeout });
async function ensureCon() {
  if ((await nmcli(["-t", "-f", "NAME", "con", "show"])).out.split("\n").includes(CON)) return true;
  return (await nmcli(["con", "add", "type", "gsm", "ifname", "*", "con-name", CON, "gsm.apn", "", "gsm.auto-config", "yes",
    "connection.autoconnect", "yes", "connection.autoconnect-retries", "0", "connection.metered", "yes", "gsm.home-only", "yes",
    "ipv4.method", "auto", "ipv6.method", "auto"])).ok;
}
// A changed connection takes effect on the next activation: reconnect when it is up.
async function reconnect() {
  const s = last || await read();
  if (s.data.connected) { await nmcli(["con", "down", CON]); await nmcli(["con", "up", CON], 60000); }
}
const done = async (r, error) => { const s = await refresh(); return r.ok ? { ok: true, state: s } : { ok: false, error: (r.err || error || "failed").slice(0, 200), state: s }; };

export async function setRadio(on) {
  const r = await nmcli(["radio", "wwan", on ? "on" : "off"], 10000);
  return done(r, "could not switch the mobile radio");
}
async function setData(on) {
  if (!await ensureCon()) return NO("could not make the mobile connection");
  let r = await nmcli(["con", "modify", CON, "connection.autoconnect", on ? "yes" : "no"]);
  if (r.ok) {
    const s = last || await read();
    if (!on) await nmcli(["con", "down", CON]);
    else if (s.sim === "ready" && s.registration && /home|roaming/.test(s.registration)) r = await nmcli(["con", "up", CON], 60000);
  }
  return done(r, "could not switch mobile data");
}
async function setRoaming(on) {
  if (!await ensureCon()) return NO("could not make the mobile connection");
  const r = await nmcli(["con", "modify", CON, "gsm.home-only", on ? "no" : "yes"]);
  if (r.ok) await reconnect();
  return done(r);
}
// APN names are letters, digits, dots and dashes (3GPP TS 23.003 9.1); user and password stay short and printable.
const APN_RE = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,62}$/;
const AUTH = { auto: ["no", "no"], pap: ["no", "yes"], chap: ["yes", "no"] };           // [refuse-pap, refuse-chap]
const IPTYPE = { ipv4v6: ["auto", "auto"], ipv4: ["auto", "disabled"], ipv6: ["disabled", "auto"] };   // [ipv4.method, ipv6.method]
const authArgs = (a) => ["ppp.refuse-pap", AUTH[a][0], "ppp.refuse-chap", AUTH[a][1], "ppp.refuse-mschap", a === "auto" ? "no" : "yes", "ppp.refuse-mschapv2", a === "auto" ? "no" : "yes", "ppp.refuse-eap", "yes"];
const ipArgs = (t) => ["ipv4.method", IPTYPE[t][0], "ipv6.method", IPTYPE[t][1]];
// MMS settings have no NetworkManager home; they sit in the shell's state folder for the day an MMS client exists
// (docs/MODEM.md: none yet). A bad value is refused, an empty one clears the field.
const MMS_FILE = path.join(STATE_DIR, "mms.json");
export function readMms() {
  const m = readJSON(MMS_FILE, {});
  return { mmsc: String(m.mmsc || ""), proxy: String(m.proxy || ""), port: String(m.port || "") };
}
function cleanMms(m) {
  const mmsc = String(m.mmsc || "").trim(), proxy = String(m.proxy || "").trim(), port = String(m.port || "").trim();
  if (mmsc && !/^https?:\/\/[^\s\x00-\x1f]{1,200}$/.test(mmsc)) return null;
  if (proxy && !/^[A-Za-z0-9][A-Za-z0-9.\-]{0,100}$/.test(proxy)) return null;
  if (port && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return null;
  return { mmsc, proxy, port };
}
// NetworkManager keeps a saved secret when it is set to "" (nmcli says ok, the keyfile still has password=), and then
// quietly refuses gsm.auto-config yes. Emptying it takes the flags "not required" (4) in the same call; then back to saved (0).
// Checked on the phone 2026-11-18.
async function clearPassword() {
  const r = await nmcli(["con", "modify", CON, "gsm.password-flags", "4", "gsm.password", ""]);
  if (r.ok) return nmcli(["con", "modify", CON, "gsm.password-flags", "0"]);
  return r;
}
async function setApn(b) {
  if (!await ensureCon()) return NO("could not make the mobile connection");
  let args;
  if (b.auto) {
    const c = await clearPassword();
    if (!c.ok) return done(c, "could not clear the saved password");
    args = ["gsm.auto-config", "yes", "gsm.apn", "", "gsm.username", "", ...authArgs("auto")];
  }
  else {
    if (!APN_RE.test(String(b.apn || ""))) return NO("an APN is letters, digits, dots and dashes");
    const user = String(b.user || "");
    const pwGiven = b.password !== undefined && b.password !== null;
    const pw = pwGiven ? String(b.password) : "";
    if (user.length > 64 || pw.length > 64 || /[\x00-\x1f]/.test(user + pw)) return NO("user or password too long");
    const auth = b.auth === undefined ? "auto" : String(b.auth);
    if (!AUTH[auth]) return NO("authentication is auto, pap or chap");
    if (pwGiven && pw === "") { const c = await clearPassword(); if (!c.ok) return done(c, "could not clear the saved password"); }
    args = ["gsm.auto-config", "no", "gsm.apn", b.apn, "gsm.username", user, ...(pwGiven && pw !== "" ? ["gsm.password", pw] : []), "gsm.password-flags", "0", ...authArgs(auth)];
    if (b.ipType !== undefined) {
      if (!IPTYPE[b.ipType]) return NO("IP type is ipv4v6, ipv4 or ipv6");
      args.push(...ipArgs(b.ipType));
    }
  }
  let mms = null;
  if (b.mms) { mms = cleanMms(b.mms); if (!mms) return NO("check the MMS address, proxy and port"); }
  const r = await nmcli(["con", "modify", CON, ...args]);
  if (r.ok && mms) writeJSON(MMS_FILE, mms);
  // "Automatic": NetworkManager's lookup until a SIM has answered, then the phone's choice (applyAuto, on the refresh
  // in done()). A saved APN: manual, left alone from then on.
  if (r.ok) writeJSON(APN_FILE(), { mode: b.auto ? "auto" : "manual", applied: null });
  if (r.ok) await reconnect();
  return done(r);
}
async function setMetered(on) {
  if (!await ensureCon()) return NO("could not make the mobile connection");
  return done(await nmcli(["con", "modify", CON, "connection.metered", on ? "yes" : "no"]), "could not change the metered flag");
}
async function setIpType(t) {
  if (!IPTYPE[t]) return NO("IP type is ipv4v6, ipv4 or ipv6");
  if (!await ensureCon()) return NO("could not make the mobile connection");
  const r = await nmcli(["con", "modify", CON, ...ipArgs(t)]);
  if (r.ok) await reconnect();
  return done(r, "could not change the IP type");
}
const MODES = { "5g": ["2g|3g|4g|5g", "5g"], "4g": ["2g|3g|4g", "4g"], "3g": ["2g|3g", "3g"], "2g": ["2g", null] };
async function setMode(mode) {
  const m = MODES[mode];
  if (!m) return NO("mode is 5g, 4g, 3g or 2g");
  const s = last || await read();
  if (!modemPath || !s.modem) return NO("no modem");
  // Only what this modem supports: drop the types it lacks from the allowed set.
  const allowed = m[0].split("|").filter((x) => !s.supportedModes.length || s.supportedModes.includes(x)).join("|");
  const args = ["-m", modemPath.split("/").pop(), "--set-allowed-modes=" + allowed];
  if (m[1] && allowed.includes("|")) args.push("--set-preferred-mode=" + m[1]);
  return done(await cmd("mmcli", args, { timeout: 20000 }), "the modem refused that network type");
}
// The PIN goes to ModemManager over D-Bus from a small Python program that reads it on stdin, so it never shows in
// any process list or log. ModemManager counts the tries; the answer says how many are left.
const PIN_PY = `import sys, json
from gi.repository import Gio, GLib
a = json.loads(sys.stdin.read())
bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
try:
    if a.get("puk"):
        bus.call_sync("org.freedesktop.ModemManager1", a["sim"], "org.freedesktop.ModemManager1.Sim", "SendPuk", GLib.Variant("(ss)", (a["puk"], a["pin"])), None, 0, 30000, None)
    else:
        bus.call_sync("org.freedesktop.ModemManager1", a["sim"], "org.freedesktop.ModemManager1.Sim", "SendPin", GLib.Variant("(s)", (a["pin"],)), None, 0, 30000, None)
    print("ok")
except GLib.Error as e:
    print("refused" if "Incorrect" in e.message or "IncorrectPassword" in e.message else "error")
`;
async function sendPin(b) {
  const pin = String(b.pin || ""), puk = b.puk != null ? String(b.puk) : "";
  if (!/^\d{4,8}$/.test(pin)) return NO("a PIN is 4 to 8 digits");
  if (puk && !/^\d{8}$/.test(puk)) return NO("a PUK is 8 digits");
  const modem = await readModem();
  const sim = modem && dash((modem.generic || {}).sim);
  if (!sim) return NO("no SIM");
  const s = parse(modem);
  // Never spend the last PIN try from here: one wrong PIN would lock the SIM until its PUK.
  if (!puk && s.retries["sim-pin"] != null && s.retries["sim-pin"] <= 1) return { ok: false, error: "one try left", code: "last-try", state: await refresh() };
  const r = await cmd("python3", ["-c", PIN_PY], { input: JSON.stringify({ sim, pin, puk: puk || undefined }), timeout: 35000 });
  log(`SIM ${puk ? "PUK" : "PIN"} ${r.out || "error"}`);     // the result only, never the digits
  const st = await refresh();
  if (r.out === "ok") return { ok: true, state: st };
  return { ok: false, code: r.out === "refused" ? "wrong" : "error", error: r.out === "refused" ? "wrong " + (puk ? "PUK" : "PIN") : "the SIM did not answer", state: st };
}

// ---- calls (ModemManager Voice) -----------------------------------------------------------------------------------

const CALL_STATE = { "ringing-in": "ringing", waiting: "ringing", dialing: "dialing", "ringing-out": "dialing", active: "active", held: "held", terminated: "ended" };
const callIds = new Map();      // MM call path -> last state reported
const mid = () => modemPath && modemPath.split("/").pop();
const callArg = (p) => String(p).split("/").pop();
let registered = false, lastDial = false;
const provider = {
  id: "cellular", label: "Mobile network", internal: true,
  // Not offered for dialling while there is no call audio path on this SoC (docs/MODEM.md), unless the owner switched
  // on "Mobile calls (no sound)" in Settings > Cellular (for a SIM test); the Phone app then lets them pick it. Calls the
  // network sends ring through the framework either way.
  canDial: () => !!(last && last.dial),
  async act(c, action, arg) {
    const id = callArg(c.key);
    const go = async (args) => { const r = okOf(await cmd("mmcli", ["-o", id, ...args], { timeout: 15000 })); later(); return r; };   // the new call state comes on the next read
    if (action === "answer") return go(["--accept"]);
    if (action === "decline" || action === "hangup") return go(["--hangup"]);
    if (action === "dtmf" && /^[0-9*#A-D]{1,20}$/.test(String(arg || ""))) return go(["--send-dtmf=" + arg]);
    return { ok: false, error: "not with a mobile call" };
  },
  async dial(number) {
    if (!mid()) return { ok: false, error: "no modem" };
    const c = await cmd("mmcli", ["-m", mid(), "--voice-create-call=number=" + number], { timeout: 15000 });
    const m = /\/Call\/(\d+)/.exec(c.out);
    if (!m) return { ok: false, error: "the modem refused the call" };
    const s = await cmd("mmcli", ["-o", m[1], "--start"], { timeout: 30000 });
    if (!s.ok) return { ok: false, error: "the network refused the call" };
    later();
    return { ok: true, via: "modem", key: "/org/freedesktop/ModemManager1/Call/" + m[1] };
  },
};
const okOf = (r) => (r.ok ? { ok: true } : { ok: false, error: (r.err || "the modem refused").slice(0, 120) });
async function syncCalls(s) {
  const calls = deps.calls;
  if (!calls) return;
  if (s.voice && !registered) { calls.addProvider(provider); registered = true; lastDial = s.dial; }
  if (!s.voice && registered) { calls.removeProvider("cellular"); registered = false; callIds.clear(); await syncAudio(); return; }
  if (registered && s.dial !== lastDial) { lastDial = s.dial; calls.addProvider(provider); }     // re-sends the providers' canDial
  if (!registered || !mid()) return;
  const l = await cmd("mmcli", ["-m", mid(), "--voice-list-calls", "-J"], { timeout: 6000 });
  let paths = [];
  try { paths = JSON.parse(l.out)["modem.voice.call"] || []; } catch { return; }
  for (const p of paths) {
    const r = await cmd("mmcli", ["-o", callArg(p), "-J"], { timeout: 6000 });
    let pr = null;
    try { pr = JSON.parse(r.out).call.properties; } catch { continue; }
    const st = CALL_STATE[pr.state];
    if (!st || callIds.get(p) === st) continue;
    callIds.set(p, st);
    calls.report({ provider: "cellular", callId: p, state: st, direction: pr.direction === "outgoing" ? "out" : "in",
      number: dash(pr.number) || "", caps: { answer: st === "ringing", decline: st === "ringing", hangup: true, mute: false, hold: false, dtmf: st === "active" } });
    if (st === "ended") {
      callIds.delete(p);
      await cmd("mmcli", ["-m", mid(), "--voice-delete-call=" + callArg(p)], { timeout: 6000 });
    }
  }
  for (const p of [...callIds.keys()]) if (!paths.includes(p)) { calls.report({ provider: "cellular", callId: p, state: "ended" }); callIds.delete(p); }
  await syncAudio();
}
// The voice path follows the calls: on while one is active or held, off when none is. With the fake modem only when
// asked for (phone-fake-modem audio loopback: you hear yourself a second later), so screen tests never touch the ADSP.
let audioFailed = false;
async function syncAudio() {
  const live = [...callIds.values()].some((st) => st === "active" || st === "held");
  const on = callaudio.state().on;
  if (!live) { audioFailed = false; if (on) { await callaudio.stop(); later(); } return; }
  if (on || audioFailed) return;
  if (fake && fake.state.audio !== "loopback") return;
  const route = (deps.calls && deps.calls.state && deps.calls.state().route) || "earpiece";
  const r = await callaudio.start({ loopback: !!fake, route });
  if (!r.ok) audioFailed = true;                    // once per call: never retried while it lasts
  later();
}

// ---- routes -------------------------------------------------------------------------------------------------------

// Settings > Cellular "Mobile calls": the cellular provider may place calls (the owner's choice overrides the default).
async function setCalls(on) {
  settings.cellularCalls = !!on;
  saveSettings();
  return { ok: true, state: await refresh() };     // syncCalls tells the call framework that canDial changed
}

// The fake modem's route (bin/phone-fake-modem): only while $XDG_RUNTIME_DIR/phone-fake-modem exists. {on: true, scenario?}
// starts it, {on: false} stops it (the "mobile" connection's APN goes back to NetworkManager's lookup), anything else is
// an event for fakemodem.event(). Not in the lock guard, so the lock screen's call card can be tested on a locked phone.
async function fakeRoute(b) {
  if (!fs.existsSync(FAKE_FLAG())) {
    if (fake) await fakeOff();
    return NO("the fake modem is off: run phone-fake-modem on");
  }
  if (b.on === false) { await fakeOff(); return { ok: true, fake: false, state: await refresh() }; }
  let r = { ok: true };
  if (b.on === true || !fake) { fake = fakemodem.create(String(b.scenario || "ready")); simCache = { path: null, v: null }; log("fake modem on"); }
  else r = fake.event(b);
  if (!r.ok) return r;
  const s = await refresh();
  if (b.sms === "in" && deps.receiveSms) await deps.receiveSms();
  return { ok: true, fake: fake.view(), state: s };
}
async function fakeOff() {
  if (!fake) return;
  for (const c of fake.state.calls.values()) c.state = "terminated";
  await refresh();                                     // the framework ends its calls
  fake = null; simCache = { path: null, v: null };
  try { fs.unlinkSync(FAKE_FLAG()); } catch { /* gone */ }
  const f = readJSON(APN_FILE(), null);
  if (f && f.mode === "auto" && f.applied) await apnBaseline();     // undo what the fake SIM's automatic APN wrote
  log("fake modem off");
}

export function init(d = {}) { deps = { ...deps, ...d }; }
export async function handle(p, method, b = {}) {
  if (p !== "/api/cellular" && !p.startsWith("/api/cellular/")) return undefined;
  if (p === "/api/cellular") return refresh();      // a page asks: read afresh (the radio switch sends no ModemManager signal)
  if (method !== "POST") return NO("POST only");
  switch (p) {
    case "/api/cellular/calls": return setCalls(!!b.on);
    case "/api/cellular/fake": return fakeRoute(b || {});
    case "/api/cellular/radio": return setRadio(!!b.on);
    case "/api/cellular/data": return setData(!!b.on);
    case "/api/cellular/roaming": return setRoaming(!!b.on);
    case "/api/cellular/apn": return setApn(b);
    case "/api/cellular/metered": return setMetered(!!b.on);
    case "/api/cellular/iptype": return setIpType(String(b.type || ""));
    case "/api/cellular/mode": return setMode(String(b.mode || ""));
    case "/api/cellular/pin": return sendPin(b);
  }
  return NO("no such route");
}
