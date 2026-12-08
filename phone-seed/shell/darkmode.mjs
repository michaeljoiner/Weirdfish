// Scheduled dark mode (ui lane, board #55, A05; docs/THEMES.md "Dark mode schedule"). Settings > Appearance > Dark mode:
// Off, Sunset to sunrise, or Custom (From, To). At each edge of the window the phone goes dark or light the way the
// control center's Dark mode tile does: the From wallpaper theme switches its dynamicMode, any other theme swaps to the
// light theme and back to the dark one it left. A manual switch in between holds until the next edge (iOS).
//   GET  /api/appearance/dark-schedule -> {ok, on, kind:"sun"|"custom", start, end, sun:{sunrise, sunset}|null, next:{at, dark}|null}
//   POST /api/appearance/dark-schedule {on?, kind?, start?, end? ("HH:MM")}
// Sunset and sunrise come from the last known position (location.mjs lastFix, never starts the GPS) with the NOAA
// sunrise equation; without one the window is 19:00 to 07:00. One timer to the next edge; timers stop in suspend, so
// $XDG_RUNTIME_DIR/phone-screen (written at every wake) is watched and the window is checked again then. No polling.

import fs from "node:fs";
import { settings, saveSettings, RUN_DIR, broadcast } from "./util.mjs";
import * as appearance from "./appearance.mjs";
import * as location from "./location.mjs";
import * as journal from "./settingsjournal.mjs";

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const cfg = () => ({ on: false, kind: "sun", start: "19:00", end: "07:00", lastEdge: 0, lastDark: null, ...(settings.darkSchedule || {}) });
const save = (c) => { settings.darkSchedule = c; saveSettings(); };

// NOAA sunrise equation (https://en.wikipedia.org/wiki/Sunrise_equation). Times in ms; null for polar day or night.
function sunTimes(lat, lon, day) {
  const rad = Math.PI / 180;
  // the day number of the local calendar date (noon UTC of that date), so the times belong to that day
  const n = Math.round(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), 12) / 86400000 + 2440587.5 - 2451545.0);
  const Js = n - lon / 360;
  const M = ((357.5291 + 0.98560028 * Js) % 360 + 360) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 180 + 102.9372) % 360;
  const Jt = 2451545.0 + Js + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const dec = Math.asin(Math.sin(L * rad) * Math.sin(23.4397 * rad));
  const cosW = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * Math.sin(dec)) / (Math.cos(lat * rad) * Math.cos(dec));
  if (cosW < -1 || cosW > 1) return null;
  const w = Math.acos(cosW) / rad;
  const ms = (j) => Math.round((j - 2440587.5) * 86400000);
  return { sunrise: ms(Jt - w / 360), sunset: ms(Jt + w / 360) };
}
function at(day, hhmm) { const [h, m] = hhmm.split(":").map(Number); const d = new Date(day); d.setHours(h, m, 0, 0); return d.getTime(); }

// The window's edges from yesterday to the day after tomorrow, oldest first: {t, dark}.
function edges(c, now = Date.now()) {
  const fix = c.kind === "sun" ? location.lastFix() : null;
  const out = [];
  for (let k = -1; k <= 2; k++) {
    const day = new Date(now); day.setHours(12, 0, 0, 0); day.setDate(day.getDate() + k);
    let st = null;
    if (fix) st = sunTimes(fix.lat, fix.lon, day);
    if (st) { out.push({ t: st.sunrise, dark: false }, { t: st.sunset, dark: true }); }
    else {
      const s = c.kind === "custom" ? c.start : "19:00", e = c.kind === "custom" ? c.end : "07:00";
      out.push({ t: at(day, e), dark: false }, { t: at(day, s), dark: true });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

async function setDark(dark, c) {
  const a = await appearance.handle("/api/appearance", "GET", {});
  if (!a || !a.theme) return;
  if (a.theme === "dynamic") {
    if ((a.dynamicMode || "dark") !== (dark ? "dark" : "light")) await appearance.setAppearance({ dynamicMode: dark ? "dark" : "light" });
    return;
  }
  const list = a.themes || [];
  const isDark = (id) => (list.find((t) => t.id === id)?.mode || "dark") === "dark";
  if (isDark(a.theme) === dark) return;
  let target;
  if (dark) target = c.lastDark && list.some((t) => t.id === c.lastDark) && isDark(c.lastDark) ? c.lastDark : list.find((t) => isDark(t.id))?.id;
  else { c.lastDark = a.theme; target = list.find((t) => t.mode === "light")?.id; }
  if (target) await appearance.setAppearance({ theme: target });
}

let timer = 0;
async function check(force) {
  clearTimeout(timer); timer = 0;
  const c = cfg();
  if (!c.on) return;
  const now = Date.now(), es = edges(c, now);
  const past = es.filter((e) => e.t <= now).pop(), next = es.find((e) => e.t > now);
  if (past && (force || past.t > (c.lastEdge || 0))) {
    console.log("dark mode: scheduled " + (past.dark ? "dark" : "light"));
    try { await setDark(past.dark, c); } catch (e) { console.log("dark mode: switch failed: " + e.message); }
    c.lastEdge = past.t;
    save(c);
  }
  if (next) timer = setTimeout(() => check(false), Math.min(next.t - now + 1000, 0x7fffffff));
}

function view() {
  const c = cfg(), fix = location.lastFix();
  const st = fix ? sunTimes(fix.lat, fix.lon, new Date()) : null;
  const next = c.on ? edges(c).find((e) => e.t > Date.now()) : null;
  return { ok: true, on: c.on, kind: c.kind, start: c.start, end: c.end, sun: st, next: next ? { at: next.t, dark: next.dark } : null };
}

export async function handle(p, method, b) {
  if (p !== "/api/appearance/dark-schedule") return undefined;
  if (method !== "POST") return view();
  const c = cfg();
  if (b.kind != null) { if (b.kind !== "sun" && b.kind !== "custom") return { ok: false, error: "kind is sun or custom" }; c.kind = b.kind; }
  for (const k of ["start", "end"]) if (b[k] != null) { if (!HHMM.test(String(b[k]))) return { ok: false, error: k + " is HH:MM" }; c[k] = b[k]; }
  if (b.start != null && b.end != null && b.start === b.end) return { ok: false, error: "start and end are the same" };
  const turnedOn = typeof b.on === "boolean" && b.on && !c.on;
  if (typeof b.on === "boolean") c.on = b.on;
  c.lastEdge = 0;          // a new schedule (or kind or times) takes effect now: the current window applies
  save(c);
  await check(true);
  broadcast({ type: "dark-schedule", ...view() });
  return { ...view(), turnedOn };
}

// At start (a boot across an edge) and after every wake (timers do not run in suspend).
setTimeout(() => check(false).catch(() => {}), 5000);
try {
  let wT = 0;
  fs.watch(RUN_DIR, (ev, f) => { if (f === "phone-screen") { clearTimeout(wT); wT = setTimeout(() => check(false).catch(() => {}), 1500); } });
} catch { /* no runtime dir (the Mac) */ }

export const _test = { sunTimes, edges };

// Undo of an agent turn (board #61): the old schedule, applied now.
journal.onRestore("darkSchedule", async (changes) => {
  const c = cfg();
  for (const x of changes) { if (!x.field) return; if (x.before === undefined) delete c[x.field]; else c[x.field] = x.before; }
  c.lastEdge = 0;
  save(c);
  await check(true);
  broadcast({ type: "dark-schedule", ...view() });
});
