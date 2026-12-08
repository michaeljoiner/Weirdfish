// Device state for agents and the voice assistant: one cheap, structured read of the phone.
//   GET  /api/device?sections=os,cpu,...      (POST {sections:[...]} works too)
//        -> {ok, at, ms, sections:[...], <section>: {...} | null, errors?: {<section>: message}}
//   GET  /api/device/weather?place=&day=      compact forecast for a place (or here) and a day
// Sections: os, cpu, battery, memory, storage, network, display, audio, apps, modes (all when left out).
// Every section is read on its own with a short timeout and never throws: a section that fails or is too
// slow comes back null with a line in `errors`, the others are unaffected. Values come from sysfs, procfs
// and the shell's own modules (system, controls, memory, batterydetails, notifications, weather), loaded
// lazily so this file can be imported by tests without starting them. docs/API.md "Device", docs/TOOLS.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { settings, run } from "./util.mjs";

export const SECTIONS = ["os", "cpu", "battery", "memory", "storage", "network", "display", "audio", "apps", "modes"];
const SYS = process.env.PHONE_SYSFS || "/sys";
const RUN_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const SECTION_MS = 1500;

const readA = async (f) => { try { return (await fsp.readFile(f, "utf8")).trim(); } catch { return null; } };
const numA = async (f) => { const v = await readA(f); if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const mb = (bytes) => (bytes == null || !Number.isFinite(bytes) ? null : Math.round(bytes / 1048576));
const gb = (bytes) => (bytes == null || !Number.isFinite(bytes) ? null : Math.round((bytes / 1073741824) * 10) / 10);
const mod = (name) => import(`./${name}.mjs`);

// "0-3" / "4 5 6" / "7" -> [numbers]
export function cpuList(s) {
  const out = [];
  for (const part of String(s || "").trim().split(/[\s,]+/)) {
    if (!part) continue;
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    for (let i = Number(m[1]); i <= Number(m[2] ?? m[1]); i++) out.push(i);
  }
  return out;
}

// sections=os,cpu (string, comma or space separated) or ["os","cpu"]. -> {list} or {error}
export function parseSections(v) {
  if (v == null || v === "" || (Array.isArray(v) && !v.length)) return { list: [...SECTIONS] };
  const raw = Array.isArray(v) ? v : String(v).split(/[\s,]+/);
  const list = [];
  for (const s of raw) {
    const k = String(s).trim().toLowerCase();
    if (!k) continue;
    if (!SECTIONS.includes(k)) return { error: `unknown section "${k}"; sections are ${SECTIONS.join(", ")}` };
    if (!list.includes(k)) list.push(k);
  }
  return { list: list.length ? list : [...SECTIONS] };
}

// ---- thermal zones -------------------------------------------------------------
// Zone types are read once (they never change); temperatures on each call, only for the zones we use.
let zoneMap = null;
async function zones() {
  if (zoneMap) return zoneMap;
  const base = path.join(SYS, "class/thermal");
  const names = (await fsp.readdir(base).catch(() => [])).filter((n) => n.startsWith("thermal_zone"));
  const map = new Map();
  await Promise.all(names.map(async (n) => { const t = await readA(path.join(base, n, "type")); if (t) map.set(t, path.join(base, n, "temp")); }));
  zoneMap = map;
  return map;
}
export const _resetZones = () => { zoneMap = null; };   // tests
const tempOf = async (file) => { const v = await numA(file); return v == null || v <= -40000 || v >= 200000 ? null : v / 1000; };
const stats = (list) => {
  const v = list.filter((x) => x != null);
  return v.length ? { maxC: r1(Math.max(...v)), avgC: r1(v.reduce((a, b) => a + b, 0) / v.length), sensors: v.length } : { maxC: null, avgC: null, sensors: 0 };
};

// ---- sections -------------------------------------------------------------------

async function osSection() {
  const rel = (await readA("/etc/os-release")) || "";
  const up = Number(((await readA("/proc/uptime")) || "").split(" ")[0]) || os.uptime();
  return {
    name: rel.match(/^PRETTY_NAME="?([^"\n]*)"?/m)?.[1] || os.type(),
    model: "OnePlus 10T",
    kernel: os.release(),
    kernelVersion: typeof os.version === "function" ? os.version() : null,
    arch: os.arch(),
    hostname: os.hostname(),
    uptimeSec: Math.round(up),
    bootedAt: new Date(Date.now() - up * 1000).toISOString(),
  };
}

const CLUSTER_NAMES = { 3: ["little", "big", "prime"], 2: ["little", "big"] };
async function cpuSection() {
  const cf = path.join(SYS, "devices/system/cpu/cpufreq");
  const pols = (await fsp.readdir(cf).catch(() => [])).filter((n) => /^policy\d+$/.test(n))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const zm = await zones();
  const zoneTemps = new Map(await Promise.all([...zm].filter(([t]) => /^cpu\d+-|^gpu|^skin-msm-thermal$/.test(t))
    .map(async ([t, f]) => [t, await tempOf(f)])));
  const names = CLUSTER_NAMES[pols.length] || pols.map((_, i) => `cluster${i}`);
  const clusters = await Promise.all(pols.map(async (pol, i) => {
    const d = path.join(cf, pol);
    const [cpus, cur, cap, hwMax, gov] = await Promise.all([readA(path.join(d, "related_cpus")), numA(path.join(d, "scaling_cur_freq")),
      numA(path.join(d, "scaling_max_freq")), numA(path.join(d, "cpuinfo_max_freq")), readA(path.join(d, "scaling_governor"))]);
    const ids = cpuList(cpus);
    // zone names: cpu0-thermal, cpu4-top-thermal, cpu7-middle-thermal ... (the number is the core)
    const temps = [...zoneTemps].filter(([t]) => { const m = t.match(/^cpu(\d+)-/); return m && ids.includes(Number(m[1])); }).map(([, v]) => v);
    const s = stats(temps);
    return { name: names[i], cpus: ids, curMHz: cur == null ? null : Math.round(cur / 1000), capMHz: cap == null ? null : Math.round(cap / 1000),
      maxMHz: hwMax == null ? null : Math.round(hwMax / 1000), governor: gov, tempMaxC: s.maxC, tempAvgC: s.avgC, sensors: s.sensors };
  }));
  const gpuTemps = stats([...zoneTemps].filter(([t]) => t.startsWith("gpu")).map(([, v]) => v));
  const devfreq = path.join(SYS, "class/devfreq");
  const gpuDev = (await fsp.readdir(devfreq).catch(() => [])).find((n) => /gpu/.test(n));
  const gpuHz = gpuDev ? await numA(path.join(devfreq, gpuDev, "cur_freq")) : null;
  const gear = await numA(path.join(RUN_DIR, "phone-thermal-gear"));
  const all = clusters.map((c) => c.tempMaxC).filter((x) => x != null);
  // tempC: the median of every CPU sensor. Per-core sensors jump 25 C within 100 ms of any burst (the
  // assistant's own start or whisper pass read 67 to 88 C on a phone at 40 C), so the maximum is a
  // hotspot, not "how hot the CPU is"; the median moved 7 C in the same burst.
  const cpuTemps = [...zoneTemps].filter(([t]) => /^cpu\d+-/.test(t)).map(([, v]) => v).filter((v) => v != null).sort((a, b) => a - b);
  const median = cpuTemps.length ? (cpuTemps.length % 2 ? cpuTemps[(cpuTemps.length - 1) / 2]
    : (cpuTemps[cpuTemps.length / 2 - 1] + cpuTemps[cpuTemps.length / 2]) / 2) : null;
  return {
    cores: clusters.reduce((n, c) => n + c.cpus.length, 0) || os.cpus().length,
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    tempC: r1(median),
    tempMaxC: all.length ? Math.max(...all) : null,
    clusters,
    gpu: { curMHz: gpuHz == null ? null : Math.round(gpuHz / 1e6), tempMaxC: gpuTemps.maxC, tempAvgC: gpuTemps.avgC },
    skinC: r1(zoneTemps.get("skin-msm-thermal") ?? null),
    thermalGear: gear,   // shell/thermald.py: 0 = no thermal limits; each step is one degree of skin heat above 35 C
  };
}

// The percent shown is the pack gauge's remaining charge over its learned full charge (docs/HARDWARE.md).
const BATTERY_NOTE = "The percent is what the status bar shows. It can read low because the pack gauge learned a " +
  "short full charge; the cells themselves are healthy (healthPct, an estimate from the cells' Qmax). The phone powers " +
  "off by cell voltage, not by the percent. A full charge cycle with the owner should fix it (issue #311).";
async function batterySection() {
  const bd = await mod("batterydetails");
  const d = await bd.handle("/api/battery/details", "GET");
  if (!d || d.level == null) return null;
  const b = d.battery || {};
  return {
    percent: d.level,
    status: d.status,                         // Charging | Full | Not charging | Discharging
    charging: d.status === "Charging",
    plugged: !!d.plugged,
    tempC: b.tempC ?? null,
    health: b.health ?? null,
    healthPct: b.healthPct ?? null,           // estimate: the weaker cell's Qmax over 2400 mAh when the gauge gives it
    healthBasis: b.healthBasis ?? null,       // qmax | learned | soh
    voltage: b.voltage ?? null,               // pack volts (two cells)
    cycles: b.cycles ?? null,
    chargeW: d.chargeW ?? null,
    speed: d.speed ?? null,                   // Slow charging | Charging | Fast charging, while charging
    charger: d.charger ? { type: d.charger.type, voltage: d.charger.voltage, currentMa: d.charger.current } : null,
    minutesToFull: d.toFullSec == null ? null : Math.round(d.toFullSec / 60),
    minutesToEmpty: d.toEmptySec == null ? null : Math.round(d.toEmptySec / 60),
    chargeLimit: settings.chargeLimit && settings.chargeLimit < 100 ? settings.chargeLimit : null,
    saver: settings.batterySaver === true,
    note: BATTERY_NOTE,
  };
}

// One phone-memd status per snapshot, shared by the memory and apps sections.
async function memd(ctx) {
  if (!ctx.memd) ctx.memd = mod("memory").then((m) => m.overview()).catch(() => null);
  return ctx.memd;
}

async function memorySection(ctx) {
  const m = await memd(ctx);
  if (!m || !m.total) return null;
  const used = m.total - m.available;
  return {
    totalMB: mb(m.total), availableMB: mb(m.available), usedMB: mb(used), usedPct: Math.round((used / m.total) * 100),
    swap: { totalMB: mb(m.swapTotal), usedMB: mb(m.swapUsed) },
    zram: m.zram ? { storedMB: mb(m.zram.orig), compressedMB: mb(m.zram.compr), ratio: m.zram.ratio } : null,
    memd: !!m.memd,
    lowMemory: m.low || null,
  };
}

async function storageSection() {
  const one = async (p) => {
    try {
      const s = await fsp.statfs(p);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize, used = (s.blocks - s.bfree) * s.bsize;
      return { totalGB: gb(total), freeGB: gb(free), usedGB: gb(used), usedPct: total ? Math.round((used / total) * 100) : null };
    } catch { return null; }
  };
  const [root, home] = await Promise.all([one("/"), one("/home")]);
  // / and /home are subvolumes of one btrfs filesystem on the phone: same numbers, one pool of space.
  const shared = !!(root && home && root.totalGB === home.totalGB && Math.abs(root.freeGB - home.freeGB) < 0.2);
  return { root, home, shared };
}

// nmcli -t escapes ':' and '\' with a backslash.
export function splitTerse(line) {
  const out = []; let cur = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && i + 1 < line.length) cur += line[++i];
    else if (c === ":") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

async function networkSection() {
  const t = { timeout: 1200 };
  const [gen, list, devs, btShow, btConn] = await Promise.all([
    run("nmcli", ["-t", "-f", "STATE,CONNECTIVITY,WIFI", "general"], t),
    run("nmcli", ["-t", "-f", "IN-USE,SSID,SIGNAL,FREQ", "dev", "wifi", "list", "--rescan", "no"], t),
    run("nmcli", ["-t", "-f", "TYPE,STATE,CONNECTION,DEVICE", "dev"], t),
    run("bluetoothctl", ["show"], t),
    run("bluetoothctl", ["devices", "Connected"], t),
  ]);
  const [state, connectivity, wifiRadio] = gen.ok ? splitTerse(gen.out.split("\n")[0]) : [];
  const wifiDev = devs.out.split("\n").map(splitTerse).find((f) => f[0] === "wifi" && f[1] === "connected");
  const inUse = list.out.split("\n").map(splitTerse).find((f) => f[0] === "*");
  const ifs = os.networkInterfaces();
  const v4 = (name) => (ifs[name] || []).find((a) => a.family === "IPv4")?.address || null;
  const wifiIf = wifiDev?.[3] || Object.keys(ifs).find((n) => n.startsWith("wl")) || null;
  const addresses = {};
  for (const n of Object.keys(ifs)) if (n !== "lo" && v4(n)) addresses[n] = v4(n);
  const btOn = /Powered:\s*yes/i.test(btShow.out);
  const btDevices = btOn ? btConn.out.split("\n").map((l) => l.match(/^Device\s+\S+\s+(.*)$/)?.[1]).filter(Boolean) : [];
  const modem = await readA("/run/phone-modem.state");
  return {
    state: state || null,                    // NetworkManager: connected, connecting, disconnected, asleep
    internet: connectivity ? connectivity === "full" : null,
    wifi: {
      on: wifiRadio ? wifiRadio === "enabled" : null,
      connected: !!wifiDev,
      ssid: inUse?.[1] || wifiDev?.[2] || null,
      signal: inUse ? Number(inUse[2]) || null : null,            // percent
      band: inUse?.[3] ? (parseInt(inUse[3], 10) >= 5000 ? "5 GHz" : "2.4 GHz") : null,
      ip: wifiIf ? v4(wifiIf) : null,
    },
    bluetooth: { on: btShow.ok || btShow.out ? btOn : null, connected: btDevices },
    cellular: { on: modem ? modem === "online" : false, sim: false },
    addresses,
  };
}

async function displaySection() {
  const sys = await mod("system");
  const dsi = path.join(SYS, "bus/mipi-dsi/devices");
  const panel = (await fsp.readdir(dsi).catch(() => [])).find((n) => /dsi/.test(n));
  const [bright, mon, refresh, refreshMax, screen] = await Promise.all([
    sys.handle("/api/brightness", "GET", {}).catch(() => null),
    run("hyprctl", ["-j", "monitors"], { timeout: 1200 }),
    panel ? numA(path.join(dsi, panel, "refresh")) : null,
    panel ? numA(path.join(dsi, panel, "refresh_max")) : null,
    readA(path.join(RUN_DIR, "phone-screen")),
  ]);
  let m = null;
  try { const l = JSON.parse(mon.out); m = l.find((x) => /^DSI/.test(x.name)) || l[0] || null; } catch { /* no compositor */ }
  return {
    on: screen ? screen !== "off" : null,
    brightness: bright?.value ?? null,       // percent of the normal maximum (100 = DBV 3515, docs/HARDWARE.md)
    autoBrightness: settings.autoBrightness === true,
    refreshHz: refresh ?? (m ? Math.round(m.refreshRate) : null),   // what the panel scans at now (60 when still)
    refreshMaxHz: refreshMax ?? (m ? Math.round(m.refreshRate) : null),
    adaptiveRefresh: settings.adaptiveRefresh !== false,
    scale: m ? m.scale : Number(settings.displayScale || 2.4),
    resolution: m ? `${m.width}x${m.height}` : null,
    rotation: m ? [0, 90, 180, 270][m.transform % 4] ?? 0 : null,
    autoRotate: settings.autoRotate !== false,
    screenTimeoutSec: settings.screenTimeout ?? 60,
  };
}

async function audioSection() {
  const controls = await mod("controls");
  const [vol, sink, media] = await Promise.all([
    run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], { timeout: 1200 }),
    run("wpctl", ["inspect", "@DEFAULT_AUDIO_SINK@"], { timeout: 1200 }),
    controls.handle("/api/controls/media", "GET", {}).catch(() => null),
  ]);
  const v = vol.out.match(/Volume:\s*([\d.]+)/);
  const m = media?.media || null;
  return {
    volume: v ? Math.round(Number(v[1]) * 100) : null,
    muted: v ? /\[MUTED\]/.test(vol.out) : null,
    output: sink.out.match(/node\.description = "([^"]*)"/)?.[1] || null,
    media: m ? { app: m.app, playing: m.playing, title: m.title || null, artist: m.artist || null } : null,
  };
}

async function appsSection(ctx) {
  const [cl, st, icons] = await Promise.all([run("hyprctl", ["-j", "clients"], { timeout: 1200 }), memd(ctx), mod("icons").catch(() => null)]);
  let clients = [];
  try { clients = JSON.parse(cl.out); } catch { /* no compositor */ }
  clients = clients.filter((c) => c.mapped !== false);
  const focused = clients.find((c) => c.focusHistoryID === 0) || null;
  const apps = (st?.apps || []).filter((a) => a.state !== "closed");
  const byClass = new Map(apps.map((a) => [a.class, a]));
  const nameOf = (cls) => icons?.desktopForClass?.(cls)?.name || byClass.get(cls)?.name || cls;
  const windows = clients.filter((c) => c.class !== "phone.shell")
    .sort((a, b) => (a.focusHistoryID ?? 99) - (b.focusHistoryID ?? 99))
    .map((c) => {
      const a = byClass.get(c.class);
      return { name: nameOf(c.class), class: c.class, title: c.title || "", workspace: c.workspace?.id ?? null,
        focused: c === focused, state: a?.state || null, memMB: a ? mb((a.mem || 0) + (a.swap || 0)) : null };
    });
  const withWin = new Set(windows.map((w) => w.class));
  const background = apps.filter((a) => !withWin.has(a.class))
    .map((a) => ({ name: a.name || a.class, class: a.class, state: a.state, memMB: mb((a.mem || 0) + (a.swap || 0)) }));
  return {
    foreground: focused && focused.class !== "phone.shell" ? nameOf(focused.class) : null,   // null: the home screen is in front
    onHomeScreen: !focused || focused.class === "phone.shell",
    windows,
    background,
    count: windows.length + background.length,
  };
}

async function modesSection() {
  const [notif, loc, night] = await Promise.all([mod("notifications").catch(() => null), mod("location").catch(() => null),
    mod("nightlight").then((n) => n.handle("/api/nightlight", "GET", {})).catch(() => null)]);
  const leds = (await fsp.readdir(path.join(SYS, "class/leds")).catch(() => [])).filter((n) => /flash|torch/i.test(n) && !/strobe/i.test(n));
  const torch = leds.length ? (await Promise.all(leds.map((n) => numA(path.join(SYS, "class/leds", n, "brightness"))))).some((v) => v > 0) : null;
  return {
    locked: fs.existsSync(path.join(RUN_DIR, "phone-locked")),
    dnd: notif ? !!notif.state().dnd : null,
    batterySaver: settings.batterySaver === true,
    flashlight: torch,
    location: loc ? loc.enabled() : null,
    nightLight: night && night.ok ? !!night.on : null,
    autoRotate: settings.autoRotate !== false,
  };
}

const READERS = { os: osSection, cpu: cpuSection, battery: batterySection, memory: memorySection, storage: storageSection,
  network: networkSection, display: displaySection, audio: audioSection, apps: appsSection, modes: modesSection };

// Read the given sections in parallel. Never throws.
export async function snapshot(list = SECTIONS, { timeoutMs = SECTION_MS } = {}) {
  const t0 = Date.now();
  const ctx = {};
  const got = {}, errors = {};
  await Promise.all(list.map(async (k) => {
    let timer;
    try {
      got[k] = await Promise.race([READERS[k](ctx), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs); })]);
      if (got[k] == null) { got[k] = null; errors[k] = "not available on this device"; }
    } catch (e) {
      got[k] = null;
      errors[k] = String(e?.message || e).slice(0, 200);
    } finally { clearTimeout(timer); }
  }));
  const out = { ok: true, at: new Date().toISOString(), ms: Date.now() - t0, sections: list };
  for (const k of list) out[k] = got[k];      // in the order asked, not the order they finished
  if (Object.keys(errors).length) out.errors = errors;
  return out;
}

// ---- weather ------------------------------------------------------------------------
// Wraps shell/weather.mjs voiceWeather (place lookup, My Location, cache) and answers one day in the owner's units.

const WMO = [[[0], "Clear"], [[1], "Mostly clear"], [[2], "Partly cloudy"], [[3], "Overcast"], [[45, 48], "Fog"], [[51, 53, 55], "Drizzle"],
  [[56, 57, 66, 67], "Freezing rain"], [[61, 63, 80, 81], "Rain"], [[65, 82], "Heavy rain"], [[71, 73, 75, 77, 85, 86], "Snow"], [[95, 96, 99], "Thunderstorm"]];
export const condition = (code) => (code == null ? null : (WMO.find((x) => x[0].includes(Number(code))) || [0, "Unknown"])[1]);
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const weekdayOf = (iso) => WEEKDAYS[new Date(iso + "T12:00:00Z").getUTCDay()];

// day: null|"now"|"today"|"tonight"|"tomorrow"|weekday|"weekend"|"YYYY-MM-DD"|"0".."15" (days from today).
// -> {offsets:[n], tonight?} or {error}. todayIso is the date at the place.
export function resolveDay(day, todayIso) {
  const d = day == null ? "" : String(day).trim().toLowerCase();
  if (!d || d === "now" || d === "today") return { offsets: [0], now: !d || d === "now" };
  if (d === "tonight") return { offsets: [0], tonight: true };
  if (d === "tomorrow") return { offsets: [1] };
  const wdToday = new Date(todayIso + "T12:00:00Z").getUTCDay();
  if (d === "weekend") { const sat = (6 - wdToday + 7) % 7; return { offsets: wdToday === 0 ? [0] : [sat, sat + 1] }; }
  const wi = WEEKDAYS.indexOf(d);
  if (wi >= 0) return { offsets: [(wi - wdToday + 7) % 7] };
  if (/^\d{1,2}$/.test(d)) return { offsets: [Number(d)] };
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const diff = Math.round((Date.parse(d + "T12:00:00Z") - Date.parse(todayIso + "T12:00:00Z")) / 86400000);
    if (!Number.isFinite(diff)) return { error: `bad date "${day}"` };
    if (diff < 0) return { error: `${d} is in the past` };
    return { offsets: [diff] };
  }
  return { error: `day must be today, tonight, tomorrow, weekend, a weekday name, a date YYYY-MM-DD or a number of days from today (got "${day}")` };
}

// w: voiceWeather() result (metric). -> the tool's answer.
export function weatherReport(w, day = null, nowMs = Date.now()) {
  const us = w.units !== "metric";
  const T = (c) => (c == null ? null : Math.round(us ? c * 9 / 5 + 32 : c));
  const W = (k) => (k == null ? null : Math.round(us ? k * 0.621371 : k));
  const P = (mm) => (mm == null ? null : us ? Math.round((mm / 25.4) * 100) / 100 : Math.round(mm * 10) / 10);
  const d = w.daily || {}, times = d.time || [];
  const todayIso = new Date(nowMs + (w.offset || 0) * 1000).toISOString().slice(0, 10);
  let i0 = times.indexOf(todayIso); if (i0 < 0) i0 = 0;
  const r = resolveDay(day, todayIso);
  if (r.error) return { ok: false, error: r.error };
  const hm = (s) => (typeof s === "string" && s.includes("T") ? s.split("T")[1].slice(0, 5) : null);
  const dayAt = (i) => ({
    date: times[i], weekday: weekdayOf(times[i]), condition: condition(d.weather_code?.[i]), code: d.weather_code?.[i] ?? null,
    high: T(d.temperature_2m_max?.[i]), low: T(d.temperature_2m_min?.[i]),
    precipChance: d.precipitation_probability_max?.[i] ?? null, precipitation: P(d.precipitation_sum?.[i]),
    windMax: W(d.wind_speed_10m_max?.[i]), uvMax: d.uv_index_max?.[i] ?? null, sunrise: hm(d.sunrise?.[i]), sunset: hm(d.sunset?.[i]),
  });
  const last = times.length - 1;
  for (const o of r.offsets) {
    if (i0 + o > last) return { ok: false, error: `the forecast only reaches ${times[last] || "today"} (${last - i0 + 1} days)` };
  }
  const out = {
    ok: true,
    place: { name: w.name || null, label: w.label || w.name || null, region: w.region || null, here: !!w.here },
    units: { temperature: us ? "F" : "C", wind: us ? "mph" : "km/h", precipitation: us ? "in" : "mm" },
    localDate: todayIso,
    days: r.offsets.map((o) => dayAt(i0 + o)),
    stale: !!w.stale,
  };
  if (r.offsets[0] === 0 && !r.tonight && w.current) {
    const c = w.current;
    out.current = { temperature: T(c.temperature_2m), feelsLike: T(c.apparent_temperature), condition: condition(c.weather_code), code: c.weather_code ?? null,
      humidity: c.relative_humidity_2m ?? null, wind: W(c.wind_speed_10m), gusts: W(c.wind_gusts_10m), precipitation: P(c.precipitation),
      isDay: c.is_day == null ? null : !!c.is_day };
  }
  if (r.tonight && w.hourly?.time) {
    const h = w.hourly, next = times[i0 + 1];
    const idx = h.time.map((t, i) => [t, i]).filter(([t]) => (t.startsWith(todayIso) && t.slice(11, 13) >= "18") || (next && t.startsWith(next) && t.slice(11, 13) < "06")).map(([, i]) => i);
    if (idx.length) {
      const temps = idx.map((i) => h.temperature_2m[i]).filter((x) => x != null);
      const codes = idx.map((i) => h.weather_code?.[i]).filter((x) => x != null);
      const worst = codes.length ? Math.max(...codes) : null;
      out.tonight = { low: T(Math.min(...temps)), condition: condition(worst), code: worst,
        precipChance: Math.max(0, ...idx.map((i) => h.precipitation_probability?.[i] ?? 0)) };
    }
  }
  return out;
}

const WEATHER_ERRORS = {
  "not found": (pl) => `no place called "${pl}" was found; try the city with its state or country`,
  offline: () => "the weather service is not reachable; the phone may be offline",
  "no location": () => "the phone does not know where it is (Location is off or there is no fix); pass a place",
};
async function weather(place, day) {
  const pl = place && String(place).trim() ? String(place).trim().slice(0, 100) : null;
  if (day != null && day !== "") {   // a bad day fails before the network is touched
    const chk = resolveDay(day, new Date().toISOString().slice(0, 10));
    if (chk.error) return { ok: false, error: chk.error };
  }
  const wm = await mod("weather");
  const w = await wm.voiceWeather({ place: pl, maxWaitMs: 1500, ms: 6000 });
  if (w.error) return { ok: false, error: (WEATHER_ERRORS[w.error] || (() => w.error))(pl) };
  return weatherReport(w, day || null);
}

// ---- routes --------------------------------------------------------------------------

// url: the request URL (server.mjs passes it to every module); body: parsed POST JSON.
export async function handle(p, method, body, url) {
  if (p !== "/api/device" && !p.startsWith("/api/device/")) return undefined;
  const q = url?.searchParams;
  if (p === "/api/device") {
    const s = parseSections(method === "POST" ? body?.sections : q?.get("sections"));
    if (s.error) return { ok: false, error: s.error, sections: SECTIONS };
    return snapshot(s.list);
  }
  if (p === "/api/device/weather") {
    const src = method === "POST" ? body || {} : { place: q?.get("place"), day: q?.get("day") };
    return weather(src.place, src.day);
  }
  return undefined;
}
