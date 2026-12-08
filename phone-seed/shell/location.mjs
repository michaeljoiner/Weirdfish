// Location: the Location on/off switch, the engine state, a GPS test, where the phone is (here()), and which apps
// may know it (location-perm.mjs), on top of phone-locd (the on-demand modem GNSS engine, docs/GPS.md). Nothing
// here keeps the engine running: it reads /run/phone-locd/state.json, and holds a `watch` connection to phone-locd
// only while a test, a locate() run or a /api/location/fix wait is in progress.
//   GET  /api/location        -> {ok, enabled, engine, clients, active, sv, fix, ttff, last, known, test, locating}
//   POST /api/location {enabled}   Location on or off (off also drops every GeoClue session)
//   POST /api/location {geotag}    write GPS into new photos (opt in, off by default; camera.mjs)
//   POST /api/location {wifi}      Wi-Fi positioning on or off (default off; on sends nearby Wi-Fi IDs to beacondb.net)
//   POST /api/location/test {on, seconds?}   start or stop the outdoor test (default 420 s)
//   POST /api/location/fix {maxAge? (s, 600), wait? (s, 0, up to 120)} -> {ok, fix|null, source}; GET uses the defaults.
//        With wait, the engine starts and the call returns at the first fix or after wait seconds.
//   GET  /api/location/here, POST {locate?}  -> {ok, here} where here = {lat, lon, accuracy_m, source, ageS, name, region,
//        approx, locating}: the phone's best idea of where it is right now, at once (see here() below).
//        From an app page (or with X-Phone-App) the app's permission applies: the first time the owner is asked;
//        {ok:false, code:"denied"} when not allowed; approximate (about 3 km) when Precise is off.
//   POST /api/location/web {origin, precise, locate}  a site in the phone browser (the extension's geolocation shim)
//   POST /api/location/geoclue {desktop_id, level}    phone-location-agent, for GeoClue clients
//   GET  /api/location/asks, POST /api/location/answer {id, choice: while|once|deny, precise}   the permission sheet
//   GET  /api/location/apps, POST {app, access: while|deny|ask, precise}   per-app access (Settings > Location)
//   GET  /api/location/lookup?q=NAME | ?lat=&lon=  -> {ok, place:{name, region, country, latitude, longitude}, distanceKm, bearing, from}
//        NAME is looked up with the weather geocoder (cities and towns), a position with the offline place names;
//        distanceKm and bearing (a compass word) are from here() when it knows where the phone is. Never starts the GPS.
//   Event {type:"location", enabled, engine, clients, active} when any of those change; {type:"location-ask"} for asks.
// `active` is true while some client wants a location or an app got one in the last 10 s: the status bar shows a pin
// then (the home page from /api/status, the native bar over apps from $XDG_RUNTIME_DIR/phone-location).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { broadcast, settings, saveSettings, run, STATE_DIR, RUN_DIR } from "./util.mjs";
import { placeName } from "./placename.mjs";
import * as perm from "./location-perm.mjs";
const DIR = "/run/phone-locd";
const STATE = `${DIR}/state.json`;
const CTL = `${DIR}/ctl.sock`;
const OFF = "/var/lib/phone-locd/disabled";
const LAST = "/var/lib/phone-locd/last.json";
const WIFI = "/etc/geoclue/conf.d/91-phone-wifi.conf";

const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
export const enabled = () => !fs.existsSync(OFF);
// GeoClue's Wi-Fi source (nearby network IDs go to beacondb.net). Off unless the owner opts in.
// Geotag photos: opt in, off by default (settings.json "geotag"). The camera holds the GPS only while it is open.
export const geotagOn = () => settings.geotag === true && enabled() && perm.decide("camera").state !== "deny";
let camHold = null;
export function cameraHold(on) {
  if (on && geotagOn() && !camHold) {
    camHold = watch(() => {}, () => { camHold = null; });
  } else if (!on && camHold) { const c = camHold; camHold = null; c.destroy(); }
}
// The fix to write into a photo taken now (null when geotagging is off or the fix is older than 2 minutes).
export function geotagFix() {
  if (!geotagOn()) return null;
  const f = lastFix();
  return f && f.ageS <= 120 ? f : null;
}
export const wifiOn = () => { try { return fs.readFileSync(WIFI, "utf8").includes("enable=true"); } catch { return false; } };

// Engine state as the daemon last wrote it; a file that stopped updating while the engine claims
// to run (daemon killed) counts as off.
function engineState() {
  const s = readJ(STATE);
  if (!s) return { engine: "off", clients: 0, sv: { in_view: 0, tracking: 0 }, fix: null, ttff: null };
  if (s.engine !== "off" && Date.now() / 1000 - (s.at || 0) > 45) return { ...s, engine: "off", clients: 0 };
  return s;
}

// A fix reaches a watcher a moment before phone-locd has written last.json: remember it, so a caller that
// waited for a fix sees it at once (get_location fresh:true read the file too early and answered the IP guess).
let memFix = null;
let inUseUntil = 0, inUseTimer = 0;   // markUse() below
const remember = (m) => {
  if (!m || !Number.isFinite(m.lat) || !Number.isFinite(m.lon)) return;
  memFix = { lat: m.lat, lon: m.lon, accuracy_m: m.accuracy_m, satellites: m.satellites, saved: Date.now() / 1000 };
  learn(m, "gps");
};
export function lastFix() {
  let f = readJ(LAST);
  if (!(f && f.lat != null)) f = null;
  if (memFix && (!f || memFix.saved > (f.saved || 0))) f = { ...(f || {}), ...memFix };
  return f ? { ...f, ageS: Math.round(Date.now() / 1000 - (f.saved || 0)) } : null;
}

export function state() {
  const e = engineState();
  const active = enabled() && ((e.engine !== "off" && (e.clients || 0) > 0) || Date.now() < inUseUntil);
  return { enabled: enabled(), wifi: wifiOn(), geotag: geotagOn(), engine: e.engine, clients: e.clients || 0, active };
}
// The native status bar over apps (phone-shell.py StatusBar) draws the location arrow while this file exists.
const IN_USE_FLAG = path.join(RUN_DIR, "phone-location");
let flagOn = null;
function syncFlag(on) {
  if (on === flagOn) return;
  flagOn = on;
  try { if (on) fs.writeFileSync(IN_USE_FLAG, "1\n"); else fs.rmSync(IN_USE_FLAG, { force: true }); } catch { /* no runtime dir (tests) */ }
}

let lastKey = "";
function changed() {
  const s = state();
  const key = JSON.stringify(s);
  syncFlag(s.active);
  if (key !== lastKey) { lastKey = key; broadcast({ type: "location", ...s }); }
}
try {
  let t = 0;
  fs.watch(DIR, () => { clearTimeout(t); t = setTimeout(changed, 250); });
  fs.watch(fs.existsSync("/var/lib/phone-locd") ? "/var/lib/phone-locd" : DIR, () => { clearTimeout(t); t = setTimeout(changed, 250); });
} catch { /* the socket unit is not installed: the module just reports off */ }
lastKey = JSON.stringify(state());
syncFlag(false);                     // a flag left by a server that stopped mid-use

// One command to phone-locd, one JSON line back.
function ctl(cmd) {
  return new Promise((res) => {
    const c = net.connect(CTL);
    let buf = "";
    const done = (v) => { clearTimeout(t); c.destroy(); res(v); };
    const t = setTimeout(() => done(null), 6000);
    c.on("connect", () => c.write(cmd + "\n"));
    c.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { try { done(JSON.parse(buf.slice(0, i))); } catch { done(null); } } });
    c.on("error", () => done(null));
  });
}

// A watch connection: the engine runs while it is open. onEvent gets each JSON line. hint: a coarse
// position {lat, lon, accuracy_m, src} handed to the engine first (phone-locd injects it into the modem).
function watch(onEvent, onClose, hint) {
  const c = net.connect(CTL);
  let buf = "";
  const h = hint && Number.isFinite(hint.lat) && Number.isFinite(hint.lon)
    ? `hint ${hint.lat} ${hint.lon} ${Math.max(1, Math.round(hint.accuracy_m || 1000))} ${hint.src || "other"}\n` : "";
  c.on("connect", () => c.write(h + "watch\n"));
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { onEvent(JSON.parse(line)); } catch {}
    }
  });
  c.on("error", () => {});
  c.on("close", () => onClose && onClose());
  return c;
}

// ---- the test --------------------------------------------------------------

let test = { running: false };
let testConn = null, testTimer = 0;

function stopTest(reason) {
  clearTimeout(testTimer);
  if (testConn) { testConn.destroy(); testConn = null; }
  if (test.running) test = { ...test, running: false, endedAt: Date.now(), reason };
  broadcast({ type: "location", ...state(), test: publicTest() });
}
const publicTest = () => ({ ...test, elapsedS: test.startedAt ? Math.round(((test.running ? Date.now() : test.endedAt || Date.now()) - test.startedAt) / 1000) : 0 });

function startTest(seconds) {
  if (test.running) return;
  test = { running: true, startedAt: Date.now(), engine: "starting", sv: { in_view: 0, tracking: 0 }, fix: null, ttff: null, reason: null };
  testConn = watch((m) => {
    if (m.type === "state") { test.sv = m.sv || test.sv; test.engine = m.engine || test.engine; return; }
    if (m.type === "status" && m.engine) test.engine = m.engine;
    if (m.type === "sv") test.sv = { in_view: m.in_view, tracking: m.tracking, best_snr: Math.max(0, ...m.sats.map((s) => s.snr)) };
    if (m.type === "error") test.error = m.text;
    if (m.type === "fix" && !test.fix) {
      test.fix = { lat: m.lat, lon: m.lon, accuracy_m: m.accuracy_m, satellites: m.satellites };
      test.ttff = m.ttff_s;
      test.sinceStartS = Math.round((Date.now() - test.startedAt) / 1000);
      setTimeout(() => stopTest("fix"), 3000);
    }
  }, () => { if (test.running) stopTest(test.error || "engine closed"); });
  testTimer = setTimeout(() => stopTest("timeout"), seconds * 1000);
  broadcast({ type: "location", ...state(), test: publicTest() });
}

// ---- where am I, right now --------------------------------------------------
// Like a phone OS: answer at once from the best thing known and refine in the background.
//   1. a GPS fix under 10 minutes old                                    source "gps"
//   2. a Wi-Fi position under 10 minutes old (Wi-Fi positioning on)      source "wifi"
//   3. the last known position (GPS or Wi-Fi, kept on disk across reboots) while the phone is on the same network
//      it was seen on, or under an hour old: "last", approx false. On another network it is still used when the
//      internet provider's guess agrees with it (within 80 km) or no guess is to be had: "last", approx true.
//   4. the internet provider's guess (often the wrong town)                source "ip"
//   5. the main city of the phone's time zone (offline, very rough)      source "tz"
// "The same network" is the default gateway's hardware address (/proc/net/route and /proc/net/arp, two file reads):
// at home or at work it stays the same, so the last fix stays right however old it is, and a new network is the
// cheap sign of a significant move (like Android's and iOS's network-based change detection), with no polling.
// The GPS runs only for a locate(): when an app opens and the position is old, and when the phone is unlocked and
// the position is over an hour old (never with the screen off). One engine run stops at the first fix or after
// LOCATE_MAX seconds, and phone-locd parks the modem 20 s later. Where the GPS keeps failing (indoors at home),
// background runs stop for that network until it changes or 12 hours pass.

const FRESH_S = 600;                     // a GPS or Wi-Fi position younger than this is "here"
const SAME_NET_OK_S = 30 * 86400;        // the last position on the same network is trusted this long
const RECENT_S = 3600;                   // a last position this young is trusted on any network
const LAST_MAX_S = 7 * 86400;            // past this, on another network, the provider's guess wins
const LOCATE_EVERY = 10 * 60 * 1000;     // app opens: at most one GPS run per 10 minutes
const BG_EVERY = 60 * 60 * 1000;         // unlocks: at most one GPS run per hour, only when the position is that old
const LOCATE_MAX = 90, BG_MAX = 45;      // seconds of engine time per run (app open, background)
const FAIL_HOLD_MS = 12 * 3600 * 1000;   // after 2 misses on a network, background runs pause this long there
const KNOWN = path.join(STATE_DIR, "location-known.json");
let wifiPos = null;                      // {lat, lon, accuracy_m, at}
let ipPos = null;                        // {lat, lon, name, region, at, net}
let locating = null;                     // {since, sv, engine, conn, why}
let lastLocate = { at: 0, result: null, ttff: null };

// The network the phone is on: the default gateway's MAC ("gw:aa:bb:..."), "if:<name>" for a link without one (a
// cellular or USB link), or "" offline.
export function network() {
  try {
    let gw = null, dev = "";
    for (const l of fs.readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
      const f = l.trim().split(/\s+/);
      if (f.length < 8 || f[1] !== "00000000" || f[7] !== "00000000") continue;
      const h = f[2];
      gw = [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join(".");
      dev = f[0];
      if (!/^usb|^rndis/.test(dev)) break;               // prefer Wi-Fi over the Mac's USB link
    }
    if (!gw) return "";
    for (const l of fs.readFileSync("/proc/net/arp", "utf8").split("\n").slice(1)) {
      const f = l.trim().split(/\s+/);
      if (f[0] === gw && f[5] === dev && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(f[3]) && f[3] !== "00:00:00:00:00:00") return "gw:" + f[3].toLowerCase();
    }
    return "if:" + dev;
  } catch { return ""; }
}
const netKey = (n) => n && n.startsWith("gw:") ? n : "";  // only a gateway MAC identifies a place

// The last known position, kept on disk (it survives reboots and server restarts): {lat, lon, accuracy_m, source,
// at (ms), net, fails: {net: {n, at}}}. Written when a GPS fix or a Wi-Fi position comes in.
let known = readJ(KNOWN) || {};
function saveKnown() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(KNOWN + ".tmp", JSON.stringify(known));
    fs.renameSync(KNOWN + ".tmp", KNOWN);
  } catch (e) { console.error(`location: ${e.message}`); }
}
function learn(p, source) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return;
  const at = p.at || Date.now();
  // A Wi-Fi position does not replace a younger, sharper GPS fix.
  if (source === "wifi" && known.source === "gps" && at - (known.at || 0) < FRESH_S * 1000 && (known.accuracy_m || 1e9) <= (p.accuracy_m || 1e9)) return;
  const net = netKey(network());
  known = { ...known, lat: p.lat, lon: p.lon, accuracy_m: p.accuracy_m ?? null, source, at, net };
  if (source === "gps" && known.fails && known.fails[net]) delete known.fails[net];
  saveKnown();
}
// The best last position: phone-locd's last fix or the shell's own record, whichever is newer.
function lastKnown() {
  const f = lastFix();
  const k = Number.isFinite(known.lat) ? { lat: known.lat, lon: known.lon, accuracy_m: known.accuracy_m, source: known.source, ageS: Math.round((Date.now() - known.at) / 1000), net: known.net } : null;
  if (f && (!k || f.ageS < k.ageS - 5)) {
    // A fix that reached phone-locd without passing here (Settings test, GeoClue). Under 10 minutes old it was taken
    // on this network: record it so. Older, the network it was taken on is not known.
    if (f.ageS < FRESH_S) { learn({ ...f, at: Date.now() - f.ageS * 1000 }, "gps"); return lastKnown(); }
    return { lat: f.lat, lon: f.lon, accuracy_m: f.accuracy_m, source: "gps", ageS: f.ageS, net: null };
  }
  return k;
}

// Nearby access points from NetworkManager (its cached scan, rescanned only when older than 30 s).
async function wifiScan() {
  const r = await run("nmcli", ["-t", "-f", "BSSID,SSID,SIGNAL,FREQ", "dev", "wifi", "list", "--rescan", "auto"], { timeout: 6000 });
  if (!r.ok) return [];
  const aps = [];
  for (const line of r.out.split("\n")) {
    const f = line.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ":"));
    if (f.length < 4) continue;
    const mac = f[0].toLowerCase(), ssid = f[1];
    if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac)) continue;
    if (/_nomap$/i.test(ssid) || (parseInt(mac.slice(0, 2), 16) & 2)) continue;   // opted out, or a phone hotspot
    aps.push({ macAddress: mac, signalStrength: Math.round(Number(f[2]) / 2 - 100), frequency: parseInt(f[3], 10) || undefined });
  }
  return aps.slice(0, 20);
}

// Wi-Fi positioning through beacondb.net (free, no key, MLS-style API; https://beacondb.net). Only when the
// owner turned on Settings > Location > Wi-Fi positioning: it sends the nearby access point IDs.
// A miss is remembered for WIFI_RETRY_MS: where beacondb knows none of the nearby networks (it answers 404),
// every here() used to rescan Wi-Fi (about 5 s when NetworkManager's list is older than 30 s) and ask again,
// twice per spoken weather answer (9.4 s, 2026-10-21). One lookup runs at a time; callers share it.
const WIFI_RETRY_MS = 5 * 60 * 1000;
let wifiMiss = { at: 0, net: "" }, wifiBusy = null;
function wifiPosition() {
  if (!enabled() || !wifiOn()) return Promise.resolve(null);
  if (wifiPos && Date.now() - wifiPos.at < FRESH_S * 1000) return Promise.resolve(wifiPos);
  if (Date.now() - wifiMiss.at < WIFI_RETRY_MS && wifiMiss.net === network()) return Promise.resolve(null);
  return (wifiBusy ||= wifiLookup().then((p) => { if (!p) wifiMiss = { at: Date.now(), net: network() }; return p; }).finally(() => { wifiBusy = null; }));
}
async function wifiLookup() {
  const aps = await wifiScan();
  if (aps.length < 2) return null;
  try {
    const r = await fetch("https://api.beacondb.net/v1/geolocate", {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", "User-Agent": "PhoneOS-Location/1.0" },
      body: JSON.stringify({ considerIp: false, wifiAccessPoints: aps }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j.location || !Number.isFinite(j.location.lat)) return null;
    wifiPos = { lat: j.location.lat, lon: j.location.lng, accuracy_m: Math.round(j.accuracy || 500), at: Date.now() };
    learn(wifiPos, "wifi");
    return wifiPos;
  } catch { return null; }
}

// The network's guess from the public IP address (the internet provider's location; often the wrong town).
// Kept 6 hours, and only for the network it was asked on. Over HTTPS only (#132: ip-api.com's free answer is plain
// HTTP, so anyone on the Wi-Fi saw and could change it): ipinfo.io, then wttr.in. Only with Location on (here()).
let ipBusy = null;
function ipPosition() {
  const net = network();
  if (ipPos && ipPos.net === net && Date.now() - ipPos.at < 6 * 3600 * 1000) return Promise.resolve(ipPos);
  return (ipBusy ||= ipLookup(net).finally(() => { ipBusy = null; }));
}
async function ipLookup(net) {
  const get = async (u, ms) => { const r = await fetch(u, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(); return r.json(); };
  try {
    const j = await get("https://ipinfo.io/json", 5000);
    const [lat, lon] = String(j.loc || "").split(",").map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon))
      return (ipPos = { lat, lon, name: String(j.city || "").slice(0, 80), region: String(j.region || "").slice(0, 80), at: Date.now(), net });
  } catch {}
  try {
    const c = (await get("https://wttr.in/?format=j1", 8000)).nearest_area?.[0];
    if (c) return (ipPos = { lat: Number(c.latitude), lon: Number(c.longitude), name: c.areaName?.[0]?.value || "", region: c.region?.[0]?.value || "", at: Date.now(), net });
  } catch {}
  return ipPos && ipPos.net === net ? ipPos : null;
}

// The main city of the phone's time zone (zone1970.tab), the answer of last resort when offline.
function tzPosition() {
  try {
    const zone = fs.readlinkSync("/etc/localtime").replace(/^.*zoneinfo\//, "");
    const line = fs.readFileSync("/usr/share/zoneinfo/zone1970.tab", "utf8").split("\n").find((l) => l.split("\t")[2] === zone);
    const m = line && /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(line.split("\t")[1]);
    if (!m) return null;
    const v = (sg, d, mi, se) => (sg === "-" ? -1 : 1) * (Number(d) + Number(mi) / 60 + Number(se || 0) / 3600);
    return { lat: v(m[1], m[2], m[3], m[4]), lon: v(m[5], m[6], m[7], m[8]) };
  } catch { return null; }
}

const publicLocating = () => locating ? { since: locating.since, elapsedS: Math.round((Date.now() - locating.since) / 1000), sv: locating.sv, engine: locating.engine, why: locating.why } : null;
const failsHere = () => { const n = netKey(network()), f = known.fails && known.fails[n]; return f && Date.now() - f.at < FAIL_HOLD_MS ? f.n : 0; };

// Run the GPS once in the background until the first fix (or maxS). force skips the rate limit.
export function locate(hint, force = false, { why = "app", maxS = LOCATE_MAX } = {}) {
  if (!enabled() || locating) return !!locating;
  const every = why === "background" ? BG_EVERY : failsHere() >= 2 ? 3 * LOCATE_EVERY : LOCATE_EVERY;
  if (!force && Date.now() - lastLocate.at < every) return false;
  if (!hint) hint = hintFrom(lastKnown());
  lastLocate = { at: Date.now(), result: null, ttff: null, why };
  const L = locating = { since: Date.now(), sv: { in_view: 0, tracking: 0 }, engine: "starting", why };
  const net = netKey(network());
  const end = (result, m) => {
    if (locating !== L) return;
    clearTimeout(L.t); locating = null; L.conn && L.conn.destroy();
    lastLocate = { at: lastLocate.at, why, result, ttff: m ? m.ttff_s : null, tookS: Math.round((Date.now() - L.since) / 1000) };
    if (result !== "fix" && net) {
      known.fails = known.fails || {};
      const f = known.fails[net] && Date.now() - known.fails[net].at < FAIL_HOLD_MS ? known.fails[net] : { n: 0 };
      known.fails[net] = { n: f.n + 1, at: Date.now() };
      saveKnown();
    }
    console.log(`location: ${why} GPS run: ${result} after ${lastLocate.tookS} s${m && m.ttff_s != null ? ` (ttff ${m.ttff_s} s)` : ""}`);
    broadcast({ type: "location", ...state(), locating: null, located: result });
  };
  L.conn = watch((m) => {
    if (m.type === "status" && m.engine) L.engine = m.engine;
    if (m.type === "sv") L.sv = { in_view: m.in_view, tracking: m.tracking };
    if (m.type === "error") end("error");
    if (m.type === "fix") { remember(m); end("fix", m); }
  }, () => end(L.engine === "fix" ? "fix" : "closed"), hint);
  L.t = setTimeout(() => end("timeout"), maxS * 1000);
  broadcast({ type: "location", ...state(), locating: publicLocating() });
  return true;
}
// A rough position for the engine: Wi-Fi as it is, the last position with its error grown 25 m/s by age.
function hintFrom(p) {
  if (!p) return null;
  if (p.source === "wifi" && p.ageS < FRESH_S) return { ...p, src: "wifi" };
  if (p.ageS > LAST_MAX_S) return null;
  return { ...p, src: p.source === "wifi" ? "wifi" : "gnss", accuracy_m: Math.min(300000, (p.accuracy_m || 50) + p.ageS * 25) };
}

// Background refresh (server.mjs passes every event here): on an unlock, when the last position is over an hour
// old, or the phone is on a network it has no position for, run the GPS once (BG_MAX s) and look up Wi-Fi.
// Never with the screen off: an unlock means the screen is on and the phone awake anyway.
export function observe(ev) {
  if (ev.type !== "unlock" || !enabled()) return;
  setTimeout(() => {
    const k = lastKnown(), net = netKey(network());
    const moved = !!net && !!k && k.net !== net;
    if (k && !moved && k.ageS < BG_EVERY / 1000) return;
    if (wifiOn()) wifiPosition().catch(() => {});
    if (failsHere() >= 2 && !moved) return;
    locate(null, false, { why: "background", maxS: BG_MAX });
  }, 3000).unref?.();
}

// Best position right now, never waits for the GPS. With {locate:true} it also starts a background GPS
// refresh when the position is older than FRESH_S (rate limited). Location off: null, nothing is looked up (#132; it
// used to ask an IP service for the town, as iOS and Android never do with Location off).
// maxWaitMs (the voice assistant): wait at most that long for a network lookup, then go on with what is known;
// the lookup finishes in the background and serves the next call.
// cached: no network and no waiting at all, only what is already known (on disk, the Wi-Fi and IP answers in
// memory); for the line of context in front of an agent's question. null when nothing is known.
const within = (p, ms) => (ms ? Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms).unref?.())]) : p);
export async function here({ locate: doLocate = false, maxWaitMs = 0, cached = false } = {}) {
  const ipP = () => (cached ? Promise.resolve(ipPos && ipPos.net === network() ? ipPos : null) : ipPosition());
  let pos = null, name = "", region = "";
  if (enabled()) {
    const k = lastKnown();
    const net = netKey(network());
    const sameNet = !!(k && net && k.net === net);
    if (k && k.source === "gps" && k.ageS < FRESH_S) pos = { ...k, source: "gps" };
    else if (wifiPos && Date.now() - wifiPos.at < FRESH_S * 1000) pos = { ...wifiPos, source: "wifi", ageS: Math.round((Date.now() - wifiPos.at) / 1000) };
    else if (k && (k.ageS < RECENT_S || (sameNet && k.ageS < SAME_NET_OK_S))) pos = { ...k, source: "last", sameNet, approx: false };
    else {
      // Not sure where the phone is: a Wi-Fi lookup if allowed, then the last position if the provider's guess agrees.
      const w = cached ? null : await within(wifiPosition(), maxWaitMs);
      if (w) pos = { ...w, source: "wifi", ageS: Math.round((Date.now() - w.at) / 1000) };
      else if (k && k.ageS < LAST_MAX_S) {
        const ip = await within(ipP(), maxWaitMs || 2500);
        if (!ip || distanceKm(ip, k) < 80) pos = { ...k, source: "last", sameNet, approx: true };
      }
    }
    if (doLocate && (!pos || pos.source !== "gps")) locate(hintFrom(pos && pos.source !== "ip" ? { ...pos, source: pos.source === "wifi" ? "wifi" : "gps" } : lastKnown()));
  }
  if (!pos && !enabled()) return null;
  if (!pos) {
    const ip = await within(ipP(), maxWaitMs || (cached ? 0 : 6000));
    if (ip) { pos = { lat: ip.lat, lon: ip.lon, accuracy_m: 25000, source: "ip", ageS: Math.round((Date.now() - ip.at) / 1000) }; name = ip.name; region = ip.region; }
    else if (!cached) {
      const t = tzPosition();
      if (t) pos = { ...t, accuracy_m: 300000, source: "tz", ageS: 0 };
    }
    if (!pos) return null;
  }
  const pl = placeName(pos.lat, pos.lon);
  if (pl) { name = pl.name; region = pl.region || pl.country; }
  const { net: _n, ...out } = pos;
  return { ...out, name: name || "My Location", region, approx: pos.approx ?? (pos.source === "ip" || pos.source === "tz"),
    locationOff: !enabled(), locating: publicLocating() };
}

// ---- distance and place lookup -----------------------------------------------

export function distanceKm(a, b) {
  const r = (x) => x * Math.PI / 180, dLat = r(b.lat - a.lat), dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const WINDS = ["north", "north-northeast", "northeast", "east-northeast", "east", "east-southeast", "southeast", "south-southeast",
  "south", "south-southwest", "southwest", "west-southwest", "west", "west-northwest", "northwest", "north-northwest"];
// The compass word for the direction from a to b.
export function bearingWord(a, b) {
  const r = (x) => x * Math.PI / 180, dLon = r(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(r(b.lat)), x = Math.cos(r(a.lat)) * Math.sin(r(b.lat)) - Math.sin(r(a.lat)) * Math.cos(r(b.lat)) * Math.cos(dLon);
  return WINDS[Math.round(((Math.atan2(y, x) * 180 / Math.PI + 360) % 360) / 22.5) % 16];
}

// A place by name (weather.mjs geocode) or by position (placename.mjs), with the distance from here when known.
export async function lookup({ q, lat, lon }) {
  let place;
  if (q != null && String(q).trim()) {
    const { geocode } = await import("./weather.mjs");
    const g = await geocode(q);
    if (g.error) return { ok: false, error: g.error === "offline" ? "the place lookup is not reachable; the phone may be offline" : `no town or city called "${String(q).slice(0, 60)}" was found` };
    place = { name: g.name, region: g.region, country: g.country, latitude: g.lat, longitude: g.lon };
  } else if (Number.isFinite(lat) && Number.isFinite(lon)) {
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return { ok: false, error: "lat must be within 90 and lon within 180" };
    const pl = placeName(lat, lon);
    if (!pl) return { ok: false, error: "no town of 1000 people or more within 60 km of that position" };
    place = { name: pl.name, region: pl.region, country: pl.country, latitude: lat, longitude: lon, awayKm: pl.km };
  } else return { ok: false, error: "give a place name (q) or a position (lat and lon)" };
  const h = await here({ maxWaitMs: 1500 });
  const out = { ok: true, place };
  if (h) {
    const from = { lat: h.lat, lon: h.lon }, to = { lat: place.latitude, lon: place.longitude };
    out.distanceKm = Math.round(distanceKm(from, to) * 10) / 10;
    out.bearing = out.distanceKm < 0.5 ? null : bearingWord(from, to);
    out.from = { source: h.source, approx: h.approx, accuracy_m: h.accuracy_m };
  }
  return out;
}

// ---- API -------------------------------------------------------------------

async function waitFix(maxWait) {
  const w = enabled() ? await within(wifiPosition(), 3000) : null;
  const hint = w ? { ...w, src: "wifi" } : hintFrom(lastKnown());
  return new Promise((res) => {
    let c;
    const t = setTimeout(() => { c && c.destroy(); res(null); }, maxWait * 1000);
    c = watch((m) => { if (m.type === "fix") { remember(m); clearTimeout(t); c.destroy(); res(m); } }, () => { clearTimeout(t); res(null); }, hint);
  });
}

// Apps in use: the status bar pin shows while one got a position in the last IN_USE_MS (or the engine runs for
// one), like the arrow on iOS. One timer while it shows, none after.
const IN_USE_MS = 10000;
export function markUse(app) {
  if (!app || app === "system") return;      // system services (status bar temperature) do not light the arrow
  perm.used(app);
  inUseUntil = Date.now() + IN_USE_MS;
  clearTimeout(inUseTimer);
  inUseTimer = setTimeout(changed, IN_USE_MS + 50);
  changed();
}

// What an app may see (perm.check asks the first time): the position, approximated when Precise is off.
// -> {ok:true, here} or {ok:false, code:"denied"|"off"|"unknown", error}
export async function hereFor(app, opts = {}) {
  if (!enabled()) return { ok: false, code: "off", error: "Location is off" };
  if (app !== "system") {
    const c = await perm.check(app, { name: opts.name, ask: opts.ask !== false });
    if (!c.allowed) return { ok: false, code: "denied", how: c.how, error: `Location is not allowed for ${perm.nameOf(app)}` };
    opts = { ...opts, precise: opts.precise !== false && c.precise };
  }
  const h = await here(opts);
  if (!h) return { ok: false, code: "unknown", error: "The phone does not know where it is yet" };
  markUse(app);
  return { ok: true, here: opts.precise === false ? perm.approx(h) : h };
}

// Requests from the shell's own pages (overlay, Settings, Setup) or from a script with the token, never from an app
// page: an app must not answer its own location question.
const fromShell = (req) => {
  if (req?.headers?.["x-phone-app"]) return false;      // an app page's request, passed on by appport.mjs (#135)
  const ref = req?.headers?.referer || "", origin = req?.headers?.origin;
  if (!ref) return !origin;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:|index\.html|overlay\.html|lock\.html)(?:[?#].*)?$/.test(ref);
};

// GeoClue's accuracy levels (phone-location-agent).
const GC_EXACT = 8, GC_NEIGHBORHOOD = 5;

// Route with the caller's app (perm.appFromReq). server.mjs calls serve() for /api/location*; handle() stays for
// the module loop and answers as "system".
export async function serve(req, res, url, { json, body }) {
  const p = url.pathname;
  if (p !== "/api/location" && !p.startsWith("/api/location/")) return false;
  const b = req.method === "POST" ? await body(req) : {};
  const out = await route(p, req.method, b, url, perm.appFromReq(req), req);
  if (out === undefined) return false;
  json(res, out, out && out.status ? out.status : 200);
  return true;
}
export const handle = (p, method, b, url) => route(p, method, b, url, "system", null);
export const appFromReq = perm.appFromReq;

async function route(p, method, b, url, app, req) {
  if (p === "/api/location/test") {
    if (method !== "POST") return { ok: true, test: publicTest() };
    if (!enabled()) return { ok: false, error: "Location is off" };
    if (b.on === false) stopTest("stopped");
    else startTest(Math.max(30, Math.min(900, Number(b.seconds) || 420)));
    return { ok: true, test: publicTest() };
  }
  if (p === "/api/location/fix") {
    const maxAge = Number(b.maxAge ?? 600);
    const wait = Math.max(0, Math.min(120, Number(b.wait ?? 0)));
    if (!enabled()) return { ok: true, fix: null, source: "off" };
    let precise = true;
    if (app !== "system") {
      const c = await perm.check(app);
      if (!c.allowed) return { ok: false, code: "denied", fix: null, error: `Location is not allowed for ${perm.nameOf(app)}` };
      precise = c.precise;
    }
    let last = lastFix();
    let fresh = false;
    if ((!last || last.ageS > maxAge) && wait > 0) {
      const m = await waitFix(wait);
      if (m) { last = { ...m, ageS: 0 }; fresh = true; }
    }
    const fix = last && (fresh || last.ageS <= maxAge) ? last : null;
    if (fix) markUse(app);
    return { ok: true, fix: fix && !precise ? perm.approx(fix) : fix, source: "gps" };
  }
  if (p === "/api/location/lookup") {
    const sp = url?.searchParams, num = (k) => (sp?.get(k) != null && sp.get(k) !== "" ? Number(sp.get(k)) : NaN);
    return lookup(method === "POST" ? { q: b.q, lat: Number(b.lat), lon: Number(b.lon) } : { q: sp?.get("q"), lat: num("lat"), lon: num("lon") });
  }
  if (p === "/api/location/here") {
    const r = await hereFor(app, { locate: method === "POST" && b.locate === true });
    if (app === "system") return { ok: true, here: r.ok ? r.here : enabled() ? null : await here() };   // old shape for scripts and tools
    return r;
  }
  // A site in the phone browser (config/chromium-webapp/geo.js through the extension's worker, which names the
  // site's origin): {origin, precise, locate} -> {ok, pos:{lat, lon, accuracy_m, altitude, at}} or {ok:false, code}.
  if (p === "/api/location/web" && method === "POST") {
    let origin = "";
    try { const u = new URL(String(b.origin || "")); if (/^https?:$/.test(u.protocol)) origin = u.origin; } catch { /* below */ }
    if (!origin) return { ok: false, code: "bad", error: "origin needed" };
    // The phone's own app pages (http://127.0.0.1:7777/apps/<id>/) are those apps, not a site.
    const own = /^http:\/\/(?:127\.0\.0\.1|localhost):7777$/.test(origin) && /^\/apps\/([a-z][\w-]*)\//i.exec(String(b.path || ""));
    const r = await hereFor(own ? own[1].toLowerCase() : "web:" + origin, { precise: b.precise !== false, locate: b.locate === true });
    if (!r.ok) return r;
    const h = r.here;
    return { ok: true, pos: { lat: h.lat, lon: h.lon, accuracy_m: Math.max(5, Math.round(h.accuracy_m || 50)), altitude: h.alt ?? null, at: Date.now() - (h.ageS || 0) * 1000, source: h.source } };
  }
  // phone-location-agent (GeoClue): {desktop_id, level} -> {ok, allowed, level}
  if (p === "/api/location/geoclue" && method === "POST") {
    if (!fromShell(req)) return { ok: false, status: 403, error: "only the location agent asks here" };
    const did = String(b.desktop_id || "").replace(/[^\w.+-]/g, "").slice(0, 120);
    if (!enabled()) return { ok: true, allowed: false, level: 0 };
    if (!did) return { ok: true, allowed: false, level: 0 };
    const c = await perm.check("gc:" + did, { timeoutMs: 20000 });
    if (c.allowed) markUse("gc:" + did);
    const want = Math.max(0, Math.min(GC_EXACT, Number(b.level) || GC_EXACT));
    return { ok: true, allowed: c.allowed, level: c.allowed ? Math.min(want, c.precise ? GC_EXACT : GC_NEIGHBORHOOD) : 0 };
  }
  if (p === "/api/location/asks") return { ok: true, asks: perm.pendingAsks() };
  if (p === "/api/location/answer" && method === "POST") {
    if (!fromShell(req)) return { ok: false, status: 403, error: "only the phone's own location sheet answers" };
    return perm.answer(String(b.id || ""), b.choice, b.precise);
  }
  if (p === "/api/location/apps") {
    if (method === "POST") {
      if (!fromShell(req)) return { ok: false, status: 403, error: "change app access in Settings > Location" };
      const r = perm.set(String(b.app || ""), { access: b.access, precise: b.precise });
      if (!r.ok) return r;
      changed();
    }
    return { ok: true, ...perm.list() };
  }
  if (p !== "/api/location") return undefined;
  if (method === "POST") {
    if (typeof b.geotag === "boolean") {
      settings.geotag = b.geotag; saveSettings();
      if (!b.geotag) cameraHold(false);
      changed();
      if (typeof b.enabled !== "boolean" && typeof b.wifi !== "boolean") return { ok: true, ...state() };
    }
    if (typeof b.wifi === "boolean") {
      const w = await ctl(b.wifi ? "wifi on" : "wifi off");
      if (!w || w.ok === false) return { ok: false, error: w?.error || "phone-locd did not answer" };
      if (!b.wifi) wifiPos = null;
      changed();
      if (typeof b.enabled !== "boolean") return { ok: true, ...state() };
    }
    if (typeof b.enabled !== "boolean") return { ok: false, error: "enabled must be true or false" };
    if (!b.enabled) { stopTest("off"); if (locating) { const c = locating.conn; locating = null; c && c.destroy(); } }
    const r = await ctl(b.enabled ? "on" : "off");
    if (!r || r.ok === false) return { ok: false, error: r?.error || "phone-locd did not answer" };
    changed();
  }
  const e = engineState();
  const k = lastKnown();
  return { ok: true, ...state(), sv: e.sv, fix: e.fix, progress: e.progress || null, ttff: e.ttff, error: e.error || null,
    last: lastFix(), known: k ? { source: k.source, ageS: k.ageS, accuracy_m: k.accuracy_m, sameNet: !!(k.net && k.net === netKey(network())) } : null,
    test: publicTest(), locating: publicLocating(), lastLocate };
}
