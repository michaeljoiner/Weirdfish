// Focus (ui lane, board #76, issue #252; parity B08; docs/SHELL.md "Focus"). Named kinds of Do Not Disturb, as
// iOS Focus and Android modes: Do Not Disturb, Sleep, Work and Personal. Each lets chosen apps through and decides who
// may ring through, and may switch itself on and off on a schedule. While one is on, phone-notifyd's Do Not Disturb is
// on (banners, vibrations and tones stop) except for the Focus's apps (notifyd reads settings.json `focus`); calls ring
// only as its "calls from" says (calls.mjs asks callAllowed()).
//   GET  /api/focus                -> {ok, active:id|null, until:ms|null, auto, modes:[{id, name, apps, people, calls, schedule}]}
//   POST /api/focus {on:id|null, minutes?}       turn one on (for minutes, or until turned off or its schedule ends) or off
//   POST /api/focus/mode {id, apps?, people?, calls?, schedule?}   change a mode
//        apps: notification app ids; people: contact ids; calls: "everyone"|"favorites"|"people"|"none";
//        schedule: {on, start:"HH:MM", end:"HH:MM", days:[0..6]} (days the window starts on, 0 Sunday; may pass midnight)
//   POST /api/focus/repeat {on?, minutes?}      repeat callers: a second call from one number within minutes (1-15,
//        default 3, as iOS) rings through any Focus or Do Not Disturb; on by default (#184)
//   GET /api/focus also carries repeat:{on, minutes}. Messages (#184): a text from a contact in the active Focus's
//   people list gets through it (messageAllowed(), asked by notifications.mjs for a notification with a `from`).
//   event {type:"focus", active, name}
// Served through notifications.mjs (no place of its own in server.mjs). A minute timer checks the schedules and ends
// a timed Focus; it does nothing while nothing is scheduled or timed.

import { settings, saveSettings, broadcast } from "./util.mjs";

const BUILTIN = [["dnd", "Do Not Disturb"], ["sleep", "Sleep"], ["work", "Work"], ["personal", "Personal"]];
const CALLS = ["everyone", "favorites", "people", "none"];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
let deps = { rpc: async () => ({ ok: false }), dnd: () => false, now: () => Date.now(), lookup: () => null };
export function init(d) { deps = { ...deps, ...d }; arm(); }

const ids = (v, max = 200) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === "string" && x.length <= 200))].slice(0, max) : []);
function sched(s) {
  s = s && typeof s === "object" ? s : {};
  const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [0, 1, 2, 3, 4, 5, 6];
  return { on: s.on === true, start: HM.test(s.start || "") ? s.start : "22:00", end: HM.test(s.end || "") ? s.end : "07:00", days };
}
const DEFAULT_CALLS = { dnd: "favorites", sleep: "favorites", work: "everyone", personal: "everyone" };
export function state() {
  const f = settings.focus && typeof settings.focus === "object" ? settings.focus : {};
  const modes = BUILTIN.map(([id, name]) => {
    const m = (f.modes && f.modes[id]) || {};
    return { id, name, apps: ids(m.apps), people: ids(m.people), calls: CALLS.includes(m.calls) ? m.calls : DEFAULT_CALLS[id], schedule: sched(m.schedule) };
  });
  const active = modes.some((m) => m.id === f.active) ? f.active : null;
  return { active, until: active && Number(f.until) > 0 ? Number(f.until) : null, auto: !!(active && f.auto), modes, repeat: repeatCfg() };
}
function repeatCfg() {
  const r = (settings.focus && settings.focus.repeat) || {};
  const m = Number(r.minutes);
  return { on: r.on !== false, minutes: Number.isInteger(m) && m >= 1 && m <= 15 ? m : 3 };
}
const modeOf = (s, id) => s.modes.find((m) => m.id === id);
function write(patch) {
  const f = settings.focus && typeof settings.focus === "object" ? settings.focus : {};
  settings.focus = { ...f, ...patch };
  saveSettings();
}

// ---- on and off ----
async function setActive(id, { minutes = null, auto = false, why = "" } = {}) {
  const s = state();
  if (id && !modeOf(s, id)) return { ok: false, error: "no such Focus" };
  const until = id && minutes > 0 ? deps.now() + Math.min(minutes, 7 * 24 * 60) * 60000 : null;
  // turned off by hand while its schedule runs: the schedule leaves it off until that window has ended
  const skip = !id && s.active && !auto ? { id: s.active, until: windowEnd(modeOf(s, s.active), deps.now()) } : (settings.focus || {}).skip || null;
  write({ active: id || null, until, auto: !!(id && auto), skip });
  if (id || s.active) await deps.rpc("dnd", { on: !!id }).catch(() => null);
  const name = id ? modeOf(s, id).name : null;
  console.log("focus: " + (id ? name + " on" + (auto ? " (schedule)" : minutes ? " for " + minutes + " min" : "") : "off") + (why ? " (" + why + ")" : ""));
  broadcast({ type: "focus", active: id || null, name });
  arm();
  return { ok: true, ...state() };
}

// Do Not Disturb turned off another way (the control center, an agent, its own schedule) ends the Focus too.
export function onDnd(on) {
  const s = state();
  if (!on && s.active) {
    write({ active: null, until: null, auto: false, skip: { id: s.active, until: windowEnd(modeOf(s, s.active), deps.now()) } });
    broadcast({ type: "focus", active: null, name: null });
    console.log("focus: off (Do Not Disturb went off)");
    arm();
  }
}

// ---- schedules ----
const mins = (hm) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
// the window that contains t, as [start ms, end ms], or null
function windowAt(m, t) {
  if (!m || !m.schedule.on) return null;
  const d = new Date(t), a = mins(m.schedule.start), b = mins(m.schedule.end), now = d.getHours() * 60 + d.getMinutes();
  for (const back of [0, 1]) {                         // a window that started today, or yesterday and runs past midnight
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
    if (!m.schedule.days.includes(day.getDay())) continue;
    const start = day.getTime() + a * 60000, end = day.getTime() + (b > a ? b : b + 1440) * 60000;
    if (back === 0 && b <= a && now < a) continue;      // tonight's window has not started yet
    if (t >= start && t < end) return [start, end];
  }
  return null;
}
const windowEnd = (m, t) => { const w = windowAt(m, t); return w ? w[1] : null; };

let timer = 0;
function arm() {
  clearInterval(timer); timer = 0;
  const s = state();
  if (s.until || s.modes.some((m) => m.schedule.on)) { timer = setInterval(tick, 60000); timer.unref?.(); }
}
export async function tick() {
  const s = state(), t = deps.now(), f = settings.focus || {};
  if (s.active && s.until && t >= s.until) return setActive(null, { auto: true, why: "time is up" });
  if (s.active && s.auto && !windowAt(modeOf(s, s.active), t)) return setActive(null, { auto: true, why: "schedule ended" });
  if (!s.active) {
    for (const m of s.modes) {
      const w = windowAt(m, t);
      if (!w) continue;
      if (f.skip && f.skip.id === m.id && f.skip.until && t < f.skip.until) continue;      // turned off by hand in this window
      return setActive(m.id, { auto: true, why: "schedule" });
    }
  }
  return null;
}

// ---- who gets through ----
// Repeat callers (#184): number -> {id, t} of the last call from it. calls.mjs notes each call when it starts ringing.
const recent = new Map();
const digits = (n) => String(n || "").replace(/[^\d+]/g, "").replace(/^\+?1(?=\d{10}$)/, "");
export function noteCall(number, id) {
  const k = digits(number);
  if (!k) return;
  const was = recent.get(k);
  if (was && was.id === id) return;
  recent.set(k, { id, t: deps.now() });
  for (const [n, v] of recent) if (deps.now() - v.t > 15 * 60000) recent.delete(n);
}
function repeatCaller(number, id) {
  const r = repeatCfg(), was = recent.get(digits(number));
  return r.on && !!was && was.id !== id && deps.now() - was.t <= r.minutes * 60000;
}
// calls.mjs: may this number ring now? null when no Focus is on and it is no repeat call (Do Not Disturb alone keeps
// its own rule); true for a repeat caller (a second call within repeat.minutes, iOS and Android) under either.
export function callAllowed(number, id) {
  const s = state();
  if (repeatCaller(number, id)) return true;
  if (!s.active) return null;
  const m = modeOf(s, s.active), c = deps.lookup(number);
  if (m.calls === "everyone") return true;
  if (m.calls === "none") return false;
  if (m.calls === "favorites") return !!(c && c.favorite);
  return !!(c && m.people.includes(c.id));
}
// notifications.mjs: may a message from this number or address get through the active Focus? Only its people list
// (iOS "Allowed people"); false when no Focus is on (Do Not Disturb alone lets no one through).
export function messageAllowed(from) {
  const s = state();
  if (!s.active || !from) return false;
  const c = deps.lookup(from);
  return !!(c && modeOf(s, s.active).people.includes(c.id));
}

// ---- routes (notifications.mjs hands /api/focus* here) ----
export async function handle(p, method, b) {
  if (p !== "/api/focus" && p !== "/api/focus/mode" && p !== "/api/focus/repeat") return undefined;
  if (p === "/api/focus/repeat") {
    if (method !== "POST") return { ok: true, repeat: repeatCfg() };
    const cur = { ...repeatCfg() };
    if (b.on !== undefined) { if (typeof b.on !== "boolean") return { ok: false, error: "on is true or false" }; cur.on = b.on; }
    if (b.minutes !== undefined) { const m = Number(b.minutes); if (!Number.isInteger(m) || m < 1 || m > 15) return { ok: false, error: "minutes is 1 to 15" }; cur.minutes = m; }
    write({ repeat: cur });
    return { ok: true, repeat: repeatCfg() };
  }
  if (method !== "POST") return p === "/api/focus" ? { ok: true, ...state() } : undefined;
  if (p === "/api/focus") {
    const id = b.on === null || b.on === false || b.on === "" ? null : String(b.on || "");
    return setActive(id || null, { minutes: Number(b.minutes) || null });
  }
  const s = state(), m = modeOf(s, b.id);
  if (!m) return { ok: false, error: "no such Focus" };
  const f = settings.focus || {}, modes = { ...(f.modes || {}) }, cur = { ...(modes[m.id] || {}) };
  if (b.apps !== undefined) cur.apps = ids(b.apps);
  if (b.people !== undefined) cur.people = ids(b.people);
  if (b.calls !== undefined) { if (!CALLS.includes(b.calls)) return { ok: false, error: "calls is everyone, favorites, people or none" }; cur.calls = b.calls; }
  if (b.schedule !== undefined) {
    const sc = b.schedule || {};
    if ((sc.start && !HM.test(sc.start)) || (sc.end && !HM.test(sc.end))) return { ok: false, error: "times are HH:MM" };
    cur.schedule = sched({ ...m.schedule, ...sc });
  }
  modes[m.id] = cur;
  write({ modes });
  arm();
  broadcast({ type: "focus", active: state().active, name: state().active ? modeOf(state(), state().active).name : null });
  if (b.schedule !== undefined) await tick();
  return { ok: true, ...state() };
}
// Another module setting a mode's schedule (alarms.mjs Bedtime keeps the Sleep Focus on its window, board #78).
export async function setSchedule(id, schedule) {
  const s = state(), m = modeOf(s, id);
  if (!m) return { ok: false, error: "no such Focus" };
  const f = settings.focus || {}, modes = { ...(f.modes || {}) };
  modes[id] = { ...(modes[id] || {}), schedule: sched({ ...m.schedule, ...(schedule || {}) }) };
  write({ modes });
  arm();
  await tick();
  return { ok: true };
}
export const _test = { windowAt, sched, recent };
