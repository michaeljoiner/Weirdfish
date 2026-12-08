// Screen time: how long each app was on screen per day, how often it was opened, and optional
// daily limits (Settings > Screen time, shell/ui/settings-screentime.js).
// It listens to Hyprland's event socket (socket2) for focus changes, so it costs nothing between
// events: no polling. Time counts while an app window has focus. Locking or the screen going off
// (power key or timeout) brings the home screen to the front first (bin/power-key, idled.py), and
// the home screen (class phone.shell, which also hosts the web apps) is not counted, so time stops.
// A limit arms one timer while that app has focus; when it fires the owner gets a notification.
//
//   GET  /api/screentime[?days=7]          -> {ok, date, total, items:[{cls, name, sec, opens, limit}],
//                                              days:[{date, total}], current}
//   POST /api/screentime/limit {cls, minutes} (null or 0 removes it) -> same as GET
//   POST /api/screentime/clear             -> forgets all history
// Data: ~/.local/share/phone/screentime.json (days kept: 35).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { STATE_DIR, readJSON, run } from "./util.mjs";
import { desktopForClass } from "./icons.mjs";

const FILE = path.join(STATE_DIR, "screentime.json");
const HOME_CLASSES = new Set(["phone.shell", ""]);
const MAX_SEGMENT = 4 * 3600e3;   // a single stretch longer than this is not believed (missed event)
const KEEP_DAYS = 35;

const data = readJSON(FILE, { days: {}, limits: {}, names: {}, warned: {} });
data.days ||= {}; data.limits ||= {}; data.names ||= {}; data.warned ||= {};
let cur = null;        // {cls, since}
let limitTimer = null, saveTimer = null;

const dayKey = (t) => { const d = new Date(t); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
const nextMidnight = (t) => { const d = new Date(t); d.setHours(24, 0, 0, 0); return d.getTime(); };

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const keys = Object.keys(data.days).sort();
    while (keys.length > KEEP_DAYS) delete data.days[keys.shift()];
    try { fs.writeFileSync(FILE + ".tmp", JSON.stringify(data)); fs.renameSync(FILE + ".tmp", FILE); } catch {}
  }, 4000);
}

function slot(day, cls) {
  const d = (data.days[day] ||= {});
  return (d[cls] ||= { sec: 0, opens: 0 });
}

// Add the time from `from` to `to` to cls, split at midnight.
function credit(cls, from, to) {
  if (to - from > MAX_SEGMENT) to = from + MAX_SEGMENT;
  while (from < to) {
    const end = Math.min(to, nextMidnight(from));
    slot(dayKey(from), cls).sec += (end - from) / 1000;
    from = end;
  }
}

function name(cls) {
  if (data.names[cls]) return data.names[cls];
  let n = null;
  try { n = desktopForClass(cls)?.name; } catch {}
  if (!n) n = cls.replace(/^chrome-(.+?)__?.*-Default$/, "$1").replace(/^org\.[^.]+\./, "").replace(/[._-]+/g, " ");
  data.names[cls] = n;
  return n;
}

function usedToday(cls, now) {
  const s = (data.days[dayKey(now)] || {})[cls];
  let sec = s ? s.sec : 0;
  if (cur && cur.cls === cls) sec += (now - Math.max(cur.since, nextMidnight(now) - 86400e3)) / 1000;
  return sec;
}

function notifyLimit(cls) {
  const today = dayKey(Date.now());
  if (data.warned[cls] === today) return;
  data.warned[cls] = today;
  save();
  const mins = data.limits[cls];
  run("notify-send", ["-a", "Screen time", "-i", path.join(os.homedir(), "phone/theme/icons/clock.png"),
    "Time limit reached", `${name(cls)}: ${mins >= 60 ? (mins / 60).toFixed(mins % 60 ? 1 : 0) + " h" : mins + " min"} today`]);
}

function armLimit(now) {
  clearTimeout(limitTimer); limitTimer = null;
  if (!cur || !data.limits[cur.cls]) return;
  const left = data.limits[cur.cls] * 60 - usedToday(cur.cls, now);
  if (left <= 0) { notifyLimit(cur.cls); return; }
  const cls = cur.cls;
  limitTimer = setTimeout(() => { if (cur && cur.cls === cls) notifyLimit(cls); }, Math.min(left * 1000, 2 ** 31 - 1));
}

function focus(cls) {
  const now = Date.now();
  if (cur && cur.cls === cls) return;
  if (cur) credit(cur.cls, cur.since, now);
  cur = HOME_CLASSES.has(cls) ? null : { cls, since: now };
  if (cur) { slot(dayKey(now), cls).opens++; name(cls); }
  armLimit(now);
  save();
}

// ---------- Hyprland socket2 ----------
let backoff = 2000;
function hyprDir() {
  const base = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "hypr");
  try {
    const subs = fs.readdirSync(base).map((d) => path.join(base, d)).filter((d) => fs.existsSync(path.join(d, ".socket2.sock")));
    return subs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
  } catch { return null; }
}
function connect() {
  const d = hyprDir();
  if (!d) return retry();
  const s = net.createConnection(path.join(d, ".socket2.sock"));
  let buf = "";
  s.setEncoding("utf8");
  s.on("connect", () => {
    backoff = 2000;
    // The window that has focus now (events only tell us about changes).
    const q = net.createConnection(path.join(d, ".socket.sock"));
    let out = "";
    q.on("connect", () => q.write("j/activewindow"));
    q.on("data", (c) => (out += c));
    q.on("end", () => { try { focus(JSON.parse(out).class || ""); } catch { focus(""); } });
    q.on("error", () => {});
  });
  s.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.startsWith("activewindow>>")) focus(line.slice(14).split(",")[0]);
    }
  });
  s.on("error", () => {});
  s.on("close", () => { focus(""); retry(); });
}
function retry() {   // only after a failure; backs off to 5 min so a missing compositor costs nothing
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 300000);
}
if (!process.env.PHONE_NO_HYPR) connect();

// ---------- routes ----------
function report(days) {
  const now = Date.now(), today = dayKey(now);
  const td = data.days[today] || {};
  const clsSet = new Set([...Object.keys(td), ...Object.keys(data.limits), ...(cur ? [cur.cls] : [])]);
  const items = [...clsSet].map((cls) => ({
    cls, name: name(cls), sec: Math.round(usedToday(cls, now)), opens: (td[cls] || {}).opens || 0, limit: data.limits[cls] || null,
  })).filter((x) => x.sec > 0 || x.limit).sort((a, b) => b.sec - a.sec);
  const list = [];
  for (let i = days - 1; i >= 0; i--) {
    const t = new Date(now); t.setHours(12, 0, 0, 0); t.setDate(t.getDate() - i);
    const k = dayKey(t.getTime());
    let total = Object.values(data.days[k] || {}).reduce((a, x) => a + x.sec, 0);
    if (k === today && cur) total += (now - Math.max(cur.since, nextMidnight(now) - 86400e3)) / 1000;
    list.push({ date: k, total: Math.round(total) });
  }
  return { ok: true, date: today, total: items.reduce((a, x) => a + x.sec, 0), items, days: list, current: cur ? cur.cls : null };
}

export async function handle(p, method, b) {
  if (p === "/api/screentime" && method === "GET") return report(7);
  if (method !== "POST") return undefined;
  if (p === "/api/screentime/limit") {
    if (typeof b.cls !== "string" || !b.cls) return { ok: false, error: "cls needed" };
    const m = Math.round(Number(b.minutes) || 0);
    if (m > 0) { data.limits[b.cls] = Math.min(m, 1440); name(b.cls); delete data.warned[b.cls]; } else delete data.limits[b.cls];
    armLimit(Date.now());
    save();
    return report(7);
  }
  if (p === "/api/screentime/clear") {
    data.days = {}; data.warned = {};
    if (cur) cur.since = Date.now();
    save();
    return report(7);
  }
  return undefined;
}
