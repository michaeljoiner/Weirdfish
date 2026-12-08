// Live activities (ui lane, board #61, issue #987; docs/SHELL.md "Live activities"): what is going on right now that
// the owner may want to glance at from anywhere, as iOS's Live Activities and Android's ongoing chips do. One list:
// a call, running timers, Quick Share transfers, what is playing.
//   GET /api/activities -> {ok, items:[{kind:"call"|"timer"|"transfer"|"media", id, title, sub, ...}]}
//     call {since (ms, connected) | null, state}; timer {end (ms) | null, remaining (ms, paused), paused};
//     transfer {dir:"in"|"out", progress 0..1}; media {playing}
//   event {type:"activities", items} on every change
//   $XDG_RUNTIME_DIR/phone-live-activity: the same items while any is up (phone-shell.py's bar over apps), gone when none
// Sources: calls.mjs (call events), alarms.json (timers; watched with inotify, the timer routes do not broadcast),
// share events from the Quick Share daemon, media events from controls.mjs. A timer's end schedules one recompute so it
// leaves on time. No polling.

import fs from "node:fs";
import path from "node:path";
import { broadcast, readJSON, STATE_DIR, RUN_DIR } from "./util.mjs";
import * as calls from "./calls.mjs";

const ALARMS = path.join(STATE_DIR, "alarms.json");
// not "phone-activity": that one is the owner's last activity (util.mjs, idled.py's screen timeout,
// the assistant); sharing it made idled see this list (and its removal) as activity (2026-11-07, media's #37)
const FLAG = path.join(RUN_DIR, "phone-live-activity");
let media = null, share = null, items = [], sig = "";

function compute() {
  const out = [], now = Date.now();
  try {
    for (const c of calls.state().calls || []) {
      if (c.state === "ended") continue;
      out.push({ kind: "call", id: "call-" + c.id, title: c.display || c.name || c.number || "Call", sub: c.state === "ringing" ? "Incoming call" : c.held ? "On hold" : "Call",
        since: c.state === "active" ? c.connectedAt || null : null, state: c.state });
    }
  } catch { /* calls not ready */ }
  const timers = (readJSON(ALARMS, {}).timers || []).filter((t) => (t.end && t.end > now) || (!t.end && t.remaining > 0));
  for (const t of timers.sort((a, b) => (a.end || Infinity) - (b.end || Infinity))) {
    out.push({ kind: "timer", id: "timer-" + t.id, title: t.label || "Timer", sub: t.end ? "Timer" : "Paused", end: t.end || null, remaining: t.end ? null : t.remaining, paused: !t.end });
  }
  for (const t of (share && share.transfers) || []) {
    if (!t.total || t.done >= t.total || /done|error|declin|cancel|reject|fail/i.test(String(t.state || ""))) continue;
    const n = (t.files || []).length;
    out.push({ kind: "transfer", id: "share-" + t.id, title: (t.dir === "out" ? "To " : "From ") + (t.peer || "a nearby device"),
      sub: (t.dir === "out" ? "Sending " : "Receiving ") + (n > 1 ? n + " files" : n === 1 ? (t.files[0].name || "a file") : "files"), dir: t.dir, progress: Math.max(0, Math.min(1, t.done / t.total)) });
  }
  if (media && media.playing && (media.title || media.player)) out.push({ kind: "media", id: "media", title: media.title || media.player, sub: media.artist || media.player || "", playing: true });
  return out;
}

let endT = 0, soon = 0;
function refresh() {
  clearTimeout(soon); soon = 0;
  const next = compute();
  const s = JSON.stringify(next.map((x) => ({ ...x, progress: x.progress != null ? Math.round(x.progress * 100) : undefined })));
  clearTimeout(endT);
  const ends = next.filter((x) => x.kind === "timer" && x.end).map((x) => x.end);
  if (ends.length) endT = setTimeout(refresh, Math.max(200, Math.min(...ends) - Date.now() + 300));
  if (s === sig) return;
  sig = s; items = next;
  try { if (items.length) fs.writeFileSync(FLAG, JSON.stringify(items)); else fs.rmSync(FLAG, { force: true }); } catch { /* no runtime dir */ }
  broadcast({ type: "activities", items });
}
const later = () => { if (!soon) soon = setTimeout(refresh, 120); };

// server.mjs passes every broadcast here (as calls.observe).
export function observe(ev) {
  if (!ev || ev.type === "activities") return;
  if (ev.type === "media") { media = ev.media || null; later(); }
  else if (ev.type === "share") { share = ev; later(); }
  else if (ev.type === "call") later();
}
try {
  let wT = 0;
  fs.watch(STATE_DIR, (e, f) => { if (f === "alarms.json") { clearTimeout(wT); wT = setTimeout(refresh, 150); } });
} catch { /* no state dir yet */ }
setTimeout(refresh, 3000);

export async function handle(p, method) {
  if (p === "/api/activities" && method === "GET") return { ok: true, items };
  return undefined;
}
