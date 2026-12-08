// Locked camera (passcode lane, board #64, issue #995, 2026-11-07): the camera from the lock screen without the
// passcode, as iOS and Android allow, and nothing else. Threat model: docs/SECURITY.md "Locked camera".
//
// The lock page (phone-locker's surface, the only thing drawn while locked) opens a session when the owner holds its
// camera button. While the session lives, server.mjs lets the camera routes through for requests that carry its id
// (`lsid`), even though the phone is locked:
//   allowed:  the preview stream, status, focus, exposure, AE/AF lock, white balance, lens switch, prestart, arm,
//             capture, record start and stop, stop
//   filtered: photo, thumb and the photo list, only for files taken since the session began (by the date in the name,
//             IMG_YYYYMMDD_HHMMSS.jpg and VID_..., the camera module's own names)
//   refused:  everything else (delete, open in an app, settings, the agents' frame grab, share, the Photos app)
// It ends at the unlock, at screen off, after 2 minutes without a request that the owner made (stream frames do not
// count), after 10 minutes in all, or when the page closes it. Only one at a time; only the locker may start one
// (server.mjs passes fromLocker from shell/peer.mjs, never from the request), only while the phone is locked.
//
// Review #68: a shot is "this session's" only if its name date is inside the session (not later than now) AND its file
// was written after the session began (mtime), so a clock change, a time zone change or an imported file with a future
// name never shows. The session id travels in the query string (?lsid=), also for POSTs, so the server decides without
// reading the body. When a session ends for any reason, deps.onEnd() stops the camera and any recording; the page pings
// every 30 s while it is open, so a long video is not cut by the idle limit.
//   POST /api/camera/locked/start -> {ok, lsid, until}     POST /api/camera/locked/end?lsid= -> {ok}
//   POST /api/camera/locked/ping?lsid= -> {ok}            (the page is still open)
//   GET  /api/camera/locked/photos?lsid= -> {ok, items: [{name, video}]}   (this session's shots, newest first)

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const LIMITS = { idleMs: 2 * 60e3, maxMs: 10 * 60e3, graceMs: 1500 };
const HOME = process.env.HOME || os.homedir();
const NAME_RE = /^(IMG|VID)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(_\d+)?\.(jpg|mp4)$/;
const ALLOW = new Set(["/api/camera/stream", "/api/camera/status", "/api/camera/focus", "/api/camera/ev", "/api/camera/lock", "/api/camera/wb",
  "/api/camera/switch", "/api/camera/prestart", "/api/camera/arm", "/api/camera/capture", "/api/camera/record", "/api/camera/stop", "/api/camera/tilt"]);
const OWNED = new Set(["/api/camera/photo", "/api/camera/thumb"]);

let deps = { now: () => Date.now(), log: (l) => console.log(l), pics: path.join(HOME, "Pictures"), vids: path.join(HOME, "Videos"), onEnd: () => {} };
let cur = null;                     // {lsid, start, last, until}
export function init(d) { deps = { ...deps, ...d }; }
export function _reset() { cur = null; }
const say = (l) => { try { deps.log("lockcam: " + l); } catch { /* none */ } };

// The time in a camera file name (local time, as the camera module writes it), or null.
export function nameTime(name) {
  const m = NAME_RE.exec(String(name || ""));
  if (!m) return null;
  return new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]).getTime();
}
function finish(reason) {
  cur = null;
  say("session ended (" + reason + ")");
  try { deps.onEnd(reason); } catch { /* the camera stops on its own when the stream goes */ }
}
function live(now) {
  if (!cur) return null;
  if (now - cur.last > LIMITS.idleMs || now > cur.until) finish(now > cur.until ? "10 min" : "idle");
  return cur;
}
export const active = () => !!live(deps.now());

export function start({ locked, fromLocker } = {}) {
  if (!locked) return { ok: false, code: "unlocked", error: "the phone is not locked: use the Camera app" };
  if (!fromLocker) { say("start refused: not the lock screen"); return { ok: false, code: "caller", error: "only the lock screen can open the locked camera" }; }
  const now = deps.now();
  cur = { lsid: crypto.randomBytes(18).toString("base64url"), start: now, last: now, until: now + LIMITS.maxMs };
  say("session started");
  return { ok: true, lsid: cur.lsid, until: cur.until, idleMs: LIMITS.idleMs };
}
// end(reason): the server (lock, unlock). end(reason, lsid): a caller, which must hold the session's id.
export function end(reason = "closed", lsid) {
  if (!cur || (lsid !== undefined && !sameSid(lsid))) return { ok: true, ended: false };
  finish(reason);
  return { ok: true, ended: true };
}
function sameSid(a) {
  if (!cur || typeof a !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(cur.lsid);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function owns(name, pending = false) {
  const t = nameTime(name);
  if (t === null || !cur || t < cur.start - LIMITS.graceMs || t > deps.now() + LIMITS.graceMs) return false;
  if (pending) return true;                                  // a burst still being merged: no file yet, its name is fresh
  try {
    const f = path.join(name.startsWith("VID_") ? deps.vids : deps.pics, path.basename(name));
    return fs.statSync(f).mtimeMs >= cur.start - LIMITS.graceMs;
  } catch { return false; }
}

// For server.mjs's lockRefuses while locked: null when this module has no say (not a camera route, or the phone is
// unlocked), else {allow: bool, reason}. A refused camera route answers 423 like any locked route.
export function decide({ p, locked, lsid, name, pending } = {}) {
  if (!locked || !p || !p.startsWith("/api/camera/")) return null;
  if (p === "/api/camera/locked/start" || p === "/api/camera/locked/end") return { allow: true, reason: "session route" };
  const now = deps.now();
  const s = live(now);
  if (!s || !sameSid(lsid)) return { allow: false, reason: s ? "wrong session" : "no session" };
  if (p === "/api/camera/locked/photos" || p === "/api/camera/locked/ping") { s.last = now; return { allow: true, reason: "session" }; }
  if (ALLOW.has(p)) { if (p !== "/api/camera/stream" && p !== "/api/camera/status") s.last = now; return { allow: true, reason: "session" }; }
  if (OWNED.has(p)) return owns(name, !!(pending && pending.includes(name))) ? { allow: true, reason: "own shot" } : { allow: false, reason: "not taken in this session" };
  return { allow: false, reason: "not on the lock screen" };
}

// This session's shots, newest first (also the burst names still being merged: the caller passes them).
export function ping(lsid) { if (!live(deps.now()) || !sameSid(lsid)) return { ok: false, code: "session" }; cur.last = deps.now(); return { ok: true }; }
export function photos(lsid, pending = []) {
  if (!live(deps.now()) || !sameSid(lsid)) return { ok: false, code: "session" };
  const out = [];
  for (const [dir, video] of [[deps.pics, false], [deps.vids, true]]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* none yet */ }
    for (const n of names) if (owns(n) && (n.endsWith(".mp4") === video)) out.push({ name: n, video });
  }
  for (const n of pending) if (owns(n, true) && !out.some((x) => x.name === n)) out.push({ name: n, video: false, pending: true });
  out.sort((a, b) => (a.name.slice(4) < b.name.slice(4) ? 1 : -1));
  return { ok: true, items: out.slice(0, 50) };
}
