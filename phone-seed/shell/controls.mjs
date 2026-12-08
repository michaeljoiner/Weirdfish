// Control center backend: one fast read of every quick setting, plus the few
// toggles that have no route elsewhere (volume, flashlight, cellular, media).
// Wi-Fi, Bluetooth, brightness, display and appearance reuse the routes in
// system.mjs and appearance.mjs. Also relays tray open/close requests.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { settings, saveSettings, readText, run, which, ENV, broadcast, dimmedFrom, PHONE_DIR, ROOT } from "./util.mjs";
import { state as notifState } from "./notifications.mjs";
import * as appearance from "./appearance.mjs";
import { state as screenrec } from "./screenrec.mjs";
import * as nightlight from "./nightlight.mjs";
import { enabled as locationOn } from "./location.mjs";
import { state as focusState } from "./focus.mjs";
import { battery } from "./batterystate.mjs";
import { ringMode } from "./sounds.mjs";
import { SUDO, core } from "./agentsroot.mjs";
import { ask as memAsk } from "./memory.mjs";      // memd: thaw a frozen player before an action (board #50)
import * as cellular from "./cellular.mjs";      // the mobile network through ModemManager (modem2, 2026-11-18)


// ---- readers (each returns null instead of throwing) -------------------------

// The connected network from the device list (the scan list's ACTIVE flag can be stale: it said
// "no" for the network in use, so the tile showed "On" instead of its name).
async function wifi() {
  const radio = (await run("nmcli", ["radio", "wifi"], { timeout: 3000 })).out;
  if (radio !== "enabled") return { on: false, ssid: null };
  const l = (await run("nmcli", ["-t", "-f", "TYPE,STATE,CONNECTION", "dev"], { timeout: 3000 })).out
    .split("\n").find((x) => /^wifi:connected:/.test(x));
  return { on: true, ssid: l ? l.slice("wifi:connected:".length).replace(/\\:/g, ":") || null : null };
}

async function bluetooth() {
  const show = await run("bluetoothctl", ["show"], { timeout: 3000 });
  if (!/Powered:\s*yes/i.test(show.out)) return { on: false, device: null };
  const c = (await run("bluetoothctl", ["devices", "Connected"], { timeout: 3000 })).out.split("\n").find((x) => x.startsWith("Device "));
  return { on: true, device: c ? c.split(" ").slice(2).join(" ") || null : null };
}

// Percent of the panel's normal maximum, DBV 3515 (#376), as system.mjs's /api/brightness: a high
// brightness level from autobright (above 3515 once panel 0004 is in) reads 100. Read from sysfs (the first
// backlight, as brightnessctl -c backlight picks it), not a brightnessctl spawn per poll (#133).
let backlightDir;
function backlight() {
  if (backlightDir === undefined) {
    try { const n = fs.readdirSync("/sys/class/backlight").sort()[0]; backlightDir = n ? "/sys/class/backlight/" + n : null; } catch { backlightDir = null; }
  }
  return backlightDir;
}
async function brightness() {
  const d = backlight();
  let cur = NaN, max = NaN;
  if (d) {
    const num = (f) => { const t = readText(f); return t == null || t === "" ? NaN : Number(t); };
    cur = num(d + "/brightness");
    max = num(d + "/max_brightness");
  } else {
    const f = (await run("brightnessctl", ["-m", "-c", "backlight"], { timeout: 2000 })).out.trim().split(",");
    if (f.length >= 5) { cur = Number(f[2]); max = Number(f[4]); }
  }
  const level = dimmedFrom() ?? cur;   // dimmed before the timeout: the level it comes back to (util.mjs)
  if (!Number.isFinite(level)) return null;
  const norm = max > 0 ? Math.min(max, 3515) : 3515;
  return Math.min(100, Math.round((level * 100) / norm));
}

async function volume() {
  const r = await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], { timeout: 2000 });
  const m = r.out.match(/Volume:\s*([\d.]+)/);
  return m ? { value: Math.round(Number(m[1]) * 100), muted: /\[MUTED\]/.test(r.out) } : null;
}

// #191: audio outputs, for the volume HUD's and the media card's output picker. The real sinks only (ALSA, BlueZ, USB),
// not filter or virtual nodes (echo-cancel, loopbacks): each as {id: sink name, name, kind, active}. kind is speaker,
// headphones, bluetooth or usb, for the icon. active is the default sink, which is where wpctl's @DEFAULT_AUDIO_SINK@
// (the volume above) points.
async function outputs() {
  const [l, d] = await Promise.all([run("pactl", ["-f", "json", "list", "sinks"], { timeout: 2000 }), run("pactl", ["get-default-sink"], { timeout: 2000 })]);
  let sinks; try { sinks = JSON.parse(l.out); } catch { return null; }
  if (!Array.isArray(sinks)) return null;
  const def = d.out.trim();
  return sinks.filter((s) => { const p = s.properties || {}; return (p["device.api"] === "alsa" || p["device.api"] === "bluez5") && p["node.virtual"] !== "true"; })
    .map((s) => {
      const p = s.properties || {}, ff = String(p["device.form_factor"] || "");
      const kind = p["device.api"] === "bluez5" ? "bluetooth" : p["device.bus"] === "usb" ? "usb" : /head(phone|set)|earbud|hands-?free/.test(ff) ? "headphones" : "speaker";
      const name = kind === "speaker" && ff === "internal" ? "Phone speaker" : String(s.description || p["device.description"] || s.name);
      return { id: s.name, name, kind, active: s.name === def };
    });
}

// Moves the default sink and what is playing now. A stream that some program pinned to a sink (node.target, the
// echo-cancel filter's own playback, a call) stays where it is; music and video follow.
async function setOutput(id) {
  const list = await outputs();
  if (!list || !list.some((o) => o.id === id)) return { ok: false, error: "no such output" };
  const r = await run("pactl", ["set-default-sink", id]);
  if (!r.ok) return { ok: false, error: "could not switch" };
  const si = await run("pactl", ["-f", "json", "list", "sink-inputs"], { timeout: 2000 });
  let moved = 0;
  try {
    for (const s of JSON.parse(si.out)) {
      const p = s.properties || {};
      if (p["media.class"] && p["media.class"] !== "Stream/Output/Audio") continue;
      if (p["node.dont-move"] === "true" || /echo-cancel|phone-voice|loopback/i.test(String(p["node.name"] || "") + " " + String(p["media.name"] || ""))) continue;
      if ((await run("pactl", ["move-sink-input", String(s.index), id])).ok) moved++;
    }
  } catch { /* nothing playing, or an older pactl without -f json: the default still moved */ }
  invalidate();
  const now = await outputs();
  broadcast({ type: "audio-output", outputs: now });
  return { ok: true, outputs: now, moved };
}

// Flashlight: the flash LED in sysfs (white:flash-0 on the 10T: one LED on the PMIC's four
// channels since 2026-11-17, max 255 = 1000 mA split evenly, group-writable through a udev rule). Torch level 80 on every channel is
// bright and stays cool. Returns [] when the kernel exposes none.
const TORCH_LEVEL = 80;
function torchLeds() {
  try {
    return fs.readdirSync("/sys/class/leds").filter((n) => /flash|torch/i.test(n) && !/strobe/i.test(n)).sort()
      .map((n) => `/sys/class/leds/${n}`);
  } catch { return []; }
}
const flashlight = () => {
  const leds = torchLeds();
  if (!leds.length) return null;
  return { on: leds.some((l) => Number(readText(`${l}/brightness`)) > 0) };
};

async function setFlashlight(on) {
  const leds = torchLeds();
  if (!leds.length) return { ok: false, error: "no flashlight LED" };
  let failed = 0;
  await Promise.all(leds.map(async (led) => {
    const max = Number(readText(`${led}/max_brightness`)) || 1;
    const value = String(on ? Math.min(max, TORCH_LEVEL) : 0);
    try { fs.writeFileSync(`${led}/brightness`, value); return; } catch { /* not writable: root's phone-core (#242) */ }
    const r = await run(SUDO, core("torch", led.split("/").pop(), value), { timeout: 4000 });
    if (!r.ok) failed++;
  }));
  const now = flashlight();
  if (failed === leds.length) return { ok: false, error: "the LED is not writable", on: !!now?.on };
  return { ok: true, on: !!now?.on };
}

// Cellular (modem2, 2026-11-18): the WWAN radio switch in NetworkManager. On, NetworkManager enables ModemManager's
// modem (online) and connects mobile data when a usable SIM is in; off, the modem goes back to low power (parked,
// never shut down: docs/POWER.md). The old path (sudo phone-modem start|stop) needed a password and never ran from here.
// With no SIM the tile stays off and says so (shell/cellular.mjs summary()).
function modemRunning() { return cellular.summary().radio !== false && cellular.summary().on; }
let modemBusy = null;       // "starting" | "stopping" while the radio switches

// The route answers at once with {busy}; the result arrives as a `controls` event ({cellular: on|off, error?}).
function setCellular(on) {
  if (modemBusy) return { ok: false, error: `modem is ${modemBusy}`, busy: modemBusy };
  modemBusy = on ? "starting" : "stopping";
  broadcast({ type: "controls", cellular: modemBusy });
  (async () => {
    const r = await cellular.setRadio(on);
    modemBusy = null;
    broadcast({ type: "controls", cellular: modemRunning() ? "on" : "off", error: r.ok ? undefined : r.error });
  })();
  return { ok: true, busy: modemBusy };
}

// Airplane mode (ui lane, board #73, issue #551; docs/API.md "Control center"). On: the radios that are on now
// (Wi-Fi, Bluetooth, the modem) are noted in settings.airplane.prev and switched off; Wi-Fi and Bluetooth may be
// turned on again by hand while it lasts, as on iOS and Android. Off: what was on before comes back. Only the Wi-Fi
// radio is switched in NetworkManager (`radio all` would leave WWAN off after); the modem goes through setCellular,
// which parks it in low power (never shut down, docs/POWER.md). Location, NFC and the rest stay as they are.
let airBusy = false;
async function setAirplane(on) {
  if (airBusy) return { ok: false, error: "airplane mode is changing" };
  const cur = !!(settings.airplane && settings.airplane.on);
  if (on === cur) return { ok: true, on };
  airBusy = true;
  try {
    if (on) {
      const [w, bt] = await Promise.all([wifi(), bluetooth()]);
      const prev = { wifi: !!(w && w.on), bluetooth: !!(bt && bt.on), cellular: cellular.summary().radio === true };
      settings.airplane = { on: true, prev, since: Date.now() }; saveSettings();
      await Promise.all([prev.wifi ? run("nmcli", ["radio", "wifi", "off"], { timeout: 8000 }) : null, prev.bluetooth ? run("bluetoothctl", ["power", "off"], { timeout: 8000 }) : null]);
      if (prev.cellular) setCellular(false);
    } else {
      const prev = (settings.airplane && settings.airplane.prev) || { wifi: true, bluetooth: false, cellular: false };
      settings.airplane = { on: false }; saveSettings();
      await Promise.all([prev.wifi ? run("nmcli", ["radio", "wifi", "on"], { timeout: 8000 }) : null, prev.bluetooth ? run("bluetoothctl", ["power", "on"], { timeout: 8000 }) : null]);
      if (prev.cellular) setCellular(true);
    }
  } finally { airBusy = false; }
  console.log("controls: airplane mode " + (on ? "on" : "off"));
  broadcast({ type: "controls", airplane: on });
  return { ok: true, on };
}

// ---- media (MPRIS through playerctl, optional package) ------------------------------------------------------------
// Every player that is not stopped, newest active first: the overlay's and the lock's media cards (board #50), the home
// widget. Each player is asked on its own with a short timeout: `playerctl -a` asks them in turn, and one that never
// answers (a web app memd froze holds its MPRIS name) made the whole read time out, so no card showed at all (2026-12-03,
// a frozen Google News instance while Player played). A player that timed out is skipped for SLOW_MS, or until it sends
// a change. art is a local cover file (players such as Chromium write one to a temp file) or null: the cards load it
// through GET /api/controls/media-art, never from the network. position and length are milliseconds, position as of
// `at` (the clients run the clock themselves; position is not part of the change key, so no event every second).
const PLAYER_NAMES = { phone_player: "Player", chromium: "Browser", firefox: "Firefox", spotify: "Spotify", mpv: "mpv", vlc: "VLC", epiphany: "Web", angelfish: "Angelfish", plasmatube: "PlasmaTube" };
const SLOW_MS = 15000, Q_MS = 1200;
const slowUntil = new Map();        // player -> time it may be asked again
const lastActive = new Map();       // player -> when it was last seen playing (the order of the cards)
const dismissed = new Set();        // players whose paused card was swiped away; cleared when they play again
const idCache = new Map();          // player -> {name, appId, open, icon} (a process keeps its identity)
let lastList = [];
const baseOf = (name) => String(name).replace(/\.instance_?\d+.*$/, "");
const pidOf = (name) => { const m = /\.instance_?(\d+)/.exec(name); return m ? Number(m[1]) : 0; };
const mprisProps = (player, iface, ...props) => run("busctl", ["--user", "get-property", "org.mpris.MediaPlayer2." + player, "/org/mpris/MediaPlayer2", iface, ...props], { timeout: Q_MS });

// Which app a player belongs to: the card's icon and name, and what a tap opens (a POST /api/open body). Player is
// "player"; a Chromium instance started for a web app (--app=URL, webapps.mjs) is that app; any other Chromium is the
// Browser; anything else opens by its MPRIS DesktopEntry.
function appsDir() { for (const d of [path.join(PHONE_DIR, "apps"), path.join(ROOT, "apps")]) if (fs.existsSync(d)) return d; return null; }
const hostOf = (u) => { try { return new URL(u).host.replace(/^(www|m)\./, ""); } catch { return null; } };
function webAppFor(url) {
  const host = hostOf(url), dir = appsDir();
  if (!host || !dir) return null;
  for (const id of fs.readdirSync(dir)) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, id, "manifest.json"), "utf8"));
      if (m.type === "webapp" && m.url && hostOf(m.url) === host) return { id, name: m.name || id };
    } catch { /* not an app */ }
  }
  return null;
}
async function identity(player) {
  if (idCache.has(player)) return idCache.get(player);
  const base = baseOf(player);
  let id = { name: PLAYER_NAMES[base] || base.charAt(0).toUpperCase() + base.slice(1), appId: null, open: null, icon: base };
  if (base === "phone_player") id = { ...id, appId: "player", open: { app: "player" }, icon: "player" };
  else if (base === "chromium") {
    let app = null;
    try { const a = fs.readFileSync(`/proc/${pidOf(player)}/cmdline`, "utf8").split("\0").find((x) => x.startsWith("--app=")); if (a) app = webAppFor(a.slice(6)); } catch { /* gone */ }
    id = app ? { name: app.name, appId: app.id, open: { app: app.id }, icon: app.id } : { ...id, appId: "browser", open: { target: "browser" }, icon: "chromium" };
  } else {
    const r = await mprisProps(player, "org.mpris.MediaPlayer2", "DesktopEntry", "Identity");
    const v = [...r.out.matchAll(/^s "(.*)"$/gm)].map((x) => x[1]);
    if (v[1] && !PLAYER_NAMES[base]) id.name = v[1];
    if (v[0]) { id.open = { desktop: v[0] }; id.icon = v[0]; }
  }
  if (idCache.size > 40) idCache.clear();
  idCache.set(player, id);
  return id;
}
// A paused player in the background is frozen by memd (docs/MEMORY.md) a few seconds after it goes quiet; frozen, it
// answers nothing, so its card went away and its Play did nothing (2026-12-03, Player paused from the card). The bus
// still knows its process: a frozen player keeps its last card (paused, as it was), and an action thaws it first.
const lastRow = new Map();          // player -> its last card
const busPid = new Map();           // player -> its process (from the bus, which answers for a frozen one too)
async function pidOfPlayer(player) {
  if (busPid.has(player)) return busPid.get(player);
  const r = await run("busctl", ["--user", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", "s", "org.mpris.MediaPlayer2." + player], { timeout: Q_MS });
  const pid = Number((/^u (\d+)/.exec(r.out) || [])[1]) || pidOf(player) || 0;
  if (busPid.size > 40) busPid.clear();
  if (pid) busPid.set(player, pid);
  return pid;
}
function cgroupOf(pid) {
  try { return (fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find((l) => l.startsWith("0::")) || "").slice(3) || null; } catch { return null; }
}
const CG_ROOT = process.env.PHONE_CGROUP_ROOT || "/sys/fs/cgroup";
function isFrozen(pid) {
  const cg = pid && cgroupOf(pid);
  if (!cg) return false;
  try { return /^frozen 1$/m.test(fs.readFileSync(path.join(CG_ROOT, cg, "cgroup.events"), "utf8")); } catch { return false; }
}
async function thawPlayer(player) {
  const pid = await pidOfPlayer(player);
  if (!isFrozen(pid)) return false;
  const unit = cgroupOf(pid).split("/").filter((x) => /\.(scope|service)$/.test(x)).pop();
  if (unit) await memAsk({ cmd: "thaw", target: unit }, 1500);
  for (let i = 0; i < 10 && isFrozen(pid); i++) await new Promise((ok) => setTimeout(ok, 50));
  slowUntil.delete(player);
  return true;
}

const FMT = "{{status}}\t{{artist}}\t{{title}}\t{{mpris:artUrl}}\t{{position}}\t{{mpris:length}}\t{{album}}";
async function onePlayer(player) {
  const prev = lastRow.get(player);
  if (prev && !dismissed.has(player) && isFrozen(await pidOfPlayer(player))) return { ...prev, playing: false, at: Date.now(), frozen: true };
  const row = await askPlayer(player);
  if (row) lastRow.set(player, row); else lastRow.delete(player);
  return row;
}
async function askPlayer(player) {
  const t0 = Date.now();
  const [r, caps] = await Promise.all([
    run("playerctl", ["-p", player, "metadata", "--format", FMT], { timeout: Q_MS }),
    mprisProps(player, "org.mpris.MediaPlayer2.Player", "CanSeek", "CanGoNext", "CanGoPrevious"),
  ]);
  if (!r.ok) { if (Date.now() - t0 >= Q_MS - 50) slowUntil.set(player, Date.now() + SLOW_MS); return null; }
  const c = r.out.split("\n")[0].split("\t");
  if (c.length < 6 || !c[0] || c[0] === "Stopped") return null;
  const playing = c[0] === "Playing";
  if (playing) { lastActive.set(player, Date.now()); dismissed.delete(player); }
  if (dismissed.has(player)) return null;
  const b = caps.ok ? caps.out.split("\n").map((x) => x.trim() === "b true") : [];
  const length = Math.round(Number(c[5]) / 1000) || 0, position = Math.max(0, Math.round(Number(c[4]) / 1000) || 0);
  const id = await identity(player);
  return {
    player, app: id.name, appId: id.appId, open: id.open, icon: id.icon, playing, artist: c[1], title: c[2], album: c[6] || "",
    art: c[3] && c[3].startsWith("file://") ? c[3] : null,
    position: length ? Math.min(position, length) : position, length, at: Date.now(),
    canSeek: length > 0 && (!caps.ok || b[0] === true), canNext: !caps.ok || b[1] !== false, canPrev: !caps.ok || b[2] !== false,
  };
}
async function mediaList() {
  if (!which("playerctl")) return (lastList = []);
  const l = await run("playerctl", ["-l"], { timeout: Q_MS });
  if (!l.ok) return (lastList = []);
  const now = Date.now();
  const names = l.out.split("\n").map((x) => x.trim()).filter((x) => x && !(slowUntil.get(x) > now));
  const rows = (await Promise.all(names.slice(0, 8).map(onePlayer))).filter(Boolean);
  rows.sort((a, b) => (b.playing - a.playing) || ((lastActive.get(b.player) || 0) - (lastActive.get(a.player) || 0)));
  return (lastList = rows);
}
async function media() { return (await mediaList())[0] || null; }

// Live media cards (issue #237): while a tray, the home widget or the lock asks for `media-watch`, this runs
// `playerctl -a --follow metadata` (D-Bus PropertiesChanged, no polling) and broadcasts a `media` event when a card
// would change. Nothing runs while no one asks: the follower stops on `on: false`, and a 10 minute failsafe (armed again
// by every ask) stops it if a page never says so.
let follower = null, followFail = null, followDeb = null, lastMediaKey = null;
const mediaKey = (l) => l.map((m) => [m.player, m.playing, m.artist, m.title, m.art, m.length, m.canSeek].join("\t")).join("\n");
function mediaSend(l) { lastMediaKey = mediaKey(l); broadcast({ type: "media", media: l[0] || null, players: l }); }
// Askers (#206): the overlay's trays ("tray"), the home page's now playing widget ("widget") and the lock screen
// ("lock", board #50). The follower runs while any holds it, so a tray closing does not stop the others' events.
const WATCHERS = new Set(["tray", "widget", "lock"]);
const watchHolders = new Set();
function mediaWatch(on, who = "tray") {
  if (on) watchHolders.add(who); else watchHolders.delete(who);
  on = watchHolders.size > 0;
  clearTimeout(followFail); followFail = null;
  if (!on || !which("playerctl")) {
    clearTimeout(followDeb); followDeb = null;
    const p = follower; follower = null;
    if (p) p.kill("SIGTERM");
    return;
  }
  followFail = setTimeout(() => { watchHolders.clear(); mediaWatch(false); }, 600000);
  if (follower) return;
  lastMediaKey = null;
  const p = spawn("playerctl", ["-a", "--follow", "metadata", "--format", "{{playerName}}\t{{status}}\t{{title}}"], { stdio: ["ignore", "pipe", "ignore"] });
  follower = p;
  p.stdout.on("data", (d) => {
    for (const line of String(d).split("\n")) { const n = line.split("\t")[0]; if (n) slowUntil.delete(n); }    // it answers again
    if (followDeb) return;
    followDeb = setTimeout(async () => {      // one answer for a burst of property changes
      followDeb = null;
      if (follower !== p) return;
      const l = await mediaList();
      if (mediaKey(l) !== lastMediaKey) mediaSend(l);
    }, 150);
  });
  p.on("error", () => { if (follower === p) follower = null; });
  p.on("exit", () => { if (follower === p) follower = null; });
}

// GET /api/controls/media-art?player=NAME: the cover a player names now (a file:// URL in its metadata), and nothing
// else. Chromium's covers are temp files with no extension, so the type comes from the first bytes.
const MAGIC = [[[0xff, 0xd8, 0xff], "image/jpeg"], [[0x89, 0x50, 0x4e, 0x47], "image/png"], [[0x47, 0x49, 0x46], "image/gif"]];
export function mediaArt(res, url) {
  const m = lastList.find((x) => x.player === url.searchParams.get("player"));
  try {
    if (!m || !m.art) throw new Error("none");
    const real = fs.realpathSync(decodeURIComponent(m.art.slice(7)));
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 4 << 20) throw new Error("refused");
    const buf = fs.readFileSync(real);
    const t = MAGIC.find(([sig]) => sig.every((v, i) => buf[i] === v));
    const type = t ? t[1] : buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : null;
    if (!type) throw new Error("not an image");
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "max-age=600", "X-Content-Type-Options": "nosniff" });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end("no art");
  }
}

// POST /api/controls/media {action, player?, position?}: the player named, else the first card's. seek takes
// milliseconds. dismiss (a swipe on a paused card, Android's rule) stops the player and keeps its card away until it
// plays again; a playing card is not dismissed (its card springs back).
const MEDIA_CMDS = { "play-pause": "play-pause", play: "play", pause: "pause", next: "next", previous: "previous", stop: "stop" };
async function mediaAction(b) {
  if (!which("playerctl")) return { ok: false, error: "no media player control" };
  const named = typeof b.player === "string" && /^[\w.-]{1,120}$/.test(b.player) ? b.player : null;
  const name = named || (lastList[0] || (await media()) || {}).player;
  if (!name) return { ok: false, error: "no player" };
  if (b.action === "seek") {
    const ms = Number(b.position);
    if (!Number.isFinite(ms) || ms < 0) return { ok: false, error: "position (ms) required" };
    await thawPlayer(name);
    const r = await run("playerctl", ["-p", name, "position", (ms / 1000).toFixed(3)], { timeout: 3000 });
    setTimeout(async () => mediaSend(await mediaList()), 150);      // fresh positions for every card, changed key or not
    return { ok: r.ok };
  }
  if (b.action === "dismiss") {
    const cur = lastList.find((x) => x.player === name) || (await mediaList()).find((x) => x.player === name);
    if (cur && cur.playing) return { ok: false, code: "playing", error: "pause first: a playing card stays" };
    dismissed.add(name);
    lastList = lastList.filter((x) => x.player !== name);
    mediaSend(lastList);
    if (!isFrozen(await pidOfPlayer(name))) await run("playerctl", ["-p", name, "stop"], { timeout: 3000 });   // a frozen one is left asleep
    return { ok: true };
  }
  const cmd = MEDIA_CMDS[b.action];
  if (!cmd) return { ok: false, error: "unknown action" };
  await thawPlayer(name);
  return { ok: (await run("playerctl", ["-p", name, cmd], { timeout: 3000 })).ok };
}

// Light/dark quick switch: the theme list says which themes are light.
async function appearanceInfo() {
  const a = await appearance.handle("/api/appearance", "GET", {});
  const list = a.themes || [];
  const dark = (list.find((t) => t.id === a.theme)?.mode || "dark") === "dark";
  return { theme: a.theme, display: a.display, dark, dynamicMode: a.dynamicMode,
    lightId: list.find((t) => t.mode === "light")?.id || null,
    darkId: list.find((t) => (t.mode || "dark") === "dark")?.id || null };
}

const snapshot = () => battery();      // shared, async (batterystate.mjs, #133)

async function nightInfo() {
  try { const n = await nightlight.handle("/api/nightlight", "GET", {}); return n && n.ok ? { installed: !!n.installed, on: !!n.on, schedule: !!n.schedule } : null; }
  catch { return null; }
}

// The system half of the snapshot (nmcli twice, bluetoothctl twice, wpctl, playerctl and two module reads), shared:
// the control center polls every 4 s, and home and the lock screen ask too. Callers at the same moment share one
// read, and a result is kept for 1.5 s. Any change through the server (every non-GET request, automations) clears
// it (invalidate), and a read that began before a change is not kept (gen).
const KEEP_MS = 1500;
let slow = null, slowAt = 0, slowGen = 0, inflight = null;
export function invalidate() { slowGen++; slow = null; for (const w of Object.values(pieces)) w.dirty = true; }

// #170: the pieces that cost a program (Wi-Fi, Bluetooth, volume, media, night light) are also kept between reads while
// a long-lived watcher for them runs: nmcli monitor, BlueZ and systemd PropertiesChanged (gdbus monitor), pactl
// subscribe, MPRIS signals (dbus-monitor). A watcher's line only marks its piece dirty (no work while nobody reads); the
// next read runs that piece's program again. A piece with no live watcher is read every time, as before (the 1.5 s keep
// above still applies). invalidate() marks every piece dirty, so a read right after a toggle is fresh. Started by
// watchState() (server.mjs at start); the tests run without it.
const NIGHT_UNIT = "/org/freedesktop/systemd1/unit/phone_2dnightlight_2eservice";
const MPRIS = "type='signal',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path='/org/mpris/MediaPlayer2'";
const MPRIS_NAMES = "type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0namespace='org.mpris.MediaPlayer2'";
const pieces = {
  wifi: { read: wifi, cmd: ["nmcli", ["monitor"]] },
  bluetooth: { read: bluetooth, cmd: ["gdbus", ["monitor", "--system", "--dest", "org.bluez"]] },
  volume: { read: volume, cmd: ["pactl", ["subscribe"]], match: / on (sink|server|card) #/ },
  media: { read: mediaList, cmd: ["dbus-monitor", ["--session", MPRIS, MPRIS_NAMES]] },
  night: { read: nightInfo, cmd: ["gdbus", ["monitor", "--session", "--dest", "org.freedesktop.systemd1", "--object-path", NIGHT_UNIT]] },
};
for (const w of Object.values(pieces)) Object.assign(w, { val: undefined, dirty: true, child: null, live: false, wait: 2000, timer: null });
async function piece(name) {
  const w = pieces[name];
  if (w.live && !w.dirty && w.val !== undefined) return w.val;
  w.dirty = false;                 // a line that arrives while this read is out marks it again
  const v = await w.read();
  w.val = v;
  return v;
}
let watching = false;
function startWatcher(name) {
  const w = pieces[name], [cmd, args] = w.cmd;
  if (!watching || w.child || !which(cmd)) return;
  let child;
  try { child = spawn(cmd, args, { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  w.child = child;
  const t0 = Date.now();
  child.on("spawn", () => {
    // its subscription is in place a moment after the start: anything before that is read afresh
    setTimeout(() => { if (w.child === child) { w.live = true; w.dirty = true; } }, 300);
  });
  child.stdout.on("data", (d) => { if (!w.match || w.match.test(String(d))) w.dirty = true; });
  const gone = () => {
    if (w.child !== child) return;
    w.child = null; w.live = false; w.dirty = true;
    if (!watching) return;
    w.wait = Date.now() - t0 > 60e3 ? 2000 : Math.min(w.wait * 2, 120e3);    // a crash loop backs off to 2 min
    console.log(`controls: ${cmd} watcher ended, again in ${Math.round(w.wait / 1000)} s`);
    w.timer = setTimeout(() => startWatcher(name), w.wait);
    w.timer.unref?.();
  };
  child.on("error", gone);
  child.on("exit", gone);
}
export function watchState(on = true) {
  watching = !!on;
  for (const [name, w] of Object.entries(pieces)) {
    if (on) startWatcher(name);
    else { clearTimeout(w.timer); const c = w.child; w.child = null; w.live = false; w.dirty = true; if (c) c.kill("SIGTERM"); }
  }
}
export const watchers = () => Object.fromEntries(Object.entries(pieces).map(([n, w]) => [n, { live: w.live, dirty: w.dirty }]));

function systemState() {
  if (slow && Date.now() - slowAt < KEEP_MS) return Promise.resolve(slow);
  if (inflight && inflight.gen === slowGen) return inflight.p;
  const gen = slowGen;
  const p = Promise.all([piece("wifi"), piece("bluetooth"), brightness(), piece("volume"), piece("media"), appearanceInfo(), piece("night")]).then((r) => {
    if (gen === slowGen) { slow = r; slowAt = Date.now(); }
    return r;
  }).finally(() => { if (inflight && inflight.p === p) inflight = null; });
  inflight = { gen, p };
  return p;
}

export async function controls() {
  const [[w, bt, br, vol, med, ap, night], bat] = await Promise.all([systemState(), snapshot()]);
  return {
    wifi: w, bluetooth: bt,
    cellular: { ...cellular.summary(), on: modemRunning(), busy: modemBusy },
    airplane: !!(settings.airplane && settings.airplane.on),
    focus: (() => { const f = focusState(); const m = f.active && f.modes.find((x) => x.id === f.active); return m ? { active: m.id, name: m.name } : null; })(),   // board #76
    dnd: notifState().dnd,
    autoRotate: settings.autoRotate !== false,
    sound: ringMode(),   // #183: ring, vibrate or silent, for the control center's Sound tile
    autoBrightness: settings.autoBrightness === true,
    brightness: br,
    volume: vol,
    flashlight: flashlight(),
    media: (med && med[0]) || null, players: med || [],   // the first card, and every card (board #50)
    battery: bat,
    appearance: ap,
    notifications: { count: notifState().count, unread: notifState().unread },
    recording: screenrec(),
    saver: settings.batterySaver === true,
    nightlight: night,
    location: { enabled: locationOn() },
  };
}

// ---- routes ------------------------------------------------------------------

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v))));

export async function handle(p, method, b) {
  const post = method === "POST";
  if (post) invalidate();
  switch (p) {
    case "/api/controls": return controls();
    case "/api/controls/volume": {
      if (!post) return undefined;
      const v = clamp(b.value, 0, 100);       // the speaker amps have no protection: never above 100%
      if (!Number.isFinite(v)) return { ok: false, error: "bad value" };
      const r = await run("wpctl", ["set-volume", "-l", "1", "@DEFAULT_AUDIO_SINK@", `${v}%`]);
      if (v > 0) await run("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "0"]);   // moving the slider ends a mute
      return { ok: r.ok, value: v };
    }
    case "/api/controls/mute": {
      if (!post) return undefined;
      return { ok: (await run("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", b.on ? "1" : "0"])).ok };
    }
    case "/api/controls/layout": {
      // The control center's tiles: {tiles:[[id,"s"|"l"],...], hidden:[id,...]} (the overlay page's localStorage cache follows it).
      // GET -> {ok, layout} (null = the defaults); POST {tiles, hidden} sets it, POST {reset:true} clears it (issue #238).
      if (!post) return { ok: true, layout: settings.ccLayout || null };
      if (b.reset === true) { delete settings.ccLayout; saveSettings(); broadcast({ type: "cc-layout", layout: null }); return { ok: true, layout: null }; }
      const id = (x) => typeof x === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(x);
      if (!Array.isArray(b.tiles) || b.tiles.length > 80 || !b.tiles.every((t) => Array.isArray(t) && id(t[0]) && (t[1] === "s" || t[1] === "l")))
        return { ok: false, error: "tiles must be [[id, \"s\"|\"l\"], ...]" };
      const hidden = Array.isArray(b.hidden) ? b.hidden : [];
      if (hidden.length > 80 || !hidden.every(id)) return { ok: false, error: "hidden must be an array of tile ids" };
      settings.ccLayout = { tiles: b.tiles.map((t) => [t[0], t[1]]), hidden: [...new Set(hidden)] };
      saveSettings();
      broadcast({ type: "cc-layout", layout: settings.ccLayout });
      return { ok: true, layout: settings.ccLayout };
    }
    case "/api/controls/flashlight": return post ? setFlashlight(!!b.on) : undefined;
    case "/api/controls/cellular": return post ? setCellular(!!b.on) : undefined;
    case "/api/controls/airplane": return post ? setAirplane(!!b.on) : { ok: true, on: !!(settings.airplane && settings.airplane.on) };
    case "/api/controls/media-watch": {
      if (!post) return undefined;
      mediaWatch(b.on === true, WATCHERS.has(b.who) ? b.who : "tray");
      return { ok: true, watching: !!follower };
    }
    // #191: GET lists the audio outputs, POST {id} switches to one (and moves what is playing).
    case "/api/controls/output": {
      if (!post) { const o = await outputs(); return o ? { ok: true, outputs: o } : { ok: false, error: "could not read the outputs" }; }
      if (typeof b.id !== "string" || !b.id) return { ok: false, error: "id required" };
      return setOutput(b.id);
    }
    case "/api/controls/media": {
      if (!post) { const l = await mediaList(); return { ok: true, media: l[0] || null, players: l }; }   // GET: every card (board #50)
      return mediaAction(b);
    }
    // Volume or brightness HUD on the overlay. {kind: volume|brightness, value?: 0-100, muted?: bool}.
    // value (and muted) are read from the system when left out. Does not change the level.
    case "/api/hud": {
      if (!post) return undefined;
      if (b.kind !== "volume" && b.kind !== "brightness") return { ok: false, error: "kind must be volume or brightness" };
      let value = b.value == null ? NaN : Number(b.value);
      let muted = b.muted === true;
      if (!Number.isFinite(value)) {
        if (b.kind === "volume") { const v = await volume(); value = v ? v.value : NaN; muted = v ? v.muted : false; }
        else value = (await brightness()) ?? NaN;
      }
      if (!Number.isFinite(value)) return { ok: false, error: "could not read the level" };
      value = clamp(value, 0, 100);
      broadcast({ type: "hud", kind: b.kind, value, muted: b.kind === "volume" && muted });
      return { ok: true, kind: b.kind, value, muted };
    }
    // Open or close a tray on the overlay. which: notifications | controls | close
    case "/api/tray": {
      if (!post) return undefined;
      if (!["notifications", "controls", "close"].includes(b.which)) return { ok: false, error: "which must be notifications, controls or close" };
      broadcast({ type: "tray", which: b.which });
      return { ok: true };
    }
  }
  return undefined;
}
