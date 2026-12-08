// Wake-ups for phone-alarmd (ui lane, boards #65 and #57): modules that need the phone awake at a time without an
// alarm ringing (calendar.mjs reminders, reminders.mjs due items) hand their next wake-ups here. This writes the merged
// list to ~/.local/share/phone/wakeups.json ({wakeups:[{id, at, label}]}, the first 40), tells phone-alarmd to reload
// (its control socket), and routes due ids back. alarmd arms them on its RTC alarm clock (they wake a suspended phone)
// and posts POST /api/calendar/due {ids} when they come; ids are "<module>:<its own id>".
//   set(name, [{id, at, label}])   that module's wake-ups (replaces its earlier ones)
//   onDue(name, fn(ids))          called with that module's own ids when they are due
//   due(ids)                      from the route; ids without a known prefix go to "calendar" (the first format)

import net from "node:net";
import path from "node:path";
import { STATE_DIR, readJSON, writeJSON } from "./util.mjs";

const FILE = path.join(STATE_DIR, "wakeups.json");
const ALARMD = "/run/phone-alarmd/sock";
const src = new Map(), handlers = new Map();

function write() {
  const all = [];
  for (const [name, list] of src) for (const w of list) all.push({ id: name + ":" + w.id, at: w.at, label: String(w.label || "").slice(0, 60) });
  const next = { wakeups: all.sort((a, b) => a.at - b.at).slice(0, 40) };
  if (JSON.stringify(next) === JSON.stringify(readJSON(FILE, null))) return;
  try { writeJSON(FILE, next); } catch { return; }
  const s = net.createConnection(ALARMD);
  s.on("error", () => { /* no alarmd (the Mac) */ });
  s.on("connect", () => s.end("reload\n"));
}
let soon = 0;
export function set(name, list) { src.set(name, Array.isArray(list) ? list : []); clearTimeout(soon); soon = setTimeout(write, 50); }
export function onDue(name, fn) { handlers.set(name, fn); }
export async function due(ids) {
  const by = new Map();
  for (const id of ids || []) {
    const i = String(id).indexOf(":");
    const name = i > 0 && handlers.has(String(id).slice(0, i)) ? String(id).slice(0, i) : "calendar";
    const own = name === String(id).slice(0, i) ? String(id).slice(i + 1) : String(id);
    if (!by.has(name)) by.set(name, []);
    by.get(name).push(own);
  }
  for (const [name, list] of by) { const fn = handlers.get(name); if (fn) try { await fn(list); } catch (e) { console.log("wakeups: " + name + ": " + e.message); } }
}
