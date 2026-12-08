// Automations (passcode lane, board #63, issue #988, 2026-11-06): "when this happens, if that holds, do these",
// as iOS Shortcuts automations and Android Routines do, kept as plain files the owner can read and must approve.
// Threat model and decisions: docs/SECURITY.md "Automations". The wiring into server.mjs is in
// port/tmp/passcode/automations/WIRING.md (server.mjs is pinned by the fingerprint lane's staged set).
//
// A file per automation in ~/phone/automations/<id>.json (git, so every change is in history and undoable):
//   {"name": "Bedtime", "when": {"time": "22:30", "days": ["sun","mon","tue","wed","thu"]},
//    "if": {"charging": true}, "do": [{"dnd": true}, {"brightness": 20}], "until": {"time": "07:00"}}
// An agent may write one; it does nothing until the owner approves it (Settings > Automations, "Confirm it's you").
// The approval is the sha256 of the file's meaning (canonical JSON), so any change to an approved file turns it off
// again until approved again. Turning one off never needs a confirm.
// What it can do is a fixed list of settings and a notification (ACTIONS below): no commands, no agent turns, no
// network, nothing the lock screen forbids (open waits for an unlocked phone). Every run records the values it
// changed, so "Undo" (or "until") puts them back.
//
//   GET  /api/automations                  -> {ok, items: [{id, name, description, status, errors?, lastRun?}], log}
//   POST /api/automations/check {spec}     -> {ok, description, errors}    (agents preview a file before writing it)
//   POST /api/automations/approve {id}     -> {ok} after "Confirm it's you" (the shell page only)
//   POST /api/automations/off {id}         -> {ok}                          (anyone: off is always safe)
//   POST /api/automations/run {id}         -> {ok, results}                 (approved ones only)
//   POST /api/automations/undo {id}        -> {ok, restored}                (puts back what its last run changed)
//   POST /api/automations/save {spec, id?} -> {ok, id, status}  the Settings builder: writes the file, commits it, then the
//                                             same confirm as approve (cancelled: saved but off). The shell page only.
//   POST /api/automations/delete {id}      -> {ok}                          the shell page only; the file goes, and so does its approval

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const HOME = process.env.HOME || os.homedir();
export const LIMITS = { maxActions: 10, runsPerHour: 6, quietAfterRunMs: 3000, lateMinutes: 10, waitMax: 300, logKeep: 200 };
export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const RESERVED = new Set(["constructor", "prototype", "toString", "valueof", "hasownproperty", "isprototypeof", "propertyisenumerable", "tolocalestring"]);
const idOk = (id) => ID_RE.test(id) && !RESERVED.has(id);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- the vocabulary ----------
// Actions: value check, words for the description, whether a run can put the old value back.
const pct = (v) => Number.isInteger(v) && v >= 0 && v <= 100;
const bool = (v) => typeof v === "boolean";
const onOff = (what) => (v) => "turn " + (v ? "on " : "off ") + what;
export const ACTIONS = {
  dnd: { ok: bool, say: onOff("Do Not Disturb"), restore: true },
  wifi: { ok: bool, say: onOff("Wi-Fi"), restore: true },
  bluetooth: { ok: bool, say: onOff("Bluetooth"), restore: true },
  brightness: { ok: (v) => pct(v) && v >= 1, say: (v) => "set the brightness to " + v + "%", restore: true },
  volume: { ok: pct, say: (v) => "set the volume to " + v + "%", restore: true },
  mute: { ok: bool, say: (v) => (v ? "mute" : "unmute") + " the sound", restore: true },
  flashlight: { ok: bool, say: onOff("the flashlight"), restore: true },
  nightlight: { ok: bool, say: onOff("Night Light"), restore: true },
  saver: { ok: bool, say: onOff("Battery Saver"), restore: true },
  dark: { ok: bool, say: (v) => "switch to " + (v ? "dark" : "light") + " mode", restore: true },
  autoRotate: { ok: bool, say: onOff("auto-rotate"), restore: true },
  notify: { ok: (v) => v && typeof v === "object" && typeof v.title === "string" && v.title.length > 0 && v.title.length <= 80 && (v.body === undefined || (typeof v.body === "string" && v.body.length <= 240)),
    say: (v) => "show the notification \"" + v.title + "\"" + (v.body ? " saying \"" + v.body + "\"" : ""), restore: false },
  open: { ok: (v) => typeof v === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v), say: (v) => "open " + v + " (once the phone is unlocked)", restore: false },
  media: { ok: (v) => ["play", "pause", "play-pause", "next", "previous"].includes(v), say: (v) => ({ "play-pause": "play or pause", previous: "skip back" }[v] || v) + " the music", restore: false },
  wait: { ok: (v) => Number.isInteger(v) && v >= 1 && v <= LIMITS.waitMax, say: (v) => "wait " + v + " s", restore: false },
};
// Triggers (the "when"): exactly one kind each.
export const TRIGGERS = {
  time: (w) => HHMM.test(w.time) && daysOk(w.days),
  charger: (w) => ["plugged", "unplugged"].includes(w.charger),
  wifi: (w) => ["connected", "disconnected"].includes(w.state || "connected") && (typeof w.wifi === "string" && w.wifi.length > 0 && w.wifi.length <= 32),
  bluetooth: (w) => ["connected", "disconnected"].includes(w.state || "connected") && typeof w.bluetooth === "string" && w.bluetooth.length > 0 && w.bluetooth.length <= 64,
  battery: (w) => Number.isInteger(w.battery) && w.battery >= 1 && w.battery <= 99,
  unlock: (w) => w.unlock === true,
  lock: (w) => w.lock === true,
  alarm: (w) => w.alarm === "stopped",
};
const TRIGGER_KEYS = { time: ["time", "days"], charger: ["charger"], wifi: ["wifi", "state"], bluetooth: ["bluetooth", "state"], battery: ["battery"], unlock: ["unlock"], lock: ["lock"], alarm: ["alarm"] };
function daysOk(d) { return d === undefined || (Array.isArray(d) && d.length > 0 && d.length <= 7 && d.every((x) => DAYS.includes(x)) && new Set(d).size === d.length); }
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const triggerKind = (w) => (w && typeof w === "object" ? Object.keys(TRIGGER_KEYS).find((k) => own(w, k)) : null);
// Conditions (the "if"): all must hold.
export const CONDITIONS = {
  between: (v) => Array.isArray(v) && v.length === 2 && v.every((x) => HHMM.test(x)),
  days: daysOk,
  charging: bool,
  wifi: (v) => v === null || (typeof v === "string" && v.length > 0 && v.length <= 32),
  batteryBelow: (v) => Number.isInteger(v) && v >= 1 && v <= 100,
  batteryAbove: (v) => Number.isInteger(v) && v >= 0 && v <= 99,
  locked: bool,
};

// ---------- reading a file ----------
export function validate(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return { ok: false, errors: ["not an object"] };
  for (const k of Object.keys(spec)) if (!["name", "when", "if", "do", "until", "notes"].includes(k)) errors.push("unknown key " + k);
  if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.length > 60) errors.push("name: 1 to 60 characters");
  if (spec.notes !== undefined && (typeof spec.notes !== "string" || spec.notes.length > 500)) errors.push("notes: up to 500 characters");
  const checkTrigger = (w, label) => {
    const k = triggerKind(w);
    if (!k) { errors.push(label + ": one of " + Object.keys(TRIGGERS).join(", ")); return; }
    for (const key of Object.keys(w)) if (!TRIGGER_KEYS[k].includes(key)) errors.push(label + ": " + key + " does not go with " + k);
    if (!TRIGGERS[k](w)) errors.push(label + ": bad " + k + " (" + JSON.stringify(w).slice(0, 80) + ")");
  };
  checkTrigger(spec.when, "when");
  if (spec.until !== undefined) checkTrigger(spec.until, "until");
  if (spec.if !== undefined) {
    if (!spec.if || typeof spec.if !== "object" || Array.isArray(spec.if)) errors.push("if: an object");
    else for (const [k, v] of Object.entries(spec.if)) { if (!own(CONDITIONS, k)) errors.push("if: unknown " + k); else if (!CONDITIONS[k](v)) errors.push("if: bad " + k); }
  }
  if (!Array.isArray(spec.do) || !spec.do.length || spec.do.length > LIMITS.maxActions) errors.push("do: 1 to " + LIMITS.maxActions + " actions");
  else spec.do.forEach((a, i) => {
    const keys = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a) : [];
    if (keys.length !== 1) { errors.push("do[" + i + "]: one action per step"); return; }
    const A = own(ACTIONS, keys[0]) ? ACTIONS[keys[0]] : null;
    if (!A) errors.push("do[" + i + "]: unknown action " + keys[0] + " (one of " + Object.keys(ACTIONS).join(", ") + ")");
    else if (!A.ok(a[keys[0]])) errors.push("do[" + i + "]: bad value for " + keys[0]);
  });
  if (spec.until !== undefined && Array.isArray(spec.do) && !spec.do.some((a) => a && typeof a === "object" && own(ACTIONS, Object.keys(a)[0]) && ACTIONS[Object.keys(a)[0]].restore))
    errors.push("until: nothing in do can be put back");
  return { ok: !errors.length, errors };
}
// The meaning, independent of key order and spacing: what the approval is bound to.
function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
export const specHash = (spec) => crypto.createHash("sha256").update(canon(spec)).digest("hex");

const DAY_WORDS = { sun: "Sunday", mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday" };
function daysWords(d) {
  if (!d) return "";
  const s = [...d].sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b)).join(",");
  if (s === "mon,tue,wed,thu,fri") return " on weekdays";
  if (s === "sun,sat") return " at weekends";
  return " on " + d.map((x) => DAY_WORDS[x]).join(", ");
}
function triggerWords(w) {
  switch (triggerKind(w)) {
    case "time": return "at " + w.time + daysWords(w.days);
    case "charger": return w.charger === "plugged" ? "when the phone starts charging" : "when the charger is removed";
    case "wifi": return (w.state === "disconnected" ? "when the phone leaves the Wi-Fi " : "when the phone joins the Wi-Fi ") + JSON.stringify(w.wifi);
    case "bluetooth": return (w.state === "disconnected" ? "when " : "when ") + JSON.stringify(w.bluetooth) + (w.state === "disconnected" ? " disconnects" : " connects");
    case "battery": return "when the battery drops below " + w.battery + "%";
    case "unlock": return "when the phone is unlocked";
    case "lock": return "when the phone is locked";
    case "alarm": return "when an alarm is stopped";
    default: return "?";
  }
}
function conditionWords(c) {
  const out = [];
  for (const [k, v] of Object.entries(c || {})) {
    if (k === "between") out.push("between " + v[0] + " and " + v[1]);
    else if (k === "days") out.push(daysWords(v).trim());
    else if (k === "charging") out.push(v ? "while charging" : "while not charging");
    else if (k === "wifi") out.push(v === null ? "when not on Wi-Fi" : "while on the Wi-Fi " + JSON.stringify(v));
    else if (k === "batteryBelow") out.push("if the battery is below " + v + "%");
    else if (k === "batteryAbove") out.push("if the battery is above " + v + "%");
    else if (k === "locked") out.push(v ? "while locked" : "while unlocked");
  }
  return out;
}
const join = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
// One plain sentence: what the owner reads before approving.
export function describe(spec) {
  const v = validate(spec);
  if (!v.ok) return "Not valid: " + v.errors.join("; ");
  const when = triggerWords(spec.when);
  const cond = conditionWords(spec.if);
  const acts = spec.do.map((a) => { const k = Object.keys(a)[0]; return ACTIONS[k].say(a[k]); });
  let s = when.charAt(0).toUpperCase() + when.slice(1) + (cond.length ? ", " + join(cond) : "") + ": " + join(acts) + ".";
  if (spec.until) s += " Put it back " + triggerWords(spec.until) + ".";
  return s;
}

// ---------- the engine ----------
// deps (server.mjs): read() -> Promise<state> ({dnd, wifi:{on,ssid}, bluetooth:{on,connected:[names]}, brightness,
// volume, mute, flashlight, nightlight, saver, dark, autoRotate, battery:{capacity, charging}, locked}); act(name, value)
// -> Promise<{ok, error?}> for each ACTIONS name (in process, the same rules as the routes, including the lock);
// auth (authconfirm.mjs); isLocked(); log(line); now(); dir; stateFile; sleep(ms) (tests); commit(file, message) -> Promise
// (git add and commit in ~/phone, so a file made or removed in Settings is in history like an agent's).
let deps = { read: async () => ({}), act: async () => ({ ok: false, error: "not wired" }), auth: null, isLocked: () => true, log: (l) => console.log(l),
  now: () => Date.now(), commit: async () => {}, dir: path.join(HOME, "phone/automations"), stateFile: path.join(HOME, ".local/share/phone/automations.json"), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const bag = (o) => Object.assign(Object.create(null), o || {});
let st = { approved: bag(), runs: bag(), log: [], times: bag() };      // approved: id -> {hash, at, method, off?}; runs: id -> last run {at, prev}; times: id -> [run ms] (the rate limit)
let specs = new Map();                             // id -> {spec, hash, errors, file}
let lastState = null, lastTick = 0, quietUntil = 0, timer = null, running = new Set();
const say = (l) => { try { deps.log("automations: " + l); } catch { /* none */ } };

export function init(d) { deps = { ...deps, ...d }; try { loadState(); reload(); } catch (e) { say("init: " + String(e.message || e).slice(0, 80)); } }
export function _reset() { st = { approved: bag(), runs: bag(), log: [], times: bag() }; specs = new Map(); lastState = null; lastTick = 0; quietUntil = 0; running = new Set(); if (timer) clearTimeout(timer); timer = null; }
function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(deps.stateFile, "utf8"));
    const runs = bag();
    for (const [k, v] of Object.entries(j.runs || {})) if (v && Array.isArray(v.prev)) runs[k] = { at: Number(v.at) || 0, prev: v.prev.filter((x) => x && own(ACTIONS, x.name) && ACTIONS[x.name].restore && ACTIONS[x.name].ok(x.value)) };
    const times = bag();
    for (const [k, v] of Object.entries(j.times || {})) if (Array.isArray(v)) times[k] = v.filter(Number.isFinite).slice(-50);
    st = { approved: bag(j.approved), runs, log: Array.isArray(j.log) ? j.log : [], times };
  } catch { /* first run */ }
}
function saveState() {
  fs.mkdirSync(path.dirname(deps.stateFile), { recursive: true });
  const tmp = deps.stateFile + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
  fs.renameSync(tmp, deps.stateFile);
}
export function reload() {
  const next = new Map();
  let names = [];
  try { names = fs.readdirSync(deps.dir).filter((f) => f.endsWith(".json")); } catch { /* no folder yet */ }
  for (const f of names) {
    const id = f.slice(0, -5);
    if (!idOk(id)) continue;
    let spec = null, errors = [];
    try { spec = JSON.parse(fs.readFileSync(path.join(deps.dir, f), "utf8")); } catch (e) { errors = ["not JSON: " + String(e.message).slice(0, 80)]; }
    if (spec) { try { errors = validate(spec).errors; } catch (e) { errors = ["unreadable: " + String(e.message || e).slice(0, 80)]; } }
    next.set(id, { spec, hash: spec && !errors.length ? specHash(spec) : null, errors, file: path.join(deps.dir, f) });
  }
  specs = next;
  return specs;
}
export function status(id) {
  const s = specs.get(id);
  if (!s) return "missing";
  if (s.errors.length) return "invalid";
  const a = st.approved[id];
  if (!a) return "needs approval";
  if (a.hash !== s.hash) return "changed";
  return a.off ? "off" : "on";
}
const active = (id) => status(id) === "on";

function hm(ms) { const d = new Date(ms); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); }
const dayOf = (ms) => DAYS[new Date(ms).getDay()];
function inWindow(between, ms) {
  const t = hm(ms), [a, b] = between;
  return a <= b ? t >= a && t < b : t >= a || t < b;                      // 22:00 to 07:00 runs over midnight
}
function conditionsHold(c, s, ms) {
  for (const [k, v] of Object.entries(c || {})) {
    if (k === "between" && !inWindow(v, ms)) return false;
    if (k === "days" && !v.includes(dayOf(ms))) return false;
    if (k === "charging" && !!(s.battery && s.battery.charging) !== v) return false;
    if (k === "wifi" && (v === null ? !!(s.wifi && s.wifi.ssid) : !(s.wifi && s.wifi.ssid === v))) return false;
    if (k === "batteryBelow" && !(s.battery && s.battery.capacity < v)) return false;
    if (k === "batteryAbove" && !(s.battery && s.battery.capacity > v)) return false;
    if (k === "locked" && !!s.locked !== v) return false;
  }
  return true;
}
// The value an action would change, from read(), for undo.
function current(name, s) {
  switch (name) {
    case "wifi": return s.wifi ? !!s.wifi.on : undefined;
    case "bluetooth": return s.bluetooth ? !!s.bluetooth.on : undefined;
    default: return s[name];
  }
}
function remember(entry) {
  st.log.unshift(entry);
  st.log.length = Math.min(st.log.length, LIMITS.logKeep);
}
async function run(id, why, { manual = false } = {}) {
  const s = specs.get(id);
  if (!s || !active(id)) return { ok: false, code: status(id) };
  if (running.has(id)) return { ok: false, code: "running" };
  const now = deps.now();
  const recent = (st.times[id] || []).filter((t) => now - t < 3600e3).length;
  if (!manual && recent >= LIMITS.runsPerHour) { say(id + " skipped: " + LIMITS.runsPerHour + " runs this hour"); return { ok: false, code: "rate" }; }
  running.add(id);
  try {
    let state = await deps.read();
    if (!manual && !conditionsHold(s.spec.if, state, now)) return { ok: false, code: "conditions" };
    const prev = [], results = [];
    for (const step of s.spec.do) {
      const name = Object.keys(step)[0], value = step[name];
      if (name === "wait") { await deps.sleep(value * 1000); results.push({ name, ok: true }); continue; }
      if (name === "open" && deps.isLocked()) { results.push({ name, ok: false, error: "locked" }); continue; }
      const before = ACTIONS[name].restore ? current(name, state) : undefined;
      let r;
      try { r = await deps.act(name, value); } catch (e) { r = { ok: false, error: String(e.message || e) }; }
      results.push({ name, ok: !!(r && r.ok), error: r && !r.ok ? String(r.error || "failed").slice(0, 80) : undefined });
      if (r && r.ok && ACTIONS[name].restore && before !== undefined && before !== value) prev.push({ name, value: before });
    }
    quietUntil = deps.now() + LIMITS.quietAfterRunMs;                       // what this run changed triggers nothing else
    if (prev.length || !st.runs[id] || !st.runs[id].prev.length) st.runs[id] = { at: now, prev };   // a run that changed nothing keeps the last undo
    st.times[id] = [...(st.times[id] || []).filter((t) => now - t < 3600e3), now];
    const failed = results.filter((r) => !r.ok).length;
    remember({ kind: "run", id, at: now, why, manual, ok: !failed, failed, steps: results.length });
    saveState();
    say(id + " ran (" + why + "): " + (results.length - failed) + " of " + results.length + " steps ok");
    return { ok: true, results };
  } finally { running.delete(id); }
}
export async function undo(id, why = "undo") {
  const r = st.runs[id];
  if (!r || !r.prev.length) return { ok: false, code: "nothing" };
  let restored = 0;
  for (const p of [...r.prev].reverse()) { try { const a = await deps.act(p.name, p.value); if (a && a.ok) restored++; } catch { /* next */ } }
  quietUntil = deps.now() + LIMITS.quietAfterRunMs;
  st.runs[id] = { at: r.at, prev: [] };
  remember({ kind: "undo", id, at: deps.now(), why, restored });
  saveState();
  say(id + " put back (" + why + "): " + restored + " settings");
  return { ok: true, restored };
}

// Which automations a trigger wakes: `match(when)` decides per file. `until` triggers put back instead.
async function trigger(match, why) {
  if (deps.now() < quietUntil && !why.startsWith("time")) return [];
  const fired = [];
  for (const [id, s] of specs) {
    if (!active(id)) continue;
    if (match(s.spec.when)) { fired.push(id); await run(id, why); }
    else if (s.spec.until && match(s.spec.until)) { fired.push(id + ":until"); await undo(id, "until " + why); }
  }
  return fired;
}
// Server events: charger, lock, unlock, alarm (ringing true then false), controls (a toggle changed: look again).
let alarmRinging = false;
export async function onEvent(ev) {
  if (!ev || !ev.type) return [];
  if (ev.type === "charger") return trigger((w) => w.charger === (ev.plugged ? "plugged" : "unplugged"), "charger");
  if (ev.type === "lock") return trigger((w) => w.lock === true, "lock");
  if (ev.type === "unlock") return trigger((w) => w.unlock === true, "unlock");
  if (ev.type === "alarm") { const was = alarmRinging; alarmRinging = !!ev.ringing; if (was && !alarmRinging) return trigger((w) => w.alarm === "stopped", "alarm"); return []; }
  if (ev.type === "controls" || ev.type === "notification-state") return poll();
  return [];
}
// State edges: Wi-Fi joined or left, a Bluetooth device in or out, the battery crossing a level. Looked at each minute
// and after a controls event; read() only runs when an active automation needs it.
const needsPoll = () => [...specs].some(([id, s]) => active(id) && [s.spec.when, s.spec.until].some((w) => w && ["wifi", "bluetooth", "battery"].includes(triggerKind(w))));
export async function poll() {
  if (!needsPoll()) { lastState = null; return []; }
  const s = await deps.read();
  const was = lastState;
  lastState = s;
  if (!was) return [];
  const fired = [];
  const ssid0 = was.wifi && was.wifi.ssid, ssid1 = s.wifi && s.wifi.ssid;
  if (ssid0 !== ssid1) {
    if (ssid0) fired.push(...await trigger((w) => triggerKind(w) === "wifi" && w.state === "disconnected" && w.wifi === ssid0, "wifi"));
    if (ssid1) fired.push(...await trigger((w) => triggerKind(w) === "wifi" && (w.state || "connected") === "connected" && w.wifi === ssid1, "wifi"));
  }
  const bt0 = new Set((was.bluetooth && was.bluetooth.connected) || []), bt1 = new Set((s.bluetooth && s.bluetooth.connected) || []);
  for (const d of bt1) if (!bt0.has(d)) fired.push(...await trigger((w) => triggerKind(w) === "bluetooth" && (w.state || "connected") === "connected" && w.bluetooth === d, "bluetooth"));
  for (const d of bt0) if (!bt1.has(d)) fired.push(...await trigger((w) => triggerKind(w) === "bluetooth" && w.state === "disconnected" && w.bluetooth === d, "bluetooth"));
  const c0 = was.battery && was.battery.capacity, c1 = s.battery && s.battery.capacity;
  if (Number.isFinite(c0) && Number.isFinite(c1) && c1 < c0) fired.push(...await trigger((w) => triggerKind(w) === "battery" && c0 >= w.battery && c1 < w.battery, "battery"));
  return fired;
}
// The minute tick: time triggers for every minute since the last tick. Timers stop while the phone sleeps, so after a
// wake the minutes missed come due at once: up to 10 minutes late they still run (marked late), older ones are logged
// as missed. (Automations do not wake the phone: the alarm clock does that, and it costs battery.)
export async function tick() {
  const now = deps.now();
  reload();
  const fired = [];
  const start = lastTick ? lastTick : now - 60e3;
  lastTick = now;
  const minutes = [];
  for (let t = Math.floor(start / 60e3) * 60e3 + 60e3; t <= now; t += 60e3) minutes.push(t);
  for (const t of minutes.slice(-24 * 60)) {
    const late = now - t > 90e3, tooLate = now - t > LIMITS.lateMinutes * 60e3;
    const at = hm(t), day = dayOf(t);
    const m = (w) => triggerKind(w) === "time" && w.time === at && (!w.days || w.days.includes(day));
    if (tooLate) { for (const [id, s] of specs) if (active(id) && (m(s.spec.when) || (s.spec.until && m(s.spec.until)))) remember({ kind: "missed", id, at: t, why: "asleep" }); continue; }
    fired.push(...await trigger(m, late ? "time (late)" : "time"));
  }
  fired.push(...await poll());
  return fired;
}
export function start() { const loop = async () => { try { await tick(); } catch (e) { say("tick failed: " + String(e.message || e).slice(0, 80)); } timer = setTimeout(loop, 60e3 - (deps.now() % 60e3) + 200); timer.unref?.(); }; loop(); }

async function approveId(id, s) {
  if (!s) return NO("missing", "no automation " + id);
  if (s.errors.length) return NO("invalid", s.errors.join("; "));
  if (!deps.auth) return NO("unavailable", "Confirm it's you is not available");
  const sentence = describe(s.spec);
  const reason = ("Turn on \"" + String(s.spec.name).slice(0, 40) + "\": " + sentence).slice(0, 139);    // the sheet shows at most 140
  const r = await deps.auth.confirm({ reason, app: "automations", by: "automations" });
  if (!r.confirmed) return NO(r.reason || "not-confirmed", "not confirmed");
  if (r.token && !deps.auth.consume({ token: r.token, app: "automations", reason })) return NO("token", "confirm token refused");
  reload();
  const now2 = specs.get(id);
  if (!now2 || now2.hash !== s.hash) return NO("changed", "the file changed while you confirmed: look again");
  st.approved[id] = { hash: s.hash, at: deps.now(), method: r.method || null };
  remember({ kind: "approved", id, at: deps.now() });
  saveState();
  say(id + " approved");
  return { ok: true, status: status(id) };
}

// ---------- routes ----------
const NO = (code, error) => ({ ok: false, code, error });
export async function handle(p, method, b = {}, url = null, ctx = {}) {
  if (p !== "/api/automations" && !p.startsWith("/api/automations/")) return undefined;
  reload();
  if (p === "/api/automations") {
    const items = [...specs].map(([id, s]) => ({ id, name: s.spec && s.spec.name || id, description: s.spec && !s.errors.length ? describe(s.spec) : null, spec: s.spec && !s.errors.length ? s.spec : undefined, hash: s.hash || undefined,
      status: status(id), errors: s.errors.length ? s.errors : undefined, lastRun: st.runs[id] ? st.runs[id].at : undefined, canUndo: !!(st.runs[id] && st.runs[id].prev.length) }));
    return { ok: true, items, log: st.log.slice(0, 30), dir: deps.dir };
  }
  if (method !== "POST") return NO("method", "POST only");
  if (p === "/api/automations/check") { const v = validate(b.spec); return { ok: v.ok, errors: v.errors, description: v.ok ? describe(b.spec) : null, hash: v.ok ? specHash(b.spec) : null }; }
  if (p === "/api/automations/save") {
    if ((ctx.from || "other") !== "shell") return NO("caller", "only Settings > Automations can save");
    const v = validate(b.spec);
    if (!v.ok) return NO("invalid", v.errors.join("; "));
    let id = typeof b.id === "string" && idOk(b.id) && specs.has(b.id) ? b.id : null;
    if (!id) {
      const base = String(b.spec.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "automation";
      id = base;
      if (RESERVED.has(id)) id = "automation-" + id;
      for (let n = 2; specs.has(id) || fs.existsSync(path.join(deps.dir, id + ".json")); n++) id = base + "-" + n;
    }
    const file = path.join(deps.dir, id + ".json");
    try { fs.mkdirSync(deps.dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(b.spec, null, 2) + "\n"); } catch (e) { return NO("io", String(e.message || e)); }
    try { await deps.commit(file, "Automation: " + String(b.spec.name).slice(0, 60)); } catch { /* the file is there; history misses it */ }
    remember({ kind: "saved", id, at: deps.now() });
    reload();
    say(id + " saved");
    if (!specs.get(id) || specs.get(id).hash !== specHash(b.spec)) return NO("changed", "the file changed while it was saved: look again");
    const a = await approveId(id, specs.get(id));
    return { ...a, ok: true, id, status: status(id), approved: !!a.ok };
  }
  const id = typeof b.id === "string" ? b.id : "";
  const s = specs.get(id);
  if (!s) return NO("missing", "no automation " + id);
  if (p === "/api/automations/off") {
    if (!st.approved[id] || st.approved[id].off) return { ok: true, status: status(id) };    // nothing to turn off: no log line
    st.approved[id].off = true; saveState();
    remember({ kind: "off", id, at: deps.now() });
    say(id + " turned off");
    return { ok: true, status: status(id) };
  }
  if (p === "/api/automations/approve") {
    if ((ctx.from || "other") !== "shell") return NO("caller", "only Settings > Automations can turn an automation on");
    if (b.hash !== s.hash) return NO("changed", "the automation changed since you read it: look again");   // the owner approves what they read
    return approveId(id, s);
  }
  if (p === "/api/automations/delete") {
    if ((ctx.from || "other") !== "shell") return NO("caller", "only Settings > Automations can delete");
    try { fs.unlinkSync(s.file); } catch (e) { return NO("io", String(e.message || e)); }
    delete st.approved[id]; delete st.runs[id];
    remember({ kind: "deleted", id, at: deps.now() });
    saveState();
    try { await deps.commit(s.file, "Automation removed: " + String(s.spec && s.spec.name || id).slice(0, 60)); } catch { /* the file is there; history misses it */ }
    reload();
    say(id + " deleted");
    return { ok: true };
  }
  if ((ctx.from || "other") !== "shell") return NO("caller", "only Settings > Automations can run or undo by hand");
  if (p === "/api/automations/run") return run(id, "by hand", { manual: true });
  if (p === "/api/automations/undo") return undo(id, "by hand");
  return NO("unknown", "no such route");
}
