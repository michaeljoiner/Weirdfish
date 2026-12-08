// Alarms and timers: the data side. phone-alarmd (shell/alarmd.py, a system unit with
// CAP_WAKE_ALARM) does the ringing and the wake from suspend; this module keeps
// ~/.local/share/phone/alarms.json, tells alarmd to re-read it, and forwards Stop and Snooze.
// alarmd posts its state to /api/alarms/event, which becomes an "alarm" event on /api/events.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";
import { notify, onAction, rpc } from "./notifications.mjs";
import * as wakeups from "./wakeups.mjs";
import * as focus from "./focus.mjs";
import { time as fmtTime } from "./timefmt.mjs";   // 12 or 24-hour (#150)

const FILE = path.join(STATE_DIR, "alarms.json");
const SOCK = "/run/phone-alarmd/sock";
const SOUNDS = "/usr/share/sounds/gnome/default/alarms";
const DEFAULTS = { snooze: 9, volume: 60, sound: "alarm-clock-elapsed.oga", vibrate: true, ring: 10 };
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

let last = { ringing: null, next: null, wakes: null };   // alarmd's latest state

function load() {
  const d = readJSON(FILE, {});
  return {
    alarms: Array.isArray(d.alarms) ? d.alarms : [],
    timers: Array.isArray(d.timers) ? d.timers : [],
    settings: { ...DEFAULTS, ...(d.settings || {}) },
    world: Array.isArray(d.world) ? d.world.filter(validZone).slice(0, 24) : [],
    ...(d.bedtime && typeof d.bedtime === "object" ? { bedtime: d.bedtime } : {}),       // board #78 (bedtime() checks it)
  };
}

function validZone(z) {
  if (typeof z !== "string" || z.length > 64 || !/^[A-Za-z0-9_+\-\/]+$/.test(z)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: z }); return true; } catch { return false; }
}

// Next time (ms) a repeating alarm rings after `after` (local time, days 0 = Sunday), same rule as alarmd.
function nextRepeat(a, after) {
  const [h, m] = a.time.split(":").map(Number);
  for (let i = 0; i < 8; i++) {
    const t = new Date(after); t.setDate(t.getDate() + i); t.setHours(h, m, 0, 0);
    if ((a.days || []).includes(t.getDay()) && t.getTime() > after) return t.getTime();
  }
  return null;
}

function save(d) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 1));
  fs.renameSync(tmp, FILE);
}

// One command to alarmd, one JSON line back. Resolves null when it is not running.
function daemon(cmd, timeout = 2000) {
  return new Promise((resolve) => {
    const s = net.createConnection(SOCK);
    let buf = "";
    const done = (v) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(null), timeout);
    s.setEncoding("utf8");
    s.on("connect", () => s.write(cmd + "\n"));
    s.on("data", (c) => {
      buf += c;
      const i = buf.indexOf("\n");
      if (i >= 0) { try { done(JSON.parse(buf.slice(0, i))); } catch { done(null); } }
    });
    s.on("error", () => done(null));
  });
}

// Next local time HH:MM after now (for an alarm that rings once).
function nextOnce(time) {
  const [h, m] = time.split(":").map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// What the UI sees: once-alarms that already rang show as off, finished timers are dropped.
function view(d) {
  const now = Date.now();
  const alarms = d.alarms.map((a) => ({ ...a, skipping: !!a.on && (a.skipUntil || 0) > now, on: !!a.on && (a.days?.length > 0 || (a.at || 0) > now - 60000 || isSnoozed(a.id)) }))
    .sort((a, b) => a.time.localeCompare(b.time));
  const timers = d.timers.filter((t) => !t.end || t.end > now || isRinging("timer", t.id));
  return { ok: true, alarms: alarms.filter((a) => a.id !== "bedtime"), bedtime: { ...bedtime(d), alarm: alarms.find((a) => a.id === "bedtime") || null },
    timers, settings: { presets: [60, 180, 300, 600, 900, 1800, 3600], ...d.settings }, world: d.world, ringing: last.ringing, next: last.next,
    daemon: last.wakes !== null, wakes: !!last.wakes, now };
}
const isSnoozed = (id) => !!(last.snoozes && last.snoozes[id]);
const isRinging = (kind, id) => !!last.ringing?.items?.some((i) => i.kind === kind && i.id === id);

async function commit(d) {
  save(d);
  const st = await daemon("reload");
  if (st) last = st;
  armUpcoming();
  return view(d);
}

// ---- Bedtime (ui lane, board #78, issue #772; docs/APPS.md "Clock app") ----
// d.bedtime {on, sleep, wake, days, remind}: the wake time is an alarm of its own (id "bedtime", kept out of the list,
// rung by alarmd as any alarm, with the owner's alarm sound); `remind` minutes before the sleep time a notification says
// it is nearly time (a wake-up through wakeups.mjs, so it comes with the screen off too); the Sleep Focus takes the same
// window (focus.mjs), so notifications quiet down from the sleep time to the wake time. days: the nights it is for
// (the day the sleep time falls on, 0 = Sunday).
const REMINDS = [0, 15, 30, 45, 60];
function bedtime(d) {
  const b = d.bedtime && typeof d.bedtime === "object" ? d.bedtime : {};
  const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort() : [0, 1, 2, 3, 4, 5, 6];
  return { on: b.on === true, sleep: TIME_RE.test(b.sleep || "") ? b.sleep : "23:00", wake: TIME_RE.test(b.wake || "") ? b.wake : "07:00",
    days: days.length ? days : [0, 1, 2, 3, 4, 5, 6], remind: REMINDS.includes(b.remind) ? b.remind : 30 };
}
// The wake alarm rings the morning after each chosen night (or the same day when the sleep time is after midnight).
function wakeDays(b) {
  const after = b.wake <= b.sleep;              // sleep 23:00, wake 07:00: the next day
  return [...new Set(b.days.map((x) => (after ? (x + 1) % 7 : x)))].sort();
}
function applyBedtime(d) {
  const b = bedtime(d);
  let a = d.alarms.find((x) => x.id === "bedtime");
  if (!a) { a = { id: "bedtime" }; d.alarms.push(a); }
  Object.assign(a, { time: b.wake, days: wakeDays(b), label: "Wake up", on: b.on, bedtime: true, at: null });
  focus.setSchedule("sleep", { on: b.on, start: b.sleep, end: b.wake, days: b.days }).catch?.(() => {});
}
const minus = (hm, mins) => { const [h, m] = hm.split(":").map(Number); const t = (h * 60 + m - mins + 1440) % 1440; return pad(Math.floor(t / 60)) + ":" + pad(t % 60); };
const pad = (n) => String(n).padStart(2, "0");
function scheduleBedtime() {
  const b = bedtime(load());
  if (!b.on || !b.remind) { wakeups.set("bedtime", []); return; }
  const now = Date.now(), sleepAt = nextRepeat({ time: b.sleep, days: b.days }, now + b.remind * 60000);
  if (!sleepAt) { wakeups.set("bedtime", []); return; }
  const at = sleepAt - b.remind * 60000;
  wakeups.set("bedtime", [{ id: String(sleepAt), at, label: "Bedtime" }]);
}
wakeups.onDue("bedtime", async (ids) => {
  const b = bedtime(load());
  for (const id of ids) {
    const sleepAt = Number(id);
    if (!b.on || !(sleepAt > Date.now() - 60000)) continue;
    const t = fmtTime(new Date(sleepAt));
    await notify({ app: "Clock", desktopEntry: "phone-clock", icon: "/theme/icons/clock.png", title: "Bedtime at " + t,
      body: "Sleep Focus comes on then. Wake up " + fmtTime(nextRepeat({ time: b.wake, days: wakeDays(b) }, sleepAt) || sleepAt),
      tag: "bedtime", navigate: { view: "app", app: "clock" } }).catch(() => {});
  }
  scheduleBedtime();
});

// ---- the upcoming alarm (board #78) ----
// 30 minutes before the next alarm a quiet notification says when it rings, with Skip (Android's "Upcoming alarm").
// A plain timer: no wake-up just for this (a phone asleep then shows it when it wakes, if the alarm is still to come).
const UPCOMING_MS = 30 * 60000;
let upT = 0, upFor = null;          // upFor: {key, nid} of the notification shown
function nextRing(d, now) {
  let best = null;
  for (const a of d.alarms) {
    if (!a.on) continue;
    let at = null;
    if (a.days && a.days.length) {
      at = nextRepeat(a, now - 1000);
      if (at && (a.skipUntil || 0) >= at) at = nextRepeat(a, at + 1000);
    } else if ((a.at || 0) > now) at = a.at;
    if (at && (!best || at < best.at)) best = { a, at };
  }
  return best;
}
function armUpcoming() {
  clearTimeout(upT); upT = 0;
  const d = load(), now = Date.now(), n = nextRing(d, now), key = n ? n.a.id + "|" + n.at : null;
  if (upFor && upFor.key !== key) { rpc("close", { id: upFor.nid }).catch?.(() => {}); upFor = null; }     // that ring is gone or changed
  if (!n || (upFor && upFor.key === key)) return;
  const wait = n.at - UPCOMING_MS - now;
  upT = setTimeout(() => showUpcoming(key), Math.max(0, Math.min(wait, 0x7fffffff)));
  upT.unref?.();
}
async function showUpcoming(key) {
  const d = load(), n = nextRing(d, Date.now());
  if (!n || n.a.id + "|" + n.at !== key || n.at - Date.now() > UPCOMING_MS + 5000) { armUpcoming(); return; }
  const t = fmtTime(new Date(n.at));
  const r = await notify({ app: "Clock", desktopEntry: "phone-clock", icon: "/theme/icons/clock.png", title: "Upcoming alarm",
    body: t + (n.a.label ? " · " + n.a.label : ""), urgency: "low", resident: true, tag: "alarm-upcoming",
    actions: [{ key: "skip", label: "Skip" }], navigate: { view: "app", app: "clock" } }).catch(() => null);
  if (!r || !r.id) return;
  upFor = { key, nid: r.id };
  onAction(r.id, (k) => { if (k === "skip") skipRing(n.a.id, n.at).catch(() => {}); });
}
async function skipRing(alarmId, at) {
  const d = load(), a = d.alarms.find((x) => x.id === alarmId);
  if (!a) return;
  if (a.days && a.days.length) a.skipUntil = at; else a.on = false;
  console.log("alarms: the " + new Date(at).toLocaleTimeString() + " ring of " + alarmId + " skipped from its notification");
  await commit(d);
  broadcast({ type: "alarm", ringing: last.ringing, next: last.next, changed: true });
}
setTimeout(() => { armUpcoming(); scheduleBedtime(); }, 5000).unref?.();

// Sounds: the GNOME alarm sounds when installed, else the freedesktop theme's alarm-like ones (alarmd looks in both).
const SOUND_DIRS = [SOUNDS, "/usr/share/sounds/freedesktop/stereo"];
const FD_ALARMS = ["alarm-clock-elapsed", "bell", "complete", "message", "message-new-instant", "phone-incoming-call", "window-attention", "suspend-error"];
function sounds() {
  const out = [];
  const nice = (f) => f.replace(/\.\w+$/, "").replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
  try { for (const f of fs.readdirSync(SOUNDS).filter((x) => /\.(oga|ogg|wav)$/.test(x)).sort()) out.push({ file: f, name: nice(f) }); } catch {}
  for (const n of FD_ALARMS) {
    const f = n + ".oga";
    if (fs.existsSync(path.join(SOUND_DIRS[1], f))) out.push({ file: f, name: n === "alarm-clock-elapsed" ? "Alarm clock" : nice(f) });
  }
  return out;
}
const soundPath = (f) => SOUND_DIRS.map((d) => path.join(d, f)).find((p) => fs.existsSync(p));

let preview = null;
function stopPreview() { if (preview) { try { preview.kill(); } catch {} preview = null; } }

const id = () => crypto.randomBytes(5).toString("hex");
const cleanLabel = (s) => String(s || "").replace(/[\x00-\x1f]/g, "").slice(0, 60);

export async function handle(p, method, b) {
  if (!p.startsWith("/api/alarms")) return undefined;
  const post = method === "POST";
  if (p === "/api/alarms" && !post) {
    const st = await daemon("status", 800);
    if (st) last = st; else last = { ...last, wakes: null };
    return view(load());
  }
  if (p === "/api/alarms/sounds") return { sounds: sounds() };
  if (!post) return undefined;
  const d = load();
  switch (p) {
    case "/api/alarms": {          // add or update one alarm
      const a = b.alarm || b;
      const time = String(a.time || "");
      if (!TIME_RE.test(time)) return { ok: false, error: "time must be HH:MM (24 h)" };
      const days = [...new Set((Array.isArray(a.days) ? a.days : []).map(Number).filter((x) => x >= 0 && x <= 6))].sort();
      let cur = d.alarms.find((x) => x.id === a.id);
      if (!cur) { cur = { id: id() }; d.alarms.push(cur); }
      Object.assign(cur, { time, days, label: cleanLabel(a.label), on: a.on !== false });
      if (typeof a.sound === "string") { if (a.sound && sounds().some((x) => x.file === a.sound)) cur.sound = a.sound; else delete cur.sound; }
      delete cur.skipUntil;
      cur.at = cur.on && !days.length ? nextOnce(time) : null;
      return commit(d);
    }
    case "/api/alarms/toggle": {
      const cur = d.alarms.find((x) => x.id === b.id);
      if (!cur) return { ok: false, error: "no such alarm" };
      cur.on = !!b.on;
      cur.at = cur.on && !cur.days?.length ? nextOnce(cur.time) : null;
      return commit(d);
    }
    case "/api/alarms/skip": {     // skip (or un-skip) the next ring of a repeating alarm
      const cur = d.alarms.find((x) => x.id === b.id);
      if (!cur || !cur.days?.length) return { ok: false, error: "no such repeating alarm" };
      if (b.skip === false) delete cur.skipUntil;
      else cur.skipUntil = nextRepeat(cur, Date.now() - 1000) || 0;
      return commit(d);
    }
    case "/api/alarms/world": {    // world clock zones, in order
      d.world = (Array.isArray(b.zones) ? b.zones : []).filter((z, i, all) => validZone(z) && all.indexOf(z) === i).slice(0, 24);
      save(d);
      return view(d);
    }
    case "/api/alarms/preview": {  // play a sound for a few seconds (stop: true ends it)
      stopPreview();
      // A name that is not installed (a sound set on another build, such as glass-bell.oga) plays what alarmd rings
      // instead: glass-bell, else the freedesktop alarm clock (shell/alarmd.py sound_file; #199 found the preview silent).
      const f = b.stop || typeof b.sound !== "string" ? null : sounds().find((x) => x.file === b.sound)
        || [path.basename(b.sound), "glass-bell.oga", "alarm-clock-elapsed.oga"].map((x) => /\.(oga|ogg|wav)$/.test(x) && soundPath(x) && { file: x }).find(Boolean);
      if (f) {
        preview = spawn("pw-play", ["--media-role=Alarm", `--volume=${Math.min(80, Math.max(10, d.settings.volume)) / 100}`, soundPath(f.file)], { stdio: "ignore" });
        preview.on("error", () => { preview = null; });
        const me = preview;
        setTimeout(() => { if (preview === me) stopPreview(); }, 5000);
      }
      return { ok: true };
    }
    case "/api/alarms/delete":
      if (b.id === "bedtime") return { ok: false, error: "turn Bedtime off instead" };
      d.alarms = d.alarms.filter((x) => x.id !== b.id);
      return commit(d);
    case "/api/alarms/bedtime": {  // {on?, sleep?, wake?, days?, remind?} (board #78)
      const cur = bedtime(d);
      if (b.sleep !== undefined && !TIME_RE.test(String(b.sleep))) return { ok: false, error: "sleep must be HH:MM" };
      if (b.wake !== undefined && !TIME_RE.test(String(b.wake))) return { ok: false, error: "wake must be HH:MM" };
      if (b.remind !== undefined && !REMINDS.includes(Number(b.remind))) return { ok: false, error: "remind is one of " + REMINDS.join(", ") };
      if (b.days !== undefined && (!Array.isArray(b.days) || !b.days.length)) return { ok: false, error: "days: at least one" };
      d.bedtime = { ...cur, ...(typeof b.on === "boolean" ? { on: b.on } : {}), ...(b.sleep !== undefined ? { sleep: b.sleep } : {}),
        ...(b.wake !== undefined ? { wake: b.wake } : {}), ...(b.days !== undefined ? { days: b.days } : {}), ...(b.remind !== undefined ? { remind: Number(b.remind) } : {}) };
      d.bedtime = bedtime(d);
      applyBedtime(d);
      const r = await commit(d);
      scheduleBedtime();
      return r;
    }
    case "/api/alarms/settings": {
      const s = d.settings;
      if (Number.isFinite(Number(b.snooze))) s.snooze = Math.min(30, Math.max(1, Math.round(Number(b.snooze))));
      if (Number.isFinite(Number(b.volume))) s.volume = Math.min(80, Math.max(10, Math.round(Number(b.volume))));
      if (typeof b.vibrate === "boolean") s.vibrate = b.vibrate;
      if (Number.isFinite(Number(b.ring))) s.ring = Math.min(30, Math.max(1, Math.round(Number(b.ring))));
      if (typeof b.sound === "string" && sounds().some((x) => x.file === b.sound)) s.sound = b.sound;
      // Timer presets (board #78): seconds, 1 s to 24 h, 8 at most, in the order given
      if (Array.isArray(b.presets)) s.presets = [...new Set(b.presets.map((x) => Math.round(Number(x))).filter((x) => x >= 1 && x <= 86400))].slice(0, 8);
      return commit(d);
    }
    case "/api/alarms/timer": {    // start a countdown
      const secs = Math.round(Number(b.seconds));
      if (!(secs >= 1 && secs <= 86400)) return { ok: false, error: "seconds must be 1 to 86400" };
      d.timers = d.timers.filter((t) => !t.end || t.end > Date.now());
      d.timers.push({ id: id(), label: cleanLabel(b.label), duration: secs * 1000, end: Date.now() + secs * 1000, remaining: null });
      return commit(d);
    }
    case "/api/alarms/timer/pause":
    case "/api/alarms/timer/resume":
    case "/api/alarms/timer/cancel": {
      const t = d.timers.find((x) => x.id === b.id);
      if (!t) return { ok: false, error: "no such timer" };
      if (p.endsWith("cancel")) d.timers = d.timers.filter((x) => x !== t);
      else if (p.endsWith("pause") && t.end) { t.remaining = Math.max(0, t.end - Date.now()); t.end = null; }
      else if (p.endsWith("resume") && !t.end) { t.end = Date.now() + (t.remaining || 0); t.remaining = null; }
      return commit(d);
    }
    case "/api/alarms/stop":
    case "/api/alarms/snooze": {
      const st = await daemon(p.endsWith("stop") ? "stop" : "snooze");
      if (!st) return { ok: false, error: "phone-alarmd is not running" };
      last = st;
      // a timer that rang is done: forget it
      const before = d.timers.length;
      d.timers = d.timers.filter((t) => !t.end || t.end > Date.now() || isRinging("timer", t.id));
      if (d.timers.length !== before) save(d);
      return view(d);
    }
    case "/api/alarms/event":      // from alarmd
      last = { ringing: b.ringing || null, next: b.next || null, snoozes: b.snoozes || {}, wakes: !!b.wakes };
      broadcast({ type: "alarm", ringing: last.ringing, next: last.next });
      armUpcoming();                 // a ring went by, or a snooze or skip moved the next one
      return { ok: true };
  }
  return undefined;
}
export const _test = { nextRing, wakeDays, bedtime, minus };
