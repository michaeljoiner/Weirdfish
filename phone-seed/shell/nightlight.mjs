// Night light: warmer screen colors in the evening. hyprsunset sets Hyprland's color transform
// (the CRTC CTM property, applied by the display hardware, so no extra GPU work). It runs only
// while the night light is on (user unit phone-nightlight.service); off means no process at all.
// The schedule is two systemd user timers (phone-nightlight-on/off.timer) whose times come from
// drop-ins written here. Settings live in settings.json under nightLight.
//   GET  /api/nightlight -> {ok, installed, on, temp, schedule, start, end}
//   POST /api/nightlight {on?, temp? (2500..6000 K), schedule?, start?, end? ("HH:MM")}

import fs from "node:fs";
import path from "node:path";
import { HOME, STATE_DIR, settings, saveSettings, run, which } from "./util.mjs";
import * as journal from "./settingsjournal.mjs";

const UNIT_DIR = path.join(HOME, ".config/systemd/user");
const ENV_FILE = path.join(STATE_DIR, "nightlight.env");
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const sc = (...a) => run("systemctl", ["--user", ...a], { timeout: 8000 });

const cfg = () => ({ temp: 4000, schedule: false, start: "21:00", end: "07:00", ...(settings.nightLight || {}) });

function writeEnv(temp) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(ENV_FILE, `TEMP=${temp}\n`);
}

function writeDropin(timer, hhmm) {
  const dir = path.join(UNIT_DIR, `${timer}.d`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "time.conf"), `[Timer]\nOnCalendar=\nOnCalendar=*-*-* ${hhmm}:00\n`);
}

const minutes = (s) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
function inWindow(c) {
  const d = new Date(), cur = d.getHours() * 60 + d.getMinutes();
  const a = minutes(c.start), b = minutes(c.end);
  if (a === b) return false;                  // an empty schedule, not "all day"
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

const active = async () => (await sc("is-active", "phone-nightlight.service")).out.trim() === "active";

// Make the timers and the running state match the settings.
async function apply({ atStart = false } = {}) {
  const c = cfg();
  writeEnv(c.temp);
  if (c.schedule) {
    writeDropin("phone-nightlight-on.timer", c.start);
    writeDropin("phone-nightlight-off.timer", c.end);
    await sc("daemon-reload");
    await sc("restart", "phone-nightlight-on.timer", "phone-nightlight-off.timer");
    // inside the window when the schedule is turned on or at login: on now
    if (inWindow(c)) await sc("start", "phone-nightlight.service");
    else if (!atStart) await sc("stop", "phone-nightlight.service");
  } else {
    await sc("stop", "phone-nightlight-on.timer", "phone-nightlight-off.timer");
  }
}

async function state() {
  const c = cfg();
  return { ok: true, installed: !!which("hyprsunset"), on: await active(), temp: c.temp, schedule: c.schedule, start: c.start, end: c.end };
}

export async function handle(p, method, b) {
  if (p !== "/api/nightlight") return undefined;
  if (method !== "POST") return state();
  if (!which("hyprsunset")) return { ok: false, error: "hyprsunset is not installed (sudo pacman -S hyprsunset)" };
  const c = cfg();
  let reschedule = false, restart = false;
  if (b.temp != null && Number.isFinite(Number(b.temp))) { c.temp = Math.min(6000, Math.max(2500, Math.round(Number(b.temp) / 100) * 100)); restart = true; }
  if (typeof b.schedule === "boolean") { c.schedule = b.schedule; reschedule = true; }
  for (const k of ["start", "end"]) {
    if (b[k] == null) continue;
    if (!TIME_RE.test(String(b[k]))) return { ok: false, error: `${k} must be HH:MM` };
    c[k] = String(b[k]);
    reschedule = true;
  }
  settings.nightLight = c;
  saveSettings();
  writeEnv(c.temp);
  if (reschedule) await apply();
  if (typeof b.on === "boolean") await sc(b.on ? "start" : "stop", "phone-nightlight.service");
  else if (restart && await active()) await sc("restart", "phone-nightlight.service");
  return state();
}

// At server start (login): put the timers back, they are not enabled units.
if (cfg().schedule) setTimeout(() => apply({ atStart: true }).catch(() => {}), 4000);

// Undo of an agent turn (board #61): the old warmth and schedule back, the running night light at the old warmth.
journal.onRestore("nightLight", async (changes) => {
  const c = { ...(settings.nightLight || {}) };
  for (const x of changes) { if (!x.field) return; if (x.before === undefined) delete c[x.field]; else c[x.field] = x.before; }
  settings.nightLight = c;
  const n = cfg();
  writeEnv(n.temp);
  if (which("hyprsunset")) { await apply(); if (await active()) await sc("restart", "phone-nightlight.service"); }
});
