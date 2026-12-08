// System endpoints for Settings: Wi-Fi, Bluetooth, display, battery, about.
// Everything is async with timeouts and never goes through a shell.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ENV, PHONE_DIR, STATE_DIR, settings, saveSettings, readText, run, dimmedFrom, setWhileDimmed } from "./util.mjs";
import * as bt from "./bluetooth.mjs";

const BAT = "/sys/class/power_supply/qcom-battmgr-bat";
const USB = "/sys/class/power_supply/qcom-battmgr-usb";
// The owner's display size and refresh: outside the repo (hyprland.lua reads it first, then ~/phone/hypr/display.lua,
// the tracked default), so a push, checkout or revert never resets it (2026-11-08). Moved from the tracked file once.
const DISPLAY_LUA = path.join(STATE_DIR, "display.lua");
const DISPLAY_DEFAULT_LUA = path.join(PHONE_DIR, "hypr/display.lua");
try {
  if (!fs.existsSync(DISPLAY_LUA) && fs.existsSync(DISPLAY_DEFAULT_LUA)) {
    fs.mkdirSync(path.dirname(DISPLAY_LUA), { recursive: true });
    fs.copyFileSync(DISPLAY_DEFAULT_LUA, DISPLAY_LUA);      // the owner's current choice, as the tracked file had it
  }
} catch (e) { console.error(`display.lua move: ${e.message}`); }

// nmcli -t escapes ':' and '\' with a backslash.
function splitTerse(line) {
  const out = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && i + 1 < line.length) cur += line[++i];
    else if (c === ":") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// ---- Wi-Fi -----------------------------------------------------------------

// Saved Wi-Fi profiles, newest first: [{ uuid, ssid }]. Matched by SSID, not by name: a
// profile's name can differ from its SSID ("MyNetwork 1").
async function wifiProfiles() {
  const cons = await run("nmcli", ["-t", "-f", "UUID,TYPE,TIMESTAMP", "con", "show"]);
  const rows = cons.out.split("\n").map(splitTerse).filter((f) => /wireless/.test(f[1] || ""))
    .sort((a, b) => Number(b[2] || 0) - Number(a[2] || 0));
  return Promise.all(rows.map(async ([uuid]) =>
    ({ uuid, ssid: (await run("nmcli", ["-g", "802-11-wireless.ssid", "con", "show", "uuid", uuid])).out })));
}

async function wifi() {
  const radio = (await run("nmcli", ["radio", "wifi"])).out;
  const enabled = radio === "enabled";
  if (!enabled) return { enabled: false, current: null, networks: [] };
  const [list, profiles] = await Promise.all([
    run("nmcli", ["-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "dev", "wifi", "list", "--rescan", "auto"], { timeout: 15000 }),
    wifiProfiles(),
  ]);
  const known = new Set(profiles.map((p) => p.ssid));
  const best = new Map();
  let current = null;
  for (const line of list.out.split("\n")) {
    if (!line) continue;
    const [inUse, ssid, signal, security] = splitTerse(line);
    if (!ssid) continue;
    const net = { ssid, signal: Number(signal) || 0, secure: !!security && security !== "--", known: known.has(ssid) };
    if (inUse === "*") current = { ssid, signal: net.signal };
    if (!best.has(ssid) || best.get(ssid).signal < net.signal) best.set(ssid, net);
  }
  const networks = [...best.values()].sort((a, b) => b.signal - a.signal);
  return { enabled, current, networks };
}

// A saved network is brought up from its own profile (a new password updates that profile),
// so tapping it never makes a passwordless duplicate. needPassword tells the UI to ask.
async function wifiConnect({ ssid, password }) {
  if (typeof ssid !== "string" || !ssid) return { ok: false, error: "missing ssid" };
  const pw = password ? String(password) : "";
  const before = await wifiProfiles();
  const saved = before.find((p) => p.ssid === ssid);
  let r;
  if (saved) {
    if (pw) {
      const m = await run("nmcli", ["con", "modify", "uuid", saved.uuid, "802-11-wireless-security.psk", pw]);
      if (!m.ok) return { ok: false, error: "Could not save the password" };
    }
    r = await run("nmcli", ["--wait", "40", "con", "up", "uuid", saved.uuid], { timeout: 45000 });
  } else {
    const args = ["--wait", "40", "dev", "wifi", "connect", ssid];
    if (pw) args.push("password", pw);
    r = await run("nmcli", args, { timeout: 45000 });
    if (!r.ok) {
      // a failed first connect leaves a profile behind that would shadow the next try
      const old = new Set(before.map((p) => p.uuid));
      for (const p of await wifiProfiles()) {
        if (p.ssid === ssid && !old.has(p.uuid)) await run("nmcli", ["con", "delete", "uuid", p.uuid]);
      }
    }
  }
  if (r.ok) return { ok: true };
  let error = r.err || r.out;
  if (pw) error = error.split(pw).join("***");
  if (/secrets were required|no-secrets|no secrets|password/i.test(error)) {
    return { ok: false, needPassword: true, error: pw ? "Wrong password" : "Password needed" };
  }
  return { ok: false, error: error.replace(/^Error:\s*/, "").slice(0, 200) || "could not connect" };
}

// ---- Bluetooth -------------------------------------------------------------
// The list, pairing, connect and the rest live in bluetooth.mjs (board #304); the routes are in handle() below.

// Connected game controllers (bin/phone-pad: joystick input devices, kind, kernel battery, rumble), with BlueZ's
// battery for BLE pads that report it over GATT (Xbox Wireless) instead of through the kernel.
// The agent that answers pairing requests other devices start (bluetooth.mjs startAgent). Not under node --test.
if (!process.env.NODE_TEST_CONTEXT) { const t = setTimeout(() => bt.startAgent(), 3000); if (t.unref) t.unref(); }

async function controllers() {
  const r = await run(path.join(PHONE_DIR, "bin/phone-pad"), ["json"]);
  let pads = [];
  try { pads = JSON.parse(r.out); } catch { return { controllers: [] }; }
  if (pads.some((p) => p.battery == null && p.mac)) {
    const bat = await bt.btBatteries();
    for (const p of pads) if (p.battery == null && bat.has(p.mac)) p.battery = bat.get(p.mac);
  }
  return { controllers: pads };
}

// ---- display ---------------------------------------------------------------

async function monitor() {
  const r = await run("hyprctl", ["-j", "monitors"]);
  let list = [];
  try { list = JSON.parse(r.out); } catch { /* hyprland not running */ }
  return list.find((m) => /^DSI/.test(m.name)) || list[0] || null;
}

// Percent is of the panel's normal maximum, DBV 3515 (#376). Levels above it are the high brightness
// range (panel 0004 exposes max_brightness 4095), which only autobright enters, so 100% stays 3515 on
// either kernel. brightnessctl -m prints device,class,level,percent,max.
const BRIGHT_NORMAL_MAX = 3515;
let brightNorm = null; // the level that is 100%, read once (max_brightness does not change)
async function backlightLevel() {
  const f = (await run("brightnessctl", ["-m", "-c", "backlight"])).out.trim().split(",");
  const level = Number(f[2]), max = Number(f[4]);
  if (f.length < 5 || !Number.isFinite(level)) return null;
  brightNorm = max > 0 ? Math.min(max, BRIGHT_NORMAL_MAX) : BRIGHT_NORMAL_MAX;
  return level;
}

async function brightness(value) {
  if (value != null) {
    const v = Math.min(100, Math.max(1, Math.round(Number(value)))); // 0 would black out the touch screen
    if (!Number.isFinite(v)) return { ok: false };
    if (brightNorm == null) await backlightLevel();
    const level = Math.max(1, Math.round((v * (brightNorm ?? BRIGHT_NORMAL_MAX)) / 100));
    setWhileDimmed(level);     // the undim then restores this level, not the one from before
    const r = await run("brightnessctl", ["-q", "-c", "backlight", "set", String(level)]);
    // shell/autobright.py takes a level set here (the slider, the assistant) as the owner's correction
    // at the current light and learns from it; the file is its only signal for that.
    if (r.ok) {
      try {
        fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-brightness-user"), `${level}\n`);
      } catch { /* no runtime dir: nothing learns */ }
    }
    return { ok: r.ok, value: v };
  }
  const panel = await backlightLevel();
  const level = dimmedFrom() ?? panel;      // dimmed before the timeout: the level it comes back to
  return level == null ? { value: null } : { value: Math.min(100, Math.round((level * 100) / brightNorm)) };
}

export function writeDisplayLua(scale, refresh) {
  try {
    fs.mkdirSync(path.dirname(DISPLAY_LUA), { recursive: true });
    fs.writeFileSync(DISPLAY_LUA, `return { scale = "${scale}", refresh = ${refresh} }\n`);
  } catch (e) { console.error(`display.lua: ${e.message}`); }
}

// Apply scale and/or refresh to the panel now and persist them for the next boot.
export async function applyMonitor({ scale, refresh }) {
  const m = await monitor();
  const curScale = scale ?? settings.displayScale ?? "2.4";
  const curRefresh = refresh ?? (m ? Math.round(m.refreshRate) : 60);
  // hyprland.lua reads display.lua; with the Lua config `hyprctl keyword`
  // no longer works, so persist first and reload the compositor config.
  settings.displayScale = String(curScale);
  settings.refresh = curRefresh;
  saveSettings();
  writeDisplayLua(String(curScale), curRefresh);
  const r = await run("hyprctl", ["reload"]);
  return { ok: r.ok };
}

// Always-on display brightness (#125): bin/aod reads "aodLevel" (raw backlight, panel range 0 to 3515) from the
// settings file; without it the light sensor picks the level (400 dark, 1500 dim room, 2600 lit room, 3515 daylight).
const AOD_LEVELS = { dim: 400, normal: 1500, bright: 3515 };
const aodMode = () => Object.keys(AOD_LEVELS).find((k) => AOD_LEVELS[k] === settings.aodLevel) || (settings.aodLevel > 0 ? "custom" : "auto");
async function display() {
  const m = await monitor();
  const autoRotate = settings.autoRotate !== false;
  const rotateButton = settings.rotateButton !== false;   // the rotate button while rotation is locked (shell/rotate.py)
  const autoSleep = settings.autoSleep !== false;   // on by default (shell/idled.py)
  const autoBrightness = settings.autoBrightness === true;
  const tapToWake = settings.tapToWake !== false;   // on unless turned off
  const tapToWakeTaps = settings.tapToWakeTaps === 2 ? 2 : 1;   // taps on the dark screen (phone-shell.py TapWake)
  const aod = settings.aod === true, aodBright = aodMode();
  const adaptiveRefresh = settings.adaptiveRefresh !== false;   // on unless turned off (shell/refreshgov.py)
  if (!m) return { refresh: settings.refresh ?? null, rates: [], autoRotate, rotateButton, autoSleep, autoBrightness, tapToWake, tapToWakeTaps, adaptiveRefresh, aod, aodBright };
  const res = `${m.width}x${m.height}`;
  const rates = [...new Set((m.availableModes || []).filter((x) => x.startsWith(res + "@"))
    .map((x) => Math.round(parseFloat(x.split("@")[1]))))].sort((a, b) => a - b);
  return { refresh: Math.round(m.refreshRate), rates, autoRotate, rotateButton, autoSleep, autoBrightness, tapToWake, tapToWakeTaps, adaptiveRefresh, aod, aodBright };
}

// ---- battery and about -----------------------------------------------------


// Each qcom_battmgr read is a 5 to 40 ms ADSP round trip (docs/POWER.md): read them without
// blocking the server's event loop.
const readA = async (f) => { try { return (await fsp.readFile(f, "utf8")).trim(); } catch { return null; } };
const numA = async (f) => { const v = await readA(f); return v == null || v === "" ? null : Number(v); };

async function battery() {
  // one at a time: the driver serializes them, and parallel reads hold every libuv pool thread
  const capacity = await numA(`${BAT}/capacity`), status = await readA(`${BAT}/status`), temp = await numA(`${BAT}/temp`);
  const health = await readA(`${BAT}/health`), volt = await numA(`${BAT}/voltage_now`), cur = await numA(`${BAT}/current_now`);
  const cycles = await numA(`${BAT}/cycle_count`), online = await numA(`${USB}/online`);
  return {
    capacity,
    status,
    temp: temp == null ? null : temp / 10,                       // tenths of C -> C
    health,
    voltage: volt == null ? null : volt / 1e6,                   // uV -> V
    current: cur == null ? null : Math.round(Math.abs(cur) / 1000), // uA -> mA
    cycle_count: cycles,
    usb: { online: online === 1 },
  };
}

async function about() {
  const osr = readText("/etc/os-release") || "";
  const pretty = osr.match(/^PRETTY_NAME="?([^"\n]*)"?/m)?.[1] || os.type();
  let storage = null;
  try { const s = await fsp.statfs("/"); storage = { total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize }; } catch { /* ignore */ }
  const mem = readText("/proc/meminfo") || "";
  const kb = (k) => Number(mem.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1]) * 1024;
  const total = kb("MemTotal"), avail = kb("MemAvailable");
  const ip = (os.networkInterfaces().wlp1s0 || []).find((a) => a.family === "IPv4")?.address || null;
  return {
    model: "OnePlus 10T", kernel: os.release(), os: pretty, storage,
    memory: Number.isFinite(total) && Number.isFinite(avail) ? { total, used: total - avail } : null,
    uptime: Math.round(Number(readText("/proc/uptime")?.split(" ")[0]) || os.uptime()),
    ip,
  };
}

// Settings > About > Open source licences and Source code: the texts the image ships (rootfs/overlay,
// /usr/share/licenses/ovaltine). Read only; null when a file is missing.
const LICENSE_DIR = "/usr/share/licenses/ovaltine";
function licenses() {
  return {
    ok: true,
    attributions: readText(path.join(LICENSE_DIR, "ATTRIBUTIONS.txt")) || null,
    // SOURCE.txt since #334 (no written offer: the source tarball ships beside every image); older images have SOURCE-OFFER.txt
    sourceOffer: readText(path.join(LICENSE_DIR, "SOURCE.txt")) || readText(path.join(LICENSE_DIR, "SOURCE-OFFER.txt")) || null,
  };
}

// ---- power: Battery saver, charge limit, screen timeout -------------------------------
// bin/power-profile does the sysfs work; shell/idled.py reads the same settings (screenTimeout,
// batterySaver, autoSaver) and calls POST /api/power {"saver":...} at 20 percent.

const POWER = path.join(PHONE_DIR, "bin/power-profile");

async function power(body) {
  if (body) {
    if (typeof body.saver === "boolean") {
      settings.batterySaver = body.saver;
      saveSettings();
      await run(POWER, [body.saver ? "saver" : "normal"]);
    }
    if (typeof body.autoSaver === "boolean") { settings.autoSaver = body.autoSaver; saveSettings(); }
    if (body.screenTimeout != null && Number.isFinite(Number(body.screenTimeout))) {
      // seconds; 0 = never. Allowed: 15 s up to 30 min.
      const t = Math.round(Number(body.screenTimeout));
      settings.screenTimeout = t <= 0 ? 0 : Math.min(1800, Math.max(15, t));
      saveSettings();
    }
    if (body.chargeLimit != null && Number.isFinite(Number(body.chargeLimit))) {
      const n = Math.min(100, Math.max(50, Math.round(Number(body.chargeLimit))));
      const r = await run(POWER, ["charge", String(n)]);
      if (r.ok) { settings.chargeLimit = n; saveSettings(); }
      else return { ok: false, error: "charge limit not supported by this kernel" };
    }
    if (body.apply === true) {
      // after boot: caps do not survive a reboot, so put the saved state back
      await run(POWER, [settings.batterySaver === true ? "saver" : "normal"]);
      if (settings.chargeLimit && settings.chargeLimit < 100) await run(POWER, ["charge", String(settings.chargeLimit)]);
    }
  }
  const lim = await run(POWER, ["charge", "status"]);
  const m = lim.out.match(/charge limit (\d+)/);
  return {
    ok: true,
    saver: settings.batterySaver === true,
    autoSaver: settings.autoSaver !== false,
    screenTimeout: settings.screenTimeout ?? 60,
    autoSleep: settings.autoSleep !== false,
    chargeLimitSupported: !!m,
    chargeLimit: m ? Number(m[1]) : null,
  };
}

// ---- routes ----------------------------------------------------------------

// Returns a JSON-able value, or undefined when the route is not ours.
export async function handle(p, method, body) {
  const post = method === "POST";
  switch (p) {
    case "/api/wifi": return wifi();
    case "/api/wifi/connect": return post ? wifiConnect(body) : undefined;
    case "/api/wifi/power": {
      if (!post) return undefined;
      return { ok: (await run("nmcli", ["radio", "wifi", body.on ? "on" : "off"])).ok };
    }
    case "/api/bluetooth": return bt.bluetooth();
    case "/api/bluetooth/power": return post ? bt.btPower(!!body.on) : undefined;
    case "/api/bluetooth/scan": return post ? (body.stop ? bt.stopScan() : bt.btScan(body.secs)) : undefined;
    case "/api/bluetooth/pair/answer": return post ? bt.btAnswer(body) : undefined;
    case "/api/bluetooth/controllers": return controllers();
    case "/api/bluetooth/rumble": {
      if (!post) return undefined;
      const id = String(body.id || "");
      if (id && !/^event\d+$/.test(id) && !bt.MAC_RE.test(id)) return { ok: false, error: "bad id" };
      const r = await run(path.join(PHONE_DIR, "bin/phone-pad"), ["rumble", ...(id ? [id] : []), "400"], { timeout: 4000 });
      return r.ok ? { ok: true } : { ok: false, error: (r.err || "rumble failed").slice(0, 200) };
    }
    case "/api/bluetooth/pair": case "/api/bluetooth/connect": case "/api/bluetooth/disconnect": case "/api/bluetooth/forget":
    case "/api/bluetooth/rename": case "/api/bluetooth/type": case "/api/bluetooth/trust": {
      if (!post) return undefined;
      if (!bt.MAC_RE.test(body.mac || "")) return { ok: false, error: "bad address" };
      const mac = body.mac.toUpperCase();
      switch (p.slice("/api/bluetooth/".length)) {
        case "pair": return bt.btPair(mac);
        case "connect": return bt.btConnect(mac);
        case "disconnect": return bt.btDisconnect(mac);
        case "forget": return bt.btForget(mac);
        case "rename": return bt.btRename(mac, body.name);
        case "type": return bt.btSetType(mac, String(body.type || ""));
        default: return bt.btTrust(mac, body.on !== false);
      }
    }
    case "/api/brightness": return brightness(post ? (body.value ?? NaN) : null);
    case "/api/display":
      if (!post) return display();
      // shell/rotate.py reads autoRotate from the same settings file
      if (typeof body.autoRotate === "boolean") { settings.autoRotate = body.autoRotate; saveSettings(); return { ok: true, autoRotate: body.autoRotate }; }
      if (typeof body.rotateButton === "boolean") { settings.rotateButton = body.rotateButton; saveSettings(); return { ok: true, rotateButton: body.rotateButton }; }
      // shell/autobright.py reads autoBrightness from the same settings file
      if (typeof body.autoBrightness === "boolean") { settings.autoBrightness = body.autoBrightness; saveSettings(); return { ok: true, autoBrightness: body.autoBrightness }; }
      // bin/power-key reads autoSleep from the same settings file
      if (typeof body.autoSleep === "boolean") { settings.autoSleep = body.autoSleep; saveSettings(); return { ok: true, autoSleep: body.autoSleep }; }
      // phone-shell.py (double tap to wake) and bin/power-key (always-on display) read these
      if (typeof body.tapToWake === "boolean") { settings.tapToWake = body.tapToWake; saveSettings(); return { ok: true, tapToWake: body.tapToWake }; }
      if (body.tapToWakeTaps === 1 || body.tapToWakeTaps === 2) { settings.tapToWakeTaps = body.tapToWakeTaps; saveSettings(); return { ok: true, tapToWakeTaps: body.tapToWakeTaps }; }
      // phone-idled (refreshgov.py) reads adaptiveRefresh; its settings monitor applies it at once
      if (typeof body.adaptiveRefresh === "boolean") { settings.adaptiveRefresh = body.adaptiveRefresh; saveSettings(); return { ok: true, adaptiveRefresh: body.adaptiveRefresh }; }
      if (typeof body.aod === "boolean") { settings.aod = body.aod; saveSettings(); return { ok: true, aod: body.aod }; }
      // "auto", "dim", "normal" or "bright"; bin/aod reads aodLevel at the next always-on view
      if (typeof body.aodBright === "string") {
        if (body.aodBright === "auto") delete settings.aodLevel;
        else if (AOD_LEVELS[body.aodBright]) settings.aodLevel = AOD_LEVELS[body.aodBright];
        else return { ok: false, error: "bad aodBright" };
        saveSettings(); return { ok: true, aodBright: aodMode() };
      }
      return Number(body.refresh) > 0 ? applyMonitor({ refresh: Math.round(Number(body.refresh)) }) : { ok: false, error: "bad refresh" };
    case "/api/power": return power(post ? body : null);
    case "/api/battery": return battery();
    case "/api/about": return about();
    case "/api/about/licenses": return licenses();
  }
  return undefined;
}
