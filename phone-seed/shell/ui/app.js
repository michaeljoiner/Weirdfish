// Home screen logic. Plain ES module, no dependencies.
// Sections: helpers, gestures, status, apps, agents, transcript,
// composer, keyboard, app overlay, switcher, lock, live events, start.
// Performance rules: no idle timers or animation loops (one timeout per minute for the
// clock, one 30 s refresh while the page is visible, a 1 s timer only while an agent turn
// runs); animate transform and opacity only; will-change only while something moves.
// Haptics: haptic(name) plays a pattern (tick, tap, click, press, thud, success, warning,
// error, notify) through POST /api/haptic; fire and forget.
// Settings lives in settings.js.
// Navigation is gestures only (no back/home buttons).

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// ---------- helpers ----------
// Reduce motion: localStorage "reduceMotion" = "1" sets html[data-rm="1"] (style.css, motionOff() below).
// Settings can call window.setReduceMotion(true|false). The OS setting prefers-reduced-motion also counts.
// The switch is mirrored to /api/appearance (reduceMotion): phone-shell reads it for the back arrow and Hyprland's
// animations, the overlay page reads it for the tray springs, agents can set it (issue #201).
function setReduceMotion(on, fromServer) {
  try { localStorage.setItem("reduceMotion", on ? "1" : "0"); } catch (e) { /* ignore */ }
  document.documentElement.dataset.rm = on ? "1" : "";
  if (!fromServer) api("/api/appearance", { reduceMotion: !!on }).catch(() => {});
}
window.setReduceMotion = setReduceMotion;
window.syncReduceMotion = (on) => { if (on !== (document.documentElement.dataset.rm === "1")) setReduceMotion(on, true); };
try { if (localStorage.getItem("reduceMotion") === "1") document.documentElement.dataset.rm = "1"; } catch (e) { /* ignore */ }
let lastTick = 0;
// A spring as a CSS linear() easing, so transitions and animations get spring physics and still run on the
// compositor. The value goes 0 -> 1; v0 is the start speed in 1/s (of the distance); k, c as in a mass-spring.
// Returns {css, ms}: the easing and the time until it has settled. Cached by rounded inputs.
const springCache = new Map();
function springEasing(v0, k, c) {
  k = k || 900; c = c || 48; v0 = Math.max(-4, Math.min(14, Math.round((v0 || 0) * 2) / 2));
  const key = k + "|" + c + "|" + v0;
  let hit = springCache.get(key);
  if (hit) return hit;
  const dt = 1 / 480, pts = [];
  let x = 0, v = v0, t = 0, settled = 0, end = 1.4;
  for (; t < 1.4; t += dt) {
    pts.push(x);
    v += (-k * (x - 1) - c * v) * dt;
    x += v * dt;
    if (Math.abs(x - 1) < 0.002 && Math.abs(v) < 0.05) { if (++settled > 8) { end = t; break; } } else settled = 0;
  }
  const n = 40, out = [];
  for (let i = 0; i < n; i++) out.push(+pts[Math.min(pts.length - 1, Math.round(i * (pts.length - 1) / (n - 1)))].toFixed(4));
  out[n - 1] = 1;
  hit = { css: "linear(" + out.join(", ") + ")", ms: Math.max(120, Math.round(end * 1000)) };
  springCache.set(key, hit);
  return hit;
}
function haptic(pattern, test) {
  if (pattern === "tick") {            // selection ticks: at most one per 40 ms
    const n = performance.now();
    if (n - lastTick < 40) return;
    lastTick = n;
  }
  try {
    fetch("/api/haptic", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(test ? { pattern, test: true } : { pattern }),
    }).catch(() => {});
  } catch (e) { /* no haptics, no problem */ }
}

// The toast drops in and fades like #undo-toast (#147; it appeared and vanished through `hidden`): .show is the state,
// style.css keeps it drawn for the fade out. Reduce motion makes both instant.
let toastTimer;
const toastHide = () => $("toast").classList.remove("show");
function toast(msg) {
  if (/could not|failed|did not work|not available|unavailable/i.test(msg)) haptic("error");
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("has-act");
  t.hidden = false;
  let rm = false; try { rm = motionOff(); } catch (e) { /* a toast before motionOff is defined (start-up) */ }
  t.classList.toggle("instant", rm);
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(toastHide, 3000);
}
// A toast with an Undo button, up for 5 s (Remove folder, Remove from home screen: #146).
function undoToast(msg, undo) {
  toast(msg);
  const t = $("toast"), b = el("button", "toast-act", "Undo");
  b.type = "button";
  b.onclick = () => { haptic("tap"); clearTimeout(toastTimer); toastHide(); undo(); };
  t.append(b);
  t.classList.add("has-act");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(toastHide, 5000);
}
// Put a layout taken with HM.clone back (an Undo) and save it.
function restoreLayout(prev) { hs = prev; rebuildTiles(); render(hs, true); saveLayout(); }

// JSON fetch that throws on HTTP errors. Pass a body to POST.
async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error(path + " returned " + r.status);
  const text = await r.text();
  return text ? JSON.parse(text) : {};
}

function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, val);
  } catch (e) { /* storage unavailable */ }
  return null;
}

// Critically damped spring (stiffness 400, damping 38), integrated in small steps.
// Value, target and velocity (units per second) can be changed at any time, so a
// gesture can interrupt a running animation and hand over its velocity.
class Spring {
  constructor(v, eps) { this.v = v; this.t = v; this.vel = 0; this.eps = eps || 0.01; }
  set(v) { this.v = this.t = v; this.vel = 0; }
  to(t, vel) { this.t = t; if (vel !== undefined) this.vel = vel; }
  get rest() { return Math.abs(this.t - this.v) < this.eps && Math.abs(this.vel) < this.eps * 10; }
  step(dt) {
    const n = Math.max(1, Math.ceil(dt / 0.008)), h = dt / n;
    for (let i = 0; i < n; i++) {
      this.vel += (-400 * (this.v - this.t) - 38 * this.vel) * h;
      this.v += this.vel * h;
    }
    if (this.rest) { this.v = this.t; this.vel = 0; }
  }
}

// Frame probe for /api/ui-text (motionHome): mprobe(kind, ms, t0) watches requestAnimationFrame for ms
// (or until mpStop(kind)) after a motion starts and keeps, per kind, the frame count, the delay to the
// first frame (from t0, e.g. the touch event's timeStamp), the longest gap, the p95 gap and the frames
// over 12 ms. It runs only while a motion runs (capped at 5 s), so an idle page has no loop.
const motionStat = {};
const mpOn = new Map();
let mpRaf = 0;
function mpDone(p) {
  mpOn.delete(p.kind);
  const g = p.gaps.slice().sort((a, b) => a - b);
  motionStat[p.kind] = { frames: p.frames, ms: Math.round(p.last - p.t0), firstFrameMs: p.first, longestGapMs: g.length ? g[g.length - 1] : 0,
    p95GapMs: g.length ? g[Math.min(g.length - 1, Math.floor(g.length * 0.95))] : 0, over12: g.filter((x) => x > 12).length, gapsMs: p.gaps.slice(0, 80).join(" "), ...p.note };
}
function mpFrame(now) {
  mpRaf = 0;
  for (const p of [...mpOn.values()]) {
    if (!p.frames) p.first = Math.round(now - p.t0); else p.gaps.push(Math.round((now - p.last) * 10) / 10);
    p.frames++;
    p.last = now;
    if (now - p.t0 >= p.dur) mpDone(p);
  }
  if (mpOn.size) mpRaf = requestAnimationFrame(mpFrame);
}
// The probes run only when something reads them: for 15 min after a GET /api/ui-text (its "ui-dump" event arms them),
// or always with localStorage motionProbe=1. In normal use no motion pays for the extra frame loop (launch review).
// A test reads /api/ui-text once before the motion it measures.
let probeUntil = 0;
const probing = () => performance.now() < probeUntil || (() => { try { return localStorage.getItem("motionProbe") === "1"; } catch { return false; } })();
function mprobe(kind, dur, t0) {
  if (!probing()) return { kind, note: {}, gaps: [], frames: 0 };
  const now = performance.now();
  t0 = t0 && t0 <= now && now - t0 < 1000 ? t0 : now;
  const p = { kind, t0, last: t0, dur: Math.min(5000, dur || 5000), frames: 0, first: 0, gaps: [], note: {} };
  mpOn.set(kind, p);
  if (!mpRaf) mpRaf = requestAnimationFrame(mpFrame);
  return p;
}
function mpStop(kind) { const p = mpOn.get(kind); if (p) mpDone(p); }

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// The lock screen PIN is checked by the server through PAM (shell/lockpin.mjs, docs/SECURITY.md); the page keeps
// only whether one is set and its length (GET /api/security, the `security` event). The real lock screen is
// lock.html in phone-locker; this page's own #lock is the fallback behind it.
const ui = { pin: null, hideContent: false };
async function loadUi() {
  try {
    const r = await api("/api/security");
    ui.pin = r && r.pin && r.pin.set ? { len: r.pin.len, kind: r.pin.kind || (r.pin.len ? "digits" : "text") } : null;
    ui.hideContent = !!(r && r.hideContent);
  } catch (e) { /* old server */ }
}
const security = {
  has: () => !!ui.pin,
  len: () => (ui.pin ? ui.pin.len : 0),
  refresh: loadUi,
};

// The server only rewrites --accent. When the owner picks an accent the theme's
// --accent-text was not made for, pick black or white so buttons stay readable.
function fixAccentText() {
  const root = document.documentElement;
  root.style.removeProperty("--accent-text");
  const cs = getComputedStyle(root);
  const rgb = (h) => { const m = /^#([0-9a-f]{6})$/i.exec(h.trim()); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const acc = rgb(cs.getPropertyValue("--accent")), txt = rgb(cs.getPropertyValue("--accent-text"));
  if (!acc || !txt || ratio(acc, txt) >= 4.5) return;
  root.style.setProperty("--accent-text", ratio(acc, [0, 0, 0]) >= ratio(acc, [255, 255, 255]) ? "#000000" : "#FFFFFF");
}

const toMs = (t) => (typeof t === "number" ? (t < 1e12 ? t * 1000 : t) : Date.parse(t));

import { passcodeEntry } from "./passcode.js";
// a namespace (push review B4): the phone's clocks.js may be older than this file; a missing name must not stop the shell
import * as clocks from "./clocks.js";
import { createSettings } from "./settings.js";
import { createSearch } from "./search.js";
import { setPhoneName } from "/theme/name.js";     // the agent's name (#122): window.phoneName, <html data-name>, "phone-name"
import { createLibrary } from "./library.js";
import { glide as smGlide, fadeWith as smFade, stop as smStop, now as smNow, useProbeGate } from "./settings-motion.js";   // the confirm sheet's spring (#129)
useProbeGate(probing);          // Settings and chat frame probes only while probing (#169)
import { walk as uiWalk } from "/theme/ui-walk.js";       // what the screen shows, for /api/ui-text (board #77)
import { createChat } from "./chat.js";
import * as HM from "./homeedit.js";
import * as WS from "./widgetsize.js";      // the home widget size standard (#79, docs/WIDGETS.md)
import { createBackHint, backTracker, backSpeed, backStraight } from "./backhint.js";
import { applyAppearance, fitOverScrim, iconQuery, paintIcons, setWidgetTint, widgetWall } from "./customize.js";
import { solveLock, applyFit } from "./lockglass.js";
import { clock as clockHM, time as clockTime } from "./timefmt.js";   // 12 or 24-hour, Settings > Date & time (#150)

const ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  spin: '<svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 1-9 9"/></svg>',
  cloud: '<svg viewBox="0 0 24 24"><path d="M7.5 19h9a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A2.9 2.9 0 0 0 7.5 19z"/></svg>',
  terminal: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 10l3 2-3 2M12.5 15h4"/></svg>',
  browser: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/></svg>',
  files: '<svg viewBox="0 0 24 24"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="M3 10.5h18"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>',
  window: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>',
};

// ---------- gestures ----------
// Small pointer-event helper. Calls start(g), move(g), end(g, cancelled).
// g has dx, dy (distance from start), moved (true after 8 px), e (first event).
// The element is captured only after movement, so plain taps still click.
// Fingers whose lift never comes (2026-10-21): a gesture whose pointerup was lost (the page hid under the
// finger, an app was launched or the pointer capture went away) used to stay live until the next touch on the
// same element, so a half-open switcher, a moved page or a set tileHold stayed on screen and swallowed touches.
// Every live gesture sits in liveGestures; a new first finger anywhere (window, capture phase, so it runs before
// settings.js's own window listener and every element handler), the page going hidden, or the shell's
// phone-away (an app in front) ends them as cancelled. Emulated mouse events do not end a touch gesture.
const liveGestures = new Set();
function dropGestures(e) { for (const f of [...liveGestures]) f(e); }
window.addEventListener("pointerdown", (e) => { if (e.isPrimary && liveGestures.size) dropGestures(e); }, true);
document.addEventListener("visibilitychange", () => { if (document.hidden) dropGestures(null); });
window.addEventListener("phone-away", () => dropGestures(null));
// WebKitGTK follows every touch tap with an emulated mouse press and release (20 to 40 ms after the lift). That is
// the same finger, not a new gesture: started as one it unpressed the icon again and sent a second motion-prep
// inside the launch (issue #593, two prep datagrams per tap on the phone). A mouse pointerdown within 500 ms
// of a touch event is that echo and starts nothing; a real mouse (the harness) works as before.
let touchSeenAt = -1e9;
for (const t of ["pointerdown", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => { if (e.pointerType === "touch") touchSeenAt = performance.now(); }, true);
const mouseEcho = (e) => e.pointerType === "mouse" && performance.now() - touchSeenAt < 500;
function gesture(elem, h) {
  let g = null;
  const drop = (e) => {
    if (!g || (e && e.pointerType !== g.type)) return;
    const old = g;
    g = null;
    liveGestures.delete(drop);
    old.dt = performance.now() - old.t0;
    if (h.end) h.end(old, true);
  };
  elem.addEventListener("pointerdown", (e) => {
    if (mouseEcho(e)) return;
    // A new primary pointer means the old one is gone even if its pointerup never came (seen with
    // two quick touches in a row): end the old gesture as cancelled, or this helper stays stuck on it.
    if (g && e.isPrimary && e.pointerId !== g.id) { const old = g; g = null; liveGestures.delete(drop); old.dt = performance.now() - old.t0; if (h.end) h.end(old, true); }
    if (g || (h.filter && !h.filter(e))) return;
    g = { id: e.pointerId, type: e.pointerType, x0: e.clientX, y0: e.clientY, t0: performance.now(), dx: 0, dy: 0, moved: false, e };
    liveGestures.add(drop);
    if (h.start) h.start(g);
  });
  elem.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    g.dx = e.clientX - g.x0;
    g.dy = e.clientY - g.y0;
    g.ts = e.timeStamp;
    if (!g.moved && Math.hypot(g.dx, g.dy) > 8) {
      g.moved = true;
      try { elem.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    if (h.move) h.move(g);
  });
  const finish = (e, cancelled) => {
    if (!g || e.pointerId !== g.id) return;
    const done = g;
    g = null;
    liveGestures.delete(drop);
    done.dt = performance.now() - done.t0;
    if (h.end) h.end(done, cancelled);
  };
  elem.addEventListener("pointerup", (e) => finish(e, false));
  elem.addEventListener("pointercancel", (e) => finish(e, true));
}

// Home pill gesture zone, iOS style. A flick up (over 40 px) calls flick() on release. A slow
// drag up that pauses (170 ms with the finger moving under 6 px) once it is past 12% of the
// screen height calls hold() with a thud at that moment; so does a slow drag past 45% of the
// height. A fast drag never calls hold(), however far it goes, so a flick always means "home".
const PILL_FLICK = 40, PILL_PAUSE_MS = 170, PILL_STILL = 6, PILL_MIN = 0.12, PILL_FAR = 0.45, PILL_FAR_SPEED = 0.5;
// down(): at the finger-down (an app inside the page has the shell copy its view then, pageCapture).
function pillGesture(zone, flick, hold, side, filter, down) {
  gesture(zone, {
    filter,
    start(g) { g.hist = []; if (down) down(); },
    move(g) {
      if (g.fired) return;
      const now = performance.now();
      g.hist.push([now, g.dy]);
      while (g.hist.length > 2 && now - g.hist[0][0] > 90) g.hist.shift();
      const speed = Math.abs(g.dy - g.hist[0][1]) / Math.max(1, now - g.hist[0][0]);   // px per ms
      const up = -g.dy;
      const fire = () => { clearTimeout(g.timer); g.fired = true; haptic("thud"); hold(); };
      if (up < PILL_FLICK || up < Math.abs(g.dx) || up < window.innerHeight * PILL_MIN) {
        clearTimeout(g.timer); g.ax = undefined; return;
      }
      if (up > window.innerHeight * PILL_FAR && speed < PILL_FAR_SPEED) { fire(); return; }
      if (g.ax === undefined || Math.hypot(g.dx - g.ax, g.dy - g.ay) > PILL_STILL) {
        g.ax = g.dx; g.ay = g.dy;
        clearTimeout(g.timer);
        g.timer = setTimeout(fire, PILL_PAUSE_MS);
      }
    },
    end(g, cancelled) {
      clearTimeout(g.timer);
      if (!g.fired && !cancelled && g.dy < -PILL_FLICK) { haptic("tap"); flick(); }
      else if (!g.fired && !cancelled && side && Math.abs(g.dx) > 56 && Math.abs(g.dx) > Math.abs(g.dy) * 1.6) { haptic("tick"); side(g.dx); }
    },
  });
}

// ---------- status bar ----------
// Icons come from GET /api/status (battery, Wi-Fi signal) and GET /api/controls (Bluetooth,
// Do Not Disturb, cellular). Both refresh every 30 s while the page is visible, and on
// `controls` and notification events. The markup is only touched when it changed.
const state = { agent: "claude", agents: [], fresh: false, status: null, controls: null, firstStatus: true, openApp: null };

const SB = {
  bars: '<svg class="bars" viewBox="0 0 17 12"><rect x="0" y="8" width="3" height="4" rx="1"/><rect x="4.6" y="5.5" width="3" height="6.5" rx="1"/><rect x="9.2" y="3" width="3" height="9" rx="1"/><rect x="13.8" y="0" width="3" height="12" rx="1"/></svg>',
  wifi: (lv, cls) => '<svg class="wifi l' + lv + cls + '" viewBox="0 0 16 13"><path class="a3" d="M1 4.6a10 10 0 0 1 14 0"/><path class="a2" d="M3.3 7a6.6 6.6 0 0 1 9.4 0"/><path class="a1" d="M5.6 9.3a3.3 3.3 0 0 1 4.8 0"/><circle cx="8" cy="11.6" r="1.1"/></svg>',
  bt: (cls) => '<svg class="bt' + cls + '" viewBox="0 0 24 24"><path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/></svg>',
  moon: '<svg class="moon" viewBox="0 0 24 24"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg>',
  pin: '<svg class="pin" viewBox="0 0 24 24"><path d="M12 22s7-6.5 7-12a7 7 0 0 0-14 0c0 5.5 7 12 7 12zm0-9.2a2.8 2.8 0 1 1 0-5.6 2.8 2.8 0 0 1 0 5.6z"/></svg>',
  bolt: '<svg class="bolt" viewBox="0 0 24 24"><path d="M13.5 1.5L4.5 14h6l-1 8.5 9-12.5h-6z"/></svg>',
};

function wifiLevel(sig) { return sig >= 66 ? 3 : sig >= 40 ? 2 : sig >= 15 ? 1 : 0; }

function statusIcons(s, c) {
  let h = "";
  // No camera or microphone dots in the bar (owner, 2026-11-08); shell/privacy.mjs still tracks use (s.privacy).
  if (c && c.dnd) h += SB.moon;
  if (s.location && s.location.active) h += SB.pin;   // an app is using the location (shell/location.mjs)
  // no Bluetooth icon: iPhones and Pixels leave it out of the bar (owner, board #87); the control center shows it
  // Mobile network (shell/cellular.mjs, modem2): bars by signal and the network type, only with a SIM in (none: nothing)
  if (c && c.cellular && c.cellular.on) h += (c.cellular.tech && !(c.wifi && c.wifi.ssid) ? '<span class="sb-tech">' + c.cellular.tech + "</span>" : "")
    + SB.bars.replace('class="bars"', 'class="bars l' + (c.cellular.bars | 0) + (c.cellular.sim === false || c.cellular.simState === "pin" || c.cellular.simState === "puk" ? " nosim" : "") + '"');
  const wifiOn = c && c.wifi ? c.wifi.on !== false : true;
  if (wifiOn) h += s.wifi ? SB.wifi(wifiLevel(s.wifi.signal), "") : SB.wifi(0, " off");
  const b = s.battery;
  if (b) {
    const chg = b.status === "Charging";
    const low = b.capacity <= 15 && !chg;
    h += '<span class="pct" data-part="battery-percent">' + b.capacity + '</span><div data-part="battery" class="batt' + (low ? " low" : "") + (chg ? " chg" : "") + '"><div style="width:' + Math.max(4, b.capacity) + '%"></div>' + (chg ? SB.bolt : "") + "</div>";
  }
  return h;
}

let sbHtml = "";
function renderStatus() {
  const s = state.status || {};
  const html = statusIcons(s, state.controls);
  if (html !== sbHtml) {
    sbHtml = html;
    $("sb-right").innerHTML = html;
    $("lock-status").innerHTML = html;
  }
  const w = s.weather;
  const sw = $("sb-weather");
  sw.hidden = !w;
  // The glyph follows the sky (wxKind; the cloud when the server has no code, as from wttr.in), written only when the
  // glyph or the temperature changed (#147: every status render rewrote it, always as a cloud).
  const sbw = w ? (SBWX[wxKind(w.code, w.isDay === false)] || ICON.cloud) + w.temp + "°" : "";
  if (w && sbw !== sbWxHtml) { sbWxHtml = sbw; sw.innerHTML = sbw; }
  $("lock-weather").textContent = w ? w.temp + "° " + (w.text || "") : "";
  const n = s.unseen || 0;
  $("lock-unseen").hidden = n < 1;
  $("lock-unseen").lastChild.textContent = n + (n === 1 ? " agent" : " agents") + " finished while locked";
  renderCharge();
}

// Polling pauses while the page is hidden or the screen is off (screenOff is set when the
// power key locks the phone and cleared on the next touch, navigate or unlock event).
// The clock keeps its once-a-minute timeout while the page is visible.
// It is kept in sessionStorage ("phone-dark"), and phone-shell.py says it in the URL of a new web process (?boot=dark,
// index.html): a page loaded in the dark (a reload done while the screen was off, a shell restart) started as if lit and
// polled every 30 s until the next lock event or unlock (issue #573).
let screenOff = false;
try { screenOff = sessionStorage.getItem("phone-dark") === "1"; } catch (e) { /* no storage */ }
function noteDark(v) { try { if (v) sessionStorage.setItem("phone-dark", "1"); else sessionStorage.removeItem("phone-dark"); } catch (e) { /* no storage */ } }
// Always-on display: the power key left the panel lit but dim (POST /api/lock {"aod":true}).
// Counts as screen off for polling; one redraw per minute from tickClock, plus one on
// notification changes. aodTicks spaces the battery refresh (every 5 minutes).
let aodOn = false, aodNotifs = [], aodTicks = 0;
const idle = () => document.hidden || screenOff;
function setText(node, s) { if (node.textContent !== s) node.textContent = s; }
function pausePolling() { screenOff = true; noteDark(true); clearTimeout(refreshTimer); if (!aodOn) clearTimeout(clockTimer); syncTimer(); lockMediaStop(); quietForDark(); }
// Screen off: nothing on the page may keep WebKit's frame clock going (issue #1076: two display refreshes a second
// with the screen off and nothing moving, passcode's #105 audit). The dock's paused fade animation goes (wake() builds
// it again at the pager's place) and a focused text field lets go (its caret blinks twice a second).
function quietForDark() {
  if (dockAnim) { dockAnim.cancel(); dockAnim = null; dockOp = -1; }
  appWidgetsDark(true);
  const ae = document.activeElement;
  if (ae && ae !== document.body && /^(INPUT|TEXTAREA)$/.test(ae.tagName)) ae.blur();
}
function wake() {
  hideAod();
  if (!screenOff) return;
  screenOff = false;
  noteDark(false);
  if (!dockAnim) dockFade(pagerX);      // the fade quietForDark dropped
  appWidgetsDark(false);
  tickClock();
  refreshState();
  scheduleRefresh();
  syncTimer();
  lockRefresh();
  if (reloadPending) maybeReload();
}
// Touches do nothing under the always-on view (the power key or a tap wakes it, phone-shell.py).
document.addEventListener("pointerdown", () => { if (!aodOn) wake(); }, { capture: true, passive: true });

// Clock: one timeout aligned to the next minute, none while the page is hidden.
let clockTimer = 0;
function tickClock() {
  clearTimeout(clockTimer);
  const d = new Date();
  // 12-hour without AM/PM as on iOS (6:28), or 24-hour (18:28) with Settings > Date & time (timefmt.js, #150).
  const hm = clockHM(d);
  setText($("sb-time"), hm);
  setText($("lock-clock"), hm);
  setText($("lock-date"), d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }));
  if (aodOn) {
    renderAod(hm, d);
    // Battery changes slowly: a status read every fifth minute, not every minute.
    if (++aodTicks % 5 === 0) pollStatus().then(() => renderAod(hm, d));
  }
  chat.tickTimer();
  burnShift(d);
  wxMinute();
  // None with the screen off unless the always-on view shows the clock (#147: it ran all night); wake() and showAod()
  // start it again.
  if (!document.hidden && (!screenOff || aodOn)) clockTimer = setTimeout(tickClock, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50);
}
// The 24-hour setting changed (timefmt.js setClock24): redraw now, not at the next minute.
document.addEventListener("clock24", () => { tickClock(); if (clkEl && clkEl.isConnected) tickClockWidget(); });
// OLED burn-in (native-shell lane): the status bar and the home pills sit 1 CSS px (2.4 panel px)
// off their place in a 9-step loop, one step every 2 minutes, same loop as phone-shell.py
// BURN_STEPS. Rides on the minute tick; writes only when the step changes.
const BURN_STEPS = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
let burnStep = -1;
function burnShift(d) {
  const i = Math.floor(d.getTime() / 120000) % BURN_STEPS.length;
  if (i === burnStep) return;
  burnStep = i;
  const v = BURN_STEPS[i][0] + "px " + BURN_STEPS[i][1] + "px";
  // #167: only what is drawn moves (the bar's text and icons, the pills), not the bars themselves: with an app open they
  // are filled with its colour and a 1 px shift of the whole bar showed the wallpaper as a line down one edge.
  for (const id of ["statusbar", "indicator", "homebar", "lock-indicator"]) { const n = $(id); if (n) n.style.setProperty("--burn", v); }
}

// Session timer: a 1 s interval only while an agent turn is running and the page is visible.
let timerInt = 0;
function syncTimer() {
  const want = chat.running() && !idle();
  if (want && !timerInt) timerInt = setInterval(() => chat.tickTimer(), 1000);
  else if (!want && timerInt) { clearInterval(timerInt); timerInt = 0; }
}

async function pollStatus() {
  try {
    const asked = performance.now();
    state.status = await api("/api/status");
    chat.statusAgent(state.status.agent);
    lockAfterRestart(state.status, asked);
    // The server is locked and the page is not (first load, or a phone-server restart with a PIN,
    // issue #191): show the lock. An answer to a request sent before the last unlock finished is stale.
    if (state.status.locked && !lock.classList.contains("show") && !unlocking && asked > seenDone) { await uiReady; showLock(true); }
    // A lock put back by a reload (bootLock) that the server no longer has: it was unlocked meanwhile.
    if (bootLock && asked > seenDone) { bootLock = false; if (!state.status.locked && lock.classList.contains("show") && !unlocking) lockNoSlide(hideLock); }
    state.firstStatus = false;
    renderStatus();
    renderBatteryWidget();
  } catch (e) { /* offline: keep last values */ }
}
async function pollControls() {
  try { state.controls = await api("/api/controls"); renderStatus(); } catch (e) { /* keep last values */ }
}

let refreshTimer = 0, lastRefresh = 0;
async function refreshState() {
  lastRefresh = Date.now();
  await Promise.all([pollStatus(), pollControls()]);
}
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (idle()) return;
  refreshTimer = setTimeout(async () => {
    if (!state.openApp && !settings.isOpen() && !lock.classList.contains("show")) await refreshState();
    scheduleRefresh();
  }, 30000);
}
// Refresh when the owner comes back to the home screen after a while.
function refreshIfStale() { if (Date.now() - lastRefresh > 10000) refreshState(); }

document.addEventListener("visibilitychange", () => {
  // The shrink starts once Hyprland's 220 ms crossfade into home is over: the page's frames during the
  // fade were not on screen, so a shrink started at once was seen only from 3/4 done, or not at all
  // (2026-10-19 recordings). The app fades into the full ghost, then the ghost goes into the icon.
  if (!document.hidden && arrivePending) { clearTimeout(arriveTimer); arriveTimer = setTimeout(arriveHome, sw ? 0 : 240); }
  if (document.hidden) { clearTimeout(clockTimer); clearTimeout(refreshTimer); syncTimer(); lockMediaStop(); return; }
  if (aodOn) { tickClock(); return; }       // visible again under the always-on view: stay quiet
  screenOff = false;
  noteDark(false);
  if (!dockAnim) dockFade(pagerX);      // the fade quietForDark dropped
  appWidgetsDark(false);
  tickClock();
  refreshState();
  scheduleRefresh();
  syncTimer();
  lockRefresh();
  if (reloadPending) maybeReload();
});

// ---------- apps page ----------
// App icons are raster images served by GET /api/appicon (shell/icons.mjs), never SVG strings.
// appIcon(spec) builds the element; other sections may call it. spec fields:
//   stock: "files"      stock image theme/icons/files.png (+ files-mono.png for themed icons)
//   app: "<app id>"     an apps/<id> manifest (stock:, own image, iconName, or .desktop icon)
//   cls: "<class>"      a window class / app id: the app's own icon from its .desktop file
//   name: "<icon name>" a freedesktop icon name
//   letter: "T"         what to draw when no image loads (default: first letter of label)
//   own: true|false     full-bleed image the shell clips to the icon shape (stock, own files);
//                       false: a third-party icon drawn as it is (default: true for stock/app)
//   fb: "browser"       stock image to try when the app has no icon of its own (default: app)
//   mono: true          probe for a "-mono" variant for themed icons
//   size: 60            logical px (default 60); "small" uses 44
// Missing image: falls back to the generic app.png, then to a first-letter tile.
function appIcon(spec, small) {
  const px = small ? 44 : 60;
  const box = el("div", "app-icon" + (small ? " small" : ""));
  const own = spec.own != null ? spec.own : !!(spec.stock || spec.app);
  box.classList.add(own ? "own" : "ext");
  const q = (extra) => {
    const p = new URLSearchParams();
    if (spec.stock) p.set("app", "stock:" + spec.stock);
    else if (spec.app) p.set("app", spec.app);
    else if (spec.cls) p.set("class", spec.cls);
    else if (spec.name) p.set("name", spec.name);
    p.set("size", String(spec.size || 128));
    for (const k in extra || {}) p.set(k, extra[k]);
    return "/api/appicon?" + p;
  };
  const letter = () => {
    box.classList.remove("loading");
    box.classList.add("letter");
    box.textContent = (spec.letter || spec.label || "?").trim().charAt(0).toUpperCase() || "?";
  };
  if (!(spec.stock || spec.app || spec.cls || spec.name)) { letter(); return box; }
  const img = new Image(px, px);
  img.decoding = "async";
  img.draggable = false;
  img.alt = "";
  box.classList.add("loading");
  // Tries the image, then the freedesktop name, then the stock fallback (default: the generic
  // app.png), then the letter tile.
  const tries = [q()];
  if (spec.cls && spec.name) tries.push("/api/appicon?name=" + encodeURIComponent(spec.name) + "&size=" + (spec.size || 128));
  if (spec.stock !== "app") tries.push("/api/appicon?app=stock:" + (spec.fb || "app"));
  let stage = 0;
  // data-u keeps the plain url: restyleIcons() (customize.js) re-points it when the icon style changes.
  let plain = false, again = false;
  const setSrc = (u) => { img.dataset.u = u; img.src = u + (plain ? "" : iconQuery()); };
  img.onload = () => { box.classList.remove("loading"); };
  // A failed styled icon (first render still running, server restart) is retried once, then the plain
  // icon is tried, then the next fallback; the letter tile re-tries when the page shows again or the style changes.
  img.onerror = () => {
    if (!plain && !again && iconQuery()) { again = true; setTimeout(() => setSrc(tries[stage]), 700); return; }
    if (!plain && iconQuery()) { plain = true; setSrc(tries[stage]); return; }
    plain = false; again = false;
    if (++stage < tries.length) setSrc(tries[stage]);
    else { img.remove(); letter(); }
  };
  box._again = () => {
    if (!box.classList.contains("letter")) return;
    box.classList.remove("letter"); box.textContent = ""; box.classList.add("loading");
    stage = 0; plain = false; again = true; box.append(img); setSrc(tries[0]);
  };
  setSrc(tries[0]);
  box.append(img);
  return box;
}

// How a manifest from /api/apps draws its icon.
function manifestIconSpec(m) {
  const ic = typeof m.icon === "string" ? m.icon : "";
  const file = /\.(png|webp|jpe?g|gif|ico|svg)$/i.test(ic);
  const own = ic.startsWith("stock:") || file;
  if (m.desktop) return { app: m.id, own: false, label: m.name };
  if (own) return { app: m.id, own: true, mono: !!m.iconMono, label: m.name };
  if (m.iconName || m.class) return { app: m.id, own: false, label: m.name };   // the app's own icon
  return { label: m.name };                                                       // legacy emoji: letter tile
}

const BUILTINS = [
  { name: "Terminal", spec: { stock: "terminal" }, target: "terminal", info: "Foot terminal" },
  // The Chromium logo before /api/browser answers (it is the default browser); the stock compass only if that icon is missing.
  { name: "Browser", spec: { name: "chromium", own: false, fb: "browser", label: "Browser" }, target: "browser", info: "Web browser" },
  { name: "Files", spec: { stock: "files" }, target: "files", info: "Files (Nautilus)" },
  { name: "Settings", spec: { stock: "settings" }, target: "settings", info: "Wi-Fi, Bluetooth, display, themes and more" },
];

const STORE_KEYS = ["desktop:io.github.kolunmi.Bazaar", "desktop:org.gnome.Software"];   // the app store, best first

let browserInfo = null;     // GET /api/browser: the default browser (its own icon on the Browser tile)

// ---------- apps pages: fixed grid, no scrolling, drag and drop ----------
// Page order is [Agents][Apps 1][Apps 2]... Each app page is a grid of cells, 4 columns by measure().rows
// (the pager height minus the paddings over the cell height at the current --u / --t scale). The layout
// model lives in homeedit.js (HM): every app or folder sits in one cell and empty cells stay empty, like
// iOS 18 and Android; nothing packs the grid. Tiles are placed with grid-area (row / column), so a drop
// changes a few grid-area values, never the flow. There is no "Add site" tile any more (owner 2026-10-21: no
// + icon on the home page; the browser's menu > Add to Home screen adds web apps). Empty pages are removed
// after an edit. The row count can change (display size, labels): the saved layout is placed again with its
// cells kept by row and column (homeedit.js load).
// Dock (2026-10-21): up to 4 apps in #dock (index.html, in #bottom under the page dots), the same tile buttons
// as the grid, placed by renderDock. It is outside the pager, so it stays still while the Apps pages swipe, and
// the pager is shorter by its height, so measure() fits the rows above it. It fades out on the Agents page
// (dockFade, from placePages). Press, launch, the long press menu and edit mode use the pager's gesture
// handlers (the same object is bound to #dock); a drag moves icons between the grid and the dock (dockHit).
// Drag (homeedit lane, 2026-10-19): long press lifts an icon (menu shown), moving starts the drag and edit
// mode. The icon is a clone in a fixed layer that follows the finger 1:1 (transform only); the original
// stays in the grid as an invisible placeholder in the cell it will land in. Resting on an empty cell
// moves the placeholder there and nothing else moves; resting on the edge of an occupied cell shifts the
// icons between it and the nearest empty cell (springs, FLIP from slot maths, no layout reads per frame).
// Resting on the middle of an icon for MERGE_MS makes a folder on drop; on a folder it adds to it, and
// resting on longer opens the folder and the drag goes on inside (spring loaded). Holding at the left or
// right edge for DRAG_EDGE_MS flips the page; past the last page a new empty page appears. Every drop is
// one POST of the whole layout (queued, in order); the server writes settings.json atomically.
let GRID_COLS = HM.COLS;     // 4, or 5 when the owner opts in (appearance.gridCols, setGridCols)
// The last width seen, so a 5-column phone reads its 5-column layout at boot instead of drawing 4 first.
try { if (localStorage.getItem("gridCols") === "5") { HM.setCols(5); GRID_COLS = 5; document.documentElement.dataset.gridCols = "5"; } } catch {}
const DRAG_EDGE_PX = 30, DRAG_EDGE_MS = 500, DRAG_EDGE_AGAIN_MS = 900, DRAG_START_PX = 10;   // again: next flip while still held at the edge
const tileCache = new Map();   // key -> {sig, btn}, so a reload does not rebuild unchanged icons
const tileByKey = new Map();   // key -> button (apps on pages and folders)
const appItems = new Map();    // appKey -> item, every app (also those inside folders and hidden ones)
let hs = HM.empty();           // the live layout (pages of cells, folders, hidden)
let savedLay = null;           // the layout as last read or saved; placed again when the row count changes
let defaultKeys = [];          // every app key in the default order (new apps are placed in this order)
let layoutOk = false;          // the app list loaded: only then may a layout be saved (no app is dropped by a failed fetch)
let needPlace = true;          // savedLay must be placed into hs at the next layoutPages
let appsReady = false;         // loadApps ran once (the grid can be built)
const dockEl = $("dock"), dockRow = $("dock-row");
let failedHint = null;

// Weather widget (owner, 2026-10-22). Data: GET /api/device/weather (the phone's place, owner's units). Since #79 it is a
// widget on the grid like the others (homeedit.js s.widgets); a layout saved before that has it at the top of Apps 1
// (the band's migration). WX_TOP: the grid's top padding in --u units, every page.
const WX_TOP = 50;
// Material 3 Expressive look (owner, 2026-10-29): a big rounded tonal card, a bold temperature, the condition as an
// inline glyph (the same shapes as the assistant's weather card) on a scalloped "cookie" in the accent tone.
// The status bar's small line glyphs, one per wxKind (the 24 px stroke style of ICON).
const SBWX = {
  sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4"/></svg>',
  moon: '<svg viewBox="0 0 24 24"><path d="M15 4a8 8 0 1 0 5 13.5A7 7 0 0 1 15 4z"/></svg>',
  partly: '<svg viewBox="0 0 24 24"><path d="M8 4v1.5M3.5 8.5H2M4.6 5.1l1 1M12 8.5a4 4 0 0 0-7.4-1.4"/><path d="M8.5 20h8a3.2 3.2 0 0 0 .4-6.4 4.6 4.6 0 0 0-8.8 1.1A2.7 2.7 0 0 0 8.5 20z"/></svg>',
  cloud: ICON.cloud,
  fog: '<svg viewBox="0 0 24 24"><path d="M7.5 14h9a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A2.9 2.9 0 0 0 7.5 14z"/><path d="M5 18h14M8 21h8"/></svg>',
  rain: '<svg viewBox="0 0 24 24"><path d="M7.5 15h9a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A2.9 2.9 0 0 0 7.5 15z"/><path d="M9 18l-1 3M13 18l-1 3M17 18l-1 3"/></svg>',
  snow: '<svg viewBox="0 0 24 24"><path d="M7.5 15h9a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A2.9 2.9 0 0 0 7.5 15z"/><path d="M8.5 19h.01M12 21h.01M15.5 19h.01" stroke-width="2.6"/></svg>',
  storm: '<svg viewBox="0 0 24 24"><path d="M7.5 15h9a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A2.9 2.9 0 0 0 7.5 15z"/><path d="M12.5 15l-2 3.5h3l-2 3.5"/></svg>',
};
let sbWxHtml = "";
const wxSun = '<circle class="wx-sun" cx="24" cy="24" r="9"/><g class="wx-rays">' +
  [0, 45, 90, 135, 180, 225, 270, 315].map((a) => `<line x1="24" y1="6" x2="24" y2="10" transform="rotate(${a} 24 24)"/>`).join("") + "</g>";
const wxCloud = (x = 0, y = 0, cls = "wx-cloud") => `<path class="${cls}" transform="translate(${x} ${y})" d="M14 36h20a8 8 0 0 0 0-16 11 11 0 0 0-21-2A8 8 0 0 0 14 36z"/>`;
const WXG = {
  sun: wxSun, moon: '<path class="wx-sun" d="M30 8a14 14 0 1 0 10 22A12 12 0 0 1 30 8z"/>',
  partly: '<g transform="translate(-6 -6) scale(.8)">' + wxSun + "</g>" + wxCloud(2, 2),
  cloud: wxCloud(0, 0, "wx-cloud dim") + wxCloud(4, 4),
  fog: wxCloud(0, -4) + '<g class="wx-line"><line x1="10" y1="40" x2="38" y2="40"/><line x1="14" y1="45" x2="34" y2="45"/></g>',
  rain: wxCloud(0, -4) + '<g class="wx-drop"><line x1="17" y1="37" x2="15" y2="43"/><line x1="25" y1="37" x2="23" y2="43"/><line x1="33" y1="37" x2="31" y2="43"/></g>',
  snow: wxCloud(0, -4) + '<g class="wx-flake"><circle cx="16" cy="40" r="1.8"/><circle cx="24" cy="44" r="1.8"/><circle cx="32" cy="40" r="1.8"/></g>',
  storm: wxCloud(0, -4) + '<path class="wx-bolt" d="M25 34l-5 8h5l-3 7 8-10h-5l3-5z"/>',
};
function wxKind(code, night) {   // WMO code (Open-Meteo)
  if (code == null) return "cloud";
  if (code === 0 || code === 1) return night ? "moon" : "sun";
  if (code === 2) return "partly";
  if (code === 3) return "cloud";
  if (code === 45 || code === 48) return "fog";
  if (code >= 95) return "storm";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  return "rain";
}
let wxEl = null, wxAt = 0, wxBusy = false, wxIcon = "";
// Home widgets (#21; on the grid since #79, docs/WIDGETS.md): each widget covers a block of grid cells, small 2x2,
// medium 4x2 or large 4x4 (widgetsize.js), placed by the layout model (homeedit.js s.widgets) and saved with the layout
// (POST /api/apps/layout widgets). Built in: weather, clock, battery (one of each); an app's own widgets come from its
// manifest (one of each). Each is a .wslot in its page's grid (render) holding the card (.hw) and, in edit mode, a remove
// badge (.wrm) and a size handle (.wsz). Edit mode: hold to move, the badge removes, the handle picks a size; out of edit
// mode a hold opens the widget's menu. Edit mode > Widgets adds one (widgetGallery).
let clkEl = null, batEl = null, clkTimer = 0;
const wslotEls = new Map();         // widget id -> its slot
const WIDGET_NAMES = { weather: "Weather", clock: "Clock", battery: "Battery" };
const SIZE_LABEL = { small: "Small", medium: "Medium", large: "Large" };
function widgetName(w) {
  if (w.type !== "app") return WIDGET_NAMES[w.type] || "Widget";
  const sp = appWidgetSpec(w), a = appItems.get(w.app);
  return (sp && sp.name) || (a && a.name) || w.app;
}
// The sizes widget w may take: a built-in's own, or the ones its app's manifest declares (none when the app is gone).
const widgetSizes = (w) => WS.sizesOf(w, w.type === "app" ? appWidgetSpec(w) : null);
// The slot of widget w, its card inside (a card shows in one slot: a second widget of the same kind, which only an edit
// of settings.json makes, gets an empty card).
function widgetSlot(w, used) {
  let s = wslotEls.get(w.id);
  if (!s) {
    s = el("div", "wslot");
    s.dataset.part = "home-widget";               // mod hook (docs/MODS.md)
    const rm = el("button", "wrm"), sz = el("button", "wsz");
    rm.type = sz.type = "button";
    rm.tabIndex = sz.tabIndex = -1;
    rm.setAttribute("aria-label", "Remove widget");
    sz.setAttribute("aria-label", "Widget size");
    s.append(rm, sz);
    widgetTaps(s);
    wiggleVars(s, w.id);
    wslotEls.set(w.id, s);
  }
  let card = widgetEl(w.type, w.size, w);
  if (used.has(card)) card = s._dup || (s._dup = el("div", "hw hw-app-none", "Widget not available"));
  used.add(card);
  const old = s.querySelector(":scope > .hw");
  if (old !== card) { if (old) old.remove(); s.prepend(card); }
  s._w = w;
  s.dataset.size = w.size;
  s.classList.toggle("one-size", widgetSizes(w).length < 2);
  s.setAttribute("aria-label", widgetName(w) + " widget");
  return s;
}
// After a render (never during a drag): the cards' data, timers and frost follow the widgets now placed.
function widgetsAfter(st) {
  const ws = st.widgets || [], has = (ty) => ws.some((w) => w.type === ty);
  if (has("weather") && !wxAt && !wxBusy) loadWeather();
  if (has("clock")) tickClockWidget(); else { clearTimeout(clkTimer); clkTimer = 0; }
  if (has("battery")) renderBatteryWidget();
  const ids = new Set(ws.map((w) => w.id));
  for (const [id, s] of wslotEls) {
    if (!ids.has(id) && !s.isConnected) { wslotEls.delete(id); continue; }
    const n = s.querySelector(":scope > .hw-app");
    // a new size: the frame is told (widget-data carries the size) once it has its new box
    if (n && s.isConnected && n._sizeSig !== s.dataset.size) { n._sizeSig = s.dataset.size; requestAnimationFrame(() => postAppWidget(n)); }
  }
  widgetLive();
  wxFrost();
  if (has("weather")) fitGlance();
}
// Widget taps (issue #1045; owner 2026-11-07, the iOS and Android model): every widget belongs to an app and opens
// it. Weather opens at the widget's place (the phone's own, #place=here), the clock opens Clock, the battery Settings >
// Battery. A tap only: not a swipe of the page (10 px of travel), not a hold, not in edit mode.
const WIDGET_TAP = [[() => wxEl, { app: "weather", hash: "#place=here" }], [() => clkEl, { app: "clock" }], [() => batEl, { settings: "battery" }]];
function widgetTaps(band) {
  let p = null;
  band.addEventListener("pointerdown", (e) => { p = e.isPrimary ? { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId } : null; });
  band.addEventListener("pointermove", (e) => { if (p && e.pointerId === p.id && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) p = null; });
  band.addEventListener("pointercancel", () => { p = null; });
  band.addEventListener("pointerup", (e) => {
    const q = p;
    p = null;
    if (!q || e.pointerId !== q.id || editing || performance.now() - q.t > 500) return;
    const card = e.target && e.target.closest ? e.target.closest(".hw") : null;
    const spec = card && card.classList.contains("hw-app") ? card._spec : null;
    // #206: a widget's own button (the play/pause of now playing) takes the tap; the rest of the card opens the app
    if (spec && card._hot && card._hot.length) {
      const fr = card.querySelector("iframe"), b = fr ? fr.getBoundingClientRect() : null, x = b ? e.clientX - b.left : -1, y = b ? e.clientY - b.top : -1;
      const h = card._hot.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
      if (h) { haptic("tap"); runWidgetAction(card, h.id); return; }
    }
    const tap = spec && spec.tap && spec.tap.view === "app" && spec.tap.app === card.dataset.app ? spec.tap : null;
    const hit = tap ? [null, { app: tap.app, hash: typeof tap.link === "string" && tap.link ? "#" + tap.link : "" }] : card && WIDGET_TAP.find(([n]) => n() === card);
    if (!hit) return;
    if (!spec && !widgetContentHit(card, e.clientX, e.clientY)) return;     // #290: the empty card around the content
    const t = hit[1];
    haptic("tap");
    if (t.settings) { settings.open(t.settings); return; }
    const a = appItems.get(t.app);
    if (!a) { toast("No " + t.app + " app"); return; }
    appHash = t.hash || "";
    if (appHash) setTimeout(() => { appHash = ""; }, 4000);     // as search's launchAt: cleared if no open takes it
    launch(a, card);
  });
}
// #290 (owner, 2026-11-21): a built-in widget opens its app only when the tap lands on what it shows (its text, glyph,
// bar), not the empty card around it, as the weather glance has wide empty space right of its lines. The hit area is
// the union of the content's rects (text by Range, so a full-width line counts only as wide as its words; SVG and
// painted boxes whole), each clipped to the card, grown by WIDGET_SLOP and to at least WIDGET_MIN (a 44 px target).
// Read once per tap, never in a frame. App widgets keep their whole-card tap (their frame's content is not ours to read).
const WIDGET_SLOP = 8, WIDGET_MIN = 44;
function widgetContentRects(card) {
  const box = card.getBoundingClientRect(), out = [];
  const add = (r) => {
    const l = Math.max(r.left, box.left), t = Math.max(r.top, box.top), rt = Math.min(r.right, box.right), b = Math.min(r.bottom, box.bottom);
    if (rt > l && b > t) out.push({ left: l, top: t, right: rt, bottom: b });
  };
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) {
        if (!c.data.trim()) continue;
        const r = document.createRange();
        r.selectNodeContents(c);
        for (const x of r.getClientRects()) add(x);
        continue;
      }
      if (c.nodeType !== 1) continue;
      const cs = getComputedStyle(c);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
      if (c instanceof SVGElement || c.tagName === "IMG" || c.tagName === "CANVAS") { for (const x of c.getClientRects()) add(x); continue; }
      const bg = cs.backgroundColor;     // a painted box (the battery bar) is content too
      if (bg && bg !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(bg)) for (const x of c.getClientRects()) add(x);
      walk(c);
    }
  };
  walk(card);
  return out;
}
function widgetContentHit(card, x, y) {
  const rs = widgetContentRects(card);
  if (!rs.length) return true;      // nothing drawn yet (weather still loading): the card is all there is to tap
  const grow = (a, b) => { a -= WIDGET_SLOP; b += WIDGET_SLOP; const d = WIDGET_MIN - (b - a); return d > 0 ? [a - d / 2, b + d / 2] : [a, b]; };
  return rs.some((r) => { const [l, rt] = grow(r.left, r.right), [t, b] = grow(r.top, r.bottom); return x >= l && x <= rt && y >= t && y <= b; });
}
function widgetEl(type, size, w) {
  const n = type === "app" ? appWidgetEl(w) : type === "weather" ? weatherEl() : type === "clock" ? clockEl() : batteryEl();
  n.classList.toggle("small", size === "small");
  n.classList.toggle("large", size === "large");
  return n;
}
// ---- an app's own widget (#118, docs/DESIGN-SYSTEM.md section 7) ----
// The app declares it in manifest.json "widgets": [{id, name, size, page, data, app, tap}]. The shell draws the card (its
// glass, tint and grid size, as the built-in ones) and shows the app's page inside it in a frame that:
//  - runs in an opaque origin (sandbox="allow-scripts", no allow-same-origin): it gets no API token cookie and no
//    localStorage, so it can read nothing by itself;
//  - takes no touches (pointer-events: none): the card's tap opens the app at the widget's "tap" link, as weather does;
//  - gets its data from here by postMessage: the plate's text colours and font, and the app's own saved values for the
//    manifest's "data" keys ("<id>.<key>" in localStorage, which the shell shares with its apps), at load, when the app
//    saves one of them (the "storage" event), and at most every 10 minutes while the screen is on;
//  - is torn down while the screen is dark (quietForDark) and loaded again on wake.
const appWgEls = new Map();         // "app/widget" -> card
// An entry that breaks the standard (widgetsize.js specProblems: no sizes, no page, another app's tap) is refused: it is
// not offered and its card says "Widget not available" (#79).
const appWidgetSpec = (w) => { const a = appItems.get(w.app); const sp = WS.findSpec(a && a.app && a.app.widgets, w.widget); return sp && !WS.specProblems(sp, w.app).length ? sp : null; };
function appWidgetEl(w) {
  const key = w.app + "/" + w.widget;
  let n = appWgEls.get(key);
  const spec = appWidgetSpec(w);
  if (!n) {
    n = el("div", "hw hw-app");
    n.dataset.app = w.app; n.dataset.widget = w.widget;
    appWgEls.set(key, n);
  }
  const page = spec && typeof spec.page === "string" && /^[\w.-]+\.html$/.test(spec.page) ? spec.page : "";
  n.setAttribute("aria-label", (spec && spec.name) || w.app);
  if (!page) { if (!n.querySelector(".hw-app-none")) n.replaceChildren(el("div", "hw-app-none", "Widget not available")); n._src = ""; n._spec = null; return n; }
  const src = "/apps/" + encodeURIComponent(w.app) + "/" + page;
  let f = n.querySelector("iframe");
  if (!f) {
    f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-scripts");
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.title = (spec && spec.name) || w.app;
    f.addEventListener("load", () => postAppWidget(n));
    // a clear layer over the frame takes every touch in this page: over a cross-origin frame WebKit sent the shell only
    // a click (no pointer events), and the tap logic needs them to tell a tap from a page swipe (harness, 2026-11-08)
    n.replaceChildren(f, el("div", "hw-app-hit"));
  }
  n._src = src; n._spec = spec;
  if (!screenOff && f.getAttribute("src") !== src) f.setAttribute("src", src);
  return n;
}
function postAppWidget(n, noLoad) {
  const f = n && n.querySelector && n.querySelector("iframe");
  if (!f || !f.contentWindow || !n._spec || screenOff) return;
  const cs = getComputedStyle(n), root = getComputedStyle(document.documentElement);
  const data = {};
  for (const k of Array.isArray(n._spec.data) ? n._spec.data.slice(0, 8) : []) {
    if (typeof k !== "string" || !/^[\w.-]{1,40}$/.test(k)) continue;
    // a value over 8 KB is not sent (null): a widget shows a glance, and no refresh may post megabytes (ui's review)
    try { const v = localStorage.getItem(n.dataset.app + "." + k); data[k] = v == null || v.length > 8192 ? null : JSON.parse(v); } catch { data[k] = null; }
  }
  // the secondary lines are the card's text at 74 %, as on the built-in cards (the card tint keeps them at 3 : 1)
  const m = /rgba?\(([^)]+)\)/.exec(cs.color), rgb = m ? m[1].split(",").slice(0, 3).join(",") : null;
  const ink = { text: cs.color, dim: rgb ? "rgba(" + rgb + ",0.74)" : cs.color, accent: root.getPropertyValue("--accent").trim(), font: cs.fontFamily };
  // live values (#206): what the shell read from the server for the manifest's "sources"; a source that has no answer
  // yet is left out (undefined), one with nothing to show is null
  for (const s of widgetSourcesOf(n)) { const c = wsCache.get(s); if (c && "v" in c) data[s.slice(s.indexOf(".") + 1)] = c.v; }
  // the size (#79, docs/WIDGETS.md): the standard's name, its cells and the card's box in CSS px, so the page lays out
  // for it (a large card shows more, a small one only the glance)
  const slot = n.closest(".wslot"), size = (slot && slot.dataset.size) || "small", dm = WS.dims(size);
  try { f.contentWindow.postMessage({ type: "widget-data", ink, data, size, cols: dm.cols, rows: dm.rows, w: Math.round(n.clientWidth), h: Math.round(n.clientHeight) }, "*"); } catch { /* the frame went away */ }
  n._at = Date.now();
  if (!noLoad) loadWidgetSources(n);
}
window.addEventListener("message", (e) => {
  if (!e.data || (e.data.type !== "widget-ready" && e.data.type !== "widget-hot")) return;
  for (const n of appWgEls.values()) {
    const f = n.querySelector("iframe");
    if (!f || f.contentWindow !== e.source) continue;
    if (e.data.type === "widget-ready") { postAppWidget(n); continue; }
    // the frame says where its buttons are (its own CSS px); only ids the manifest's "actions" names, mapped to an
    // action in WIDGET_ACTIONS that the app may use, are kept
    const acts = n._spec && n._spec.actions && typeof n._spec.actions === "object" ? n._spec.actions : {}, may = widgetApiOf(n);
    n._hot = (Array.isArray(e.data.rects) ? e.data.rects : []).slice(0, 4).filter((r) => r && typeof r.id === "string" && Object.hasOwn(acts, r.id) && Object.hasOwn(WIDGET_ACTIONS, acts[r.id]) && may.includes(WIDGET_ACTIONS[acts[r.id]].api)
      && [r.x, r.y, r.w, r.h].every((v) => Number.isFinite(v) && v >= 0 && v < 2000)).map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h }));
  }
});
// ---- live widget data (#206) ----
// A widget page can read nothing itself (opaque origin, no cookie), and localStorage the app filled on its last open
// goes stale and is not shared once apps have their own origins (#135). So the shell reads for it: a manifest widget
// lists "sources" by name, the shell fetches the ones in this table that the app's manifest "api" allows, and posts the
// short answer with the other data (key: the part after the dot). Read only, a glance each. Refresh: at load, when the
// server says that kind of data changed, at most every 10 minutes otherwise; now playing follows the player's events.
const ymdMs = (s) => { const q = String(s).split("-").map(Number); return new Date(q[0], q[1] - 1, q[2]).getTime(); };
const mediaGlance = (m) => (m && (m.title || m.artist) ? { player: String(m.app || "").slice(0, 40), playing: m.playing === true, title: String(m.title || "").slice(0, 100), artist: String(m.artist || "").slice(0, 80) } : null);
const WIDGET_SOURCES = {
  "calendar.next": { api: "calendar", event: "calendar", get: async () => {
    const d = new Date(), from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const r = await api("/api/calendar/events?from=" + from + "&to=" + (from + 14 * 864e5));
    if (!r || !Array.isArray(r.events)) throw new Error("no events");
    const at = (e) => (e.allDay ? ymdMs(e.start) : e.start);
    return { at: Date.now(), days: 14, events: r.events.slice().sort((a, b) => at(a) - at(b)).slice(0, 12).map((e) => ({
      title: String(e.title || "").slice(0, 80), allDay: !!e.allDay, start: e.start, end: e.end,
      t: e.allDay ? "" : clockTime(e.start), t2: e.allDay ? "" : clockTime(e.end),
      color: /^#[0-9a-f]{6}$/i.test(e.color || "") ? e.color : "", location: String(e.location || "").slice(0, 60) })) };
  } },
  "notes.glance": { api: "notes", event: "notes", get: async () => {
    const r = await api("/api/notes/list");
    if (!r || r.ok === false || !Array.isArray(r.notes)) throw new Error("no notes");
    const by = (a, b) => (b.m || 0) - (a.m || 0), x = r.notes.filter((q) => q.pin).sort(by)[0] || r.notes.slice().sort(by)[0] || null;
    return { at: Date.now(), count: r.notes.length, note: x ? { title: String(x.title || "").slice(0, 80), preview: String(x.preview || "").slice(0, 400), pin: !!x.pin, m: x.m || 0 } : null };
  } },
  "media.now": { api: "media", event: "media", live: true, get: async () => mediaGlance((await api("/api/controls/media")).media) },
};
const WIDGET_ACTIONS = { "media.play-pause": { api: "media", run: () => api("/api/controls/media", { action: "play-pause" }) } };
const wsCache = new Map();          // source -> {at, v, p}: one read serves every card that shows it
const widgetApiOf = (n) => { const a = appItems.get(n.dataset.app); return a && a.app && Array.isArray(a.app.api) ? a.app.api : []; };
function widgetSourcesOf(n) {
  const l = n && n._spec && Array.isArray(n._spec.sources) ? n._spec.sources : [], may = l.length ? widgetApiOf(n) : [];
  return l.filter((s) => typeof s === "string" && Object.hasOwn(WIDGET_SOURCES, s) && may.includes(WIDGET_SOURCES[s].api)).slice(0, 4);
}
const widgetCardsOf = (s) => [...appWgEls.values()].filter((n) => n.isConnected && widgetSourcesOf(n).includes(s));
function loadWidgetSources(n, force) {
  for (const s of widgetSourcesOf(n)) {
    const c = wsCache.get(s) || {};
    if (c.p || (!force && c.at && Date.now() - c.at < 10 * 60 * 1000)) continue;
    const p = WIDGET_SOURCES[s].get().then((v) => ({ v }), () => null);
    wsCache.set(s, { ...c, p });
    p.then((r) => {
      // a failed read keeps the last value and is tried again a minute later (the minute tick)
      const next = r ? { at: Date.now(), v: r.v } : { at: Date.now() - 9 * 60 * 1000 };
      if (!r && "v" in c) next.v = c.v;
      wsCache.set(s, next);
      for (const m of widgetCardsOf(s)) postAppWidget(m, true);
    });
  }
}
let wsEvT = 0;
function widgetSourceEvent(ev) {
  if (!ev || typeof ev.type !== "string") return;
  if (ev.type === "media") {
    if (!widgetCardsOf("media.now").length) return;
    wsCache.set("media.now", { at: Date.now(), v: mediaGlance(ev.media) });
    for (const m of widgetCardsOf("media.now")) postAppWidget(m, true);
    return;
  }
  const hit = Object.keys(WIDGET_SOURCES).filter((s) => !WIDGET_SOURCES[s].live && WIDGET_SOURCES[s].event === ev.type);
  if (!hit.length) return;
  for (const s of hit) { const c = wsCache.get(s); if (c) c.at = 0; }        // stale: the next post reads again
  if (screenOff) return;
  clearTimeout(wsEvT);
  wsEvT = setTimeout(() => { for (const s of hit) for (const m of widgetCardsOf(s)) loadWidgetSources(m); }, 500);
}
function runWidgetAction(n, id) {
  const a = n._spec && n._spec.actions ? WIDGET_ACTIONS[n._spec.actions[id]] : null;
  if (!a || !widgetApiOf(n).includes(a.api)) return;
  a.run().then(() => setTimeout(() => loadWidgetSources(n, true), 400), () => toast("Could not control the player"));
}
// Now playing is live: while a card that shows it is on the page and the screen is on, the server follows the player
// (controls.mjs mediaWatch, holder "widget") and sends "media" events. Asked again every 5 minutes (the server lets go
// after 10 by itself), let go when the screen goes dark or the card is removed.
let wgWatch = false, wgWatchAt = 0;
function widgetLive() {
  const want = !screenOff && [...appWgEls.values()].some((n) => n.isConnected && widgetSourcesOf(n).some((s) => WIDGET_SOURCES[s].live));
  if (want === wgWatch && (!want || Date.now() - wgWatchAt < 5 * 60 * 1000)) return;
  wgWatch = want; wgWatchAt = Date.now();
  api("/api/controls/media-watch", { on: want, who: "widget" }).catch(() => {});
}
// an app saved one of its widget's values (apps share this origin, so the shell hears it): show it now
window.addEventListener("storage", (e) => {
  if (!e.key) return;
  for (const n of appWgEls.values()) if (n.isConnected && n._spec && e.key.startsWith(n.dataset.app + ".") && (n._spec.data || []).includes(e.key.slice(n.dataset.app.length + 1))) postAppWidget(n);
});
function appWidgetsDark(on) {
  if (on) { const c = wsCache.get("media.now"); if (c) c.at = 0; }       // no events while dark: read again on wake
  setTimeout(widgetLive, 0);                                            // after screenOff has its new value
  for (const n of appWgEls.values()) {
    const f = n.querySelector("iframe");
    if (!f) continue;
    if (on) { if (f.getAttribute("src") !== "about:blank") f.setAttribute("src", "about:blank"); }
    else if (n.isConnected && n._src && f.getAttribute("src") !== n._src) f.setAttribute("src", n._src);
  }
}
function clockEl() {
  if (!clkEl) {
    clkEl = el("div", "hw hw-clock");
    clkEl.setAttribute("aria-label", "Clock");
    clkEl.append(el("div", "hc-time"), el("div", "hc-date"));
  }
  return clkEl;
}
// The clock widget: written at each minute's turn (one timer, none while the widget is off the Home Screen).
function tickClockWidget() {
  clearTimeout(clkTimer);
  if (!clkEl || !clkEl.isConnected) { clkTimer = 0; return; }
  const d = new Date();
  const hm = clockHM(d);
  const day = d.toLocaleDateString("en-US", clkEl.classList.contains("small") ? { weekday: "short", month: "short", day: "numeric" } : { weekday: "long", month: "long", day: "numeric" });
  const a = clkEl.firstChild, b = clkEl.lastChild;
  if (a.textContent !== hm) a.textContent = hm;
  if (b.textContent !== day) b.textContent = day;
  clkTimer = setTimeout(tickClockWidget, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50);
}
function batteryEl() {
  if (!batEl) {
    batEl = el("div", "hw hw-batt");
    batEl.setAttribute("aria-label", "Battery");
    const top = el("div", "hb-top");
    top.append(el("div", "hb-pct"), el("div", "hb-state"));
    const bar = el("div", "hb-bar");
    bar.append(el("i"));
    batEl.append(top, bar, el("div", "hb-foot", "Phone"));
  }
  return batEl;
}
// From the status poll (renderStatus): the level, a bar and the charge state; nothing is written when nothing changed.
function renderBatteryWidget() {
  if (!batEl || !batEl.isConnected) return;
  const b = state.status && state.status.battery;
  const pct = b && Number.isFinite(+b.capacity) ? Math.round(+b.capacity) : null;
  const st = !b ? "" : b.status === "Full" ? "Charged" : b.status === "Charging" ? "Charging" : "";
  const sig = pct + "|" + st;
  if (batEl._sig === sig) return;
  batEl._sig = sig;
  batEl.querySelector(".hb-pct").textContent = pct == null ? "--" : pct + "%";
  batEl.querySelector(".hb-state").textContent = st;
  const i = batEl.querySelector(".hb-bar i");
  i.style.width = (pct == null ? 0 : pct) + "%";
  batEl.classList.toggle("low", pct != null && pct <= 20 && !st);
  batEl.classList.toggle("charging", !!st);
}
// The weather widget in Pixel's At a glance style (#94, the owner picked A of tmp/passcode/widget94): no card. The date,
// then the weather glyph, temperature and condition on one line, then the day's range and rain. Small: the date goes
// and the line carries the condition under it. The text is fitted to the wallpaper like the lock screen's clock
// (fitGlance below). The glyph is the widget's existing one, drawn in the text colour.
function weatherEl() {
  if (!wxEl) {
    wxEl = el("div", "home-weather");
    wxEl.setAttribute("aria-label", "Weather");
    const line = el("div", "wx-main"), sub = el("div", "wx-sub");
    line.innerHTML = `<svg class="wx wx-glyph" viewBox="0 0 48 48" aria-hidden="true"></svg>`;
    line.append(el("div", "wx-temp"), el("div", "wx-cond"));
    sub.append(el("span", "wx-scond"), el("span", "wx-hl"), el("span", "wx-rain"));
    wxEl.append(el("div", "wx-date"), line, sub);
    wxEl.classList.add("hw", "glance");
    setWxDate();
  }
  return wxEl;
}
function setWxDate() {
  const n = wxEl && wxEl.querySelector(".wx-date");
  const t = new Date().toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  if (n && n.textContent !== t) n.textContent = t;
}
// #94: the widget has no plate, so its lines are fitted to the wallpaper where Apps 1 rests, the way the lock screen fits
// its clock (lockglass.js solveLock: light or dark ink by the worst pixel under each line, the least soft shadow that
// reaches 4.5:1, 3:1 for the date, which is large text). Where colour and shadow cannot, the lock's dim veil from the
// No backdrop of any kind (owner, 2026-11-08: first a full-width dim band whose edge showed on a page swipe, then a dim
// box inside the widget, both refused): a line the fit cannot bring to its contrast keeps the fit's strongest shadow
// gets one stronger dark text-shadow (glanceHalo), Pixel style; no CSS filter anywhere on Home (hang suspect).
// Runs on a wallpaper, theme, layout or text change (customize.js setWidgetTint sends phone-widget-fit) and after the
// weather is written; nothing per frame.
let fitT = 0;
function fitGlance() {
  cancelAnimationFrame(fitT);
  fitT = requestAnimationFrame(async () => {
    const card = wxEl;
    if (!card || !card.isConnected || !card.classList.contains("glance")) return;
    const W0 = await widgetWall();
    if (!W0 || card !== wxEl || !card.isConnected) return;
    // where the card rests (its page moves by transform, which offsetLeft ignores), plus each line's place in the card
    let x0 = 0, y0 = 0;
    for (let n = card; n; n = n.offsetParent) { x0 += n.offsetLeft; y0 += n.offsetTop; }
    const rc = card.getBoundingClientRect();
    const items = [[".wx-date", 3], [".wx-main", 4.5], [".wx-sub", 4.5]].map(([q, min]) => {
      const real = card.querySelector(q);
      if (!real || !real.offsetWidth || getComputedStyle(real).display === "none") return null;
      const r = real.getBoundingClientRect(), left = x0 + r.left - rc.left, top = y0 + r.top - rc.top;
      const box = { left, top, right: left + r.width, bottom: top + r.height, width: r.width, height: r.height };
      return { el: { getBoundingClientRect: () => box }, real, min, kind: "text", group: "wx" };
    }).filter(Boolean);
    if (!items.length) return;
    const sol = solveLock(items, W0);
    // Pixel's At a Glance (owner 2026-11-08: "the white dropshadow doesn't look good"): white text with a dark shadow, or,
    // on a light wallpaper, dark text with no shadow at all. Never a light glow. Dark text only where it reads bare (the
    // solve's glow at most DARK_BARE); anything else is white, with the heavier dark halo where white came up short. The
    // solve reads each cell's brightest pixel, so a few stars in a night sky made it pick dark text (harness wall-read).
    const DARK_BARE = 0.1;
    const dark = sol.ok && sol.fits.every((f) => !f.light && f.s <= DARK_BARE);
    const white = !dark && sol.ok && sol.fits.every((f) => f.light);
    for (const f of sol.fits) {
      const el = f.item.real;
      if (dark) applyFit({ ...f, s: 0, item: { ...f.item, el } });
      else applyFit(white ? { ...f, item: { ...f.item, el } } : { ...f, light: true, color: "#ffffff", tint: false, item: { ...f.item, el } });
      glanceHalo(el, !dark, !(dark || white));
    }
    card.style.removeProperty("--wx-dim");
    card.dataset.fit = sol.ok ? "ok" : "halo";
  });
}
// One cheap shadow per line, nothing else (2026-11-08: the phone froze three times in 25 min from a minute after the
// layered halos and the glyph's drop-shadow filter arrived; the hang is a kernel GPU bug, this keeps Home off the
// suspect path): white text gets a single dark text-shadow, blur 3 px (4 px where it came up short), dark text none,
// and no CSS filter at all (the glyph goes without).
function glanceHalo(el, light, short) {
  el.style.setProperty("--fit-drop", "none");
  el.classList.toggle("wx-halo", !!short);
  el.style.setProperty("--fit-shadow", light ? (short ? "0 0 4px rgba(0,0,0,0.9)" : "0 1px 3px rgba(0,0,0,0.55)") : "none");
}
window.addEventListener("phone-widget-fit", fitGlance);
// The last appearance seen, without its widgets (onEvent). Seeded from the start-up GET (firstAppearance): left empty,
// the first echo after every page load ran warmPages and layoutPages for nothing (issue #850, 2026-11-03).
let lastApSig = "";
const apSigOf = (ap) => { const { type: _t, widgets: _w, themes: _th, ok: _o, error: _e, ...rest } = ap || {}; return JSON.stringify(rest); };
// ---- widget edits (#79): add, resize, remove; every one is a layout change (render, then saveLayout) ----
function widgetChanged(springId) {
  render(hs, true);
  widgetsAfter(hs);
  const s = springId && wslotEls.get(springId);
  if (s && !motionOff()) { const sp = SP_OPEN(); s.animate([{ transform: "scale(0.9)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }], { duration: ms(sp.ms), easing: sp.css }); }
  mprobe("widgets", 700);
  saveLayout();
}
function addWidgetNow(item) {
  if (!layoutOk) { toast("Apps are still loading; try again in a moment"); return; }
  const w = HM.addWidget(hs, item, onLib() ? 0 : page);
  if (!w) { toast("The home screen has no room for another widget"); return; }
  widgetChanged(w.id);
  if (w.p !== page) setPage(w.p, 300);
}
function resizeWidgetNow(id, size) {
  const w = HM.findWidget(hs, id);
  if (!w || w.size === size) return;
  if (!HM.resizeWidget(hs, id, size)) { toast("No room on this page for a " + SIZE_LABEL[size].toLowerCase() + " widget"); return; }
  widgetChanged(id);
}
function removeWidgetNow(id) {
  if (!HM.removeWidget(hs, id)) return;
  widgetChanged();
}
// A sheet in the confirm layer (as removeSheet): title, text, then the rows.
function widgetSheet(title, text) {
  closeAppMenu(true);
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  sheet.append(el("div", "c-title", title), el("div", "c-text", text));
  return sheet;
}
// A tap on the badge in edit mode, or Remove widget in its menu: asks first (iOS does too).
function removeWidgetSheet(w) {
  haptic("tap");
  const sheet = widgetSheet("Remove " + widgetName(w) + "?", "The widget leaves the home screen. Edit home screen > Widgets adds it again.");
  const col = el("div", "rm-actions");
  const go = el("button", "st-btn danger big", "Remove widget");
  go.onclick = () => { haptic("tick"); hideConfirm(); removeWidgetNow(w.id); };
  const cancel = el("button", "st-btn link big", "Cancel");
  cancel.onclick = () => { haptic("tick"); hideConfirm(); };
  col.append(go, cancel);
  sheet.append(col);
  $("confirm").hidden = false;
}
// The size handle, or a size in the menu: the sizes the widget declares, each drawn as its block of cells.
function sizeShape(size) {
  const d = WS.dims(size), pic = el("div", "wsz-pic");
  pic.style.setProperty("--c", d.cols);
  pic.style.setProperty("--r", d.rows);
  for (let i = 0; i < d.cols * d.rows; i++) pic.append(el("i"));
  return pic;
}
function widgetSizeSheet(w) {
  haptic("tap");
  const sizes = widgetSizes(w);
  const sheet = widgetSheet(widgetName(w) + " size", sizes.length ? "Small is 2 by 2 icons, medium 4 by 2, large 4 by 4." : "This widget's app is not installed, so it has no sizes to pick from.");
  sheet.classList.add("wg-sheet");
  const row = el("div", "wsz-opts");
  for (const s of sizes) {
    const o = el("button", "wsz-opt" + (s === w.size ? " on" : ""));
    o.type = "button";
    o.dataset.size = s;
    o.setAttribute("aria-label", SIZE_LABEL[s]);
    o.append(sizeShape(s), el("div", "wgp-label", SIZE_LABEL[s]));
    o.onclick = () => { haptic("tick"); hideConfirm(); requestAnimationFrame(() => resizeWidgetNow(w.id, s)); };
    row.append(o);
  }
  sheet.append(row);
  const cancel = el("button", "st-btn link big", "Done");
  cancel.onclick = () => { haptic("tick"); hideConfirm(); };
  sheet.append(cancel);
  $("confirm").hidden = false;
}
// Edit mode > Widgets (#79): every widget on offer, the built-in ones and the apps' own (manifest "widgets" that meet the
// standard), each with a small picture and one button per size it declares. A pick closes the sheet and puts the widget
// at the top of the page on screen (the icons move down; homeedit.js addWidget). One of each: a widget already on the
// home screen is shown as added.
function widgetGallery() {
  closeAppMenu(true);
  haptic("tap");
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  sheet.classList.add("wg-sheet");
  const close = () => { sheet.classList.remove("wg-sheet"); hideConfirm(); };
  sheet.append(el("div", "c-title", "Widgets"), el("div", "c-text", "Pick a widget and its size. It goes at the top of this page; hold it to move it."));
  const temp = wxEl && wxEl.querySelector(".wx-temp") ? wxEl.querySelector(".wx-temp").textContent : "";
  const cond = wxEl && wxEl.querySelector(".wx-cond") ? wxEl.querySelector(".wx-cond").textContent : "";
  const d = new Date(), hm = clockHM(d);
  const b = state.status && state.status.battery, pct = b && Number.isFinite(+b.capacity) ? Math.round(+b.capacity) : null;
  const card = (type, name) => {
    const c = el("div", "wgp-card wgp-" + type);
    if (type === "app") c.append(el("div", "wgp-big wgp-app", name), el("div", "wgp-sub", "Widget"));
    else if (type === "weather") c.append(el("div", "wgp-big", temp || "--"), el("div", "wgp-sub", cond || "Weather"));
    else if (type === "clock") c.append(el("div", "wgp-big", hm), el("div", "wgp-sub", d.toLocaleDateString("en-US", { weekday: "long" })));
    else {
      const bar = el("div", "wgp-bar"), i = el("i");
      i.style.width = (pct == null ? 0 : pct) + "%";
      bar.append(i);
      c.append(el("div", "wgp-big", pct == null ? "--" : pct + "%"), bar);
    }
    return c;
  };
  const grid = el("div", "wgp-grid");
  const opt = (label, item, sizes) => {
    if (!sizes.length) return;
    const placed = (hs.widgets || []).some((w) => w.type === item.type && (item.type !== "app" || (w.app === item.app && appWidgetSpec(w) === appWidgetSpec(item))));
    const o = el("div", "wgp-opt" + (placed ? " on" : ""));
    o.setAttribute("role", "group");
    o.setAttribute("aria-label", label);
    o.dataset.type = item.type;
    if (item.app) o.dataset.app = item.app + "/" + item.widget;
    const pic = el("div", "wgp-pic");
    pic.append(card(item.type, label));
    const btns = el("div", "wgp-sizes");
    if (placed) btns.append(el("div", "wgp-added", "On your home screen"));
    else for (const s of sizes) {
      const sb = el("button", "wgp-size");
      sb.type = "button";
      sb.dataset.size = s;
      sb.setAttribute("aria-label", "Add " + label + ", " + SIZE_LABEL[s].toLowerCase());
      sb.append(sizeShape(s), el("span", "", SIZE_LABEL[s]));
      sb.onclick = () => { haptic("tick"); close(); requestAnimationFrame(() => requestAnimationFrame(() => addWidgetNow({ ...item, size: s }))); };
      btns.append(sb);
    }
    o.append(pic, el("div", "wgp-label", label), btns);
    grid.append(o);
  };
  for (const type of ["weather", "clock", "battery"]) opt(WIDGET_NAMES[type], { type }, WS.BUILTIN_SIZES[type].slice());
  // the apps' own widgets: only entries that meet the standard (appWidgetSpec refuses the rest)
  for (const [key, a] of appItems) {
    const ws = a && a.app && Array.isArray(a.app.widgets) ? a.app.widgets : [];
    for (const raw of ws.slice(0, 6)) {
      const sp = raw && appWidgetSpec({ app: key, widget: raw.id });
      if (sp) opt(sp.name || a.name, { type: "app", app: key, widget: sp.id }, WS.specSizes(sp));
    }
  }
  sheet.append(grid);
  const done = el("button", "st-btn link big", "Done");
  done.onclick = () => { haptic("tick"); close(); };
  sheet.append(done);
  $("confirm").hidden = false;
}
// A hold on a widget out of edit mode: its menu (as an icon's), Edit home screen, its other sizes, Remove widget.
function openWidgetMenu(slot) {
  const w = slot && slot._w && HM.findWidget(hs, slot._w.id);
  if (!w) return;
  showMenu(slot, slot.getBoundingClientRect(), (item) => {
    item("Edit home screen", "edit", () => setEditing(true));
    for (const s of widgetSizes(w)) if (s !== w.size) item(SIZE_LABEL[s], "size", () => resizeWidgetNow(w.id, s));
    item("Remove widget", "hide", () => removeWidgetSheet(w), "danger");
  });
}
async function loadWeather() {
  if (wxBusy) return;
  wxBusy = true;
  try {
    const w = await api("/api/device/weather");
    if (!w || !w.ok) throw new Error(w && w.error || "no weather");
    renderWeather(w);
    wxAt = Date.now();
  } catch (e) {
    if (wxEl) wxEl.querySelector(".wx-cond").textContent = "Weather unavailable";
    wxAt = 0;
  } finally { wxBusy = false; }
}
function renderWeather(w) {
  const c = w.current, d = (w.days || [])[0] || {}, deg = "°";
  // A line is written only when its text changed: a refresh with the same weather repaints nothing (issue #576).
  const q = (s, t) => { const n = wxEl.querySelector(s); if (n.textContent !== t) n.textContent = t; };
  const cond = c ? c.condition : (d.condition || "");
  q(".wx-temp", (c ? c.temperature : d.high) + deg);
  q(".wx-cond", cond);
  q(".wx-scond", cond);
  q(".wx-hl", "H " + d.high + "°  L " + d.low + "°");
  q(".wx-rain", "Rain " + (d.precipChance ?? 0) + "%");
  const g = WXG[wxKind(c ? c.code : d.code, c && c.isDay === false)];
  if (g !== wxIcon) { wxIcon = g; wxEl.querySelector(".wx-glyph").innerHTML = g; }
  setWxDate();
  fitGlance();
}
// Every 10 minutes while the screen is on (a failed load tries again a minute later). Rides on the minute tick
// (tickClock), which stops with the screen off: a 60 s interval of its own ran for ever (#147).
function wxMinute() {
  if (wxEl && wxEl.isConnected) setWxDate();
  if (Date.now() - wxAt > 10 * 60 * 1000 && wxEl && wxEl.isConnected && !idle()) loadWeather();
  if (!screenOff && !idle()) for (const n of appWgEls.values()) if (n.isConnected && Date.now() - (n._at || 0) > 10 * 60 * 1000) postAppWidget(n);
  if (!screenOff && !idle()) { for (const n of appWgEls.values()) if (n.isConnected) loadWidgetSources(n); widgetLive(); }
}
let gm = null;                 // grid metrics from measure()
let gmSig = "";
let editing = false;           // icon edit mode (wiggle)
let dnd = null;                // running drag on the home grid
let dropping = false;          // drop animation running
let tileHold = false;          // a lifted icon is under the finger (blocks the notification pull)
let pendingReload = false;     // loadApps asked for while a drag was running
let lastHold = 0;

const gridProbe = document.createElement("div");
gridProbe.setAttribute("aria-hidden", "true");
gridProbe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none";
gridProbe.innerHTML = '<i style="display:block;width:calc(100px * var(--u))"></i><i style="display:block;width:calc(100px * var(--t))"></i>';
document.body.append(gridProbe);

// Keyboard up on home (2026-10-21, issue #488): the shell shrinks the home window above the keys, and the grid
// used to lay out again with fewer rows (4 instead of 5), then back once the keyboard left. The grid keeps the rows
// of the full height window instead; the keyboard covers its bottom. kbShrunk: as style.css (min-aspect-ratio: 3/5),
// home is portrait, so only the keyboard makes the window this squat.
let vpW = window.innerWidth, vpH = window.innerHeight;
window.addEventListener("resize", () => { vpW = window.innerWidth; vpH = window.innerHeight; });
let gridFullH = 0;
function kbShrunk() { return vpW >= vpH * 0.6; }
// The home icon size in --u units (style.css html[data-icon-size]): its cell height and its centre for drops.
// With 5 columns (cells about 81 px wide on a 450 px screen) each size is a step smaller (style.css data-grid-cols).
// The size the owner picked (Settings > Appearance > Icon size) is the most an icon gets: measure() fits it to the
// column (owner 2026-11-18: "i dont want the app icons on grid to ever touch each other"), so iconUnits() is the
// fitted size once the grid has been measured.
const pickedIconUnits = () => (GRID_COLS === 5 ? ({ small: 46, large: 58 })[document.documentElement.dataset.iconSize] || 52
  : ({ small: 52, large: 68 })[document.documentElement.dataset.iconSize] || 60);
let icFitU = Infinity;
const iconUnits = () => Math.min(pickedIconUnits(), icFitU);
// Icon gap rule (owner 2026-11-18, as iOS and Pixel): between two icon boxes at least 18% of the icon and never under
// 12 px, so on a narrow column (Largest is 320 px wide, 69 px a column) the icon gets smaller instead of crowding.
// The largest icon i with i + max(0.18 i, 12) <= colW.
const ICON_GAP = 0.18, ICON_GAP_MIN = 12;
const iconFit = (colW, u) => (colW <= (ICON_GAP_MIN / ICON_GAP + ICON_GAP_MIN) * u ? colW - ICON_GAP_MIN * u : colW / (1 + ICON_GAP));
function measure() {
  const pg = $("pager"), W = pg.clientWidth;
  let H = pg.clientHeight;
  if (!kbShrunk()) gridFullH = H; else if (gridFullH > H) H = gridFullH;
  if (!W || !H) return null;
  const u = gridProbe.children[0].getBoundingClientRect().width / 100 || 1;
  const t = gridProbe.children[1].getBoundingClientRect().width / 100 || 1;
  const padX = 22 * u, padB = 12 * u, minGap = 18 * u, maxGap = 38 * u;
  // Every page has the same grid since #79 (widgets are grid items; before, Apps 1 had fewer rows under the widget band).
  // The ...2 fields stay for their readers and equal Apps 1's.
  const padT = WX_TOP * u, padT2 = padT;
  // Cell = 60 px icon + 8 px gap + one 12 px label line (line-height 1.25 = 15 px). The cell is as wide as its
  // column (colW), the icon is centered in it, so icon centers are colW apart and both side margins are
  // padX + colW / 2. Rows: as many as fit, then ONE gap for all of them. A widget spans whole cells and the gaps between.
  const names = document.documentElement.dataset.appNames !== "off";      // Settings > Appearance > Show app names
  const colW = (W - 2 * padX) / GRID_COLS;
  icFitU = Math.floor((iconFit(colW, u) / u) * 2) / 2;                       // half px steps, so the gap rule holds after rounding
  const icU = iconUnits();                                                   // Settings > Appearance > Icon size (52, 60 or 68), fitted
  const cellH = names ? (icU + 8) * u + 15 * t : (icU + 2) * u;
  const fit = (avail) => Math.max(1, Math.min(12, Math.floor((avail + minGap) / (cellH + minGap))));
  const gapOf = (avail, n) => (n > 1 ? Math.min(maxGap, (avail - n * cellH) / (n - 1)) : 0);
  const avail = H - padT - padB, avail2 = H - padT2 - padB;
  const rows = fit(avail), rows2 = fit(avail2);
  const gap = gapOf(avail, rows), gap2 = gapOf(avail2, rows2);
  // The rows the grid had before the dock took its height (style.css "dock"): the dock migration in HM.load
  // takes Apps 1's bottom row of that grid into the dock.
  const fullRows = fit(avail + dockEl.offsetHeight);
  // rows, padT, gap, cap: Apps 1 (the home page); rows2, padT2, gap2, cap2: Apps 2 and later. geo(p) picks one.
  return { u, t, padX, padT, colW, icU, cellH, rows, fullRows, gap, cap: rows * GRID_COLS, padT2, rows2, gap2, cap2: rows2 * GRID_COLS,
    sig: [W, H, u.toFixed(3), t.toFixed(3), names ? "n" : "0", icU, GRID_COLS].join("x") };
}
// Grid metrics of model page p (0 = Apps 1).
const geo = (p) => (p === 0 ? { padT: gm.padT, rows: gm.rows, gap: gm.gap, cap: gm.cap } : { padT: gm.padT2, rows: gm.rows2, gap: gm.gap2, cap: gm.cap2 });

const gridOf = (i) => pageEls[i].firstElementChild;
function newAppPage() {
  const s = el("section", (pageEls.length === 0 ? "page apage apage1" : "page apage") + (editing ? " wig" : ""));     // apage1: Apps 1, its own rows (style.css --pt1); wig: wiggles in edit mode
  const g = el("nav", "agrid");
  g.setAttribute("aria-label", "Apps");
  s.append(g);
  s.style.transform = "translate3d(" + (pageEls.length * (pageW || $("pager").clientWidth) - pagerX) + "px,0,0)";
  if (libEl && libEl.parentNode === track) track.insertBefore(s, libEl); else track.append(s);     // the App Library stays last

  pageEls.push(s);
  return s;
}
const placeCtx = (rows, firstRows, fullRows) => ({ known: (k) => appItems.has(k), defaults: defaultKeys, rows, firstRows, fullRows,
  libraryOnly: (k) => { const it = appItems.get(k); return !!(it && it.app && it.app.home === false); } });   // "home": false (manifest flag; no stock app uses it now)
const keyHash = (k) => { let h = 0; for (let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) | 0; return Math.abs(h); };

// Put a tile in grid page p (model index), cell i. Writes only what changed (counted in placeChanges for render).
let placeChanges = 0;
// A widget's slot spans its block (#79): from (row, col), its size's rows and cols.
function putWidget(s, w) {
  const g = gridOf(w.p), d = HM.widgetDims(w);
  if (s.parentNode !== g) { g.append(s); placeChanges++; }
  const a = (w.row + 1) + " / " + (w.col + 1) + " / span " + d.rows + " / span " + d.cols;
  if (s._area !== a) { s.style.gridArea = a; s._area = a; placeChanges++; }
  s._p = w.p; s._i = w.row * GRID_COLS + w.col;
}
function putTile(t, p, i) {
  const g = gridOf(p);
  if (t.parentNode !== g) { g.append(t); placeChanges++; }
  const a = ((i / GRID_COLS) | 0) + 1 + " / " + ((i % GRID_COLS) + 1);
  if (t._area !== a) { t.style.gridArea = a; t._area = a; placeChanges++; }
  t._p = p; t._i = i;
}
const slotXY = (i, p) => [(i % GRID_COLS) * gm.colW, Math.floor(i / GRID_COLS) * (gm.cellH + geo(p).gap)];     // cell i of page p, from its grid's top left

// Show layout st: every tile in its cell, one page element per page, the dock's tiles in the dock.
// anim: tiles that moved within the page on screen (or within the dock) spring from their old place (FLIP from slot maths).
// samePaint: skip the icon repaint (labels, glass plates) when no tile changed place, as when edit mode starts: it
// measured every label in the frame the wiggle starts (home lane, 2026-11-01).
function render(st, anim, samePaint) {
  const wasLib = onLib(), pc0 = placeChanges, pages0 = pageEls.length;
  const need = Math.max(1, st.pages.length, dnd ? page + 1 : 1);
  while (pageEls.length < need) newAppPage();
  while (pageEls.length > need) pageEls.pop().remove();
  const live = new Set(), moves = [];
  st.pages.forEach((pg, p) => pg.forEach((k, i) => {
    if (k == null) return;
    const t = tileByKey.get(k);
    if (!t) return;
    if (anim && t._p === p && t._i !== undefined && t._i !== i && p === page) moves.push([t, t._i, i]);
    putTile(t, p, i);
    live.add(t);
  }));
  const used = new Set();
  for (const w of st.widgets || []) {
    if (!pageEls[w.p]) continue;
    const s = widgetSlot(w, used), ni = w.row * GRID_COLS + w.col;
    if (anim && s._p === w.p && s._i !== undefined && s._i !== ni && w.p === page) moves.push([s, s._i, ni]);
    putWidget(s, w);
    live.add(s);
  }
  renderDock(st, anim);
  for (let i = 0; i < pageEls.length; i++) for (const c of [...gridOf(i).children]) if (!live.has(c) && c !== failedHint) { c.remove(); c._p = c._i = c._area = undefined; }
  if (!dnd) widgetsAfter(st);
  if (moves.length && !motionOff()) {
    const sp = SP_CLOSE();
    for (const [t, oi, ni] of moves) {
      const [ox, oy] = slotXY(oi, page), [nx, ny] = slotXY(ni, page);
      t.animate([{ transform: "translate3d(" + (ox - nx) + "px," + (oy - ny) + "px,0)" }, { transform: "translate3d(0,0,0)" }],
        { duration: ms(sp.ms), easing: sp.css, composite: "add" });
    }
  }
  if (wasLib) libFollow();
  buildDots(pageCount());
  const same = samePaint && placeChanges === pc0 && pageEls.length === pages0;
  if (!dnd && !same && typeof paintIcons === "function") paintIcons();   // glass plates and label colours follow the cells (customize.js, icons lane)
  if (!dnd && !same) fitNamesSoon();
  return moves.length;
}

// App names that are wider than their column (Largest display: 69 px columns, "Instagram", "Calculator") step down in
// size, to 85% at most, before the ellipsis takes the rest (scale2 2026-11-18). Once per layout or render, never during a
// drag: the sizes are cleared, every name is read in one pass, then the smaller ones are written in one pass.
let fitNamesRaf = 0;
function fitNamesSoon() { if (!fitNamesRaf) fitNamesRaf = requestAnimationFrame(() => { fitNamesRaf = 0; fitNames(); }); }
function fitNames() {
  const els = [...document.querySelectorAll("#pager .app-name, .fo-grid .app-name")];
  if (!els.length) return;
  for (const e of els) if (e.style.fontSize) e.style.fontSize = "";
  const cs = getComputedStyle(els[0]), pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const k = els.map((e) => { const cw = e.clientWidth - pad, sw = e.scrollWidth - pad; return cw > 0 && sw > cw + 0.5 ? cw / sw : 1; });
  els.forEach((e, i) => { if (k[i] < 1) e.style.fontSize = "calc(" + Math.max(0.85, k[i] - 0.004).toFixed(3) + " * 12px * min(var(--t), 1))"; });
}

// The dock: st.dock's tiles in order, packed and centered (iOS). Moves, adds and removals in the dock spring
// sideways from where they were (FLIP from dockX, no layout reads). Nothing here runs during a page swipe.
const dockX = (j, n) => (gm ? gm.colW : 0) * ((GRID_COLS - n) / 2 + j);      // icon j of n, px from the row's left
function renderDock(st, anim) {
  const n = st.dock.length, live = new Set(), moves = [];
  st.dock.forEach((k, j) => {
    const t = tileByKey.get(k);
    if (!t) return;
    if (anim && gm && t.parentNode === dockRow && t._dn !== undefined && (t._j !== j || t._dn !== n)) moves.push([t, dockX(t._j, t._dn) - dockX(j, n)]);
    const at = dockRow.children[live.size];
    if (at !== t) dockRow.insertBefore(t, at || null);
    t._j = j; t._dn = n; t._p = -1; t._i = undefined;
    live.add(t);
  });
  for (const c of [...dockRow.children]) if (!live.has(c)) { c.remove(); c._j = c._dn = undefined; }
  if (moves.length && !motionOff()) {
    const sp = SP_CLOSE();
    for (const [t, dx] of moves) t.animate([{ transform: "translate3d(" + dx + "px,0,0)" }, { transform: "translate3d(0,0,0)" }], { duration: ms(sp.ms), easing: sp.css, composite: "add" });
  }
  dockFrost();
}
// The dock's frost is the screen-sized blurred wallpaper shifted by the dock's own place (style.css --dkx, --dky),
// the way the glass icon plates are. background-attachment: fixed did the same with no code, but in WebKit it puts
// the whole page on the slow repaint path: page swipes fell from 8 ms to 30 ms frames (measured 2026-10-21).
// Offsets come from the offsetParent chain, so a transform in flight (the return-home zoom) does not skew them.
function dockFrost() {
  wxFrost();
  let x = 0, y = 0;
  for (let n = dockEl; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
  const sx = -x + "px", sy = -y + "px";
  if (dockEl.style.getPropertyValue("--dkx") !== sx) dockEl.style.setProperty("--dkx", sx);
  if (dockEl.style.getPropertyValue("--dky") !== sy) dockEl.style.setProperty("--dky", sy);
}
// The weather widget's frost with Liquid Glass on (style.css html[data-glass] .home-weather), placed the same way. Its
// page moves by transform, which offsetLeft ignores, so the frost lines up with the wallpaper where the page rests.
function wxFrost() {
  for (const s of wslotEls.values()) if (s.isConnected) frostCards(s);
}
function frostCards(box) {
  for (const c of box.querySelectorAll(":scope > .hw")) {
    let x = 0, y = 0;
    for (let n = c; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
    const sx = -x + "px", sy = -y + "px";
    if (c.style.getPropertyValue("--wxx") !== sx) c.style.setProperty("--wxx", sx);
    if (c.style.getPropertyValue("--wxy") !== sy) c.style.setProperty("--wxy", sy);
    setWidgetTint(c);
  }
}
// Agents page: the dock fades with the pager position (x 0 = Agents, pageW = Apps 1); opacity only while it shows
// (paintIcons measures the dock's glass icon plates where the dock is laid out, not where it is moved). Written only
// when the value changes: never during an Apps swipe.
// The opacity is a paused Web Animation scrubbed by its currentTime, which WebKit hands to the compositor: written
// as style.opacity, every step repainted the whole dock (18 to 20 dock paints per swipe, drag p95 17 to 22 ms against
// 9 to 10 between Apps pages; with the scrubbed animation 1 paint and p95 10 to 11 ms, issue #568, 2026-10-22).
// It stays between 0.001 and 0.999, never 0 or 1: WebKit paints nothing for a layer at opacity 0, and the animation at
// its very end (1) is finished and handed back from the compositor, so each drag between Agents and Apps 1 repainted
// the whole dock (its layer is 360x148 with the shadow) as it left or reached either end (issue #577).
// Faded out (under 2%) the same animation moves it a screen width to the right, so on the Agents page it takes no
// touches and the page under it does: a class with pointer-events none, toggled at 0.5, repainted the dock once per
// swipe between Agents and Apps 1 (issue #584). A transform in the animation is a compositor change too.
let dockOp = -1, dockAnim = null, dotsOp = -1;
let libBlurOp = -1;
function dockFade(x) {
  // and out again from the last Apps page to the App Library (full height, like Agents)
  const lx = libEl ? pageEls.length * pageW : Infinity;
  const f = pageW > 0 ? Math.max(0, Math.min(1, (lx - x) / pageW)) : !onLib() ? 1 : 0;
  const o = Math.min(0.999, Math.max(0.001, Math.round(f * f * 100) / 100));
  // The page dots go with the dock into the App Library: over its category boxes they only got in the way (owner
  // 2026-10-29). On the Agents side they stay.
  const lf = pageW > 0 ? Math.max(0, Math.min(1, (lx - x) / pageW)) : onLib() ? 0 : 1;
  const lo = Math.round(lf * lf * 100) / 100;
  if (lo !== dotsOp) { dotsOp = lo; const d = $("dots"); d.style.opacity = lo >= 1 ? "" : String(lo); d.style.visibility = lo > 0 ? "" : "hidden"; }
  // the App Library's blurred backdrop (#126) comes in as the dots go: one static image, its opacity only
  const bo = Math.round((1 - lf) * 100) / 100;
  if (bo !== libBlurOp) { libBlurOp = bo; const b = $("lib-blur"); if (b) { b.style.opacity = String(Math.min(0.999, bo)); b.style.visibility = bo > 0 ? "visible" : "hidden"; } }
  if (o === dockOp) return;
  dockOp = o;
  if (!dockAnim) {
    const away = "translate3d(100vw,0,0)", here = "translate3d(0,0,0)";
    dockAnim = dockEl.animate([{ offset: 0, opacity: 0, transform: away }, { offset: 0.015, opacity: 0.015, transform: away },
      { offset: 0.016, opacity: 0.016, transform: here }, { offset: 1, opacity: 1, transform: here }], { duration: 1000, fill: "both" });
  }
  if (dockAnim.playState !== "paused") dockAnim.pause();      // finished or cancelled by someone (a test tool): it must never run on its own clock
  dockAnim.currentTime = o * 1000;
}

// Build or rebuild the pages. Cheap when nothing changed.
function layoutPages(force) {
  if (!force && document.documentElement.classList.contains("kb")) return;
  const m = measure();
  if (!m || !appsReady) return;                        // not loaded yet
  if (!force && m.sig === gmSig) return;
  if (gm && (gm.rows !== m.rows || gm.rows2 !== m.rows2)) needPlace = true;
  gm = m;
  gmSig = m.sig;
  mark("layoutPages");
  if (dnd || dropping) return;                        // finished by the drop
  track.style.setProperty("--cellh", m.cellH + "px");
  track.style.setProperty("--rg", m.gap2 + "px");
  track.style.setProperty("--pt", m.padT2 + "px");
  track.style.setProperty("--rg1", m.gap + "px");
  track.style.setProperty("--pt1", m.padT + "px");
  track.style.setProperty("--px", m.padX + "px");
  document.documentElement.style.setProperty("--ic", m.icU * m.u + "px");   // grid, dock, folders and the App Library (style.css --ic)
  if (needPlace) {
    needPlace = false;
    hs = HM.load(savedLay, placeCtx(m.rows2, m.rows, m.fullRows));
    rebuildTiles();
    // A layout saved before the dock just got one, or before widgets were grid items (the band became widgets, #79):
    // save it once (HM.load), so it stays as made.
    const mig = [hs.dockMigrated && "dock " + hs.dock.join(","), hs.widgetsMigrated && "widgets " + (hs.widgets || []).length].filter(Boolean);
    delete hs.dockMigrated; delete hs.widgetsMigrated;
    if (mig.length && layoutOk) { editNote("migrated " + mig.join("; ")); saveLayout(); }
  }
  render(hs, false);
  if (failedHint) pageEls[0].append(failedHint); else { const h = pageEls[0].querySelector(".grid-hint"); if (h) h.remove(); }
  ensureLibrary();
  if (page > lastPage()) page = lastPage();
  buildDots(pageCount());
  if (pendingPage > 0 && pageEls.length && page === 0) { const p = pendingPage; pendingPage = -1; setPage(p, 0, true); }
  // A finger drag or a settle owns the page transforms: a rebuild in the middle of one (an app installed, a layout
  // saved elsewhere) snapped the pages to the page at once, a visible jump (2026-10-22). At the same width it runs on.
  if ((pagerDragging || settleRaf) && $("pager").clientWidth === pageW) { if (settleRaf) settleTo = page * pageW; }
  else snapPages();
  warmPages();
}
window.addEventListener("phone-relayout", () => layoutPages(true));
// Settings > Home Screen > Columns (appearance.gridCols, customize.js "phone-grid-cols"): 4 or 5. Each width keeps its
// own saved cells (homeedit.js, server appsPages5), so the other width's layout is read, not reflowed: the
// first switch to 5 flows the apps in their order into 5 columns and saves that once; back to 4 shows the
// 4-column layout exactly as it was. Not while an icon is dragged or a folder is open (it runs after them).
function setGridCols(n) {
  n = n === 5 ? 5 : 4;
  document.documentElement.dataset.gridCols = String(n);
  try { localStorage.setItem("gridCols", String(n)); } catch {}
  if (n === GRID_COLS) return;
  if (dnd || dropping || fo) { setTimeout(() => setGridCols(n), 500); return; }
  if (editing) setEditing(false);
  HM.setCols(n);
  GRID_COLS = n;
  savedLay = null;
  if (appsReady) loadApps();
}
window.addEventListener("phone-grid-cols", (e) => setGridCols(e.detail));

function wiggleVars(b, k) {
  const h = keyHash(k);
  b.style.setProperty("--wd", "-" + (h % 260) + "ms");
  b.style.setProperty("--wl", (0.23 + (h % 5) * 0.015).toFixed(3) + "s");
}

function makeTile(item) {
  const sig = item.name + "|" + JSON.stringify(item.spec);
  const hit = tileCache.get(item.key);
  if (hit && hit.sig === sig) { hit.btn._app = item; return hit.btn; }
  const b = el("button", "app");
  b.type = "button";
  const ic = appIcon(item.spec), nm = el("div", "app-name", item.name);
  b.dataset.part = "app-tile"; ic.dataset.part = "app-icon"; nm.dataset.part = "app-label";   // mod hooks (docs/MODS.md)
  b.append(ic, nm, el("span", "rm-badge"));
  b.setAttribute("aria-label", item.name);
  wiggleVars(b, item.key);
  b.onclick = () => {
    if (editing || Date.now() - lastHold < 500) return;     // edit mode: taps do not launch
    haptic("tap");
    prepMotion(b);                                           // a tap under 70 ms had no press yet
    launch(b._app, b.firstChild);
  };
  b._app = item;
  b._key = item.key;
  if (hit) { hit.btn.replaceWith(b); }
  tileCache.set(item.key, { sig, btn: b });
  return b;
}

async function loadApps() {
  let apps = [], failed = false;
  if (saveBusy) await saveBusy.catch(() => {});         // read our own last save back, not the one before it
  const [list, br, lay] = await Promise.all([api("/api/apps").catch(() => null), api("/api/browser").catch(() => null), api("/api/apps/layout" + (GRID_COLS === 5 ? "?cols=5" : "")).catch(() => null)]);
  if (dnd || dropping || fo) { pendingReload = true; return; }
  // A failed fetch right after a wake or a phone-server restart is usually gone a moment later:
  // try again (1.5, 3, 4.5 s) before showing "Could not load your apps"; the grid keeps what it had.
  // The layout is retried the same way: without it the grid would come up in the default order (#146).
  if ((!list || (!lay && !layoutOk)) && (loadApps.retries = (loadApps.retries || 0) + 1) <= 3) { setTimeout(loadApps, 1500 * loadApps.retries); return; }
  loadApps.retries = 0;
  // Still no layout after that: show what there is, keep saves off (layoutOk) and ask again every 15 s until it comes.
  clearTimeout(loadApps.layTimer);
  if (list && !lay && !layDirty) loadApps.layTimer = setTimeout(loadApps, 15000);
  if (list) apps = list; else failed = true;
  if (br) browserInfo = br;
  const builtins = BUILTINS.map((b) => {
    const base = { ...b, key: "builtin:" + b.target };
    if (b.target !== "browser" || !browserInfo) return base;
    // The default browser shows its OWN icon (from its .desktop file), the stock one as fallback.
    return { ...base, name: "Browser", spec: { cls: browserInfo.class, name: browserInfo.iconName, own: false, fb: "browser", label: "Browser" },
      info: browserInfo.name + " (default browser)" };
  });
  // Files is a page app now (apps/files); its tile keeps the key "builtin:files" so the saved layout and dock keep its place.
  const filesApp = apps.find((a) => a.id === "files" && !a.desktop);
  if (filesApp) { const i = builtins.findIndex((b) => b.target === "files"); if (i >= 0) builtins[i] = { name: "Files", spec: manifestIconSpec(filesApp), app: filesApp, key: "builtin:files", info: "Files" }; }
  const mine = apps.filter((a) => !a.desktop && !(filesApp && a === filesApp)), found = apps.filter((a) => a.desktop).sort((x, y) => x.name.localeCompare(y.name));
  // The app store comes first after the built-ins (owner 2026-11-18: on Home of a clean install; docs/APP-STORE.md), so a
  // fresh layout puts it on Apps 1. A saved layout keeps its own places: this order only places apps it does not have yet.
  const store = found.find((a) => STORE_KEYS.includes(a.id)), rest = found.filter((a) => a !== store);
  const defaults = [...builtins, ...[...(store ? [store] : []), ...mine, ...rest].map((a) => ({ name: a.name, spec: manifestIconSpec(a), app: a, key: a.id }))];
  appItems.clear();
  for (const d of defaults) appItems.set(d.key, d);
  defaultKeys = defaults.map((d) => d.key);
  layoutOk = !failed && (!!lay || layDirty);     // an unsent change of our own is a layout too
  // A change the server has not taken yet (layDirty) stays: the server's copy is the older one.
  if (!layDirty && (lay || !savedLay)) savedLay = lay;
  needPlace = true;
  appsReady = true;
  failedHint = null;
  if (failed) {
    failedHint = el("div", "grid-hint");
    failedHint.append(el("span", "", "Could not load your apps"));
    const retry = el("button", "st-btn", "Retry");
    retry.onclick = () => { haptic("tap"); loadApps(); };
    failedHint.append(retry);
  }
  layoutPages(true);
  if (!gm) { hs = HM.load(savedLay, placeCtx(6)); delete hs.dockMigrated; delete hs.widgetsMigrated; rebuildTiles(); }
  // The first 5-column layout was just flowed from the order: keep it as made (later installs then add, not reflow).
  if (GRID_COLS === 5 && layoutOk && gm && lay && !Array.isArray(lay.pages)) saveLayout();
}

// One POST of the whole layout per change, in order: a save asked for while one is on the way is sent
// when it is back, with the newest state. Never while the app list failed to load (it would drop apps).
// A save that fails (phone-server restarting) leaves layDirty set: it is sent again after 2, 4, 8 ... 60 s and as soon
// as the event stream is back, and loadApps keeps this layout over the server's older one meanwhile (#146; before,
// the next loadApps put the old layout back without a word). The toast shows once per failing run.
let saveBusy = null, saveAgain = false, layDirty = false, layRetry = 0, layRetryTimer = 0;
function saveLayout() {
  if (!layoutOk) { toast("Apps are still loading; the change is not saved"); return; }
  savedLay = HM.serialize(hs);
  layDirty = true;
  clearTimeout(layRetryTimer);
  if (saveBusy) { saveAgain = true; return; }
  const errs = HM.check(hs, [...appItems.keys()]);
  if (errs.length) console.error("layout check", errs.slice(0, 5).join("; "));
  saveBusy = api("/api/apps/layout", { ...savedLay, from: "home" })
    .then(() => { if (!saveAgain) layDirty = false; layRetry = 0; })
    .catch(() => {
      if (!layRetry) toast("Could not save the home screen; trying again");
      layRetry++;
      layRetryTimer = setTimeout(retrySave, Math.min(60000, 1000 * 2 ** layRetry));
    })
    .finally(() => { saveBusy = null; if (saveAgain) { saveAgain = false; saveLayout(); } });
}
function retrySave() { if (layDirty && !saveBusy && layoutOk) { clearTimeout(layRetryTimer); saveLayout(); } }
window.addEventListener("phone-events-open", retrySave);

function rebuildTiles() {
  tileByKey.clear();
  for (const pg of hs.pages) for (const k of pg) {
    if (k == null) continue;
    if (HM.isFolder(k)) { const f = hs.folders.get(k.slice(7)); if (f) tileByKey.set(k, makeFolderTile(f)); }
    else if (appItems.has(k)) tileByKey.set(k, makeTile(appItems.get(k)));
  }
  for (const k of hs.dock) if (appItems.has(k)) tileByKey.set(k, makeTile(appItems.get(k)));
  for (const k of [...tileCache.keys()]) if (!tileByKey.has(k) && !HM.locate(hs, k)) tileCache.delete(k);
}

// Folder name from the apps' categories (freedesktop Categories, kind and source).
const CAT_MAP = [["Game", "Games"], ["Audio", "Media"], ["Video", "Media"], ["AudioVideo", "Media"], ["Music", "Media"], ["Player", "Media"],
  ["Network", "Internet"], ["WebBrowser", "Internet"], ["Chat", "Internet"], ["Email", "Internet"], ["Office", "Productivity"], ["Calendar", "Productivity"],
  ["ContactManagement", "Productivity"], ["TextEditor", "Productivity"], ["Graphics", "Photos"], ["Photography", "Photos"], ["Viewer", "Photos"],
  ["Settings", "System"], ["System", "System"], ["Monitor", "System"], ["PackageManager", "System"], ["Utility", "Utilities"], ["Calculator", "Utilities"],
  ["Clock", "Utilities"], ["Maps", "Utilities"], ["Development", "Developer"]];
function categoryOf(it) {
  const m = (it && it.app) || {};
  if (m.source === "android") return "Android";
  if (/steam/i.test((it && it.key) || "") || /steam/i.test(m.class || "")) return "Games";
  for (const c of m.categories || []) { const hit = CAT_MAP.find((x) => x[0] === c); if (hit) return hit[1]; }
  if (it && it.key === "builtin:terminal") return "System";
  if (m.kind === "webapp") return "Web";
  if (it && it.key && it.key.startsWith("builtin:")) return "Utilities";
  return "";
}
const folderNameFor = (a, b) => categoryOf(a) || categoryOf(b) || "Folder";

function makeFolderTile(f) {
  const prev = f.apps.slice(0, 9);
  const sig = "folder|" + f.name + "|" + prev.join(",") + "|" + prev.map((k) => JSON.stringify((appItems.get(k) || {}).spec)).join("");
  const key = "folder:" + f.id;
  const hit = tileCache.get(key);
  if (hit && hit.sig === sig) return hit.btn;
  const b = el("button", "app folder");
  b.type = "button";
  const ic = el("div", "app-icon folder-icon");
  const grid = el("div", "fi-grid");
  for (const k of prev) if (appItems.has(k)) grid.append(appIcon(appItems.get(k).spec));
  ic.append(grid);
  b.append(ic, el("div", "app-name", f.name), el("span", "rm-badge"));
  b.setAttribute("aria-label", "Folder " + f.name);
  wiggleVars(b, key);
  b.onclick = () => {
    if (Date.now() - lastHold < 500) return;
    haptic("tap");
    openFolder(b);
  };
  b._app = { folder: true, id: f.id, name: f.name, btn: b };
  b._key = key;
  if (hit) { const p = hit.btn.parentNode; if (p) { b.style.gridArea = hit.btn.style.gridArea; b._area = hit.btn._area; b._p = hit.btn._p; b._i = hit.btn._i; hit.btn.replaceWith(b); } }
  tileCache.set(key, { sig, btn: b });
  return b;
}

// ---- edit mode ----
// Entered from the long press menu (Edit Home Screen), by dragging an icon, or by a long press on an empty
// spot (with the Appearance and Widgets pills at the top). Icons wiggle (one CSS
// animation on transform, only in edit mode), minus badges remove, Done or a tap on empty space ends it.
const editDone = $("editdone");
let editBar = null;
function editBarInit() {
  if (editBar) return;
  editBar = el("div", "");
  editBar.id = "editbar";
  // Two options (owner 2026-11-19, #236): Appearance and Widgets, then Done. Appearance opens Settings > Appearance, which
  // holds what the bar used to offer on its own (Wallpaper, and Home screen: icon style, names, shape, size, columns).
  // It opens the way the Settings icon does: the shell's motion layer grows the sheet from the pill while the page is built under it
  // (opened directly it stalled 121, 68, 50 and 45 ms in its first frames on the phone, 2026-11-01). Edit mode ends
  // under the cover too.
  const pill = (id, label, onclick) => {
    const b = el("button", "");
    b.type = "button";
    b.id = id;
    b.tabIndex = -1;
    b.append(el("span", "", label));
    b.onclick = onclick;
    editBar.append(b);
    return b;
  };
  const toSettings = (b, section) => () => {
    haptic("tap");
    if (!motionHosted()) { setEditing(false); settings.open(section); return; }     // no motion layer (harness, older shell)
    pageLaunch(b, "page:settings", settingsRect(), (ready) => { setEditing(false); settings.open(section, { instant: true }); ready(160); },
      () => settings.close({ quiet: true }));
  };
  const editAppear = pill("editappear", "Appearance", null);
  editAppear.onclick = toSettings(editAppear, "appearance");
  pill("editwidgets", "Widgets", () => widgetGallery());
  editDone.before(editBar);
  editBar.append(editDone);
}
// Why edit mode last changed (GET /api/ui-text homeEdit.log): the caller of each change, last 8.
const editLog = [];
const editNote = (...t) => { editLog.push(Math.round(performance.now()) + " " + t.join(" ")); if (editLog.length > 8) editLog.shift(); };
function setEditing(on) {
  if (on === editing || (!on && dnd)) return;
  editNote((on ? "on " : "off ") + (probing() ? (String(new Error().stack || "").split("\n")[2] || "").trim().slice(0, 80) : ""));   // the caller only while probing (#147)
  mprobe(on ? "editOn" : "editOff", 600);           // /api/ui-text motionHome: the icons start or stop their wiggle
  editBarInit();
  editing = on;
  // The dock and an open folder wiggle too. Their own class, not one on <html>: that restyled the whole document,
  // the Agents page included, in the frame every icon starts its wiggle (issue #570). Leaving, wigPages takes
  // .editing off #track and the dock once every page has stopped.
  if (on) { track.classList.add("editing"); dockEl.classList.add("editing"); }
  if (fo) fo.wrap.classList.toggle("editing", on);
  wigPages(on);
  editDone.classList.toggle("on", on);
  editDone.setAttribute("aria-hidden", on ? "false" : "true");
  editDone.tabIndex = on ? 0 : -1;
  editBar.classList.toggle("on", on);
  for (const b of editBar.querySelectorAll("button")) b.tabIndex = on ? 0 : -1;
  if (!on) editEnd();
  else if (gm && !dnd && !dropping && appsReady) { render(hs, false, true); if (page > lastPage()) setPage(lastPage(), 0, true); }
}
// The Apps pages start their wiggle one per frame (style.css .wig): the page on screen with the edit mode, the others
// WIG_LATER_MS later, nearest first, one per frame. All at once, every icon of every page became a layer and was
// painted in one frame (issue #570); started in the frames right after the first, the next page made a second
// frame of 15 to 25 ms while the badges and the Done pill came in (issue #578). A page that is about to show
// before then (a swipe, a page flip) starts at once (wigNear).
// The page on screen and the dock start over three frames: half the page's tiles (.wig1, every other one), the rest
// (.wig), then the dock (#dock.wig). Each wiggling icon and its badge are two new layers, about 45 made, painted and
// uploaded in the enter's first frame before, which left a long first and an even longer second frame (issue #578).
const WIG_LATER_MS = 300;
let wigRaf = 0, wigTimer = 0, wigOrder = [];
function wigStep() {
  wigRaf = 0;
  if (!editing) return;
  const i = wigOrder.shift();
  if (pageEls[i]) pageEls[i].classList.add("wig");
  if (wigOrder.length) wigRaf = requestAnimationFrame(wigStep);
}
function wigPages(on) {
  cancelAnimationFrame(wigRaf);
  clearTimeout(wigTimer);
  wigRaf = wigTimer = 0;
  wigOrder = [];
  if (!on) {
    // Leaving stops the wiggle in parts as well: half the page on screen now (.wig off, .wig1 keeps every other tile),
    // its other half, the dock, then the other pages nearest first, one per frame; #track and the dock lose .editing
    // last. All at once, every icon and badge layer of every page went in the first frame, a 21 to 33 ms frame at
    // each Done (sweep lane, 2026-10-22).
    const cur = pageEls[page];
    const rest = pageEls.map((p, i) => [p, i]).filter(([p, i]) => i !== page && (p.classList.contains("wig") || p.classList.contains("wig1")))
      .sort((a, b) => Math.abs(a[1] - page) - Math.abs(b[1] - page)).map(([p]) => p);
    const steps = [() => dockEl.classList.remove("wig"), ...rest.map((p) => () => p.classList.remove("wig", "wig1")),
      () => { track.classList.remove("editing"); dockEl.classList.remove("editing"); }];
    if (cur) { cur.classList.remove("wig"); steps.unshift(() => cur.classList.remove("wig1")); }
    const off = () => {
      wigRaf = 0;
      if (editing) return;
      steps.shift()();
      if (steps.length) wigRaf = requestAnimationFrame(off);
    };
    wigRaf = requestAnimationFrame(() => { wigRaf = requestAnimationFrame(off); });
    return;
  }
  wigOrder = pageEls.map((_, i) => i).sort((a, b) => Math.abs(a - page) - Math.abs(b - page));
  const first = pageEls[wigOrder.shift()];     // the page on screen (the nearest one): half of it now
  if (first) first.classList.add("wig1");
  const steps = [() => first && first.classList.add("wig"), () => dockEl.classList.add("wig")];
  const next = () => {
    wigRaf = 0;
    if (!editing) return;
    steps.shift()();
    if (steps.length) wigRaf = requestAnimationFrame(next);
    else if (wigOrder.length) wigTimer = setTimeout(() => { wigTimer = 0; wigRaf = requestAnimationFrame(wigStep); }, WIG_LATER_MS);
  };
  // A frame requested from here runs before this frame's rendering, so the second half waits for the one after.
  wigRaf = requestAnimationFrame(() => { wigRaf = requestAnimationFrame(next); });
}
// The pages next to p wiggle from now on (pager drag start, setPage) if they did not yet.
function wigNear(p) {
  if (!editing || !wigOrder.length) return;
  for (const i of [p - 1, p, p + 1]) {
    const k = wigOrder.indexOf(i);
    if (k >= 0) { wigOrder.splice(k, 1); pageEls[i].classList.add("wig"); }
  }
}
// Leaving edit mode: empty pages go, the page shown stays the same icons.
function editEnd() {
  if (!gm || dropping) return;
  const n = hs.pages.length;
  const map = HM.dropEmptyPages(hs);
  render(hs, false);
  if (hs.pages.length === n) return;
  const want = map[page] ?? hs.pages.length - 1;
  setPage(Math.min(pageEls.length - 1, Math.max(0, want)), 0, true);
  saveLayout();
}
editDone.onclick = () => { haptic("tap"); setEditing(false); };
// The wiggle is the one animation that can run forever: edit mode ends after 45 s without a touch.
let editIdle = 0;
const editTouch = () => { clearTimeout(editIdle); if (editing) editIdle = setTimeout(() => { if (!dnd && !fo) setEditing(false); else editTouch(); }, 45000); };
document.addEventListener("pointerdown", editTouch, true);
new MutationObserver(editTouch).observe($("track"), { attributes: true, attributeFilter: ["class"] });

// ---- drag and drop ----
// The finger that drags is followed by document capture listeners (the pager, the folder grid or nobody may
// hold its pointer capture): curDrag gets every move and the release, whoever started the drag.
let curDrag = null;
function follow(pointerId, drag) {
  curDrag = drag;
  const mv = (e) => { if (e.pointerId === pointerId && curDrag) curDrag.move(e.clientX, e.clientY); };
  const up = (e) => {
    if (e.pointerId !== pointerId) return;
    off();
    const c = curDrag;
    curDrag = null;
    if (c) c.end(e.type === "pointercancel");
  };
  // A lift that never comes (2026-10-21): with the page hidden under the finger, or the pointerup lost, dnd stayed
  // set with its clone floating, its rAF loop running and tileHold true (every later touchmove cancelled). A new
  // first finger, the page hiding or an app in front drop the icon where it is, as a cancelled release would.
  const lost = (e) => {
    if (e && (!e.isPrimary || e.pointerType === "mouse")) return;
    off();
    const c = curDrag;
    curDrag = null;
    if (c) c.end(true);
  };
  const hide = () => { if (document.hidden) lost(null); };
  const away = () => lost(null);
  const off = () => {
    document.removeEventListener("pointermove", mv, true);
    document.removeEventListener("pointerup", up, true);
    document.removeEventListener("pointercancel", up, true);
    document.removeEventListener("pointerdown", lost, true);
    document.removeEventListener("visibilitychange", hide);
    window.removeEventListener("phone-away", away);
  };
  document.addEventListener("pointermove", mv, true);
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", up, true);
  document.addEventListener("pointerdown", lost, true);
  document.addEventListener("visibilitychange", hide);
  window.addEventListener("phone-away", away);
  drag.off = off;
}
// While an icon is lifted the page consumes the touch: without this WebKitGTK let its own touch gestures take
// the sequence once the finger had rested a while and moved (pointercancel mid drag, seen on the phone 2026-10-20).
document.addEventListener("touchmove", (e) => { if ((tileHold || dnd || curDrag) && e.cancelable) e.preventDefault(); }, { capture: true, passive: false });
// Hand the finger to another drag (home grid <-> folder) without lifting it.
function handDrag(drag) { curDrag = drag; }

function liftClone(btn, r) {
  const clone = btn.cloneNode(true);
  clone.className = "app dragging lifted";
  clone.setAttribute("aria-hidden", "true");
  clone.tabIndex = -1;
  clone.querySelectorAll(".app-icon.loading").forEach((x) => x.classList.remove("loading"));   // the copy has no onload to do it
  clone.style.width = r.width + "px";
  clone.style.height = r.height + "px";
  clone.style.transform = "translate3d(" + r.left + "px," + r.top + "px,0)";
  document.body.append(clone);
  return clone;
}

// From a long press on the grid: g is the pager gesture.
function dndBegin(g, btn) {
  if (dnd || dropping || !btn || !btn._key || !gm || !layoutOk) { editNote("no drag", !!dnd, dropping, !!btn, btn && btn._key, !!gm, layoutOk); return; }
  const at = HM.locate(hs, btn._key);
  if (!at || (at.p === undefined && !at.dock)) { editNote("no cell", btn._key); return; }
  closeAppMenu();
  const r = btn.getBoundingClientRect();              // the one layout read of a drag
  const fx = g.x0 + g.dx, fy = g.y0 + g.dy;
  dndStart({ key: btn._key, ph: btn, r, fx, fy, gx: fx - r.left, gy: fy - r.top, pointerId: g.id });
}

// A widget's drag (#79): a hold in edit mode, or a move after the hold's menu. The lifted copy is the slot with its
// frame swapped for a plain plate (a copied iframe would load the app's page again).
function dndBeginWidget(g, slot) {
  if (dnd || dropping || !slot || !slot._w || !gm || !layoutOk) { editNote("no widget drag", !!dnd, dropping, !!slot, !!gm, layoutOk); return; }
  const w = HM.findWidget(hs, slot._w.id);
  if (!w) return;
  closeAppMenu(true);
  const r = slot.getBoundingClientRect();
  const c = slot.cloneNode(true);
  c.className = "wslot dragging lifted";
  c.removeAttribute("data-part");
  c.setAttribute("aria-hidden", "true");
  for (const fr of c.querySelectorAll("iframe")) fr.replaceWith(el("div", "wclone-frame"));
  c.style.gridArea = "";
  c.style.width = r.width + "px";
  c.style.height = r.height + "px";
  c.style.transform = "translate3d(" + r.left + "px," + r.top + "px,0)";
  document.body.append(c);
  const fx = g.x0 + g.dx, fy = g.y0 + g.dy;
  dndStart({ key: HM.widgetKey(w.id), widget: { ...w }, ph: slot, clone: c, r, fx, fy, gx: fx - r.left, gy: fy - r.top, pointerId: g.id });
}
// Start a drag of key: ph is its tile (in the grid, or not yet placed when it comes out of a folder). o.widget: a widget's.
function dndStart(o) {
  editNote("drag " + o.key);
  setEditing(true);
  const base = HM.clone(hs);
  if (o.widget) HM.removeWidget(base, o.widget.id); else HM.removeKey(base, o.key);
  const view = HM.clone(hs);
  const clone = o.clone || liftClone(o.ph, o.r);
  clone.style.zIndex = "";
  o.ph.classList.remove("lifted", "pressed");
  o.ph.classList.add("ph");
  tileHold = true;
  const d = dnd = { key: o.key, widget: o.widget || null, ph: o.ph, clone, base, view, fx: o.fx, fy: o.fy, gx: o.gx, gy: o.gy, w: o.r.width, lx: NaN, ly: NaN,
    pr: $("pager").getBoundingClientRect(), dr: dockRow.getBoundingClientRect(), dt: dockEl.getBoundingClientRect().top,
    edgeSide: 0, edgeTimer: 0, settleUntil: 0, raf: 0, hp: -1, hi: -1, hoverAt: 0, hx: 0, hy: 0 };
  const drag = { move: (x, y) => { d.fx = x; d.fy = y; d.mt = performance.now(); }, end: (c) => { if (dnd === d) dndEnd(c); } };
  if (o.handoff) handDrag(drag); else follow(o.pointerId, drag);
  d.drag = drag;
  d.mp = mprobe("drag", 5000);
  d.lagN = d.lagSum = d.lagMax = 0;
  d.raf = requestAnimationFrame(dndFrame);
}

// Where the lifted icon's centre is: page p (model index), cell i, and the centre in grid coordinates.
// Not the finger: it holds the icon wherever it grabbed it, often 20-45 px lower.
function dndCell(d) {
  const m = gm, pr = d.pr, g = geo(page);         // Apps 1 has fewer rows, under the widget (issue #560)
  const cx = d.fx - d.gx + d.w / 2 - pr.left - m.padX, cy = d.fy - d.gy + 30 * m.u - pr.top - g.padT;
  const col = Math.max(0, Math.min(GRID_COLS - 1, Math.floor(cx / m.colW)));
  const row = Math.max(0, Math.min(g.rows - 1, Math.floor((cy - 30 * m.u) / (m.cellH + g.gap) + 0.5)));
  return { p: page, i: row * GRID_COLS + col, cx, cy };
}
const cellKey = (st, p, i) => (st.pages[p] ? st.pages[p][i] : null) ?? null;
// How far (cx, cy) is from the icon of cell i, in units of an ellipse rx by ry (u): under 1 is inside.
const offCell = (c, i, rx, ry) => { const [sx, sy] = slotXY(i, c.p); const ex = (c.cx - sx - gm.colW / 2) / (rx * gm.u), ey = (c.cy - sy - iconUnits() / 2 * gm.u) / (ry * gm.u); return ex * ex + ey * ey; };

// The lifted icon over the dock: the slot it would take there (0..n, n = dock apps without it), -2 when the
// dock cannot take it (full, or a folder), -1 when it is not over the dock. Its centre decides, as on the grid.
const DOCK_MS = 90;
function dockHit(d) {
  const r = d.dr;
  if (!r || !r.width || !gm) return -1;
  if (d.fy - d.gy + iconUnits() / 2 * gm.u < d.dt - 4 * gm.u) return -1;
  const n = d.base.dock.length;
  if (HM.isFolder(d.key) || n >= HM.DOCK_MAX) return -2;
  const cx = d.fx - d.gx + d.w / 2 - r.left;
  return Math.max(0, Math.min(n, Math.floor(cx / gm.colW - (GRID_COLS - n - 1) / 2)));
}
function dndDockPreview(d, j) {
  const nv = HM.clone(d.base);
  if (!HM.dockAt(nv, d.key, j)) return;
  render(nv, true);
  d.view = nv;
  haptic("tick");
}

function dndFrame() {
  const d = dnd;
  if (!d) return;
  d.raf = requestAnimationFrame(dndFrame);
  if (d.fx !== d.lx || d.fy !== d.ly) {
    d.lx = d.fx; d.ly = d.fy;
    // Tracking lag: the newest finger position waited this long for the frame that draws it (motionHome.drag lagMs).
    if (d.mt) { const lag = performance.now() - d.mt; d.lagN++; d.lagSum += lag; if (lag > d.lagMax) d.lagMax = lag; }
    d.clone.style.transform = "translate3d(" + (d.fx - d.gx) + "px," + (d.fy - d.gy) + "px,0)";
  }
  const pr = d.pr;
  const side = d.fx < pr.left + DRAG_EDGE_PX ? -1 : d.fx > pr.right - DRAG_EDGE_PX ? 1 : 0;
  if (side !== d.edgeSide) {
    clearTimeout(d.edgeTimer);
    d.edgeSide = side;
    if (side) d.edgeTimer = setTimeout(() => dndFlip(side), DRAG_EDGE_MS);
  }
  const now = performance.now();
  if (now < d.settleUntil || onLib()) return;
  if (d.widget) { widgetHover(d, now); return; }
  const dk = dockHit(d);
  if (dk !== -1) {
    if (d.mergeKey) mergeHover(d, null);
    const in_ = HM.locate(d.view, d.key);
    if (dk === -2 || (in_ && in_.dock && in_.j === dk)) { d.hoverAt = 0; d.hp = -1; return; }
    if (d.hp !== -2 || d.hi !== dk) { d.hp = -2; d.hi = dk; d.hoverAt = now; }
    if (!d.hoverAt || now - d.hoverAt < DOCK_MS) return;
    d.hoverAt = 0;
    dndDockPreview(d, dk);
    return;
  }
  const c = dndCell(d);
  // A merge target holds until the icon is well off it (hysteresis): a wobble, the lift-off or the swell
  // does not drop it, and the grid never shifts under a target.
  if (d.mergeKey) {
    if (d.mergeP === c.p && offCell(c, d.mergeI, MERGE_OUT_X, MERGE_OUT_Y) < 1) { d.hoverAt = 0; return; }
    mergeHover(d, null);
  }
  const vis = cellKey(d.view, c.p, c.i);
  if (vis === d.key) { d.hoverAt = 0; d.hp = -1; return; }
  if (HM.widgetAt(d.view, c.p, c.i)) { d.hoverAt = 0; d.hp = -1; return; }      // over a widget: nothing moves (#79)
  if (vis && mergeOk(d, vis) && offCell(c, c.i, MERGE_IN_X, MERGE_IN_Y) < 1) { d.hoverAt = 0; d.hp = -1; mergeHover(d, vis, c.p, c.i); return; }
  // Resting on a cell (moves under REORDER_STILL): an empty one takes the icon at once (EMPTY_MS), an
  // occupied one after REORDER_MS, so an icon sliding in toward a target's middle never shifts it away.
  if (d.hp !== c.p || d.hi !== c.i || Math.hypot(c.cx - d.hx, c.cy - d.hy) > REORDER_STILL * gm.u) { d.hp = c.p; d.hi = c.i; d.hoverAt = now; d.hx = c.cx; d.hy = c.cy; }
  if (!d.hoverAt || now - d.hoverAt < (vis ? REORDER_MS : EMPTY_MS)) return;
  d.hoverAt = 0;
  dndPreview(d, c.p, c.i);
}

// Show the drop at page p, cell i: the placeholder goes there and the icons make room (from the layout
// as it was without the dragged icon, so moving around never piles up shifts).
function dndPreview(d, p, i) {
  const nv = HM.clone(d.base);
  HM.placeAt(nv, d.key, p, i);
  const moved = render(nv, true);
  d.view = nv;
  if (moved) haptic("tick");
}

// A widget over the grid (#79): the cell under its top left corner, rounded to the nearest, held inside the page.
function widgetCellOf(d) {
  const m = gm, g = geo(page), wd = HM.widgetDims(d.widget);
  const x = d.fx - d.gx - d.pr.left - m.padX, y = d.fy - d.gy - d.pr.top - g.padT;
  const col = Math.max(0, Math.min(GRID_COLS - wd.cols, Math.round(x / m.colW)));
  const row = Math.max(0, Math.min(g.rows - wd.rows, Math.round(y / (m.cellH + g.gap))));
  return { p: page, row, col, k: page + ":" + row + ":" + col };
}
// Resting REORDER_MS on a place shows the drop there: the widget's placeholder goes to the nearest place that fits
// (not over another widget) and the icons it covers move on (from the layout without it, homeedit.js placeWidget).
function widgetHover(d, now) {
  const c = widgetCellOf(d);
  if (c.k === d.wk) { d.hoverAt = 0; return; }
  if (d.hk !== c.k) { d.hk = c.k; d.hoverAt = now; }
  if (!d.hoverAt || now - d.hoverAt < REORDER_MS) return;
  d.hoverAt = 0;
  widgetPreview(d, c);
}
function widgetPreview(d, c) {
  d.wk = c.k;
  const nv = HM.clone(d.base);
  if (!HM.placeWidget(nv, d.widget, c.p, c.row, c.col)) return false;
  const moved = render(nv, true);
  d.view = nv;
  if (moved) haptic("tick");
  return true;
}
function dndEndWidget(d) {
  if (!onLib() && performance.now() >= d.settleUntil) { const c = widgetCellOf(d); if (c.k !== d.wk) widgetPreview(d, c); }
  if (!HM.findWidget(d.view, d.widget.id)) { d.view = HM.clone(hs); render(d.view, false); }     // no room anywhere: back where it was
  dndStop(d);
  dropping = true;
  tileHold = false;
  lastHold = Date.now();
  const at = HM.findWidget(d.view, d.widget.id);
  if (at.p !== page) setPage(at.p, 300);
  const [sx, sy] = slotXY(at.row * GRID_COLS + at.col, at.p);
  dndLand(d, d.pr.left + gm.padX + sx, d.pr.top + geo(at.p).padT + sy);
}
// Hold at the edge: previous or next app page. Past the last page a new empty page appears (one at a time).
function dndFlip(side) {
  const d = dnd;
  if (!d) return;
  d.edgeTimer = setTimeout(() => dndFlip(side), DRAG_EDGE_AGAIN_MS);   // still at the edge: one more page, a bit slower
  const p = page + side;
  if (p < 0) return;
  mprobe("dragFlip", 700);
  d.settleUntil = performance.now() + 380;
  d.hp = -1;
  if (p > pageEls.length - 1) {
    const last = d.view.pages[pageEls.length - 1];     // the last page shown: no second empty page
    if (!last || (last.every((k) => k == null || k === d.key) && !(d.base.widgets || []).some((w) => w.p === pageEls.length - 1))) return;
    HM.padPages(d.base, p + 1);
    HM.padPages(d.view, p + 1);
    newAppPage();
    buildDots(pageCount());
    requestAnimationFrame(() => requestAnimationFrame(() => { if (dnd === d) setPage(p, 320); }));
    return;
  }
  setPage(p, 320);
}

function dndStop(d) {
  clearTimeout(d.mergeTimer);
  clearTimeout(d.springTimer);
  cancelAnimationFrame(d.raf);
  clearTimeout(d.edgeTimer);
  if (dnd === d) dnd = null;
  if (d.mp && d.lagN) Object.assign(d.mp.note, { lagMs: Math.round(d.lagSum / d.lagN * 10) / 10, lagMaxMs: Math.round(d.lagMax * 10) / 10 });
  mpStop("drag");
}

function dndEnd() {
  const d = dnd;
  if (!d) return;
  if (d.widget) { dndEndWidget(d); return; }
  // Armed now, or up to MERGE_GRACE_MS ago (the last move before the lift can slide off the target).
  const mk = d.mergeArmed ? d.mergeKey : d.lastArmed && performance.now() - d.lastArmedAt < MERGE_GRACE_MS ? d.lastArmed : null;
  if (mk && mergeOk(d, mk) && HM.locate(d.base, mk)) { d.mergeKey = mk; mergeDrop(d); return; }
  // The release decides: the cell under the icon now takes it, even before the rest time ran out.
  if (!onLib() && performance.now() >= d.settleUntil) {
    const dk = dockHit(d), in_ = HM.locate(d.view, d.key);
    if (dk >= 0) { if (!in_ || !in_.dock || in_.j !== dk) dndDockPreview(d, dk); }
    else if (dk === -1) {                              // -2: over a full dock, it goes where the last preview put it
      const c = dndCell(d);
      if (cellKey(d.view, c.p, c.i) !== d.key && !HM.widgetAt(d.view, c.p, c.i)) dndPreview(d, c.p, c.i);
    }
  }
  if (!HM.locate(d.view, d.key)) { d.view = HM.clone(d.base); HM.append(d.view, d.key); render(d.view, false); }
  dndStop(d);
  dropping = true;
  tileHold = false;
  lastHold = Date.now();
  const m = gm;
  const at = HM.locate(d.view, d.key);
  let tx, ty;
  if (at.dock) { tx = d.dr.left + dockX(at.j, d.view.dock.length); ty = d.dr.top; }
  else {
    if (at.p !== page) setPage(at.p, 300);     // dropped mid flip: back to its page
    const [sx, sy] = slotXY(at.i, at.p);
    tx = d.pr.left + m.padX + sx; ty = d.pr.top + geo(at.p).padT + sy;
  }
  dndLand(d, tx, ty);
}
// The lifted copy flies to (tx, ty) and the drop is kept (an icon's or a widget's).
function dndLand(d, tx, ty) {
  const from = d.clone.style.transform;
  d.clone.classList.remove("lifted");                  // the icon scales back with its CSS transition
  hs = d.view;
  const fin = () => {
    d.ph.classList.remove("ph");
    d.clone.remove();
    dropping = false;
    haptic("tap");
    saveLayout();
    if (typeof paintIcons === "function") paintIcons();
    widgetsAfter(hs);
    if (needPlace) layoutPages(true);
    if (!editing) editEnd();
    if (pendingReload) { pendingReload = false; loadApps(); }
  };
  const sp = SP_CLOSE();
  mprobe("drop", sp.ms);
  const anim = d.clone.animate([{ transform: from }, { transform: "translate3d(" + tx + "px," + ty + "px,0)" }],
    { duration: ms(sp.ms), easing: sp.css, fill: "forwards" });
  anim.onfinish = fin;
  anim.oncancel = fin;
}

// ---- folders ----
// Merge: hold the lifted icon's centre over the middle of another icon (or a folder) for MERGE_MS, the
// target swells, and dropping makes a folder (or adds to it). Entering takes an ellipse of MERGE_IN_X by
// MERGE_IN_Y around the target icon's centre (narrower than the icon, so a band between columns stays for
// moving), leaving takes MERGE_OUT. On a folder, SPRING_MS more opens it and the drag goes on inside.
const MERGE_IN_X = 24, MERGE_IN_Y = 32, MERGE_OUT_X = 36, MERGE_OUT_Y = 46, MERGE_MS = 400, MERGE_GRACE_MS = 150;
const REORDER_MS = 180, EMPTY_MS = 60, REORDER_STILL = 8, SPRING_MS = 650;
function mergeOk(d, tk) {
  if (!tk || tk === d.key || HM.isFolder(d.key)) return false;
  if (HM.isFolder(tk)) { const f = hs.folders.get(tk.slice(7)) || d.base.folders.get(tk.slice(7)); return !!f && f.apps.length < HM.FOLDER_MAX; }
  return true;
}
function mergeHover(d, key, p, i) {
  if (d.mergeKey === key) return;
  clearTimeout(d.mergeTimer);
  clearTimeout(d.springTimer);
  if (d.mergeKey) {
    const t = tileByKey.get(d.mergeKey);
    if (t) t.classList.remove("merge");
    if (d.mergeArmed) { d.lastArmed = d.mergeKey; d.lastArmedAt = performance.now(); }
  }
  d.mergeArmed = false;
  d.mergeKey = key;
  d.mergeP = p; d.mergeI = i;
  if (key) d.mergeTimer = setTimeout(() => {
    if (dnd !== d || d.mergeKey !== key) return;
    const t = tileByKey.get(key);
    if (!t) return;
    d.mergeArmed = true;
    t.classList.add("merge");
    haptic("tick");
    if (HM.isFolder(key)) d.springTimer = setTimeout(() => { if (dnd === d && d.mergeKey === key && d.mergeArmed) springFolder(d, key); }, SPRING_MS);
  }, MERGE_MS);
}

const motionOff = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
const ms = (n) => (motionOff() ? 1 : n);
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const RM_FADE = 150;     // Reduce motion: the cross fade that stands in for a zoom or slide (folder panel)
// Springs for things that grow out of an icon and go back into it (folder panel, long press menu, web
// app close): ratio 0.88 opening (a hint of give, under 1% overshoot), critically damped closing.
// One family on home (#21 motion pass, 2026-11-01): everything that appears (folder, both long press menus, widget
// cards, a new folder's icon) uses SP_OPEN, the "pop" preset of settings-motion.js (0.31 s response); everything that
// goes back or slides to a new place (folder close, the arrival, FLIP of tiles and widgets) uses SP_CLOSE (0.28 s,
// critically damped). Before, the menus had 600/42, the widget cards 520/34 and a new folder an overshooting bezier.
// App windows grow and shrink on the shell's layer (motion.py OPEN zeta 1.0, CLOSE 0.85: iOS has no give opening an
// app and a soft settle into the icon, the reverse of a folder), so those two keep their own.
const SP_OPEN = () => springEasing(0, 420, 36), SP_CLOSE = () => springEasing(0, 520, 46);

function mergeDrop(d) {
  const tk = d.mergeKey;
  const st = HM.clone(d.base);
  const fkey = HM.merge(st, d.key, tk, folderNameFor(appItems.get(tk), appItems.get(d.key)));
  const T = tileByKey.get(tk);
  if (!fkey || !T) { d.mergeKey = null; d.mergeArmed = false; d.lastArmed = null; dndEnd(); return; }
  dndStop(d);
  dropping = true;
  tileHold = false;
  lastHold = Date.now();
  const u = gm.u;
  const tr = T.querySelector(".app-icon").getBoundingClientRect();     // the one layout read
  const from = d.clone.style.transform;
  d.clone.classList.remove("lifted");
  d.clone.style.transformOrigin = "50% " + iconUnits() / 2 * u + "px";
  const w = d.clone.offsetWidth;
  const to = "translate3d(" + (tr.left + tr.width / 2 - w / 2) + "px," + tr.top + "px,0) scale(0.5)";
  const fin = () => {
    d.ph.classList.remove("ph");
    d.clone.remove();
    T.classList.remove("merge");
    dropping = false;
    haptic("success");
    hs = st;
    rebuildTiles();
    render(hs, true);
    saveLayout();
    const nt = tileByKey.get(fkey);
    if (nt && !motionOff()) { const sp = SP_OPEN(); nt.querySelector(".app-icon").animate([{ transform: "scale(0.8)" }, { transform: "scale(1)" }], { duration: sp.ms, easing: sp.css }); }
    if (pendingReload) { pendingReload = false; loadApps(); }
  };
  const anim = d.clone.animate([{ transform: from, opacity: 1 }, { transform: to, opacity: 0.2 }], { duration: ms(200), easing: EASE_OUT, fill: "forwards" });
  anim.onfinish = fin;
  anim.oncancel = fin;
}

// Spring loaded folder: the icon goes into the folder (last), the folder opens and the same finger now
// drags it inside the panel (or out again).
function springFolder(d, fkey) {
  const fid = fkey.slice(7);
  const st = HM.clone(d.base);
  if (!HM.addToFolder(st, d.key, fid)) return;
  const T = tileByKey.get(fkey);
  if (!T) return;
  dndStop(d);
  T.classList.remove("merge");
  d.ph.classList.remove("ph");
  hs = st;
  rebuildTiles();
  render(hs, true);
  haptic("press");
  openFolder(tileByKey.get(fkey), false, { key: d.key, clone: d.clone, x: d.fx, y: d.fy, gx: d.gx, gy: d.gy });
}

// Folder overlay: the panel grows from the folder icon. 4 columns, up to FO_ROWS rows a page; more apps
// make more pages (swipe sideways, dots under the panel; no limit but HM.FOLDER_MAX). Inside: tap launches
// (not in edit mode), a long press (350 ms) lifts an icon, which reorders in the panel and flips its pages
// at the panel's sides; dragging it out of the panel closes the folder and hands the drag to the home grid.
// Rename in the title. iOS: a folder keeps one app and goes when the last one leaves.
const FO_ROWS = 4, FO_COLS = 4, FO_CAP = FO_ROWS * FO_COLS;     // folders stay 4 wide with a 5-column Home Screen
let fo = null;
// back: { key } reopens the folder for the close of that app (foReturn): on the page holding it, no motion, no sound,
// hidden until foReveal (the layer covers the screen then).
function openFolder(btn, rename, drag, back) {
  if (fo || dropping || !gm || (dnd && !drag)) return;
  const tj = performance.now();
  const f = btn && hs.folders.get(btn._key.slice(7));
  if (!f) return;
  // Read source icon geometry before any DOM/style writes (#169: avoids forced layout later in openFolder).
  const ir = btn.querySelector(".app-icon").getBoundingClientRect();
  closeAppMenu();
  const W = vpW || window.innerWidth, H = vpH || window.innerHeight, u = gm.u;
  const wrap = el("div", editing ? "fo-wrap editing" : "fo-wrap");
  const scrim = el("div", "fo-scrim");
  const title = el("input", "fo-title");
  Object.assign(title, { value: f.name, maxLength: 24, autocapitalize: "words", autocorrect: "off", spellcheck: false, enterKeyHint: "done" });
  title.setAttribute("aria-label", "Folder name");
  const panel = el("div", "fo-panel");
  const strip = el("div", "fo-strip");
  panel.append(strip);
  const dots = el("div", "fo-dots");
  wrap.append(scrim, title, panel, dots);
  const pad = 14 * u;
  const pw = W - 36 * u, cw = (pw - 2 * pad) / FO_COLS, ch = gm.cellH;
  // The folder's columns are narrower than Home's: its icons get the same gap rule (iconFit), and without names the
  // rows are pulled apart to that gap too (owner 2026-11-18, icons never touch).
  const icF = Math.min(gm.icU * u, Math.floor(iconFit(cw, u) * 2) / 2);
  const named = document.documentElement.dataset.appNames !== "off";
  const gapY = named ? 6 * u : Math.max(6 * u, Math.max(ICON_GAP * icF, ICON_GAP_MIN * u) - (ch - icF));
  // Always a full page tall (iOS): the panel is the same near-square card for 2 apps or 16, apps from the top left.
  // It was sized to the rows in use, so a 2-app folder opened as a thin strip (home lane audit, 2026-11-01).
  const rows = FO_ROWS;
  const ph = rows * ch + (rows - 1) * gapY + 2 * pad;
  const left = (W - pw) / 2, top = Math.max(96 * u, H * 0.42 - ph / 2);
  panel.style.cssText = "left:" + left + "px;top:" + top + "px;width:" + pw + "px;height:" + ph + "px;--ic:" + icF + "px;";
  title.style.top = (top - 50 * u) + "px";
  dots.style.top = (top + ph + 12 * u) + "px";
  // name and dots fitted to the backdrop under them (#147), from the boxes set here: no layout read, no transforms
  fitOverScrim([[title, { x: W * 0.12, y: top - 50 * u, w: W * 0.76, h: 40 * u }], [dots, { x: W * 0.3, y: top + ph + 12 * u, w: W * 0.4, h: 7 * u }]]);
  const s = fo = { f, btn, wrap, panel, strip, title, dots, cw, ch, gapY, pad, rows, left, top, pw, ph, closing: false, W, H, u,
    cells: new Map(), pages: [], fp: 0, ptr: null, dirty: false };
  const want = drag ? f.apps.indexOf(drag.key) : back ? f.apps.indexOf(back.key) : -1;
  s.fp = want >= 0 ? Math.floor(want / FO_CAP) : 0;
  foPages(s);
  foShowPage(s, s.fp, true);
  const tc = performance.now();
  if (back) {
    s.hiddenOpen = true;
    wrap.style.visibility = "hidden";
    document.body.append(wrap);
    if (typeof paintIcons === "function") paintIcons(wrap);
    scrim.onclick = () => { if (document.activeElement === title) kbBlur(title); else closeFolder(); };
    title.onblur = () => { const v = title.value.trim().slice(0, 24); if (v && v !== f.name) { f.name = v; s.dirty = true; saveLayout(); } else title.value = f.name; };
    title.onkeydown = (e) => { if (e.key === "Enter") kbBlur(title); };
    foBind(s);
    return;
  }
  document.body.append(wrap);
  if (typeof paintIcons === "function") paintIcons(wrap);     // glass plates of the folder icons only (#169)
  btn.classList.add("fo-src");
  const dx = ir.left + ir.width / 2 - (left + pw / 2), dy = ir.top + ir.height / 2 - (top + ph / 2);
  const sc = ir.width / pw;
  const spo = SP_OPEN();
  // No backdrop blur on the panel while it grows (glass.css .mv): a live blur on a moving panel cost 20 to 100 ms frames at Glass 40 (issue #456).
  panel.classList.add("mv");
  setTimeout(() => panel.classList.remove("mv"), spo.ms + 40);
  // Reduce motion: the panel fades in where it rests (RM_FADE), as iOS does; it used to appear in one frame.
  if (motionOff()) panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: RM_FADE, easing: "ease-out" });
  else panel.animate([{ transform: "translate3d(" + dx + "px," + dy + "px,0) scale(" + sc + ")", opacity: 0.4, offset: 0 }, { opacity: 1, offset: 0.3 }, { transform: "translate3d(0,0,0) scale(1)", opacity: 1 }],
    { duration: spo.ms, easing: spo.css });
  const pr = mprobe("folderOpen", 400);
  const rmo = motionOff();
  scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: rmo ? RM_FADE : 240, easing: "ease-out" });
  if (!rmo) strip.animate([{ opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1 }], { duration: 340, easing: "ease-out" });
  title.animate(rmo ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: "translate3d(0,8px,0)" }, { opacity: 1, transform: "translate3d(0,0,0)" }],
    { duration: rmo ? RM_FADE : 260, delay: rmo ? 0 : 60, easing: EASE_OUT, fill: "backwards" });
  if (!drag) haptic("tap");
  // Rename done: the window grows under the keyboard before the field lets go (kbBlur, 2026-10-21, issue #542).
  scrim.onclick = () => { if (document.activeElement === title) kbBlur(title); else closeFolder(); };
  const commit = () => {
    const v = title.value.trim().slice(0, 24);
    if (v && v !== f.name) { f.name = v; s.dirty = true; saveLayout(); }
    else title.value = f.name;
  };
  title.onblur = commit;
  title.onkeydown = (e) => { if (e.key === "Enter") kbBlur(title); };
  foBind(s);
  pr.note.jsMs = Math.round(performance.now() - tj);
  pr.note.cellsMs = Math.round(tc - tj);
  pr.note.apps = f.apps.length;
  if (rename) setTimeout(() => { title.focus(); title.select(); }, 360);
  if (drag) {
    const cell = foCell(s, drag.key);
    drag.clone.style.zIndex = "73";   // above the open folder (.fo-wrap, 72)
    foLiftWith(s, { cell, clone: drag.clone, x: drag.x, y: drag.y, gx: drag.gx, gy: drag.gy, handoff: true });
  }
}

// Page elements for the folder's apps (a page is built when it is first shown; 200 apps open as fast as 16).
function foPages(s) {
  const n = Math.max(1, Math.ceil(s.f.apps.length / FO_CAP));
  while (s.pages.length < n) {
    const g = el("div", "fo-grid");
    g.style.cssText = "left:" + (s.pages.length * s.pw + s.pad) + "px;top:" + s.pad + "px;width:" + (s.pw - 2 * s.pad) + "px;grid-auto-rows:" + s.ch + "px;row-gap:" + s.gapY + "px;";
    s.strip.append(g);
    s.pages.push({ g, built: false });
  }
  while (s.pages.length > n) s.pages.pop().g.remove();
  s.dots.textContent = "";
  if (n > 1) for (let i = 0; i < n; i++) s.dots.append(el("i", i === s.fp ? "on" : ""));
}
function foCell(s, k) {
  let c = s.cells.get(k);
  if (c) return c;
  const it = appItems.get(k);
  c = el("button", "app");
  c.type = "button";
  c.append(appIcon(it ? it.spec : { letter: "?" }), el("div", "app-name", it ? it.name : k));
  c.setAttribute("aria-label", it ? it.name : k);
  wiggleVars(c, k);
  c._key = k;
  s.cells.set(k, c);
  fitNamesSoon();
  return c;
}
// Place the cells of folder page fp (built on first use). anim: FLIP the ones that moved on the shown page.
function foPlace(s, fp, anim) {
  const P = s.pages[fp];
  if (!P) return;
  P.built = true;
  const keys = s.f.apps.slice(fp * FO_CAP, (fp + 1) * FO_CAP);
  const live = new Set();
  keys.forEach((k, n) => {
    const c = foCell(s, k);
    const old = c.parentNode === P.g ? c._i : -1;
    if (c.parentNode !== P.g) P.g.append(c);
    const a = ((n / FO_COLS) | 0) + 1 + " / " + ((n % FO_COLS) + 1);
    if (c._area !== a) { c.style.gridArea = a; c._area = a; }
    c._i = n;
    live.add(c);
    if (anim && old >= 0 && old !== n && !motionOff()) {
      const [ox, oy] = foSlot(s, old), [nx, ny] = foSlot(s, n);
      c.animate([{ transform: "translate3d(" + (ox - nx) + "px," + (oy - ny) + "px,0)" }, { transform: "translate3d(0,0,0)" }], { duration: ms(240), easing: EASE_OUT, composite: "add" });
    }
  });
  for (const c of [...P.g.children]) if (!live.has(c)) c.remove();
}
function foShowPage(s, fp, instant) {
  fp = Math.max(0, Math.min(s.pages.length - 1, fp));
  if (fp !== s.fp) haptic("tick");
  s.fp = fp;
  for (const q of [fp - 1, fp, fp + 1]) if (s.pages[q]) foPlace(s, q, false);
  s.strip.style.transition = instant || motionOff() ? "none" : "transform 320ms cubic-bezier(0.22, 1, 0.36, 1)";
  s.strip.style.transform = "translate3d(" + -fp * s.pw + "px,0,0)";
  [...s.dots.children].forEach((d, i) => d.classList.toggle("on", i === fp));
}

function closeFolder(instant) {
  const s = fo;
  if (!s || s.closing) return;
  s.closing = true;
  fo = null;
  if (s.title === document.activeElement) s.title.blur();
  if (s.ptr) { clearTimeout(s.ptr.timer); clearTimeout(s.ptr.outT); clearTimeout(s.ptr.edgeT); }
  const done = () => {
    s.wrap.remove();
    s.btn.classList.remove("fo-src");
    if (s.dirty && !dnd && !dropping) { rebuildTiles(); render(hs, false); }
    if (pendingReload && !dnd && !dropping) { pendingReload = false; loadApps(); }
  };
  if (instant) { done(); return; }
  haptic("tick");
  // Read all computed opacity/transform and icon rect BEFORE writing pointerEvents, .mv, or cancelling animations (#169).
  const scrimEl = s.scrim || s.wrap.firstChild;
  const els = [s.panel, s.strip, s.title, s.dots, scrimEl];
  if (motionOff()) {
    const ops = els.map((x) => Number(getComputedStyle(x).opacity));
    s.wrap.style.pointerEvents = "none";
    for (const x of els) for (const a of x.getAnimations()) a.cancel();
    for (let i = 0; i < 4; i++) els[i].animate([{ opacity: ops[i] }, { opacity: 0 }], { duration: RM_FADE, easing: "ease-in", fill: "forwards" });
    const o = scrimEl.animate([{ opacity: ops[4] }, { opacity: 0 }], { duration: RM_FADE, easing: "ease-in", fill: "forwards" });
    o.onfinish = done; o.oncancel = done;
    return;
  }
  const ir = s.btn.querySelector(".app-icon").getBoundingClientRect();
  const pcs = getComputedStyle(s.panel);
  const fromT = pcs.transform && pcs.transform !== "none" ? pcs.transform : "translate3d(0,0,0) scale(1)";
  const ops = els.map((x, i) => Number(i === 0 ? pcs.opacity : getComputedStyle(x).opacity));
  s.wrap.style.pointerEvents = "none";
  for (const x of els) for (const a of x.getAnimations()) a.cancel();
  const dx = ir.left + ir.width / 2 - (s.left + s.pw / 2), dy = ir.top + ir.height / 2 - (s.top + s.ph / 2);
  mprobe("folderClose", 260);
  const spc = SP_CLOSE();
  s.panel.classList.add("mv");
  s.panel.animate([{ transform: fromT, opacity: ops[0] }, { transform: "translate3d(" + dx + "px," + dy + "px,0) scale(" + ir.width / s.pw + ")", opacity: 0 }],
    { duration: spc.ms, easing: spc.css, fill: "forwards" });
  for (let i = 1; i < 4; i++) els[i].animate([{ opacity: ops[i] }, { opacity: 0 }], { duration: 120, fill: "forwards" });
  const out = scrimEl.animate([{ opacity: ops[4] }, { opacity: 0 }], { duration: Math.min(spc.ms, 300), easing: "ease-out", fill: "forwards" });
  out.onfinish = done;
  out.oncancel = done;
}

// iOS: an app opened from a folder closes back into its icon in the folder, open again under the close. foLaunch
// remembers it (foBack); the close asks for the icon (iconWhere: __iconFor while the app is in front, closeApp and
// Settings' closeFx for the ones inside the page) and gets the cell's place in the folder, opened hidden at once;
// foReveal shows it once the shell's layer covers the screen. The switcher's card closes keep the folder tile.
let foBack = null;
function foReturn(hit) {
  const b = foBack;
  if (!b || fo || dnd || dropping || editing || Date.now() - b.at > 3600000) return null;
  const it = appItems.get(b.key), f = hs.folders.get(b.fid), btn = tileByKey.get("folder:" + b.fid);
  if (!it || !f || !f.apps.includes(b.key) || !hit(it) || !btn || !btn.isConnected) return null;
  const r = btn.getBoundingClientRect();
  if (!r.width || r.right <= 0 || r.left >= window.innerWidth) return null;     // its folder is not on the page shown
  foBack = null;
  openFolder(btn, false, null, { key: b.key });
  const c = fo && fo.cells.get(b.key), ic = c && c.isConnected && c.querySelector(".app-icon");
  if (!ic) { closeFolder(true); return null; }
  const sp = iconSpecOf(ic);
  if (document.hidden) foReveal();
  return sp;
}
function foReveal() {
  const s = fo;
  if (!s || !s.hiddenOpen) return;
  s.hiddenOpen = false;
  s.wrap.style.visibility = "";
  s.btn.classList.add("fo-src");
}

function foSlot(s, n) { return [(n % FO_COLS) * s.cw, Math.floor(n / FO_COLS) * (s.ch + s.gapY)]; }

// Touches on the panel: a tap launches, a hold lifts, a sideways swipe pages.
function foBind(s) {
  const panel = s.panel;
  panel.addEventListener("pointerdown", (e) => {
    if (mouseEcho(e)) return;           // the mouse echo of a touch tap: it pressed and launched the icon a second time
    // A tap or swipe whose pointerup never came left s.ptr set, and the open folder then ignored every touch
    // (2026-10-21). A new first finger means it is gone: end it as cancelled. A lifted icon is follow()'s.
    if (s.ptr && !s.ptr.lifted && e.isPrimary) finish({ pointerId: s.ptr.id }, true);
    if (s.ptr || s.closing) return;
    const cell = e.target.closest(".app");
    try { panel.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const p = s.ptr = { id: e.pointerId, cell, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, lifted: false, moved: false, swipe: false, t0: performance.now() };
    if (cell && !editing && motionHosted()) {           // the shell readies its motion layer and copies the icon
      const it = appItems.get(cell._key), ic = cell.querySelector(".app-icon");
      if (it && ic) { const sp = iconSpecOf(ic); hostMsg({ op: "motion-prep", cls: classOf(it) || ("page:" + ((it.app || {}).id || it.target || "")), icon: sp.icon, rect: sp.rect }); }
    }
    if (cell) { cell.classList.add("pressed"); p.timer = setTimeout(() => foLift(s), 350); }
  });
  panel.addEventListener("pointermove", (e) => {
    const p = s.ptr;
    if (!p || e.pointerId !== p.id || p.lifted) return;
    p.x = e.clientX; p.y = e.clientY;
    const dx = p.x - p.x0, dy = p.y - p.y0;
    if (!p.moved && Math.hypot(dx, dy) > 10) {
      p.moved = true;
      clearTimeout(p.timer);
      if (p.cell) p.cell.classList.remove("pressed");
      p.swipe = s.pages.length > 1 && Math.abs(dx) > Math.abs(dy);
      if (p.swipe) { s.strip.style.transition = "none"; mprobe("folderPage", 1500); }
    }
    if (p.swipe) {
      let x = -s.fp * s.pw + dx;
      const max = 0, min = -(s.pages.length - 1) * s.pw;
      if (x > max) x = max + rubber(x - max, s.pw); else if (x < min) x = min - rubber(min - x, s.pw);
      s.strip.style.transform = "translate3d(" + x + "px,0,0)";
      if (s.pages[s.fp + Math.sign(-dx)] && !s.pages[s.fp + Math.sign(-dx)].built) foPlace(s, s.fp + Math.sign(-dx), false);
    }
  });
  function finish(e, cancelled) {
    const p = s.ptr;
    if (!p || e.pointerId !== p.id || p.lifted) return;
    clearTimeout(p.timer);
    s.ptr = null;
    if (p.cell) p.cell.classList.remove("pressed");
    if (p.swipe) {
      const dx = p.x - p.x0, v = dx / Math.max(1, performance.now() - p.t0);
      const to = dx < -s.pw * 0.3 || (v < -0.3 && dx < -20) ? s.fp + 1 : dx > s.pw * 0.3 || (v > 0.3 && dx > 20) ? s.fp - 1 : s.fp;
      foShowPage(s, to);
      return;
    }
    if (!p.moved && !cancelled && p.cell && !editing) foLaunch(s, p.cell);
  }
  panel.addEventListener("pointerup", (e) => finish(e, false));
  panel.addEventListener("pointercancel", (e) => finish(e, true));
}

function foLaunch(s, cell) {
  const it = appItems.get(cell._key);
  if (!it) return;
  haptic("tap");
  const icon = cell.querySelector(".app-icon");
  if (motionHosted()) {
    // iOS: the app grows out of its icon inside the open folder; the folder closes under the shell's motion
    // layer once that covers the screen, so the page's last frame before it is hidden is the plain grid.
    // Apps inside the page and Settings too (launch puts them on the layer as well).
    launch(it, icon);
    foBack = { fid: s.f.id, key: cell._key, at: Date.now() };
    setTimeout(() => closeFolder(true), motionGrow() - 40);
    return;
  }
  // Measure before closeFolder detaches the cell, or the launch effect starts at the top-left.
  const rect = icon.getBoundingClientRect();
  closeFolder(true);
  launch(it, { getBoundingClientRect: () => rect });
}

function foLift(s) {
  const p = s.ptr;
  if (!p || p.lifted || s.closing || !p.cell) return;
  haptic("press");
  setEditing(true);
  const cell = p.cell;
  cell.classList.remove("pressed");
  const r = cell.getBoundingClientRect();
  const clone = liftClone(cell, r);
  clone.style.zIndex = "73";   // above the open folder (.fo-wrap, 72), or the drag is invisible
  s.ptr = null;
  foLiftWith(s, { cell, clone, x: p.x, y: p.y, gx: p.x - r.left, gy: p.y - r.top, pointerId: p.id });
}

// A lifted icon inside the open folder (from a long press in it, or brought in by a spring loaded drag).
function foLiftWith(s, o) {
  o.cell.classList.add("ph");
  const p = s.ptr = { lifted: true, cell: o.cell, clone: o.clone, x: o.x, y: o.y, gx: o.gx, gy: o.gy, raf: 0, out: false, outT: 0, edge: 0, edgeT: 0,
    w: o.clone.offsetWidth, gr: { left: s.left + s.pad, top: s.top + s.pad }, pr: { left: s.left, top: s.top, right: s.left + s.pw, bottom: s.top + s.ph }, settle: 0,
    stay: o.handoff ? performance.now() + 700 : 0 };      // brought in by a spring loaded drag: no drag-out bounce while the panel grows
  const drag = {
    move: (x, y) => { p.x = x; p.y = y; if (!p.raf) p.raf = requestAnimationFrame(() => foFrame(s)); },
    end: () => { if (fo === s && s.ptr === p) foDrop(s, p); },
  };
  if (o.handoff) handDrag(drag); else follow(o.pointerId, drag);
  p.drag = drag;
  mprobe("folderDrag", 5000);
  foFrame(s);
}

function foFrame(s) {
  const p = s.ptr;
  if (!p || !p.lifted) return;
  p.raf = 0;
  p.clone.style.transform = "translate3d(" + (p.x - p.gx) + "px," + (p.y - p.gy) + "px,0)";
  const m = 28 * s.u, pr = p.pr;
  const out = performance.now() > p.stay && (p.x < pr.left - m || p.x > pr.right + m || p.y < pr.top - m || p.y > pr.bottom + m);
  if (out && !p.out) { p.out = true; p.outT = setTimeout(() => foDragOut(s, p), 160); }
  else if (!out && p.out) { p.out = false; clearTimeout(p.outT); }
  // Hold at the panel's left or right side: the folder's previous or next page.
  const edge = out ? 0 : p.x < pr.left + m ? -1 : p.x > pr.right - m ? 1 : 0;
  if (edge !== p.edge) {
    clearTimeout(p.edgeT);
    p.edge = edge;
    if (edge && s.pages[s.fp + edge]) p.edgeT = setTimeout(() => { p.edge = 0; p.settle = performance.now() + 340; foShowPage(s, s.fp + edge); }, DRAG_EDGE_MS);
  }
  if (out || performance.now() < p.settle) return;
  const cx = p.x - p.gx + p.w / 2 - p.gr.left, cy = p.y - p.gy + 30 * s.u - p.gr.top;
  const col = Math.max(0, Math.min(FO_COLS - 1, Math.floor(cx / s.cw)));
  const row = Math.max(0, Math.min(s.rows - 1, Math.floor((cy - 30 * s.u) / (s.ch + s.gapY) + 0.5)));
  const j = Math.min(s.f.apps.length - 1, s.fp * FO_CAP + row * FO_COLS + col);
  const cur = s.f.apps.indexOf(p.cell._key);
  if (j !== cur && j >= 0) foMove(s, p, cur, j);
}

function foMove(s, p, cur, j) {
  const pagesBefore = Math.floor(cur / FO_CAP);
  s.f.apps.splice(cur, 1);
  s.f.apps.splice(j, 0, p.cell._key);
  for (let q = Math.min(pagesBefore, Math.floor(j / FO_CAP)); q <= Math.max(pagesBefore, Math.floor(j / FO_CAP)); q++) if (s.pages[q] && s.pages[q].built) foPlace(s, q, q === s.fp);
  s.dirty = true;
  haptic("tick");
}

function foDrop(s, p) {
  clearTimeout(p.outT); clearTimeout(p.edgeT); cancelAnimationFrame(p.raf);
  s.ptr = null;
  mpStop("folderDrag");
  lastHold = Date.now();
  tileHold = false;
  if (p.cell.parentNode && s.pages[s.fp] && p.cell.parentNode !== s.pages[s.fp].g) foShowPage(s, Math.floor(s.f.apps.indexOf(p.cell._key) / FO_CAP));
  const r = p.cell.getBoundingClientRect();
  p.clone.classList.remove("lifted");
  const from = p.clone.style.transform;
  const fin = () => { p.cell.classList.remove("ph"); p.clone.remove(); haptic("tap"); s.dirty = true; saveLayout(); };
  const a = p.clone.animate([{ transform: from }, { transform: "translate3d(" + r.left + "px," + r.top + "px,0)" }], { duration: ms(200), easing: EASE_OUT, fill: "forwards" });
  a.onfinish = fin;
  a.oncancel = fin;
}

// Out of the panel: the app leaves the folder, the folder closes and the home grid takes the drag (the
// icon has no cell until it rests on one or is let go).
function foDragOut(s, p) {
  if (fo !== s || s.ptr !== p || !p.lifted) return;
  const key = p.cell._key;
  clearTimeout(p.edgeT); cancelAnimationFrame(p.raf);
  mpStop("folderDrag");
  HM.removeKey(hs, key);
  HM.append(hs, key);                 // a cell for now; the drag starts from the layout without it
  s.dirty = false;
  s.ptr = null;
  closeFolder();
  rebuildTiles();
  render(hs, false);
  const nb = tileByKey.get(key);
  if (!nb) return;
  p.clone.style.zIndex = "";
  dndStart({ key, ph: nb, clone: p.clone, r: { width: p.clone.offsetWidth }, fx: p.x, fy: p.y, gx: p.gx, gy: p.gy, handoff: true });
  if (dnd) {
    // Start from the layout without it: the cell given above is only where it lands if let go off the grid.
    dnd.view = HM.clone(dnd.base);
    nb.remove(); nb._p = nb._i = undefined;
  }
}

// Remove folder (long press menu, minus badge): its apps take its cell and the cells after it.
// No confirm (iOS asks; here it is one tap away from Undo): the toast's Undo puts the folder back as it was (#146).
function unfolder(id) {
  if (!hs.folders.has(id)) return;
  const prev = HM.clone(hs), name = hs.folders.get(id).name || "Folder";
  haptic("warning");
  HM.unfolder(hs, id);
  rebuildTiles();
  render(hs, true);
  saveLayout();
  undoToast(name + " removed; its apps are on the page", () => restoreLayout(prev));
}

// Hide (Remove from Home) and show again, through the model (used by hideApp and the Hidden sheet).
function layoutHide(key) { HM.hide(hs, key); rebuildTiles(); render(hs, true); saveLayout(); }
function layoutUnhide(key) { HM.unhide(hs, key); rebuildTiles(); render(hs, false); saveLayout(); }

// The first-run welcome's "Your apps" page (welcome.js, owner 2026-11-25): every app with whether it is on Home, and one
// call that puts a set on Home and takes another off (to the App Library; nothing is uninstalled). One save.
window.phoneHomeApps = {
  ready: () => appsReady && layoutOk && !!hs,
  list: () => [...appItems.values()].filter((d) => d && d.key && !HM.isFolder(d.key) && !(d.app && d.app.home === false))
    .map((d) => ({ key: d.key, name: d.name || d.key, onHome: !hs.hidden.has(d.key), id: d.app ? d.app.id : null,
      icon: () => appIcon(d.spec) })),      // the page's icon grid: the same tile art as Home
  set: (on, off) => {
    if (!layoutOk) return false;
    for (const k of off || []) if (appItems.has(k) && !hs.hidden.has(k)) HM.hide(hs, k);
    for (const k of on || []) if (hs.hidden.has(k)) HM.unhide(hs, k);
    HM.dropEmptyPages(hs);
    rebuildTiles(); render(hs, true); saveLayout();
    return true;
  },
};

// Test hook (Mac kit, inspector): the grid metrics and the live layout.
// covered: per page, the cells widgets cover (#79); free(p): the first cell of page p that is empty and not covered.
window.__he = { gm: () => gm, go: (p) => setPage(p, 0, true), state: () => ({ ...HM.serialize(hs), cap: hs.cap, page, editing, shown: pageEls.length, drag: !!dnd, folder: !!fo,
  covered: hs.pages.map((_, p) => [...HM.coveredCells(hs, p)].sort((a, b) => a - b)), check: HM.check(hs, [...appItems.keys()]) }),
  free: (p) => { const pg = hs.pages[p] || [], c = HM.coveredCells(hs, p); for (let i = 0; i < hs.cap; i++) if (pg[i] == null && !c.has(i)) return i; return -1; } };

// A launcher item that opens its own window (native, desktop entry, Chromium web app, terminal, files, browser).
function isNativeItem(a) {
  const m = (a && a.app) || {};
  return !!(m.desktop || m.kind === "native" || m.kind === "webapp" || (!!a.target && a.target !== "settings"));
}
function launch(a, tile) {
  if (a.folder) { openFolder(a.btn); return; }
  foBack = null;          // foLaunch sets it again after this for an app in a folder
  const m = a.app || {};
  const native = isNativeItem(a);
  const fail = () => { hostMsg({ op: "launch", on: false }); launchDone(false); toast("Could not open " + a.name); };
  // A native app (its own window, its own workspace) is asked for only once the ghost covers the
  // screen (launchFx calls go): the workspace switch freezes this page, and a switch started at
  // the tap crossfaded plain home into the app with no zoom at all.
  const go = () => {
    // with the shell's motion: nothing opens or switches until the icon has grown to the full screen (motionGrow())
    const S = motionHosted() && native ? { delay: motionGrow() } : { settle: LAUNCH_SETTLE };
    if (a.target) api("/api/open", { target: a.target, ...S }).catch(fail);
    else if (m.desktop) api("/api/open", { desktop: m.id.slice(8), ...S }).catch(fail);
    else api("/api/open", { app: m.id, ...S }).catch(fail);
  };
  if (native && motionHosted()) {
    // The motion is drawn by the shell (shell/motion.py) on a layer above everything: the icon grows into
    // the window there, and this page draws nothing (applaunch 2026-10-19: page-drawn motions around a
    // workspace switch showed late and old frames). The press look goes at once, so the page's last frame
    // before it is hidden is the plain grid.
    const spec = iconSpecOf(tile);
    unpress(true);
    const color = m.kind === "webapp" ? (m.liveColor || m.themeColor) : null;
    const tint = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(color || "") ? color : "";
    const r = tile.getBoundingClientRect();
    lastLaunch = { l: r.left, t: r.top, w: r.width, h: r.height, at: Date.now(), native: true };
    spec.cls = classOf(a);
    spec.color = tint || getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#101012";
    spec.wait = SLOW_APP.test(m.id || "") ? LAUNCH_SLOW_S : 0;
    hostMsg({ op: "launch", motion: spec, wait: spec.wait, bar: tint || undefined });
    go();
    return;
  }
  // Apps drawn inside this page (Settings, apps/<id>) open on the same layer as the native ones, Reduce motion included
  // (the layer cross-fades then). Settings used to run the page's own ghost and its sheet spring at once: two motions,
  // and the ghost's fade ended with WebKit showing an older frame again (the flash before Settings stayed, 2026-10-28).
  // Camera starts its preview at the tap, so its first frame is there when the view connects (shell/camera.mjs prestart)
  if (!native && m.id === "camera") api("/api/camera/prestart", {}).catch(() => {});
  if (!native && motionHosted() && tile && tile.nodeType === 1) {
    if (a.target === "settings") openSettingsMotion(tile);
    else openAppMotion(a, m, tile);
    return;
  }
  launchFx(tile, native, native ? go : null, SLOW_APP.test(m.id || ""), m.kind === "webapp" ? (m.liveColor || m.themeColor) : null);
  if (native) return;
  if (a.target === "settings") settings.open();
  else openApp(m, tile);
}

// An app inside the page (apps/<id> in #appview, or Settings) on the shell's motion layer (shell/motion.py), like the
// native ones: the page's own zoom of #appview ended with WebKit putting one older frame back on screen in 3 to 4 of 16
// opens and closes (applaunch 2026-10-20). The layer grows the icon to the view's place (target, CSS px); under it
// show(ready) opens the view with no motion of its own, and ready(ms) lets the layer go ms after the next frame, once the
// view has drawn and gone still (old frames show then). cancel(): a home swipe while the layer is up took the launch
// back (issue #590, as #564 does for native apps): the shell plays the grow backwards into the icon
// (MotionController.cancel_launch); the view never opens, or closes at once with no motion of its own.
function pageLaunch(tile, cls, target, show, cancel) {
  const spec = iconSpecOf(tile);
  unpress(true);
  const r = tile.getBoundingClientRect();
  const L = lastLaunch = { l: r.left, t: r.top, w: r.width, h: r.height, at: Date.now(), page: true };
  spec.cls = cls;
  spec.color = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#101012";
  spec.target = target;
  hostMsg({ op: "launch", motion: spec, wait: 0 });
  L.cancel = () => { L.cancelled = true; cancel(); };
  setTimeout(() => {
    if (L.cancelled) return;
    let done = false;
    show((ms) => {
      if (done) return;
      done = true;
      requestAnimationFrame(() => setTimeout(() => { if (!L.cancelled) hostMsg({ op: "motion-ready" }); }, ms));
    });
  }, motionGrow() - 40);
}
function openAppMotion(a, m, tile) {
  const av = $("appview");
  pageLaunch(tile, "page:" + m.id, [av.offsetLeft, av.offsetTop, av.offsetWidth, av.offsetHeight], (ready) => {
    openApp(m, null);                 // no page motion: the layer covers the screen now
    appOrigin = tile.isConnected ? tile : null;
    $("appframe").addEventListener("load", () => ready(260), { once: true });
    setTimeout(() => ready(260), 900);
  }, () => { if (state.openApp && state.openApp.id === m.id) closeApp(true); });
}
// Settings (a sheet in this page) is an app like the others: it opens in place under the grown icon and closes into
// its icon through the layer (settings.js close, closeFx below). Its rect is the sheet below the status bar, as an app
// window's is. 160 ms after its first frame: the root list is built already, its summaries fill in place.
const settingsRect = () => {
  const top = $("settings").offsetTop;     // below the status bar, as #appview (style.css)
  return [0, top, window.innerWidth, window.innerHeight - top];
};
function openSettingsMotion(tile) {
  pageLaunch(tile, "page:settings", settingsRect(), (ready) => { settings.open(undefined, { instant: true }); ready(160); },
    () => settings.close({ quiet: true }));
}
window.__pageLaunchCancel = () => { if (lastLaunch && lastLaunch.cancel) lastLaunch.cancel(); };

// ---- shell-drawn motion (shell/motion.py) ----
// The shell has the motion layer when it answers to op "launch" with motion: phone-shell.py sets
// window.__phoneMotion at load. Older shells: the page's own ghost (launchFx) as before.
const motionHosted = () => !!window.__phoneMotion;
// motion-prep for this tile, once per press (the press timer, or the click of a quicker tap).
function prepMotion(tile) {
  if (!tile || editing || !tile._app || !motionHosted() || performance.now() - (tile._prepAt || 0) < 1000) return;
  tile._prepAt = performance.now();
  const sp = iconSpecOf(tile.firstChild);
  const pc = classOf(tile._app) || ("page:" + ((tile._app.app || {}).id || tile._app.target || ""));
  hostMsg({ op: "motion-prep", cls: pc, icon: sp.icon, rect: sp.rect });   // rect: the shell copies the icon's pixels
}
// The icon as the motion layer needs it: its box on screen without the press scale, corner radius and
// picture (the <img> the page shows, styled icons included).
function iconSpecOf(tile) {
  let r = tile.getBoundingClientRect();
  let l = r.left, t = r.top, w = r.width, h = r.height;
  const box = tile.nodeType === 1 ? (tile.classList.contains("app-icon") ? tile : tile.querySelector(".app-icon")) : null;
  // Undo the press scale around the centre as it is drawn now, not as 92%: a rect taken while the press runs in or
  // back (WebKit's mouse events after a tap start a second gesture as the press goes) read 57 px for a 60 px icon,
  // missed motiond's icon copy and cost a screencopy that stalled the compositor in the open (issue #589).
  const tf = tile.nodeType === 1 ? getComputedStyle(tile).transform : "none";
  if (tf && tf !== "none") {
    const m = new DOMMatrixReadOnly(tf), s = Math.hypot(m.a, m.b);
    if (s > 0.5 && Math.abs(s - 1) > 0.001) {
      const cx = l + w / 2, cy = t + h / 2;
      w /= s; h /= s; l = cx - w / 2; t = cy - h / 2;
    }
  }
  let rad = 14;
  if (box) {
    const v = getComputedStyle(box).borderTopLeftRadius || "";
    rad = v.endsWith("%") ? parseFloat(v) / 100 * w : parseFloat(v) || rad;
  }
  const img = box && box.querySelector("img");
  const icon = img && img.complete && img.naturalWidth ? (img.currentSrc || img.src) : "";
  return { rect: [l, t, w, h], r: rad, icon };
}
// A launcher item's window class, as Hyprland reports it (the shell matches the window and the icon by it).
function classOf(a) {
  const m = (a && a.app) || {};
  if (m.class) return m.class;
  if (m.desktop || (m.id || "").startsWith("desktop:")) return (m.id || "").slice(8);
  if (a && a.target === "terminal") return "foot";
  if (a && a.target === "files") return "org.gnome.Nautilus";
  if (a && a.target === "browser") return (browserInfo && browserInfo.class) || "";
  return "";
}
// For the shell's close motion: where the icon of the window class cls is on the screen now (the visible
// Apps page, or the folder holding it), or null when it is not on screen.
window.__iconFor = (cls) => {
  if (!cls) return null;
  const want = String(cls).toLowerCase();
  return iconWhere(document.hidden, (a) => { const c = classOf(a).toLowerCase(); return c && (c === want || ("desktop:" + want) === String(a.key || "").toLowerCase()); });
};
// The icon of the first launcher item hit(item) accepts that is on screen now, as the motion layer needs it, or null.
// back: the icon may be the one in the folder the app was opened from (foReturn), opened again for this close.
function iconWhere(back, hit) {
  if (back) { const fr = foReturn(hit); if (fr) return fr; }
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > 0 && r.left < window.innerWidth && r.bottom > 0 && r.top < window.innerHeight; };
  for (const [key, btn] of tileByKey) {
    if (key.startsWith("folder:")) {
      const f = hs.folders.get(key.slice(7));
      if (f && f.apps.some((k) => hit(appItems.get(k) || {})) && vis(btn)) {
        const box = btn.querySelector(".app-icon, .tile") || btn;
        const s = iconSpecOf(box); s.icon = ""; return s;
      }
    } else if (hit(btn._app || {}) && vis(btn)) return iconSpecOf(btn.firstChild);
  }
  return null;
}

// Launch effect: a screen-sized ghost grows from the icon's footprint while a copy of the icon swells
// and fades on top of it (transform and opacity only, short lived layers, nothing left behind).
// Native apps (go given): once the ghost is drawn full (about 300 ms) the shell leaves home at once
// for an empty workspace in the ghost's colour (op "launch" with bg; phone-shell.py prelaunch), where
// the bars take their app look and resize the apps unseen, and go() asks the server for the app,
// which waits LAUNCH_SETTLE ms before switching to an open one. Home never shows again between the
// tap and the app. If the page is still shown after LAUNCH_WAIT ms the ghost fades. Measured
// 2026-10-19 (screen recordings, frame by frame): before, a running app crossfaded from plain home,
// every app jumped under the status bar mid-fade, and a cold app saw home come back when the ghost
// faded after 700 ms.
// LAUNCH_SETTLE 0: app windows keep their size at a switch now (floating home, phone-shell fit_home).
const LAUNCH_SETTLE = 0, LAUNCH_WAIT = 6000, MOTION_GROW = 440;
// The layer's grow, after which the app is switched in under it. Reduce motion: the layer cross-fades in about 100 ms
// instead (shell/motion.py), so the app comes after 150.
const motionGrow = () => motionOff() ? 150 : MOTION_GROW;
// Apps that take 10 to 30 s to show a window (Android through Waydroid, Steam and its games): the shell waits
// LAUNCH_SLOW_S before it gives up and goes home (issue #480).
const SLOW_APP = /^desktop:(waydroid\.|steam|Half-Life|Clicker)/i, LAUNCH_SLOW_S = 40;
let ghost = null, ghostIcon = null, launchWait = null;
// A finger on the pill of an app inside the page (or Settings): the shell copies the view now, so the close a flick
// starts finds its picture read by the lift (issue #845: copied at the close, it started 41-56 ms late). The close
// (motion-pageclose) uses that copy when its rect is the same, else copies again.
const pageCapture = (rect) => { if (motionHosted() && !document.hidden && !launchLive() && rect) hostMsg({ op: "motion-pagecap", from: rect }); };
const hostMsg = (m) => { try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
// color: a web app's last page colour (or its themeColor): the ghost and the status bar start in it, so a dark
// app opens dark (docs/BROWSER.md "Status bar colour").
function launchFx(src, native, go, slow, color) {
  if (launchWait) launchDone(null);
  if (!ghost) {
    ghost = el("div", "launch-ghost");
    ghost.hidden = true;
    ghostIcon = el("div", "launch-icon");
    ghostIcon.hidden = true;
    document.body.append(ghost, ghostIcon);
  }
  const r = src.getBoundingClientRect();
  const W = window.innerWidth, H = window.innerHeight;
  lastLaunch = { l: r.left, t: r.top, w: r.width, h: r.height, at: Date.now() };
  ghost.getAnimations().forEach((x) => x.cancel());
  ghostIcon.getAnimations().forEach((x) => x.cancel());
  ghost.style.transform = ghost.style.opacity = "";
  const tint = /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(color || "") ? color : "";
  ghost.style.background = tint;
  ghostStaged = false;
  ghost.hidden = false;
  // Native apps grow on a stiffer spring (99% at 215 ms, was 310): the app is asked for only once
  // the ghost is full, so its spring is the launch's latency.
  const spr = go ? springEasing(0, 1200, 72) : springEasing(0, 700, 58);
  const sp = motionOff() ? { css: "linear", ms: 1 } : spr;
  mprobe("launch", sp.ms);
  const grow = ghost.animate([
    { transform: "translate3d(" + r.left + "px," + r.top + "px,0) scale(" + r.width / W + "," + r.height / H + ")", opacity: 0.6 },
    { transform: "translate3d(0,0,0) scale(1,1)", opacity: 1 },
  ], { duration: sp.ms, easing: sp.css, fill: "forwards" });
  if (!motionOff()) {
    ghostIcon.hidden = false;
    ghostIcon.textContent = "";
    const ic = src.cloneNode(true);
    ic.style.cssText = "width:" + r.width + "px;height:" + r.height + "px;margin:0;animation:none";
    ghostIcon.style.cssText = "width:" + r.width + "px;height:" + r.height + "px";
    ghostIcon.append(ic);
    const k = Math.min(3.2, W / r.width * 0.55);
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const tx = W / 2 - cx, ty = H * 0.42 - cy;
    const gi = ghostIcon.animate([
      { transform: "translate3d(" + r.left + "px," + r.top + "px,0) scale(1)", opacity: 1 },
      { transform: "translate3d(" + (r.left + tx * 0.7) + "px," + (r.top + ty * 0.7) + "px,0) scale(" + k * 0.8 + ")", opacity: 0.9, offset: 0.55 },
      { transform: "translate3d(" + (r.left + tx) + "px," + (r.top + ty) + "px,0) scale(" + k + ")", opacity: 0 },
    ], { duration: Math.max(1, go ? Math.round(sp.ms * 0.8) : sp.ms), easing: "cubic-bezier(0.3, 0, 0.2, 1)", fill: "forwards" });
    // Hidden with its last keyframe still applied: cancel() first dropped it to its unanimated place at
    // full opacity for one frame before `hidden` took effect (the logo flash, 2026-10-19 recordings).
    gi.onfinish = () => { ghostIcon.hidden = true; };
  }
  if (!go) {
    grow.onfinish = () => setTimeout(() => {
      const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms(220), easing: "ease-out", fill: "forwards" });
      out.onfinish = () => { ghost.hidden = true; };     // no cancel first: see gi.onfinish
    }, 120);
    return;
  }
  const w = launchWait = { grow, sent: false, timer: 0 };
  const send = () => {
    if (w.sent || launchWait !== w) return;
    w.sent = true;
    hostMsg({ op: "launch", bg: getComputedStyle(ghost).backgroundColor, wait: slow ? LAUNCH_SLOW_S : 0, bar: tint || undefined });
    go();
  };
  // At the end of the grow the ghost's full state becomes plain style (no animation fill left to
  // drop out). Sent from the frame after one that drew it (rAF runs only for frames this page draws;
  // the first can come 110 to 190 ms late, issue #199): the shell then leaves home at once.
  let full = false;
  grow.onfinish = () => {
    if (launchWait !== w) return;
    ghost.style.transform = "none"; ghost.style.opacity = "1";
    grow.cancel();
    full = true;
  };
  const poll = () => {
    if (w.sent || launchWait !== w) return;
    if (full === 2) { send(); return; }
    if (full === true) full = 2;
    requestAnimationFrame(poll);
  };
  requestAnimationFrame(poll);
  setTimeout(send, 900);
  w.timer = setTimeout(() => launchDone(false), slow ? LAUNCH_SLOW_S * 1000 : LAUNCH_WAIT);
}
// End of a native launch's wait. switched: the app is in front (the page is hidden), so the ghost goes
// at once, unseen. false: no app came (or the request failed), so the ghost fades and the bars go
// back to the home look. null: a newer launch took over.
function launchDone(switched) {
  const w = launchWait;
  if (!w) return;
  launchWait = null;
  clearTimeout(w.timer);
  if (switched === null) return;
  if (switched || document.hidden) {
    // The ghost stays as it is: Hyprland's crossfade into the app shows this page's last frame, and a
    // ghost removed here was drawn away first (2 frames of plain home mid-launch, 2026-10-19). The next
    // arrival takes it over, or the page's first visible frame drops it (ghostHeld).
    ghostHeld = true;
    return;
  }
  if (w.sent) hostMsg({ op: "launch", on: false });
  const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms(220), easing: "ease-out", fill: "forwards" });
  out.onfinish = () => { ghost.hidden = true; };
}
let ghostHeld = false, arriveTimer = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden && launchWait) launchDone(true);
  else if (!document.hidden && ghostHeld && !arrivePending && !ghostStaged) { ghostHeld = false; ghost.hidden = true; }
});

// Arrival: the owner came back to the home screen from a native app (the shell sends the page event
// "phone-home" when workspace 1 is shown; if the page is still hidden then, it plays on the first visible frame).
// With a recent launch the screen-sized ghost shrinks back into that icon; the pages settle in from 105%.
// Transform and opacity only, nothing is left running.
let lastLaunch = null, lastArrive = 0, arrivePending = false, ghostStaged = false;
// A launch is live on the shell's layer until its motion ends ('phone-motion-done'): the home pill takes it back then
// (issue #564 native apps, #590 apps inside the page). 8 s at most, the layer's own limit.
const launchLive = () => motionHosted() && !!lastLaunch && !!(lastLaunch.native || lastLaunch.page) && !lastLaunch.done && Date.now() - lastLaunch.at < 8000;
window.addEventListener("phone-motion-done", () => { if (lastLaunch && Date.now() - lastLaunch.at > 30) lastLaunch.done = true; });
function arriveHome() {
  // The page is still hidden when "phone-home" comes (the window is not mapped yet): remember it and
  // play when visibilitychange reports the first visible frame, or animations would run unseen.
  const skip = () => motionOff() || lock.classList.contains("show") || aodOn || state.openApp || !!sw ||
    (window.__motionClose && Date.now() - window.__motionClose < 3000);     // the shell's layer did it
  const recent = () => lastLaunch && Date.now() - lastLaunch.at < 600000;
  if (document.hidden) {
    arrivePending = true;
    // The switcher comes up instead (pill hold): no arrival, and the launch's ghost must not cover it.
    if (skip() && ghostHeld && ghost) { ghost.hidden = true; ghostHeld = false; }
    // Stage the ghost full screen now (static, no animation), so the first visible frame already
    // shows it under the departing app's crossfade instead of plain home with the ghost popping in
    // two frames later (motion-native, 2026-10-16).
    if (ghost && recent() && !skip()) {
      ghost.getAnimations().forEach((x) => x.cancel());
      ghost.style.transform = "none"; ghost.style.opacity = "1"; ghost.hidden = false; ghostStaged = true;
    }
    return;
  }
  arrivePending = false;
  clearTimeout(arriveTimer);
  if (ghostHeld && ghost && !ghost.hidden) ghostStaged = true;    // the launch's ghost, still full: same as staged
  ghostHeld = false;
  const unstage = () => { if (ghostStaged) { ghostStaged = false; ghost.hidden = true; ghost.style.transform = ghost.style.opacity = ""; } };
  const n = Date.now();
  if (n - lastArrive < 600) { unstage(); return; }
  lastArrive = n;
  if (skip()) { unstage(); return; }
  const W = window.innerWidth, H = window.innerHeight;
  const sp = springEasing(0, 520, 46);
  mprobe("arrive", Math.min(sp.ms, 500));
  const pg = $("pager");
  if (pg) pg.animate([{ transform: "scale(1.05)" }, { transform: "scale(1)" }], { duration: sp.ms, easing: sp.css });
  // The dock comes in with the pages as if the whole screen scaled from its centre (it is outside the pager).
  if (!onLib()) { const r = dockEl.getBoundingClientRect(), dy = 0.05 * (r.top + r.height / 2 - H / 2); dockEl.animate([{ transform: "translate3d(0," + dy + "px,0) scale(1.05)" }, { transform: "none" }], { duration: sp.ms, easing: sp.css }); }
  if (!ghost) return;
  const r = recent() ? lastLaunch : null;
  ghost.getAnimations().forEach((x) => x.cancel());
  ghost.hidden = false;
  ghostStaged = false;
  ghost.style.transform = ghost.style.opacity = "";
  // iOS: the app shrinks into its icon and only then gives way to it. The ghost keeps full opacity for
  // the first 75% of the (spring) progress and fades over the slow settle at the icon's size; it used to
  // fade from the start, and on screen it was gone in 2 to 3 frames (2026-10-19 recordings).
  const sh = springEasing(0, 700, 58);
  const a = ghost.animate(r ? [
    { transform: "translate3d(0,0,0) scale(1,1)", opacity: 1, offset: 0 },
    { opacity: 1, offset: 0.75 },
    { transform: "translate3d(" + r.l + "px," + r.t + "px,0) scale(" + r.w / W + "," + r.h / H + ")", opacity: 0, offset: 1 },
  ] : [{ transform: "none", opacity: 1 }, { transform: "none", opacity: 0 }],
  r ? { duration: sh.ms, easing: sh.css, fill: "forwards" } : { duration: 260, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "forwards" });
  a.onfinish = () => { ghost.hidden = true; };          // no cancel first: see launchFx gi.onfinish
}
// Unlock from the locker (iOS): home settles in from 105% as the lock lets go, as at an arrival from an app (it came in
// flat and at once, #21 2026-11-01). The page draws under the session lock but none of it is seen; the locker lets go
// 250-280 ms after the server's yes (lock.js UNLOCK_MS + the release), about when "unlock" comes here. So the pager and
// dock take the 105% at once, under the lock, and the settle starts at UNLOCK_ARRIVE_MS: a settle started after the
// release showed home flat for a frame and then popped to 105% (recording m2). Nothing when an app is in front (the
// page is hidden), with Reduce motion, a folder or the switcher open.
const UNLOCK_ARRIVE_MS = 250;
function unlockArrive() {
  if (motionOff() || document.hidden || aodOn || lock.classList.contains("show") || state.openApp || sw || fo) return;
  const H = window.innerHeight, pg = $("pager");
  const dock = !onLib();
  const r = dockEl.getBoundingClientRect(), dockFrom = "translate3d(0," + 0.05 * (r.top + r.height / 2 - H / 2) + "px,0) scale(1.05)";
  const held = [];
  const hold = (el, from) => { if (!el) return; el.animate([{ transform: from }, { transform: from }], { duration: UNLOCK_ARRIVE_MS + 400, fill: "forwards" }).id = "unlock-hold"; held.push(el); };
  hold(pg, "scale(1.05)");
  if (dock) hold(dockEl, dockFrom);
  setTimeout(() => {
    for (const el of held) el.getAnimations().forEach((x) => { if (x.id === "unlock-hold") x.cancel(); });
    if (lock.classList.contains("show") || document.hidden) return;
    const sp = SP_CLOSE();
    mprobe("unlockArrive", Math.min(sp.ms, 500));
    if (pg) pg.animate([{ transform: "scale(1.05)" }, { transform: "scale(1)" }], { duration: sp.ms, easing: sp.css });
    if (dock) dockEl.animate([{ transform: dockFrom }, { transform: "none" }], { duration: sp.ms, easing: sp.css });
  }, UNLOCK_ARRIVE_MS);
}
window.addEventListener("phone-home", arriveHome);
// The shell's home gesture while the keyboard is up on home (phone-shell.py): it sends the keyboard away; search
// goes away with it, the chat composer keeps its text. An app inside the page or Settings closes too, as a native
// app does (2026-10-21, issue #488; it only hid the keyboard).
// A home flick clears whatever sits above home (2026-10-21: an open thread, a sheet or a folder ignored it, and on the
// Agents page it stayed there) and lands on Apps 1, as goHome does for every other way home.
window.addEventListener("phone-home-gesture", () => { if (search.isOpen()) search.close(); else goHome(); });

// Long press on an icon (iOS 26 / Android 16 style): Edit Home Screen, App info, Remove from Home
// (hides the icon, the app stays installed) and Uninstall where the phone can uninstall it.
let menuEl = null, menuBtn = null;
const MENU_IC = {
  edit: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.8"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.2"/></svg>',
  hide: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l1 12.2h9l1-12.2M10.2 10.5v5.5M13.8 10.5v5.5"/></svg>',
  rename: '<svg viewBox="0 0 24 24"><path d="M4.5 19.5h4l10-10-4-4-10 10z"/></svg>',
  open: '<svg viewBox="0 0 24 24"><path d="M9 5H5v14h14v-4M13 5h6v6M19 5l-8 8"/></svg>',
  add: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8M12 8v8"/></svg>',
  size: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M13 17h4v-4M17 17l-6-6"/></svg>',
};
// What "Uninstall" does for this app, or null when it can only be hidden (a pacman app, a
// built-in tile, a Steam game shortcut).
function uninstallKind(a) {
  const m = a && a.app;
  if (!m || a.folder) return null;
  if (m.source === "android") return "android";
  if (m.source === "flatpak") return "flatpak";
  if (m.kind === "webapp" && (!m.desktop || m.removable)) return "webapp";
  if (!m.desktop) return "folder";           // ~/phone/apps/<id> (git keeps it)
  return null;
}
function closeAppMenu(instant) {
  if (!menuEl) return;
  // Why the last menu closed and how long after it opened, for /api/ui-text (motionHome.menuClose).
  motionStat.menuClose = { by: probing() ? String(new Error().stack || "").split("\n")[1] || "" : "", afterMs: Math.round(performance.now() - (menuEl._t0 || 0)) };
  const wrap = menuEl, menu = wrap.querySelector(".appmenu");
  menuEl = null;
  if (menuBtn) { menuBtn.classList.remove("lifted"); menuBtn = null; }
  if (instant === true || motionOff() || !menu) { wrap.remove(); return; }
  // Shrinks back toward the icon and fades (120 ms), so the menu does not just vanish.
  wrap.style.pointerEvents = "none";
  menu.classList.add("mv");                            // no live blur on the way out (glass.css)
  const t = menu.style.transform;
  menu.getAnimations().forEach((x) => x.cancel());
  const a = menu.animate([{ transform: t + " scale(1)", opacity: 1 }, { transform: t + " scale(0.85)", opacity: 0 }], { duration: 120, easing: "cubic-bezier(0.3, 0, 0.8, 0.15)", fill: "forwards" });
  const sc = wrap.querySelector(".appmenu-scrim");
  if (sc) sc.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease-out", fill: "forwards" });
  a.onfinish = a.oncancel = () => setTimeout(() => wrap.remove(), 40);
}
function openAppMenu(btn) {
  const a = btn._app;
  if (!a) return;
  const tile = btn.querySelector(".app-icon");
  showMenu(btn, tile.getBoundingClientRect(), (item) => {
    if (a.folder) {
      item("Open", "open", () => openFolder(a.btn));
      item("Rename", "rename", () => openFolder(a.btn, true));
      item("Edit home screen", "edit", () => setEditing(true));
      item("Remove folder", "hide", () => unfolder(a.id), "danger");
    } else if (btn._lib) {
      // App Library: an app removed from Home can go back there; the rest of the Home Screen is not on this page
      if (hs.hidden.has(btn._key)) item("Add to home screen", "add", () => { unhideApp(btn._key); toast(a.name + " added to the home screen"); });
      item("App info", "info", () => showAppInfo(a, tile));
      if (uninstallKind(a)) item("Uninstall", "trash", () => confirmUninstall(a), "danger");
    } else {
      item("Edit home screen", "edit", () => setEditing(true));
      item("App info", "info", () => showAppInfo(a, tile));
      item("Remove from home screen", "hide", () => hideApp(a, btn));
      if (uninstallKind(a)) item("Uninstall", "trash", () => confirmUninstall(a), "danger");
    }
  });
}
// The long press menu of btn (an icon or a widget's slot), springing from rect r; build(item) adds its rows.
function showMenu(btn, r, build) {
  closeAppMenu();
  lastHold = Date.now();
  haptic("press");
  btn.classList.add("lifted");
  menuBtn = btn;
  const wrap = el("div", "appmenu-wrap");
  const scrim = el("div", "appmenu-scrim");
  const menu = el("div", "appmenu mv");
  const item = (label, ic, fn, cls) => {
    const row = el("button", "row am-row" + (cls ? " " + cls : ""));
    row.type = "button";
    const i = el("span", "am-ic");
    i.innerHTML = MENU_IC[ic];
    row.append(el("span", "am-label", label), i);
    row.onclick = () => { haptic("tick"); closeAppMenu(); fn(); };
    menu.append(row);
  };
  build(item);
  wrap.append(scrim, menu);
  // The finger that opened the menu is still down. Until it lifts, the menu ignores touches,
  // so the pager gesture underneath receives its pointerup and finishes cleanly. Events that
  // come within 300 ms of the lift (the click or emulated mouse press WebKit sends for the
  // same finger) do not close it.
  let armedAt = Infinity;
  scrim.onpointerdown = (e) => { e.preventDefault(); if (performance.now() - armedAt < 300) return; haptic("tick"); closeAppMenu(); };
  wrap.style.pointerEvents = "none";
  wrap._t0 = performance.now();
  const arm = () => setTimeout(() => { wrap.style.pointerEvents = ""; armedAt = performance.now(); }, 0);
  document.addEventListener("pointerup", arm, { once: true, capture: true });
  document.addEventListener("pointercancel", arm, { once: true, capture: true });
  // The page hidden under that finger (an app opened, the screen went off) sends no pointerup: the menu stayed
  // on screen ignoring touches, and taps on it went to the icons under it (2026-10-21). Arm it then too.
  const armLost = () => { if (menuEl === wrap && armedAt === Infinity) arm(); };
  document.addEventListener("visibilitychange", armLost, { once: true });
  window.addEventListener("phone-away", armLost, { once: true });
  document.body.append(wrap);
  menuEl = wrap;
  const W = window.innerWidth, H = window.innerHeight, mw = menu.offsetWidth, mh = menu.offsetHeight;
  const left = Math.max(16, Math.min(W - mw - 16, r.left + r.width / 2 - mw / 2));
  const below = r.bottom + 10 + mh < H - 16;
  const top = below ? r.bottom + 10 : r.top - 10 - mh;
  menu.style.transform = "translate3d(" + left + "px," + top + "px,0)";
  menu.style.transformOrigin = (r.left + r.width / 2 - left) + "px " + (below ? "0" : mh + "px");
  const from = "translate3d(" + left + "px," + top + "px,0) scale(0.6)";
  mprobe("menu", 180);
  const sp = SP_OPEN();
  scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms(160), easing: "ease-out" });
  // No live blur while it springs in (glass.css .mv), as for the folder panel: it comes on once the menu rests.
  const open = menu.animate([{ transform: from, opacity: 0, offset: 0 }, { opacity: 1, offset: 0.35 }, { transform: "translate3d(" + left + "px," + top + "px,0) scale(1)", opacity: 1 }],
    { duration: ms(sp.ms), easing: sp.css });
  open.onfinish = () => { if (menuEl === wrap) menu.classList.remove("mv"); };
  btn.classList.remove("pressed");
}
document.addEventListener("contextmenu", (e) => { if (e.target.closest(".agrid, #dock, #page-lib")) e.preventDefault(); });

function showAppInfo(a, tile) {
  haptic("tap");
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  const m = a.app || {};
  const head = el("div", "info-head");
  const names = el("div", "grow");
  const kind = a.target ? "Built in" : m.kind === "webapp" ? "Web app" : m.kind === "native" || m.desktop ? "Installed app" : "App";
  names.append(el("div", "c-title", a.name), el("div", "c-text", kind));
  head.append(appIcon(a.spec, true), names);
  sheet.append(head);
  sheet.append(el("div", "c-text", m.description || a.info || "No description."));
  if (m.kind === "webapp" && m.url) sheet.append(el("div", "c-text mono", m.url));
  if (m.class) sheet.append(el("div", "c-text mono", "Window: " + m.class));
  else if (browserInfo && a.target === "browser") sheet.append(el("div", "c-text mono", "Window: " + browserInfo.class));
  if (m.id && !m.desktop) sheet.append(el("div", "c-text mono", "~/phone/apps/" + m.id));
  const go = el("button", "st-btn primary big", "Open");
  go.onclick = () => { haptic("tap"); hideConfirm(); launch(a, tile); };
  sheet.append(go);
  $("confirm").hidden = false;
}

// Remove from Home: the icon goes (shrinks away), the app stays installed. Search still finds it
// and the App Library's long press menu ("Add to home screen") puts it back. Saved with the layout (hidden: [appKey]).
function hideApp(a, btn) {
  const key = btn && btn._key;
  if (!key || !appItems.has(key)) return;
  haptic("tick");
  const prev = HM.clone(hs);
  const done = () => {
    layoutHide(key);
    undoToast(a.name + " removed from the home screen", () => restoreLayout(prev));
  };
  const ic = btn.querySelector(".app-icon");
  if (motionOff() || !ic) { done(); return; }
  const x = btn.animate([{ transform: "scale(1)", opacity: 1 }, { transform: "scale(0.3)", opacity: 0 }], { duration: 180, easing: "cubic-bezier(0.3, 0, 0.8, 0.15)", fill: "forwards" });
  x.onfinish = () => { x.cancel(); done(); };
}
function unhideApp(key) {
  if (!hs.hidden.has(key)) return;
  layoutUnhide(key);
}

// The badge in edit mode: one sheet with big buttons (iOS "Remove App").
function removeSheet(a, btn) {
  haptic("tap");
  if (a.folder) { unfolder(a.id); return; }
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  const kind = uninstallKind(a);
  sheet.append(el("div", "c-title", "Remove " + a.name + "?"),
    el("div", "c-text", kind ? "Remove from home screen keeps the app; search still finds it. Uninstall deletes it from the phone."
      : "The icon leaves the home screen; the app stays installed and search still finds it."));
  const col = el("div", "rm-actions");
  if (kind) {
    const un = el("button", "st-btn danger big", "Uninstall");
    un.onclick = () => { haptic("tap"); confirmUninstall(a); };
    col.append(un);
  }
  const hide = el("button", "st-btn big" + (kind ? "" : " danger"), "Remove from home screen");
  hide.onclick = () => { hideConfirm(); hideApp(a, btn); };
  const cancel = el("button", "st-btn link big", "Cancel");
  cancel.onclick = () => { haptic("tick"); hideConfirm(); };
  col.append(hide, cancel);
  sheet.append(col);
  $("confirm").hidden = false;
}

function confirmUninstall(a) {
  haptic("warning");                     // DESIGN-SYSTEM: a destructive confirm opens with the warning pattern
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  const kind = uninstallKind(a);
  sheet.append(el("div", "c-title", "Uninstall " + a.name + "?"),
    el("div", "c-text", kind === "android" ? "This uninstalls the Android app and its data. Android starts first if it is not running, which takes about 20 seconds."
      : kind === "flatpak" ? "This uninstalls the Flatpak. Its settings in ~/.var/app stay."
      : kind === "webapp" ? "This deletes the web app, its saved icon and its browser data (logins, cookies) from the phone."
      : "This deletes ~/phone/apps/" + a.app.id + " from the phone."));
  const col = el("div", "rm-actions");
  const go = el("button", "st-btn danger big", "Uninstall");
  go.onclick = async () => {
    haptic("click");
    go.disabled = true;
    go.textContent = kind === "android" ? "Uninstalling (up to a minute)" : "Uninstalling";
    const r = await tryApi("/api/apps/remove", { id: a.app.id });
    hideConfirm();
    if (r.ok) {
      haptic("success"); toast(a.name + " uninstalled");
      // Uninstalled, not just missing for a moment: forget its cell now (issue #530, 2026-10-21; homeedit.js
      // keeps the place of an app that /api/apps misses for a while).
      const key = a.key || a.app.id;
      if (layoutOk && (HM.locate(hs, key) || hs.ghosts.has(key))) { HM.forget(hs, key); saveLayout(); }
      loadApps();
    }
    else toast(r.error || "Could not uninstall " + a.name);
  };
  const cancel = el("button", "st-btn link big", "Cancel");
  cancel.onclick = () => { haptic("tick"); hideConfirm(); };
  col.append(go, cancel);
  sheet.append(col);
  $("confirm").hidden = false;
}

// No "Hidden" pill in edit mode (owner, 2026-11-08): the App Library lists every installed app, hidden ones too, and its
// long press menu has "Add to home screen" for an app removed from Home (openAppMenu).


// ---------- App Library (library.js): the last page, past the last Apps page ----------
// It joins the pager once the Apps pages exist (layoutPages, ensureLibrary). Its index is pageEls.length, so it moves
// when an Apps page comes or goes: render() keeps it on screen then (libFollow). lastPage() and pageCount() are the
// pager's bounds and dot count with it; pageEls stays [Apps 1, Apps 2, ...] for the grid code.
const library = createLibrary({
  el, appIcon, haptic,
  launch: (it, icon) => launch(it, icon),
  recentHold: () => lastHold,
  useCounts: () => { try { return JSON.parse(localStorage.getItem("sr.use") || "{}") || {}; } catch (e) { return {}; } },   // search.js keeps them
  sheet: (title, fill) => {
    const sheet = $("confirm-sheet");
    sheet.textContent = "";
    sheet.append(el("div", "c-title", title));
    fill(sheet);
    $("confirm").hidden = false;
  },
  closeSheet: () => hideConfirm(),
  blur: (input) => kbBlur(input),
  probe: (kind) => mprobe(kind, 5000), probeStop: (kind) => mpStop(kind),     // the A-Z scrub's frame stats (#1315)
});
let libEl = null;
const lastPage = () => pageEls.length - (libEl ? 0 : 1);
const pageCount = () => pageEls.length + (libEl ? 1 : 0);
const onLib = () => !!libEl && page === pageEls.length;
const allPages = () => (libEl ? [...pageEls, libEl] : pageEls);
function ensureLibrary() {
  if (!libEl) {
    libEl = library.el;
    libEl.style.transform = "translate3d(" + (pageW || $("pager").clientWidth) + "px,0,0)";
    track.append(libEl);
  }
  library.refresh([...appItems.values()]);
}
// Apps pages came or went under the library while it was shown: it stays on screen at its new index.
function libFollow() {
  if (page === pageEls.length) return;
  page = pageEls.length;
  if (settleRaf) settleTo = page * pageW;
  else if (!pagerDragging) placePages(page * pageW);
}

// ---------- pager: [Apps 1][Apps 2]...[App Library], Apps 1 first (the Agents page left of it went 2026-11-14) ----------
// Why the old pager flashed, and what this one does instead.
// The old pager moved one 200% wide track layer. A layer wider than the screen is only
// rasterized for the part the compositor thinks is visible (plus a margin), so the page
// next door is rasterized late, and when a slide ends the visible region changes again and
// tiles are dropped and repainted. On a command-mode DSI panel (it keeps showing the last
// frame it was sent) that late repaint is what showed up as icons flashing on the empty
// page. Switching the track between .drag and its transition did the same kind of churn.
// Now: every page is its own viewport-sized layer (position:absolute; inset:0; permanent
// will-change: transform), so each one is rasterized completely, once, and only ever moved.
// Nothing about compositing is toggled while paging: no will-change changes, no class that
// adds or removes layers, no filters, no opacity animation of pages. The drag class only
// switches the CSS transition off. Offscreen pages are re-painted ("warmed") for two frames
// at 1% opacity after their content changes, so their tiles exist before the first swipe.
// At the end of a slide one full-screen, almost invisible repaint makes the compositor send
// the whole final frame to the panel (the old 1 px nudge only damaged one pixel).
// The settle after a release is a spring run from requestAnimationFrame (settleStep), not a CSS
// transition. WebKitGTK 2.54 keeps a page layer's own transform at the release position while
// the compositor runs an accelerated transform transition, and commits the end in two steps, so
// one frame showed the pages back where the finger let go, about 100 ms after the slide looked
// done (the spring's sub-pixel tail). The owner saw that as icons flashing on every swipe,
// including a small budge on one page. Recorded and matched to the release positions 2026-10-16.
const track = $("track");
const pageEls = [];     // one entry per apps page (layoutPages); pager index = model page index
let page = 0;
// The home is Apps 1, the leftmost page. The Agents page that sat to its left is gone (owner 2026-11-14: "I don't want
// the agents to be on the far left page"); chats are the Agents app (apps/agents, showAgentsApp). Boot, unlock, coming
// back from an app and the home gesture land here; pendingPage holds a request made before layoutPages built the Apps
// pages (at start none exists).
const HOME_PAGE = 0;
let pendingPage = -1;
let pageW = 0;

// Put every page at its place for a scroll position x (px, 0 = Apps 1, pageW = Apps 2).
let pagerX = 0;                       // the position last placed
let pagerDragging = false;            // a finger is dragging the pages (pagerGesture)
// A vertical pull (search up, the shade down) owns this finger once it has begun: the pager then starts no page drag
// if the finger veers sideways (#146). Set and cleared by the pull handlers near the end of this file.
let vPullOwns = false;
// A page two or more away rests just past the screen's edge (+-pageW), not further out: WebKit keeps a layer's tiles
// only near the screen, so Apps 2, two pages from Agents, had lost them and painted its icons again (360x402 and
// 360x201) as Apps 1 came in (issue #584). It is off screen at either place.
function placePages(x) {
  pagerX = x;
  for (let i = 0; i < pageEls.length; i++) pageEls[i].style.transform = "translate3d(" + (pageW ? Math.max(-pageW, Math.min(pageW, i * pageW - x)) : i * pageW - x) + "px, 0, 0)";
  if (libEl) { const lx = pageEls.length * pageW - x; libEl.style.transform = "translate3d(" + (pageW ? Math.max(-pageW, Math.min(pageW, lx)) : lx) + "px, 0, 0)"; }
  dockFade(x);
}

// Settle spring, integrated per frame: k 640, c 50 is critically damped (ratio 0.99) with a 0.25 s
// response, so a page lands without the 1 to 3 px overshoot the old k 900 (ratio 0.83) gave. The finger's
// speed is handed over up to SETTLE_VMAX times the distance per second; below the spring's own rate
// (25/s) a critically damped spring cannot overshoot, so a fast flick never bounces past the page.
const SETTLE_K = 640, SETTLE_C = 50, SETTLE_VMAX = 24;
let settleRaf = 0, settleTo = 0, settleV = 0, settleT = 0;
const settleStat = { frames: 0, ms: 0, t0: 0, gap: 0, first: 0, gaps: [] };   // the last settle, for /api/ui-text (pager); gaps = ms between frames
function stopSettle() {
  if (settleRaf) cancelAnimationFrame(settleRaf);
  settleRaf = 0;
  settleV = 0;
}
function settleStep(now) {
  if (settleStat.frames === 0) settleStat.first = Math.round(now - settleStat.t0);
  else { settleStat.gap = Math.max(settleStat.gap, Math.round(now - settleT)); if (settleStat.gaps.length < 64) settleStat.gaps.push(Math.round(now - settleT)); }
  const dt = Math.min(0.05, Math.max(0, (now - settleT) / 1000));
  settleT = now;
  const n = Math.max(1, Math.ceil(dt / 0.002)), h = dt / n;
  let x = pagerX;
  for (let i = 0; i < n; i++) {
    settleV += (-SETTLE_K * (x - settleTo) - SETTLE_C * settleV) * h;
    x += settleV * h;
  }
  if (Math.abs(x - settleTo) < 0.3 && Math.abs(settleV) < 30) { x = settleTo; settleV = 0; }
  placePages(x);
  settleStat.frames++;
  if (x === settleTo) { settleRaf = 0; settleStat.ms = Math.round(now - settleStat.t0); settleDone(); return; }
  settleRaf = requestAnimationFrame(settleStep);
}

let settling = 0;
// No full-screen "nudge" repaint after a settle (removed #147, off since 2026-10-16): toggling a full-screen overlay
// above the composited pages made WebKit create and drop layers for the UI painted over them (status bar, dots,
// dock), which blinked for a few hundred ms at the end of every swipe.
function settleDone() {
  if (!settling) return;
  settling = 0;
}
track.addEventListener("transitionend", (e) => {
  if (e.propertyName === "transform" && e.target === pageEls[page]) settleDone();
});

// finger: the settle after a finger let go of the pages. It keeps its spring with Reduce motion too (iOS keeps scroll
// physics there): the pages already moved under the finger, and placing them at once jumped up to half a screen.
function setPage(p, settleMs, instant, v0, finger) {
  pendingPage = p > 0 && !pageEls.length ? p : -1;
  // The App Library is past the last Apps page. Edit mode ends there, which can drop empty pages (editEnd) and so
  // move the library: its index is taken again after that.
  const toLib = !!libEl && p >= pageEls.length;
  if (toLib && !dnd) setEditing(false);
  p = toLib ? pageEls.length : Math.max(0, Math.min(pageEls.length - 1, p));
  if (p !== page) haptic("tick");
  if (p !== page && onLib()) library.left();
  if (toLib && p !== page) library.shown();
  wigNear(p);                                // edit mode just began: the page coming in wiggles already
  page = p;
  if (!pageW) pageW = $("pager").clientWidth || vpW;
  document.documentElement.classList.toggle("on-lib", toLib);   // style.css: #edge-r steps aside for the A-Z index
  const to = p * pageW;
  if (instant || (motionOff() && !finger) || !pageW) {
    stopSettle();
    settling = 0;
    placePages(to);
  } else if (to !== pagerX || settleRaf) {
    // Spring settle from where the pages are now; v0 = start speed as a fraction of the distance per second.
    if (v0 !== undefined || !settleRaf) settleV = Math.max(-4, Math.min(SETTLE_VMAX, v0 || 0)) * (to - pagerX);
    settleTo = to;
    settling = 1;
    if (!settleRaf) { settleT = settleStat.t0 = performance.now(); settleStat.frames = settleStat.gap = 0; settleStat.gaps = []; settleRaf = requestAnimationFrame(settleStep); }
  }
  dotsAt(p, true);
}

// Keep the neighbouring pages rasterized: show them at 1% opacity for two frames after
// their content changed (or at start), then send them back. The transition stays off.
// A drag or settle that starts in between owns the transforms: the pending frames then only undo
// the opacity (stopWarm, called at drag start), or one frame would snap the pages back mid-drag.
let warmTimer = 0, warmOff = false;
function warmPages() {
  // Never under a finger drag: a rebuild mid drag (layoutPages) warmed the pages, which put the page sliding in at
  // 1% opacity and x 0 for two frames (a flash, 2026-10-22).
  if (warmTimer || track.classList.contains("drag") || settling || settleRaf || pagerDragging) return;
  mark("warmPages");
  warmOff = false;
  const busy = () => warmOff || settleRaf || settling || pagerDragging;
  warmTimer = requestAnimationFrame(() => {
    if (busy()) { warmTimer = 0; return; }
    track.classList.add("drag");
    allPages().forEach((el, i) => { if (i !== page) { el.style.transform = "translate3d(0,0,0)"; el.style.opacity = "0.01"; el.style.pointerEvents = "none"; } });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      allPages().forEach((el) => { el.style.opacity = ""; el.style.pointerEvents = ""; });
      if (!busy()) placePages(page * pageW);
      requestAnimationFrame(() => { track.classList.remove("drag"); warmTimer = 0; });
    }));
  });
}
function stopWarm() { warmOff = true; }
function snapPages() { pageW = $("pager").clientWidth || pageW; stopSettle(); settling = 0; placePages(page * pageW); }
window.addEventListener("resize", snapPages);
// A mark per scroll event of any scroller only while probing at load (#147: it wrote one per scroll frame everywhere).
(window.__rs = []); if (probing()) document.addEventListener("scroll", (e) => { const t = e.target; mark("scroll " + (t === document ? "doc" : (t.id || t.className || t.tagName)) + "=" + Math.round(t.scrollTop != null ? t.scrollTop : scrollY)); }, true);
for (const ev of ["focusin", "focusout"]) document.addEventListener(ev, (e) => mark(ev + " " + ((e.target && (e.target.id || e.target.tagName)) || "?")), true);
function mark(n) { const m = (window.__marks ||= []); m.push(Math.round(performance.now()) + ":" + n); if (m.length > 60) m.shift(); } window.addEventListener("resize", () => { const r = window.__rs; r.push([Math.round(performance.now()), innerHeight, Math.round((window.visualViewport || {}).height || 0)]); if (r.length > 24) r.shift(); });
// The window resizes in two or three steps when the keyboard comes or goes (an in-between size, then the final one): each
// step rebuilt the pager and warmed the pages again (3 layoutPages in 240 ms, 2026-10-18). Wait for the size to settle.
let lpTimer = 0;
new ResizeObserver(() => { clearTimeout(lpTimer); lpTimer = setTimeout(layoutPages, 220); }).observe($("pager"));
// Keyboard up under an app inside the page, Settings or an open folder (2026-10-21, issue #488). The window
// shrinks above the keys; #app (under the cover) keeps the full window height instead (the keyboard covers its
// bottom), so the dock and the grid are where they belong when the cover goes. An app or Settings closing with the
// keyboard up asks the shell to grow the window first and send the keyboard away after (op "kb-away", phone-shell.py
// kb_away): the keyboard leaving first showed Hyprland's grey below the shrunk window, then the grid popped in.
// Nothing runs while idle.
let kbFullH = window.innerHeight, kbHeld = false, kbLetGo = 0;
function kbHold(on) {
  if (on === kbHeld) return;
  kbHeld = on;
  const a = $("app");
  a.style.bottom = on ? "auto" : "";
  a.style.height = on ? kbFullH + "px" : "";
}
window.addEventListener("resize", () => {
  if (!kbShrunk()) { kbFullH = window.innerHeight; kbHold(false); }
  else if (kbCover()) kbHold(true);
});
function kbCover() { return !!(state.openApp || fo || settings.isOpen()); }
function kbAway() {
  if (!kbShrunk()) return false;
  hostMsg({ op: "kb-away" });
  clearTimeout(kbLetGo);           // the keyboard stayed (a field on home took it): #app follows the window again
  kbLetGo = setTimeout(() => { if (kbShrunk() && !kbCover()) kbHold(false); }, 1600);
  return true;
}
// Settings sits under the status bar like any app (owner 2026-10-29: the time, battery and the rest went away in
// Settings, and its text ran under the selfie camera): the bar takes Settings' background while it is up.
let stBar = false;
new MutationObserver(() => {
  if (!settings.isOpen()) kbAway();
  stSubBar();
  if (settings.isOpen() === stBar) return;
  stBar = settings.isOpen();
  if (stBar) appBar(true, getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#000");
  else appBar(!!state.openApp);
}).observe($("settings"), { attributes: true, attributeFilter: ["aria-hidden", "class", "data-sub"] });
// Settings sub-pages with glass (#235, owner 2026-11-19: the status bar was a solid band over the tinted pages). A sub-page
// shows the tint over --wall-soft, covering the page's box (glass.css .st-page::before); the status bar sits above
// #settings in #app, so it gets the same picture on its ::before, sized and placed where the page's copy is, so the two
// meet without a seam. It fades in on a push and out on the last pop (the root list is plain --bg, as the bar's fill).
const wallSize = new Map();      // --wall-soft url -> [natural width, height]
function stSubBar() {
  const sb = $("statusbar"), st = $("settings"), html = document.documentElement;
  const sr = st.getBoundingClientRect();
  if (settings.isOpen()) st.style.setProperty("--st-over", sr.top + "px");     // glass.css: the pages' picture reaches the top
  const want = settings.isOpen() && st.hasAttribute("data-sub") && html.hasAttribute("data-glass");
  const m = /url\(["']?([^"')]+)["']?\)/.exec(html.style.getPropertyValue("--wall-soft") || "");
  if (!want || !m) { sb.classList.remove("st-pic"); return; }
  const url = m[1], nat = wallSize.get(url);
  if (!nat) {
    const img = new Image();
    img.onload = () => { wallSize.set(url, [img.naturalWidth || 1, img.naturalHeight || 1]); stSubBar(); };
    img.src = url;
    return;
  }
  // the picture's box (glass.css): #settings' left and width, from the top of the screen to the bottom of a sub-page
  // (they all share their insets), so its height is Settings' top plus a page's height
  const br = sb.getBoundingClientRect();
  const pg = st.querySelector(".st-page"), w = sr.width, h = (pg ? pg.clientHeight : sr.height) + sr.top;
  const k = Math.max(w / nat[0], h / nat[1]), iw = nat[0] * k, ih = nat[1] * k;
  const x = sr.left - br.left + (w - iw) / 2, y = -br.top + (h - ih) / 2;
  const tint = "color-mix(in srgb, var(--bg) var(--glass-page), transparent)";
  sb.style.setProperty("--st-pic", `linear-gradient(${tint}, ${tint}), url("${url}") ${x}px ${y}px / ${iw}px ${ih}px no-repeat, var(--bg)`);
  sb.classList.add("st-pic");
}
let stPicKey = "";      // other code writes inline styles on <html> often: only a new picture or glass setting counts
new MutationObserver(() => {
  const html = document.documentElement, k = html.style.getPropertyValue("--wall-soft") + "|" + html.hasAttribute("data-glass");
  if (k === stPicKey) return;
  stPicKey = k;
  if (stBar) stSubBar();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-glass"] });
window.addEventListener("resize", () => { if (stBar) stSubBar(); });
// A text field lets go with the keyboard up (2026-10-21, issue #542): folder rename done, the composer or a
// Settings field blurred, Back in an app inside the page. phone-osk hides itself 120 ms after the field lets go and
// the window grew only after that, so Hyprland's grey showed below the shrunk window while WebKit drew the new size.
// kbFieldOut tells the shell at the blur ({op: "kb-away", blur: true}): the window grows under the keyboard at once
// and the keyboard still leaves by itself. Focus moving straight to another field sends nothing; a field taking
// focus again within 600 ms sends {op: "kb-stay"} (the shell shrinks home above the keyboard again). Blurs this page
// makes itself go through kbBlur: the window grows first and the field lets go 120 ms later (KB_AWAY_MS in
// phone-shell.py), as kbAway does for a closing app. Apps inside the page are same origin: their document gets the
// same listeners at each load. Nothing runs while idle.
const isTextField = (el) => !!el && (el.isContentEditable || el.tagName === "TEXTAREA" ||
  el.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(el.type));
let kbBlurAt = 0;
function kbFieldOut(e) {
  const to = e.relatedTarget;
  if (!isTextField(e.target) || isTextField(to) || (to && to.tagName === "IFRAME")) return;
  if (!kbShrunk() || !e.target.ownerDocument.hasFocus()) return;     // no keyboard, or the window lost focus
  kbBlurAt = performance.now();
  hostMsg({ op: "kb-away", blur: true });
}
function kbFieldIn(e) {
  if (!kbBlurAt || !isTextField(e.target)) return;
  if (performance.now() - kbBlurAt < 600) hostMsg({ op: "kb-stay" });
  kbBlurAt = 0;
}
document.addEventListener("focusout", kbFieldOut, true);
document.addEventListener("focusin", kbFieldIn, true);
$("appframe").addEventListener("load", () => {
  const d = frameDoc();
  if (!d) return;                                  // an app on its own origin reports its focus over the bridge (frameFocus)
  d.addEventListener("focusout", kbFieldOut, true);
  d.addEventListener("focusin", kbFieldIn, true);
  // The shade from the app's top band too (board #86): a drag down there, not a tap (theme/toppull.js)
  import("/theme/toppull.js").then((m) => m.topPull(d, appPull)).catch(() => {});
});
// A pull from an app's top band, to the shade as the home screen's own pull goes (op "pull"); from apps on their own
// origin it comes over the bridge ({phone:"pull"}), checked here.
function appPull(m) {
  if (!state.openApp || !m || !["begin", "move", "end"].includes(m.phase)) return;
  const n = (v) => (Number.isFinite(v) ? Math.max(-3000, Math.min(3000, v)) : 0);
  hostMsg({ op: "pull", phase: m.phase, dx: n(m.dx), dy: n(m.dy), ...(m.phase === "end" ? { cancelled: m.cancelled === true } : {}) });
}

// ---------- the app frame's bridge (board #77, per-app origins, issue #1017) ----------
// /api/apps gives an in-page app a `port` once the server runs per-app origins: the app then loads from
// http://<host>:<port>, the shell cannot reach into the frame, and theme/app-bridge.js answers inside it over
// postMessage. Without a port (today, and the Agents app, which is the shell's own chat) the frame is same origin and
// the old paths below run. Every message is checked: it comes from the frame's window and the open app's origin, and
// what the shell sends names that origin. Replies are awaited with a timeout (no answer counts as not handled).
const FB = { origin: null, color: "", text: false, pending: null, seq: 0, waits: new Map(), copy: null };
const frameWin = () => $("appframe").contentWindow;

// --- Camera viewfinder relay (board #107; port camera-view/SHELL-PLAN.md) -------------------------------------
// The Camera app asks for phone-shell's zero-copy viewfinder ({type: "camera-view", on, rect, rotate, mirror,
// zoom, shading}, rect in its own CSS px). Relayed to the host as op "camera-view" with the frame's offset added;
// the host's state comes back through window.__cameraView and goes to the app ({type: "camera-view-state"}).
// html.cam-view keeps the home screen from painting under the open app while the shell draws the camera there.
// Only the Camera app, only while it is the open app; the host refuses it under the lock or with the screen off.
const CAMV = { on: false, last: null, t: 0, raf: 0, sent: "", until: 0 };
// force: always send (the app asked again, e.g. after the shell stopped the view under the lock); the follow loop
// sends only when the box moved
function camViewRelay(force = true) {
  const m = CAMV.last;
  if (!m || !CAMV.on) return;
  const fr = $("appframe").getBoundingClientRect();
  const rect = [m.rect[0] + fr.left, m.rect[1] + fr.top, m.rect[2], m.rect[3]];
  const msg = { op: "camera-view", on: true, rect, rotate: m.rotate, mirror: m.mirror, zoom: m.zoom, shading: m.shading,
                ...(m.clip ? { clip: [m.clip[0] + fr.left, m.clip[1] + fr.top, m.clip[2], m.clip[3]] } : {}) };
  const key = JSON.stringify(msg);
  if (!force && key === CAMV.sent) return;
  CAMV.sent = key;
  hostMsg(msg);
}
// The app view may still be moving in (the launch grow, a slow first load): follow the frame every animation frame
// until it has held still for CAMV_STILL_MS (at most CAMV_FOLLOW_MS). A single resend 800 ms after the app's last
// message left the shell drawing a mid-animation box on a cold first open (owner, 2026-11-09: "didn't fill the box").
const CAMV_FOLLOW_MS = 3000, CAMV_STILL_MS = 400;
function camViewFollow() {
  const t0 = performance.now();
  CAMV.until = t0 + CAMV_FOLLOW_MS;
  if (CAMV.raf) return;
  let still = t0, last = "";
  const step = (now) => {
    CAMV.raf = 0;
    if (!CAMV.on) return;
    const f = $("appframe").getBoundingClientRect(), k = f.left + "," + f.top + "," + f.width + "," + f.height;
    if (k !== last) { last = k; still = now; camViewRelay(false); }
    if (now - still < CAMV_STILL_MS && now < CAMV.until) CAMV.raf = requestAnimationFrame(step);
  };
  CAMV.raf = requestAnimationFrame(step);
}
function camViewOff() {
  if (!CAMV.on) return;
  CAMV.on = false; CAMV.last = null; CAMV.sent = "";
  clearTimeout(CAMV.t);
  if (CAMV.raf) { cancelAnimationFrame(CAMV.raf); CAMV.raf = 0; }
  document.documentElement.classList.remove("cam-view");
  hostMsg({ op: "camera-view", on: false });
}
addEventListener("message", (e) => {
  const m = e.data;
  if (!m || m.type !== "camera-view" || e.source !== frameWin()) return;
  if (!state.openApp || state.openApp.id !== "camera") return;
  const r = Array.isArray(m.rect) && m.rect.length === 4 ? m.rect.map(Number) : null;
  if (!m.on || !r || r.some((v) => !Number.isFinite(v))) { camViewOff(); return; }
  const c = Array.isArray(m.clip) && m.clip.length === 4 ? m.clip.map(Number) : null;
  CAMV.last = { rect: r, clip: c && c.every(Number.isFinite) ? c : null, rotate: [0, 90, 180, 270].includes(+m.rotate) ? +m.rotate : 0, mirror: !!m.mirror,
                zoom: Math.max(1, +m.zoom || 1), shading: typeof m.shading === "string" ? m.shading : null };
  if (!CAMV.on) { CAMV.on = true; document.documentElement.classList.add("cam-view"); }
  camViewRelay();
  camViewFollow();
  // and once more after the follow, in case animation frames were throttled
  clearTimeout(CAMV.t);
  CAMV.t = setTimeout(camViewRelay, CAMV_FOLLOW_MS + 100);
});
addEventListener("resize", () => camViewRelay());
window.__cameraView = (st) => {
  const w = frameWin();
  if (w && st && typeof st === "object") w.postMessage(Object.assign({ type: "camera-view-state" }, st), FB.origin || "*");
  if (st && st.failed >= 3) camViewOff();
};
// The open app takes a new theme.css in place (Text size, theme, accent; scale2 2026-11-18): it kept the old one until it
// was opened again, so a Text size change left it at the old size. Kit apps swap the sheet (theme/app-kit.js
// __pkRetheme); other same-origin pages get the link's href bumped.
function frameRetheme() {
  if (!state.openApp) return;
  if (framePost("theme")) return;
  try {
    const w = frameWin(), d = frameDoc();
    if (w && typeof w.__pkRetheme === "function") { w.__pkRetheme(); return; }
    if (d) for (const l of d.querySelectorAll('link[rel="stylesheet"][href*="/theme/theme.css"]')) l.href = "/theme/theme.css?t=" + Date.now();
  } catch (e) { /* the frame moved on */ }
}
function frameMods(v) {
  if (framePost("mods", { v })) return;
  try { const w = frameWin(); if (w && typeof w.__pkMods === "function") w.__pkMods(v); } catch (e) { /* the frame moved on */ }
}
function frameDoc() { if (FB.origin) return null; try { return $("appframe").contentDocument; } catch (e) { return null; } }
function framePost(type, extra) {
  if (!FB.origin) return false;
  try { frameWin().postMessage({ phone: type, ...(extra || {}) }, FB.origin); return true; } catch (e) { return false; }
}
function frameAsk(type, extra, ms = 150) {
  return new Promise((resolve) => {
    if (!FB.origin) return resolve(null);
    const id = ++FB.seq;
    const t = setTimeout(() => { FB.waits.delete(id); resolve(null); }, ms);
    FB.waits.set(id, (m) => { clearTimeout(t); FB.waits.delete(id); resolve(m); });
    if (!framePost(type, { id, ...(extra || {}) })) { clearTimeout(t); FB.waits.delete(id); resolve(null); }
  });
}
// The keyboard rules of kbFieldOut and kbFieldIn, from the app's {phone:"focus", text} messages.
function frameFocus(text) {
  if (text === FB.text) return;
  FB.text = text;
  if (!text) { if (kbShrunk()) { kbBlurAt = performance.now(); hostMsg({ op: "kb-away", blur: true }); } }
  else { if (kbBlurAt && performance.now() - kbBlurAt < 600) hostMsg({ op: "kb-stay" }); kbBlurAt = 0; }
}
// #135: apps kept their localStorage on this origin until they got their own. What one app kept: the keys under the
// prefixes the server lists for it (/api/apps "storage": "<id>.", its remembered tab, its manifest's extras), never one
// of the shell's own keys, 300 keys and 2 MB at most. Handed over once, when theme/storage-in.js asks for it.
const SHELL_KEYS = ["draft", "ov.", "gridCols", "motionProbe", "panelRefresh", "sr.", "swipeShade", "appcopy."];
function appCopyItems(a) {
  const pre = (Array.isArray(a.storage) ? a.storage : []).filter((p) => typeof p === "string" && p.length >= 2 && p.length <= 60);
  const out = {};
  let n = 0, size = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || SHELL_KEYS.some((s) => (s.endsWith(".") ? k.startsWith(s) : k === s))) continue;
      if (!pre.some((p) => (/[./]$/.test(p) ? k.startsWith(p) : k === p))) continue;
      const v = localStorage.getItem(k);
      if (v == null || (size += k.length + v.length) > 2e6 || ++n > 300) break;
      out[k] = v;
    }
  } catch { /* storage off: nothing to hand over */ }
  return out;
}
// The keys the open app's home screen widgets show (#118: "<id>.<key>" for each manifest "data" key): the app's bridge
// sends their values here, where postAppWidget reads them, since the app's own storage is not this origin's any more.
function openAppWidgetKeys() {
  const id = state.openApp && state.openApp.id, it = id && appItems.get(id);
  const ws = it && it.app && Array.isArray(it.app.widgets) ? it.app.widgets : [];
  const keys = new Set();
  for (const w of ws) for (const k of (w && Array.isArray(w.data) ? w.data : [])) if (typeof k === "string" && /^[\w.-]{1,40}$/.test(k)) keys.add(id + "." + k);
  return [...keys].slice(0, 8);
}
addEventListener("message", (e) => {
  if (!FB.origin || e.origin !== FB.origin || e.source !== frameWin()) return;
  const m = e.data;
  if (!m || typeof m.phone !== "string") return;
  if (typeof m.id === "number" && FB.waits.has(m.id)) { FB.waits.get(m.id)(m); return; }
  if (m.phone === "storage-ready" && FB.copy) { e.source.postMessage({ phone: "storage", items: appCopyItems(FB.copy) }, FB.origin); return; }
  if (m.phone === "storage-done" && FB.copy) { try { localStorage.setItem("appcopy." + FB.copy.id, String(Date.now())); } catch { /* asked again next open */ } FB.copy = null; return; }
  if (m.phone === "ready") { const keys = openAppWidgetKeys(); if (keys.length) e.source.postMessage({ phone: "store-keys", keys }, FB.origin); return; }
  if (m.phone === "store" && typeof m.key === "string") {
    if (!openAppWidgetKeys().includes(m.key) || (m.value !== null && (typeof m.value !== "string" || m.value.length > 8192))) return;
    try { if (m.value === null) localStorage.removeItem(m.key); else localStorage.setItem(m.key, m.value); } catch { return; }
    for (const n of appWgEls.values()) if (n.isConnected && n.dataset.app === state.openApp.id) postAppWidget(n);
    return;
  }
  if (m.phone === "color" && typeof m.color === "string") {
    const c = m.color.slice(0, 80);
    if (c !== FB.color) { FB.color = c; if (state.openApp && !settings.isOpen()) appBar(true); }
  } else if (m.phone === "focus") frameFocus(m.text === true);
  else if (m.phone === "pull") appPull(m);
});
function kbBlur(el) {
  if (!kbAway()) { el.blur(); return; }
  setTimeout(() => { if (el.ownerDocument.activeElement === el) el.blur(); }, 120);
}

// Pager dots follow the finger: dot i is page i. t is the (fractional) page index.
// While dragging they are set directly; after a release the classes and the CSS
// transition take over.
let dotEls = [...document.querySelectorAll("#dots i")];
// One dot per page; the first (Agents) is a small rounded square.
function buildDots(n) {
  if (dotEls.length === n) return;
  const box = $("dots");
  box.textContent = "";
  dotEls = [];
  for (let i = 0; i < n; i++) { const d = document.createElement("i"); if (i === 0) d.className = "home"; else if (libEl && i === n - 1) d.className = "lib"; box.append(d); dotEls.push(d); }
  dotsAt(page, true);
}
function dotsAt(t, settle) {
  dotEls.forEach((d, i) => {
    const on = Math.max(0, 1 - Math.abs(t - i));
    if (settle) {
      d.style.opacity = d.style.transform = "";
      d.classList.toggle("on", on > 0.5);
    } else {
      d.style.opacity = Math.min(0.999, 0.35 + 0.65 * on);     // never 1: see #dots i.on in style.css
      d.style.transform = "scale(" + (0.8 + 0.4 * on) + ")";
    }
  });
}

// Press feedback for app icons: only after a still touch of 70 ms, and dropped as
// soon as the finger moves, so swiping across icons never makes them pop.
let pressTimer = 0, holdTimer = 0, pressed = null;
function unpress(instant, keepHold) {
  clearTimeout(pressTimer);
  if (!keepHold) clearTimeout(holdTimer);
  if (pressed) {
    // When a swipe takes over, drop the press look at once: animating the icon back (160 to
    // 220 ms) read as a blink of the icon under the finger.
    const el = pressed;
    if (instant) el.classList.add("unpress-now");          // style.css: no transition for this change
    el.classList.remove("pressed");
    if (instant) requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove("unpress-now")));
  }
  pressed = null;
}

// Rubber band past the first or last page, like iOS.
function rubber(over, w) {
  return (1 - 1 / (Math.abs(over) / w * 0.55 + 1)) * w * Math.sign(over);
}

// Long press on an empty spot of any page opens the customize sheet (not in edit mode).
// On an icon: 400 ms lifts it and shows the menu; moving over 16 px then starts a drag.
// The hold survives finger wobble up to HOLD_SLOP; a page swipe (10 px sideways) or any larger
// move cancels it. A finger that catches settling pages can still long press (holdCaught).
// In edit mode a 200 ms hold lifts it and the drag starts at once; a tap on a badge removes.
const EMPTY_HIT = "button, a, input, textarea, .app, .wslot, #agentbar, pre, .dc-card, #dc-scroll, #page-lib";
const HOLD_MS = 400, HOLD_SLOP = 12, MENU_DRAG_PX = 16;
let heldUpAt = -1e9;                 // when the finger of a long press on empty space lifted
// Caught pages (the owner swiped, then pressed an icon before the pages settled): the pages
// jump to the nearest page if they are close to it, and the icon under the finger gets its menu.
function holdCaught(g) {
  const w = g.w || pageW;
  const near = Math.round(pagerX / w);
  if (!w || Math.abs(pagerX - near * w) > w * 0.25) return;
  setPage(near, 0, true);
  const t = document.elementFromPoint(g.x0 + g.dx, g.y0 + g.dy);
  const app = t && t.closest(".agrid .app, #dock .app");
  if (!app || !app._app) return;
  g.caught = false;
  g.lifted = true;
  g.tile = app;
  tileHold = true;
  openAppMenu(app);
}
// The dock (#dock, outside the pager) uses the same handlers: press, launch, the long press menu, edit mode and
// drags work there as on the grid, and a sideways swipe on it pages like iOS.
const pagerGesture = {
  filter: (e) => !e.target.closest("pre, input"),
  start(g) {
    g.w = pageW || $("pager").clientWidth || vpW;
    pageW = g.w || pageW;
    unpress();
    g.samples = [[g.t0, 0]];
    // A finger on pages that are still settling stops them under it (iOS): the settle spring is
    // dropped at once and the pages stay where they are; this touch then neither presses nor
    // long-presses an icon, and if it lifts without a swipe the pages settle on the nearest page.
    // A settle whose frames stopped (started while the screen dozed: WebKit dropped its animation frame, and the
    // handle stayed set) would catch every later touch, so no icon ever opened and only the live wallpaper reacted
    // (owner 2026-10-29). Finish it where it was going instead.
    if (settleRaf && performance.now() - settleT > 300) { stopSettle(); placePages(settleTo); settleDone(); }
    if (settleRaf && Math.abs(settleTo - pagerX) > 2) {
      stopSettle();
      settling = 0;
      g.caught = true;
      g.base = pagerX;
      g.caughtTo = settleTo / g.w;      // the page it was heading to: a flick from here counts from that page (end)
      if (!editing && g.e.target.closest(".agrid .app, #dock .app")) holdTimer = setTimeout(() => holdCaught(g), HOLD_MS);
      return;
    }
    // Edit mode: the remove badge takes the tap (end), never a hold or a drag of the icon.
    if (editing && g.e.target.closest(".rm-badge")) { g.badge = g.e.target.closest(".app"); return; }
    // a widget's remove badge or size handle (edit mode, #79): a tap only (end)
    if (editing && g.e.target.closest(".wslot > .wrm, .wslot > .wsz")) { g.wbtn = g.e.target.closest(".wrm, .wsz"); return; }
    const app = g.e.target.closest(".app");
    const wsl = !app && g.e.target.closest(".agrid .wslot");
    if (wsl) {
      // a widget: hold for its menu, or in edit mode hold to lift it (a move after the menu lifts it too)
      holdTimer = setTimeout(() => {
        unpress();
        g.lifted = true;
        g.tile = wsl;
        tileHold = true;
        if (editing) { haptic("press"); dndBeginWidget(g, wsl); } else openWidgetMenu(wsl);
      }, editing ? 200 : HOLD_MS);
    } else if (app) {
      // The shell readies its motion layer (full size, icon and app picture loaded) before a tap launches. Sent when
      // the finger has rested 70 ms (the press), not at finger-down: page swipes and Library scrolls that start on an
      // icon paid for a layer prep, an icon copy and a running app's picture each (#147). A tap quicker than that
      // sends it from the click, just before the launch.
      if (!editing) pressTimer = setTimeout(() => { pressed = app; app.classList.add("pressed"); prepMotion(app); }, 70);
      if (app._app) holdTimer = setTimeout(() => {
        unpress();
        g.lifted = true;
        g.tile = app;
        tileHold = true;
        if (editing) { haptic("press"); dndBegin(g, app); } else openAppMenu(app);
      }, editing ? 200 : HOLD_MS);
    } else if (!editing && !g.e.target.closest(EMPTY_HIT)) {
      // An empty spot of an Apps page: edit mode with the Wallpaper pill (owner 2026-10-19: one option, no customize sheet).
      holdTimer = setTimeout(() => { unpress(); lastHold = Date.now(); g.held = true; haptic("press"); setEditing(true); }, 480);
      editNote("empty hold armed");
    }
  },
  move(g) {
    if (g.lifted) {
      // Moving starts the drag; from then on the drag follows the finger itself (follow() in the apps section).
      if (!g.noted) { g.noted = 1; editNote("lifted move " + Math.round(g.dx) + "," + Math.round(g.dy) + (dnd ? " dnd" : "") + (curDrag ? " cur" : "") + (fo ? " fo" : "") + (menuEl ? " menu" : "")); }
      if (!g.dbg && probing()) { g.dbg = 1; console.log("homeedit dbg lifted move", g.dx, g.dy, !!dnd, !!curDrag, !!fo, !!menuEl); }
      if (!dnd && !curDrag && !fo && Math.hypot(g.dx, g.dy) > (menuEl ? MENU_DRAG_PX : DRAG_START_PX)) { if (g.tile.classList.contains("wslot")) dndBeginWidget(g, g.tile); else dndBegin(g, g.tile); if (dnd) { dnd.fx = g.x0 + g.dx; dnd.fy = g.y0 + g.dy; } }
      return;
    }
    if (g.moved) unpress(true, !g.drag && Math.hypot(g.dx, g.dy) <= HOLD_SLOP);
    if (!g.drag && !vPullOwns && Math.abs(g.dx) > (g.caught ? 4 : 10) && Math.abs(g.dx) > Math.abs(g.dy) * 1.2) {
      g.drag = true;
      clearTimeout(holdTimer);
      g.slop = g.dx;        // start from here, so the pages do not jump by the slop
      if (!g.caught) {
        g.base = settleRaf ? pagerX : page * g.w;  // catch a settle in flight where it is
        if (settleRaf && Math.abs(settleTo - pagerX) > 2) g.caughtTo = settleTo / g.w;
      }
      pagerDragging = true;
      wigNear(page);
      stopWarm();
      stopSettle();
      settling = 0;
      mprobe("pagerDrag", 5000, g.ts);
    }
    if (!g.drag) return;
    const now = performance.now();
    g.samples.push([now, g.dx]);
    while (g.samples.length > 2 && now - g.samples[0][0] > 80) g.samples.shift();
    const w = g.w, max = lastPage() * w;
    let x = g.base - (g.dx - g.slop);            // scroll position in px
    if (x < 0) x = -rubber(-x, w);
    else if (x > max) x = max + rubber(x - max, w);
    // Written on every move: batching the writes into rAF was tried and halved the drag's frame
    // rate on the phone (p95 frame gap 13-26 ms -> 37-48 ms, 2026-10-16).
    placePages(x);
    dotsAt(Math.max(0, Math.min(lastPage(), x / w)));
  },
  end(g, cancelled) {
    unpress();
    if (g.lifted && probing()) console.log("homeedit dbg end", cancelled, g.dx, g.dy, !!dnd, !!curDrag);
    tileHold = false;
    if (g.wbtn && !g.drag) {
      const s = g.wbtn.closest(".wslot"), w = s && s._w && HM.findWidget(hs, s._w.id);
      if (!cancelled && Math.hypot(g.dx, g.dy) < HOLD_SLOP && w) {
        lastHold = Date.now();
        const eat = (e) => { e.stopPropagation(); e.preventDefault(); };
        document.addEventListener("click", eat, { capture: true, once: true });
        setTimeout(() => document.removeEventListener("click", eat, true), 400);
        if (g.wbtn.classList.contains("wrm")) removeWidgetSheet(w); else widgetSizeSheet(w);
      }
      return;
    }
    if (g.badge && !g.drag) {
      if (!cancelled && Math.hypot(g.dx, g.dy) < HOLD_SLOP && g.badge._app) {
        lastHold = Date.now();
        // The click that follows this tap would land on the sheet's scrim and close it again.
        const eat = (e) => { e.stopPropagation(); e.preventDefault(); };
        document.addEventListener("click", eat, { capture: true, once: true });
        setTimeout(() => document.removeEventListener("click", eat, true), 400);
        removeSheet(g.badge._app, g.badge);
      }
      return;
    }
    if (g.lifted) { editNote("lifted end" + (cancelled ? " cancelled" : "") + " " + Math.round(g.dx) + "," + Math.round(g.dy)); if (dnd && !curDrag) dndEnd(); return; }
    if (g.drag) { mpStop("pagerDrag"); pagerDragging = false; }
    if (!g.drag) {
      if (g.caught) { lastHold = Date.now(); setPage(Math.round(pagerX / (g.w || pageW)), 0, false, undefined, true); return; }   // caught and let go: no launch
      if (g.held) { heldUpAt = performance.now(); editNote("empty hold end " + (cancelled ? "cancelled" : "up")); }
      // WebKitGTK sends an emulated mouse press and release for the finger that just lifted (about 20 ms later):
      // that is not a tap on empty space, so it must not end the edit mode the long press just started.
      else if (!g.moved && !cancelled && editing && performance.now() - heldUpAt > 450 && !g.e.target.closest(EMPTY_HIT)) setEditing(false);   // tap on empty space
      return;
    }
    const w = g.w;
    const a = g.samples[0], b = g.samples[g.samples.length - 1];
    // A finger that rested before it lifted has no speed (the samples only grow on moves).
    const v = b[0] > a[0] && performance.now() - b[0] < 60 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;      // px per ms, positive = finger moving right
    const d = g.dx - g.slop;
    const cur = g.base - d;
    const flick = v > 0.35 && d > 20 ? -1 : v < -0.35 && d < -20 ? 1 : 0;   // +1: a flick toward the next page
    let target;
    if (g.caughtTo !== undefined) {
      // The finger caught pages still settling toward page caughtTo: a flick goes one page on from there, so
      // quick flicks in a row each count (2026-10-22: a flick 15 ms after the last one moved one page for
      // two); without a flick the nearest page wins.
      target = flick ? Math.round(g.caughtTo) + flick : Math.round(cur / w);
    } else {
      const from = Math.round(g.base / w);            // the page the finger picked up
      const off = cur / w - from;                      // how far it was pulled from that page, in pages
      target = from;
      if (off < -0.35 || flick < 0) target = from - 1;
      else if (off > 0.35 || flick > 0) target = from + 1;
    }
    target = Math.max(0, Math.min(lastPage(), target));
    // Settle time from the distance left and the flick speed: a fast flick lands quickly.
    const dist = target * w - cur;                     // signed distance still to go (px)
    const v0 = Math.abs(dist) > 8 ? (-v * 1000) / dist : 0;   // scroll speed over the distance, per second
    setPage(target, 0, false, v0, true);
  },
};
gesture($("pager"), pagerGesture);
gesture(dockEl, pagerGesture);

// No pinch zoom on the home page: CSS (touch-action, viewport meta) does it, and WebKit's own
// gesture events are cancelled here as well.
for (const type of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });

const filesCount = (n) => n + (n === 1 ? " file" : " files");
// The settings an agent turn changed (board #61: /api/changes and the turn's snapshot carry their paths, such as
// "appearance.accent"), in words for the Undo sheet: "the accent colour", "4 settings".
const SETTING_WORDS = { accent: "accent colour", theme: "theme", wallpaper: "wallpaper", text: "text size", display: "display size",
  iconStyle: "icon style", iconShape: "icon shape", iconSize: "icon size", nightLight: "night light", displayFilter: "colour filter",
  darkSchedule: "dark mode schedule", soundMode: "sound mode", ringtone: "ringtone", haptics: "vibration", focus: "focus",
  screenTimeout: "screen timeout", batterySaver: "battery saver", airplane: "airplane mode" };
function settingWords(paths) {
  const words = [...new Set((paths || []).map((p) => {
    const [k, f] = String(p).split(".");
    const w = (k !== "appearance" && SETTING_WORDS[k]) || SETTING_WORDS[f || k] || (f || k);
    return w.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  }))];
  if (!words.length) return "";
  return words.length <= 2 ? "the " + words.join(" and the ") : words.length + " settings";
}
// Apps a turn made or changed (board #75): "the focus-timer app", "2 apps"
function appWords(ids) {
  const a = ids || [];
  return !a.length ? "" : a.length === 1 ? "the " + a[0] + " app" : a.length + " apps";
}
// "the 3 files and the accent colour", "the accent colour", "the 3 files", "the focus-timer app"
function undoWhat(n, settingPaths, apps) {
  const s = settingWords(settingPaths);
  return [n > 0 ? "the " + filesCount(n) : "", s, appWords(apps)].filter(Boolean).join(" and ");
}
function pathList(paths, total) {
  const shown = paths.slice(0, 8);
  const more = Math.max(total, paths.length) - shown.length;
  return shown.join("\n") + (more > 0 ? "\nand " + more + " more" : "");
}

// POST that returns the JSON body even on an error status.
async function tryApi(path, body) {
  try {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    return text ? JSON.parse(text) : { ok: r.ok };
  } catch (e) { return { ok: false, error: "Could not reach the phone" }; }
}

// Confirm sheet. Tap outside or swipe down to dismiss. done() runs after a successful undo.
function hideConfirm() { $("confirm").hidden = true; $("confirm-sheet").classList.remove("wg-sheet"); }
$("confirm-scrim").onclick = hideConfirm;
// Motion and drag (sweep #129). Every opener shows the sheet with #confirm.hidden = false and every closer hides it
// with hidden = true (here, choice.js, settings-accounts.js, settings-wifi.js); this observer turns those into the
// sheet spring: it rises from below over a fading-in scrim, and a close slides it down (the wrap is already hidden;
// .leaving keeps it drawn for the slide, style.css, so `hidden` stays the truth for everyone reading it, and a
// sheet opened during the slide is a real change that brings it back up). A sheet swapped for another in the same
// task (hidden, new content, shown) just stays up. The sheet follows a finger dragged down and closes past a third
// of its height or on a downward flick; a drag that starts in a list that scrolls (time lists, tones, time zones)
// is the list's own, and a cancelled drag never closes it.
{
  const wrap = $("confirm"), sheet = $("confirm-sheet"), scrim = $("confirm-scrim");
  let open = !wrap.hidden, flick = 0, failsafe = 0;
  const travel = () => sheet.offsetHeight + 32;
  const leaving = () => wrap.classList.contains("leaving");
  const settle = () => { clearTimeout(failsafe); wrap.classList.remove("leaving"); smStop(sheet, true); smStop(scrim, true); };
  const enter = () => {
    const h = travel(), y0 = leaving() ? Math.max(0, smNow(sheet).y) : h;
    const o0 = leaving() ? smNow(scrim).o : 0;
    clearTimeout(failsafe);
    wrap.classList.remove("leaving");
    if (motionOff()) { smStop(sheet, true); smStop(scrim, true); return; }
    const mv = smGlide(sheet, [0, y0], [0, 0], 0, "sheet");
    smFade(scrim, o0, 1, mv);
  };
  const leave = () => {
    const v = flick; flick = 0;
    if (motionOff()) { settle(); return; }
    const y0 = Math.max(0, smNow(sheet).y), o0 = smNow(scrim).o;
    wrap.classList.add("leaving");
    const mv = smGlide(sheet, [0, y0], [0, travel()], v, "sheet", true);
    smFade(scrim, o0, 0, mv, true);
    if (!mv) { settle(); return; }
    mv.onfinish = () => { if (wrap.hidden) settle(); };
    clearTimeout(failsafe);
    failsafe = setTimeout(() => { if (wrap.hidden) settle(); }, 900);    // never leave an invisible sheet drawn
  };
  new MutationObserver(() => {
    const shown = !wrap.hidden;
    if (shown && !open) { open = true; enter(); }
    else if (!shown && open) { open = false; leave(); }
  }).observe(wrap, { attributes: true, attributeFilter: ["hidden"] });

  const scroller = (t) => { for (let e = t; e && e !== sheet; e = e.parentElement) { if (e.scrollHeight > e.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)) return e; } return null; };
  gesture(sheet, {
    filter: (e) => !wrap.hidden && !e.target.closest("input, textarea, select, [contenteditable]"),
    start(g) { g.list = scroller(g.e.target); g.mode = null; g.samples = []; },
    move(g) {
      if (!g.mode) {
        if (Math.hypot(g.dx, g.dy) < 8) return;
        // a list that scrolls owns the drag unless it is at its top and the finger goes down; a sideways drag is not ours
        g.mode = Math.abs(g.dx) > Math.abs(g.dy) || g.dy < 0 || (g.list && g.list.scrollTop > 0) ? "skip" : "sheet";
        if (g.mode === "sheet") { smStop(sheet); smStop(scrim); }
      }
      if (g.mode !== "sheet") return;
      const y = Math.max(0, g.dy - 8);
      sheet.style.transform = "translate3d(0," + y + "px,0)";
      scrim.style.opacity = String(Math.max(0, 1 - y / travel()));
      g.samples.push([performance.now(), y]);
      if (g.samples.length > 6) g.samples.shift();
    },
    end(g, cancelled) {
      if (g.mode !== "sheet") return;
      const y = Math.max(0, g.dy - 8), sm = g.samples, a = sm[0], b = sm[sm.length - 1];
      const v = a && b && b[0] > a[0] ? ((b[1] - a[1]) / (b[0] - a[0])) * 1000 : 0;      // px/s, down is positive
      if (!cancelled && !wrap.hidden && (y > travel() / 3 || (v > 700 && y > 24))) { haptic("tick"); flick = v; hideConfirm(); return; }
      const mv = smGlide(sheet, [0, y], [0, 0], -v, "sheet");
      smFade(scrim, smNow(scrim).o, 1, mv);
    },
  });
}

function confirmUndo(turn, n, done, settingPaths, apps) {
  haptic("tap");
  const sheet = $("confirm-sheet");
  sheet.textContent = "";
  sheet.append(el("div", "c-title", "Undo this turn?"), el("div", "c-text", "This restores " + (undoWhat(n, settingPaths, apps) || "what") + " it changed."));
  const go = el("button", "st-btn danger big", "Undo");
  go.onclick = () => { haptic("click"); doUndo(turn, false, done, go); };
  sheet.append(go);
  $("confirm").hidden = false;
}

async function doUndo(turn, force, done, button) {
  button.disabled = true;
  const r = await tryApi("/api/undo", force ? { turn, force: true } : { turn });
  if (r.ok) {
    hideConfirm();
    haptic("success");
    // a setting changed again since the turn (by the owner) stays as it is now
    const kept = (r.settings && r.settings.kept) || [];
    // so does an app changed again since (board #75)
    const keptApps = (r.apps && r.apps.kept) || [];
    const left = [settingWords(kept), appWords(keptApps)].filter(Boolean).join(" and ");
    toast(left ? "Undone. Left " + left + " as it was changed since" : "Undone");
    if (done) done();
    settings.refreshHistory();
    return;
  }
  if (r.conflicts && r.conflicts.length) {
    const sheet = $("confirm-sheet");
    haptic("warning");
    sheet.textContent = "";
    sheet.append(el("div", "c-title", "Later changes touched the same files:"), el("pre", "c-paths", pathList(r.conflicts, r.conflicts.length)));
    const again = el("button", "st-btn danger big", "Undo anyway");
    again.onclick = () => { haptic("click"); doUndo(turn, true, done, again); };
    sheet.append(again);
    return;
  }
  button.disabled = false;
  hideConfirm();
  toast(r.error || "Could not undo");
}

// ---------- chat ----------
// Agents, threads, the composer, the thread view and the picker sheets
// live in chat.js. app.js keeps the confirm sheet and undo below because Apps uses them too.
const tsheet = $("transcript");
const chat = createChat({
  $, el, api, toast, haptic, gesture, store, toMs, escapeHtml, state,
  springEasing, motionOff,     // chat.js hands them to settings-motion.js (Settings and chat springs)
  settings: () => settings,
  confirmUndo: (turn, n, done, s, a) => confirmUndo(turn, n, done, s, a),
  homeVisible: () => homeVisible(),
  maybeReload: () => maybeReload(),
  syncTimer: () => syncTimer(),
  warmPages: () => warmPages(),
  onAgentsPage: () => false,     // the page is the Agents app's (apps/agents); here only the thread sheet runs
});
// The Agents app (apps/agents, the same chat.js in its own frame) borrows these from the home page.
window.phoneAgentsHost = {
  haptic, toast, springEasing, motionOff: () => motionOff(),
  // the app frame keeps the focus otherwise, and a field in Settings could not take it (the keyboard stayed with the app)
  openSettings: (s) => { const fr = $("appframe"); if (fr && document.activeElement === fr) fr.blur(); return settings.open(s); },
  closeSettings: () => settings.close(),      // the welcome (ui/welcome.js) takes the screen back after a Settings step
  focusField: (id) => { const f = $(id); if (f) { f.scrollIntoView({ block: "center" }); f.focus(); if (f.select) f.select(); } },
  confirmUndo: (turn, n, done, s, a) => confirmUndo(turn, n, done, s, a),
};
// The Agents app in front, at a chat (thread) or at its newest (latest: the thread view of the active chat). Chats have
// no page on the home screen since 2026-11-14 (owner: "I don't want the agents to be on the far left page"): search
// results, navigate {view:"agents"|"transcript"} and the share sheet's Ask agent all land in the app. Already open: it
// opens the chat in place. Without the app installed the home's own thread sheet is the fallback.
const AGENTS_ID = "agents";
function showAgentsApp(thread, latest) {
  const hash = thread ? "#thread=" + encodeURIComponent(thread) : latest ? "#latest" : "";
  if (state.openApp && state.openApp.id === AGENTS_ID) {
    if (!thread && !latest) return true;
    if (framePost("open-thread", { thread: thread ? String(thread) : "", latest: !!latest })) return true;
    try { const w = $("appframe").contentWindow; if (thread) w.phoneOpenThread(thread); else w.phoneOpenThread(null); return true; } catch (e) { /* reload below */ }
  }
  const a = appItems.get(AGENTS_ID);
  if (!a || !a.app || typeof a.app.exec === "string") {
    if (thread || latest) chat.openTranscript(thread || undefined); else toast("The Agents app is not installed");
    return false;
  }
  if (state.openApp) closeApp(true);
  const tile = tileByKey.get(AGENTS_ID);
  appHash = hash;
  setTimeout(() => { appHash = ""; }, 4000);     // as search's launchAt: cleared if no open takes it
  if (tile && tile.isConnected && tile.getClientRects().length && !document.hidden) launch(a, tile);
  else openApp(a.app);
  return true;
}
// Text for the Agents app's chat box (share sheet "Ask agent"). An open app takes it from the event stream (its own
// chat.js "compose"); a closed one reads it from the draft both share (localStorage "draft", same origin) as it starts.
function composeToAgents(text) {
  if (typeof text !== "string" || !text) return;
  // An Agents app whose main.js has run takes it from the event (phone-event, its chat.js "compose"): main.js reads the
  // draft, adds its listener and sets phoneOpenThread in one task, so phoneOpenThread means the listener is there. One
  // still loading (the share sheet's navigate opened it a moment ago) reads it from the draft as it starts.
  if (state.openApp && state.openApp.id === AGENTS_ID) {
    let live = false;
    try { const w = $("appframe").contentWindow; live = !!(w && w.phoneOpenThread); } catch (e) { live = true; /* own origin */ }
    if (live) return;
  }
  let draft = "";
  try { draft = localStorage.getItem("draft") || ""; } catch (e) { /* storage off */ }
  try { localStorage.setItem("draft", (draft.trim() ? draft.trimEnd() + "\n" : "") + text); } catch (e) { /* storage off */ }
  showAgentsApp();
}
const hidePopups = chat.hidePopups;
const closeTranscript = chat.closeTranscript;
const openTranscript = chat.openTranscript;
const logoInto = chat.logoInto;
const onViewport = chat.onViewport;

// ---------- app overlay ----------
// A web app (apps/<id>) opens inside the page: its view zooms out of the icon and goes back into it.
let appOrigin = null;      // the .app-icon it came from
// Apps inside the page sit under the home status bar and over the home pill strip. While one is open both take the
// app's own colour, so it reads as a full screen app (owner 2026-10-29: the wallpaper showed above Photos). The colour:
// the app's <meta name="theme-color"> (watched, so an app can change it: Photos' black viewer), else its page background.
// Until the app has loaded, the theme's --bg (the frame's own background). Text goes light or dark by luminance.
let appBarObs = null;
const APP_BAR_PROPS = ["--bar-scrim-bg", "--on-bar", "--on-bar-dim", "--on-wall-shadow", "background", "box-shadow"];
const colorProbe = document.createElement("i");
// color: a fixed colour instead of the app frame's (Settings, which is not in the frame).
function appBar(on, color) {
  if (appBarObs) { appBarObs.disconnect(); appBarObs = null; }
  const sb = $("statusbar"), hb = $("homebar");
  if (!on) { for (const n of [sb, hb]) for (const k of APP_BAR_PROPS) n.style.removeProperty(k); return; }
  let d = null;
  if (!color && FB.origin) color = FB.color;          // an app on its own origin sends its colour (the bridge)
  else if (!color) d = frameDoc();
  const paint = () => {
    let c = color || "";
    const m = d && d.querySelector('meta[name="theme-color"]');
    if (m && m.content.trim()) c = m.content.trim();
    else if (d && d.body) {
      // What the app draws at its top edge: the first element up from there with a colour, or the first stop of its
      // gradient (Weather paints its sky on an inner element; the body's own colour showed as a dark band above it).
      const top = d.elementFromPoint((d.documentElement.clientWidth || 1) / 2, 1);
      for (let n = top || d.body; n && !c; n = n.parentElement) {
        const cs = getComputedStyle(n), b = cs.backgroundColor;
        if (b && b !== "transparent" && !/,\s*0\)$/.test(b)) c = b;
        else if (/gradient/.test(cs.backgroundImage)) c = (cs.backgroundImage.match(/rgba?\([^)]*\)/) || [""])[0];
      }
    }
    if (!c) c = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#000";
    colorProbe.style.color = c;
    document.body.append(colorProbe);
    const rgb = (getComputedStyle(colorProbe).color.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
    colorProbe.remove();
    const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    const dark = lum < 0.55;
    sb.style.setProperty("--bar-scrim-bg", c);
    sb.style.setProperty("--on-bar", dark ? "#fff" : "#000");
    sb.style.setProperty("--on-bar-dim", dark ? "rgba(255,255,255,.7)" : "rgba(0,0,0,.6)");
    sb.style.setProperty("--on-wall-shadow", "none");
    // The bar and the app view both end at 54 CSS px, a fractional device row at scale 2.4 (129.6 px); each layer
    // antialiases its half of that row and the wallpaper showed through as a 1 px line (issue #797). A shadow in
    // the app's colour under the bar fills the seam behind the app view.
    sb.style.setProperty("box-shadow", `0 3px 0 ${c}`);
    hb.style.setProperty("background", c);
  };
  paint();
  if (d && d.head) {
    appBarObs = new MutationObserver(paint);
    appBarObs.observe(d.head, { subtree: true, childList: true, attributes: true, attributeFilter: ["content"] });
  }
}
$("appframe").addEventListener("load", () => { if (state.openApp) { appBar(true); frameActivate(); } });
// Board #329: WebKit runs requestAnimationFrame at half rate (30 fps on the 60 Hz panel) in a frame on another origin
// until that frame's own document handles a user gesture. Touches count for the shell's page, not the frame, so an
// app animated at 30 fps until the first tap inside it. phone-shell.py frame_activate sends one F24 key press, a real
// key for the focused frame, which lifts it. Each new document needs it (an open, the storage copy page, a reload).
// Only for the visible app on its own origin: a hidden or blanked frame gets nothing, and frames that are throttled
// for being hidden or off screen stay throttled (the key only removes the cross-origin reason).
function frameActivate() {
  const fr = $("appframe");
  if (!FB.origin || document.hidden || !$("appview").classList.contains("open")) return;
  if (!/^http:\/\/[a-z0-9-]+\.localhost:\d+\//.test(fr.src)) return;
  const ae = document.activeElement;
  if (ae !== fr) {
    if (ae && ae !== document.body) return;   // a field of the shell has the focus: leave it
    try { fr.focus(); } catch { /* no focus: the key would go to the shell's page, harmless */ }
  }
  hostMsg({ op: "frame-activate" });
}

let appHash = "";      // "#thread=ID": the Agents app opens that chat (navigate with a thread)
function openApp(a, from) {
  state.openApp = { id: a.id, name: a.name, icon: a.icon };
  hostMsg({ op: "web-app", open: true });     // its card is in the pill's quick-switch stack (phone-shell.py)
  appBar(true);
  const av = $("appview");
  av.getAnimations().forEach((x) => x.cancel());
  // Its own origin when the server gives one (board #77, #135: http://<id>.localhost:7778): sandboxed, so it can never
  // navigate the shell's page, and it has none of the shell's cookie, storage or "shell only" routes.
  const own = typeof a.origin === "string" && new RegExp("^http://" + a.id.replace(/[^a-z0-9-]/g, "") + "\\.localhost:\\d{2,5}$").test(a.origin) ? a.origin : null;
  const port = own ? 1 : 0;
  FB.origin = own;
  FB.color = ""; FB.text = false; FB.pending = null;
  for (const w of FB.waits.values()) w(null);
  // The first open on its own origin goes through the copy of its saved values (appCopyItems, theme/storage-in.js).
  let copied = "1";
  if (own) try { copied = localStorage.getItem("appcopy." + a.id); } catch { /* storage off: no copy */ }
  FB.copy = own && !copied && Array.isArray(a.storage) && a.storage.length ? a : null;
  const fr = $("appframe");
  if (port) fr.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads");
  else fr.removeAttribute("sandbox");
  fr.src = FB.copy ? own + "/theme/storage-in.html" + appHash : (FB.origin || "") + "/apps/" + encodeURIComponent(a.id) + "/index.html" + appHash;
  appHash = "";
  appOrigin = from && from.isConnected ? from : null;
  if (appOrigin && !motionOff()) {
    const r = appOrigin.getBoundingClientRect(), vr = av.getBoundingClientRect();
    av.style.transition = "none";
    av.classList.add("open");
    const sp = springEasing(0, 700, 58);
    mprobe("webOpen", sp.ms);
    const an = av.animate([{ transform: "translate3d(" + (r.left - vr.left) + "px," + (r.top - vr.top) + "px,0) scale(" + r.width / vr.width + "," + r.height / vr.height + ")", opacity: 0.3 }, { transform: "none", opacity: 1 }],
      { duration: sp.ms, easing: sp.css });
    an.onfinish = () => { av.style.transition = ""; };
    an.oncancel = () => { av.style.transition = ""; };
  } else {
    av.style.transition = "none";          // no slide (the motion layer, or reduce motion)
    av.classList.add("open");
    requestAnimationFrame(() => requestAnimationFrame(() => { av.style.transition = ""; }));
  }
  av.setAttribute("aria-hidden", "false");
}
// quiet: no close motion of its own (a launch taken back: the shell's layer is shrinking into the icon over it)
function closeApp(quiet) {
  if (!state.openApp) return;
  camViewOff();         // the Camera app's viewfinder ends with the app, even if its page never says so
  kbAway();             // keyboard up: the window grows under it before it goes (2026-10-21, #488)
  const openId = state.openApp.id;
  state.openApp = null;
  hostMsg({ op: "web-app", open: false });
  appBar(false);
  const av = $("appview");
  const finish = () => {
    if (state.openApp) return;    // another app opened in the meantime (navigate from app to app): it keeps the view
    // Closed state first with no transition, the zoom's last frame (opacity 0) still applied; the animation goes
    // two frames later. Cancelling first let the CSS close transition play the view sliding down afterwards
    // (applaunch 2026-10-20 recordings: a second "Alarms" view moving down after Clock had closed).
    av.style.transition = "none";
    av.style.transform = "";            // a predictive back's shrink (backPreviewMove)
    av.classList.remove("open", "bp");
    av.setAttribute("aria-hidden", "true");
    requestAnimationFrame(() => requestAnimationFrame(() => {
      av.getAnimations().forEach((x) => x.cancel());
      if (!av.classList.contains("open")) av.style.transition = "";
    }));
    // 1.5 s, not 250 ms: blanking the frame right after the close re-showed an old frame of the app view (applaunch)
    setTimeout(() => { if (!state.openApp) $("appframe").src = "about:blank"; }, 1500);
  };
  if (quiet === true) { finish(); return; }
  if (motionHosted() && !document.hidden && av.classList.contains("open")) {
    // the shell copies the view from the screen and shrinks it into the icon on its layer (Reduce motion: fades it
    // there); the view closes (no motion) once the layer has drawn it. The icon: its icon on the home screen now (or
    // its folder's), as for native apps, else the one it came from (search launches leave no other).
    const vr = av.getBoundingClientRect();
    const ic = iconWhere(true, (x) => !!x.app && x.app.id === openId) || (appOrigin && appOrigin.isConnected ? iconSpecOf(appOrigin) : null);
    let gone = false;
    const take = () => { if (gone) return; gone = true; window.__motionTook = null; foReveal(); finish(); };
    window.__motionTook = take;
    hostMsg({ op: "motion-pageclose", from: [vr.left, vr.top, vr.width, vr.height], icon: ic, ...(av.classList.contains("bp") ? { reuseCap: true } : {}) });
    setTimeout(take, 700);
    return;
  }
  if (appOrigin && appOrigin.isConnected && !motionOff() && av.classList.contains("open")) {
    // From where a predictive back left it (shrunk by backPreviewMove), measured without that transform
    const from = av.style.transform || "none";
    av.style.transform = "";
    const r = appOrigin.getBoundingClientRect(), vr = av.getBoundingClientRect();
    av.style.transition = "none";
    const sp = SP_CLOSE();
    mprobe("webClose", sp.ms);
    av.animate([{ transform: from, opacity: 1, offset: 0 }, { opacity: 1, offset: 0.4 }, { transform: "translate3d(" + (r.left - vr.left) + "px," + (r.top - vr.top) + "px,0) scale(" + r.width / vr.width + "," + r.height / vr.height + ")", opacity: 0 }],
      { duration: sp.ms, easing: sp.css, fill: "forwards" }).onfinish = finish;
  } else finish();
}

// Everything that can sit above home goes away on a home gesture.
function goHome(instant) {
  // Under something (a sheet, app, the switcher, the lock) or hidden, the page change below is instant.
  const quiet = instant || document.hidden || lock.classList.contains("show") || homeCovered() || switcher.classList.contains("open");
  // Nothing over the home screen (owner 2026-10-29): the home gesture from the App Library, the Agents page or Apps 2
  // goes to Apps 1, as on iOS. Coming out of an app, a folder, search or edit mode it stays on the page under them.
  const bare = !quiet && !search.isOpen() && !editing && !menuEl && $("confirm").hidden;
  launchDone(false);
  search.close();
  closeFolder(true);
  closeSwitcher();
  chat.closeAll();          // thread view, History sheet, + menu, row menu
  closeApp();
  settings.close();
  hidePopups();
  closeAppMenu();
  setEditing(false);
  refreshIfStale();
  // Home is Apps 1 (instant while hidden or under the lock).
  if (bare && page !== HOME_PAGE) setPage(HOME_PAGE, 0, quiet);
}

// Back (edge swipe, either side): close the topmost thing. Settings pops one nested page first.
function goBack() {
  // A full-screen layer over the page (the first-run welcome, ui/welcome.js) takes Back first.
  if (window.phoneLayerBack && window.phoneLayerBack()) { haptic("tick"); return; }
  if (search.back()) haptic("tick");
  else if (fo) { haptic("tick"); closeFolder(); }
  else if ($("switcher").classList.contains("open")) { haptic("tick"); if (sw) swDismiss(sw); else closeSwitcher(); }
  else if (chat.back()) haptic("tick");
  else if (settings.isOpen()) { haptic("tick"); settings.back(); }
  else if (state.openApp) {
    haptic("tick");
    // An app on its own origin (board #77): the bridge hides the keyboard or goes back a step; no answer closes it.
    if (FB.origin) { frameBack(); return; }
    // Keyboard up (a text field in the app has focus): Back hides it first, like native apps.
    let ae = null;
    try { ae = $("appframe").contentDocument.activeElement; } catch (e) { /* cross-origin */ }
    // The window grows under the keyboard before the field lets go (kbBlur, 2026-10-21, issue #542).
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae && ae.isContentEditable) kbBlur(ae);
    else {
      // A web app with its own pages (a viewer, an editor) handles Back first: window.phoneBack()
      // returns true when it went back a step (docs/APPS.md). Otherwise Back closes the app.
      let handled = false;
      try { const w = $("appframe").contentWindow; handled = !!(w.phoneBack && w.phoneBack()); } catch (e) { /* cross-origin */ }
      if (!handled) closeApp();
    }
  }
  else if (editing) { haptic("tick"); setEditing(false); }
  else if (page !== HOME_PAGE) setPage(HOME_PAGE);
}

// Back in an app on its own origin. With a text field focused the window grows first (kbAway, as kbBlur does) and the
// bridge then lets the field go; else the app's phoneBack() runs there. Not handled, or no answer in 150 ms: close it.
async function frameBack() {
  const app = state.openApp;
  if (FB.text && kbAway()) await new Promise((r) => setTimeout(r, 120));
  const r = await frameAsk("back");
  if (state.openApp !== app) return;
  FB.pending = null;
  if (!r || r.handled !== true) closeApp();
}

// Anything above home (sheet, app, settings, popup)? A flick on the home pill closes it; with
// nothing above, a swipe up from the home bar opens the app switcher.
const homeCovered = () => !!(fo || state.openApp || settings.isOpen() || tsheet.classList.contains("open") || !$("popup").hidden);
// Something above home: the classic pill (a flick closes it, a held drag opens the switcher).
pillGesture($("indicator"), goHome, openSwitcher, () => quickSwitch(), () => homeCovered());
// Plain home screen (iOS): the switcher follows the finger from the first move (the card row rises
// 1:1 with the finger, the backdrop fades in, sideways movement moves the row). What the lift does:
// - the finger paused (HOME_PAUSE_MS still, past 6% of the height): the switcher opens, unless the
//   finger then flicked on up hard;
// - a quick swipe up (no pause): the switcher drops away and the pager goes to Apps 1, from Agents or
//   any other Apps page (on Apps 1 itself nothing else happens);
// - a slow release past 12% of the height: the switcher opens; short, or pulled back down: it goes away.
// A drag along the bar is the quick switch to the last app.
const HOME_PAUSE_MS = 140, HOME_FLICK_V = 0.35;
gesture($("indicator"), {
  // Not while an app's open motion runs (2026-10-22, motion lane): the switcher began tracking under the shell's
  // layer and the page was hidden mid-gesture when the app came in (MOTION_GROW). A native app's launch is taken
  // back instead (issue #564, iOS): a swipe up sends launch-cancel and the shell plays the grow backwards into the
  // icon (shell/motion.py cancel_launch). An app inside the page too (#590): its view is open under the layer from
  // MOTION_GROW - 40, so a live launch passes the filter even with the view up. (The shell's bar on home takes these
  // swipes first while the launch is live, phone-shell.py launch_input; this is the path when it does not.)
  filter: () => launchLive() || (!homeCovered() && !(motionHosted() && lastLaunch && !lastLaunch.native && Date.now() - lastLaunch.at < MOTION_GROW + 400)),
  start(g) { g.cancel = launchLive(); g.hist = [[performance.now(), 0, 0]]; if (!g.cancel) swPrefetch(); },
  move(g) {
    if (g.cancel) {
      if (!g.sent && -g.dy > 24 && -g.dy > Math.abs(g.dx)) { g.sent = true; hostMsg({ op: "launch-cancel" }); }
      return;
    }
    const now = performance.now();
    g.hist.push([now, g.dx, g.dy]);
    while (g.hist.length > 2 && now - g.hist[0][0] > 90) g.hist.shift();
    if (!g.mode) {
      if (Math.hypot(g.dx, g.dy) < 8) return;
      g.mode = Math.abs(g.dx) > -g.dy * 1.2 ? "side" : "track";
      if (g.mode === "track") { g.ox = g.dx; g.oy = g.dy; swTrackStart(); }
    }
    if (g.mode !== "track") return;
    swTrackMove(g.dx - g.ox, g.oy - g.dy);
    // Pause detection: a timer re-armed on every move that is not tiny (no timer while idle).
    if (g.ax === undefined || Math.hypot(g.dx - g.ax, g.dy - g.ay) > 6) {
      g.ax = g.dx; g.ay = g.dy;
      clearTimeout(g.pause);
      g.pause = setTimeout(() => { if (!g.ended && -g.dy > window.innerHeight * 0.06) g.held = true; }, HOME_PAUSE_MS);
    }
  },
  end(g, cancelled) {
    g.ended = true;
    clearTimeout(g.pause);
    if (g.mode === "side") {
      if (!cancelled && Math.abs(g.dx) > 56 && Math.abs(g.dx) > Math.abs(g.dy) * 1.6) { haptic("tick"); quickSwitch(); }
      return;
    }
    if (g.mode !== "track") return;
    const a = g.hist[0], b = g.hist[g.hist.length - 1];
    const fresh = performance.now() - b[0] < 80, span = b[0] - a[0];
    const vx = fresh && span > 0 ? (b[1] - a[1]) / span : 0, vy = fresh && span > 0 ? (b[2] - a[2]) / span : 0;
    const up = g.oy - g.dy, H = window.innerHeight;
    if (cancelled) { swTrackEnd(false, vx, vy); return; }
    if (g.held && vy > -HOME_FLICK_V * 3) { swTrackEnd(true, vx, vy); return; }
    if (vy < -HOME_FLICK_V) {
      // Quick swipe up: home. The switcher falls back and the pages slide to Apps 1.
      swTrackEnd(false, vx, 0);
      if (page !== HOME_PAGE) setPage(HOME_PAGE, 0, false, 2); else haptic("tap");
      return;
    }
    swTrackEnd(vy < 0.3 && up > H * 0.12, vx, vy);
  },
});

// A sideways swipe along the home pill jumps to the app used last, like the native pill does in apps.
async function quickSwitch() {
  let wins = [];
  try { wins = await api("/api/windows"); } catch (e) { return; }
  const w = wins.find((x) => !x.killed) || wins[0];
  if (!w) { toast("No open apps"); return; }
  if (homeCovered()) goHome();
  focusNative(w);
}
// pill inside the app overlay; sideways: last app. While the open of an app inside the page is still on the shell's
// layer (its view opens under it at MOTION_GROW - 40), a flick takes the launch back into the icon (issue #590).
// The sideways swipe walks the switcher's order as a window app's pill does (phone-shell.py stack_clients): right, the
// card left of this one; left, back toward where the walk began; nothing at either end.
pillGesture($("homebar"), () => { if (launchLive()) hostMsg({ op: "launch-cancel" }); else closeApp(); }, openSwitcher,
  (dx) => hostMsg({ op: "quick-switch", step: dx > 0 ? 1 : -1 }), undefined,
  () => { const av = $("appview"); if (state.openApp && av.classList.contains("open")) { const r = av.getBoundingClientRect(); pageCapture([r.left, r.top, r.width, r.height]); } });
pillGesture($("tr-homebar"), goHome, openSwitcher, () => quickSwitch());   // pill on the thread sheet, which covers #indicator

// Settings view (settings.js). It gets the shared helpers it needs.
const settings = createSettings({
  api, el, toast, gesture, pillGesture, logoInto, openSwitcher, confirmUndo, haptic, security, pinPad,
  idle: () => idle(),      // hidden, or the screen dark (always-on included): Settings' own polls wait (#131)
  pillDown: () => { if (!aodOn && !lock.classList.contains("show")) pageCapture(settingsRect()); },
  agentsChanged: (list) => chat.setAgents(list),
  // The close every app has: the shell's layer copies the sheet and shrinks it into the Settings icon on screen (or to
  // the middle, fading, when none is), and done() hides the sheet at once under it. false: no layer here, or the page
  // is hidden or under the lock; Settings slides down as before.
  closeFx: (done) => {
    if (!motionHosted() || document.hidden || aodOn || lock.classList.contains("show")) return false;
    // its open is still on the layer: a home swipe takes the launch back into the icon instead (issue #590), and the
    // shell's cancel closes the sheet quietly (openSettingsMotion); done() is only the fallback
    if (launchLive()) { hostMsg({ op: "launch-cancel" }); setTimeout(done, 700); return true; }
    let gone = false;
    const take = () => { if (gone) return; gone = true; window.__motionTook = null; foReveal(); done(); };
    window.__motionTook = take;
    hostMsg({ op: "motion-pageclose", from: settingsRect(), icon: iconWhere(true, (a) => a.target === "settings") });
    setTimeout(take, 700);
    return true;
  },
});
// The long-press customize sheet.
// Search (search.js): pull down on an Apps page.
const search = createSearch({
  el, api, haptic,
  apps: () => [...appItems.values()].map((a) => ({ key: a.key, name: a.name, info: a.app && a.app.categories ? a.app.categories.join(" ") : "" })),
  // the tile's icon, or one drawn for an app that has no tile on screen (inside a folder, hidden)
  iconOf: (key) => { const t = tileCache.get(key); const ic = t && t.btn.querySelector(".app-icon"); if (ic) return ic.cloneNode(true); const a = appItems.get(key); return a ? appIcon(a.spec) : null; },
  launch: (key, from) => { const a = appItems.get(key); if (a) launch(a, from); },
  // An app inside the page opened at one item (board #71: a contact, note, event or reminder from search): its
  // index.html gets the hash (#note=ID ...), as the Agents app gets #thread=. Cleared if no open takes it.
  launchAt: (key, hash, from) => {
    const a = appItems.get(key);
    if (!a || !a.app || a.app.desktop || typeof a.app.exec === "string") return false;
    appHash = /^#[\w=&%.:-]{1,300}$/.test(hash) ? hash : "";
    setTimeout(() => { appHash = ""; }, 4000);
    launch(a, from);
    return true;
  },
  motionLaunch: (key) => !!appItems.get(key) && motionHosted(),     // every app grows on the shell's layer, Settings too
  motionGrow: MOTION_GROW - 40,
  openSettings: (section) => settings.open(section),
  openThread: (id) => showAgentsApp(id),
  motion: motionStat,      // search.js writes its frame stats here (srDrag, srOpen, srClose; /api/ui-text motionHome)
});
// Back swipe from either screen edge (Android style), one look everywhere: the pill and its thresholds are
// backhint.js, shared with the overlay page; the native app workspaces draw the same pill (phone-shell.py BackEdge).
const backHint = createBackHint();
// Predictive back to home (Android 14+): when this Back is going to close an app inside the page (goBack would reach
// closeApp: nothing above it, no text field up, and the app has no Back of its own, window.phoneBack), the app shrinks
// with the finger toward 90%, rounds its corners, drifts the way the finger goes (staying on screen) and follows it up or down a
// little, with home around it; the arrow stays. A lift that fires closes it from there into its icon (closeApp reads
// the shrunk rect); any other lift springs it back. An app with its own Back gets the arrow alone, as on Android.
// Transform only (the view is its own layer), written per move; nothing runs once the finger is up and settled.
const BP_SCALE = 0.1, BP_MARGIN = 0.02, BP_LIFT = 0.04, BP_FULL = 0.45;   // of the width (FULL: travel for the full shrink)
function backPreviewView() {
  if (motionOff() || !state.openApp || search.isOpen() || fo || switcher.classList.contains("open") || chat.isOpen() || settings.isOpen()) return null;
  const av = $("appview");
  if (!av.classList.contains("open") || av.getAnimations().length) return null;    // still opening
  // On its own origin the answer was asked when the finger landed (FB.pending, the edge's start); none yet: arrow only.
  if (FB.origin) return FB.pending === false && !FB.text ? av : null;
  try {
    const w = $("appframe").contentWindow, ae = $("appframe").contentDocument.activeElement;
    // Apps on theme/app-kit.js all have a phoneBack; phoneBackPending says whether a Back would stay inside the app.
    // An app's own phoneBack without that answer may go back a step: the arrow alone.
    if (typeof w.phoneBack === "function" && (typeof w.phoneBackPending !== "function" || w.phoneBackPending())) return null;
    if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return null;
  } catch (e) { return null; }                   // cross-origin: cannot tell, arrow only
  return av;
}
function backPreviewMove(av, side, inward, dy, w, h) {
  const W = vpW || window.innerWidth, H = vpH || window.innerHeight;
  const p = Math.min(1, Math.max(0, inward) / (W * BP_FULL)), e = 1 - (1 - p) * (1 - p);
  const s = 1 - BP_SCALE * e;
  w = w || W; h = h || H;
  // drifts the finger's way into the room the shrink made, never closer than BP_MARGIN to the screen edge (Android)
  const tx = side * Math.max(0, (1 - s) * w / 2 - W * BP_MARGIN) + (1 - s) * w / 2;    // transform-origin is 0 0 (style.css)
  const ty = Math.max(-H * BP_LIFT, Math.min(H * BP_LIFT, dy * 0.12)) * e + (1 - s) * h / 2;
  av.style.transform = "translate3d(" + tx.toFixed(1) + "px," + ty.toFixed(1) + "px,0) scale(" + s.toFixed(4) + ")";
}
function backPreviewEnd(av, fire) {
  if (fire) { goBack(); return; }                // closeApp starts from the shrunk view and clears it (finish)
  const from = av.style.transform;
  av.style.transform = "";
  av.classList.remove("bp");
  if (!from) return;
  const sp = SP_OPEN();
  av.animate([{ transform: from }, { transform: "none" }], { duration: ms(sp.ms), easing: sp.css });
}
for (const [id, side] of [["edge", 1], ["edge-r", -1]]) {
  gesture($(id), {
    start(g) {
      g.sp = backSpeed(); g.sp.add(performance.now(), 0); g.bt = backTracker();
      if (FB.origin && state.openApp) { FB.pending = null; frameAsk("back-pending").then((r) => { FB.pending = r ? r.value === true : null; }); }
    },
    move(g) {
      const inward = g.dx * side;
      const now = performance.now();
      g.sp.add(now, inward);
      const armed = g.bt.move(now, inward, g.dy, g.sp.get());
      if (inward < 2 && !g.shown) return;
      if (!g.shown) { g.pv = backPreviewView(); if (g.pv) { g.pvW = g.pv.offsetWidth; g.pvH = g.pv.offsetHeight; g.pv.classList.add("bp"); } }
      // an app on its own origin answers back-pending a few ms after the finger lands: once it says "closes", the preview
      else if (!g.pv && !g.late && FB.origin && FB.pending === false) { g.late = true; g.pv = backPreviewView(); if (g.pv) { g.pvW = g.pv.offsetWidth; g.pvH = g.pv.offsetHeight; g.pv.classList.add("bp"); } }
      // #25: pre-capture #appview once an inward horizontal back drag passes 6 px (skips edge taps and edge scrolls).
      if (g.pv && !g.capped && inward >= 6 && backStraight(inward, g.dy)) { g.capped = true; const r = g.pv.getBoundingClientRect(); pageCapture([r.left, r.top, r.width, r.height]); }
      g.shown = true;
      if (armed !== !!g.armed) { g.armed = armed; haptic(armed ? "tap" : "tick"); }
      backHint.track(side, Math.max(0, inward), g.y0 + g.dy, armed);
      if (g.pv) backPreviewMove(g.pv, side, inward, g.dy, g.pvW, g.pvH);
    },
    end(g, cancelled) {
      const inward = g.dx * side, v = g.sp.get();
      const fire = !cancelled && g.bt.fires(inward, g.dy, v);
      if (fire && !g.armed) haptic("tap");      // a flick never armed: its commit gets the tick now
      backHint.release(fire);
      if (g.pv) backPreviewEnd(g.pv, fire);
      else if (fire) goBack();
    },
  });
}

// ---------- app switcher ----------
// A horizontal carousel of cards, most recent first. Everything moves by transform and
// is driven by springs (class Spring) from one rAF loop, so a touch can interrupt any
// motion. Gestures: drag sideways (follows the finger, momentum, snaps to a card), swipe
// a card up to close its app, tap a card to open it (it zooms to full width), tap empty
// space or swipe down to leave.
const switcher = $("switcher");
const swList = $("sw-list");
let sw = null;        // state of the open switcher, null when closed
let swToken = 0;      // guards the delayed clean up after closing
// phone-shell.py sends this after a minute with an app in front: free the cards' snapshot images.
window.addEventListener("phone-trim", () => { if (!sw) swList.textContent = ""; });

const SW_KILL_DIST = 0.12;   // of screen height: drag a card up this far to close it
const SW_KILL_VEL = 0.5;     // px per ms: or flick it up faster than this (after 24 px)
const SW_MOMENTUM_MS = 220;  // how far a flick carries the carousel (finger velocity * this)
const SW_OP = 0.999;         // full opacity of the backdrop, the row and the cards (see swRender)
const SW_LO = 0.001;         // their opacity before the reveal: painted, but unseen (openSwitcher)

const iconUrl = (cls) => "/api/appicon?class=" + encodeURIComponent(cls || "") + "&size=96";

function windowIcon(cls) {
  if (cls === "foot") return ICON.terminal;
  if (cls === "firefox") return ICON.browser;
  return ICON.window;
}

const APP_NAMES = { foot: "Terminal", firefox: "Browser" };
const appName = (w) => w.name || APP_NAMES[w.class] || (w.class || "App").replace(/^./, (c) => c.toUpperCase());

// opts.returnTo: opened from a native app's pill, so leaving goes back to that app.
async function openSwitcher(opts) {
  const W = vpW || window.innerWidth, H = vpH || window.innerHeight;
  hidePopups();
  if (sw) cancelAnimationFrame(sw.raf);
  swToken++;
  swList.textContent = "";
  if (swClear) swClear.hidden = true;
  swList.style.height = swList.style.top = "";
  // swRender fades the backdrop in with the reveal. 0.001, not 0: WebKit paints nothing under a layer at 0, so the
  // backdrop and the card pictures were all painted in the reveal's second frame (15 to 64 ms, issue #582); at
  // 0.001 they are painted, unseen, in the frames that build the cards, before anything moves.
  switcher.style.opacity = String(SW_LO);
  switcher.style.setProperty("--sw-aspect", W + " / " + H);
  $("sw-empty").hidden = true;
  const track = !!(opts && opts.track), fromApp = !!(opts && opts.fromApp);
  const s = sw = {
    cards: [], dying: [], loaded: false, busy: false, index: 0, raf: 0, last: 0, onRest: null, track, rise: track, fromApp,
    scroll: new Spring(0, 0.1), reveal: new Spring(0, 0.001), dismiss: new Spring(0, 0.1),
    W, H, pitch: 300, returnTo: !!(opts && opts.returnTo), returnId: null,
  };
  switcher.classList.add("open");
  switcher.setAttribute("aria-hidden", "false");
  // The cards are built and their snapshots decoded before the reveal starts, if the list comes
  // within 150 ms: built mid-reveal they cost 35 to 60 ms frames (2026-10-16, switcher stats).
  const t0 = performance.now();
  const reveal = () => { if (sw === s && !s.revealed && !s.busy && !s.track) { s.revealed = true; s.reveal.to(1); swWake(s, "open"); } };
  const late = setTimeout(reveal, 150);
  let wins = [];
  try { wins = await swWindows(); } catch (e) { toast("Could not list windows"); }
  if (sw !== s) { clearTimeout(late); return; }      // closed or reopened while the list was loading
  clearTimeout(late);                                 // the list came: the reveal waits for the cards (below)
  // /api/windows is most recent first; a web app overlay on screen is the newest.
  const items = wins.map((w) => ({ id: w.id, cls: w.class, name: appName(w), title: w.title || w.class, icon: windowIcon(w.class), thumb: w.thumb, killed: !!w.killed,
    background: !!w.background, cpuPct: w.cpuPct, memMB: w.memMB, keep: w.keep || null, iconUrl: iconUrl(w.class) }));
  if (state.openApp) items.unshift({ web: true, name: state.openApp.name, title: "", emoji: state.openApp.icon, iconUrl: "/api/appicon?app=" + encodeURIComponent(state.openApp.id) + "&size=96" });
  if (s.returnTo && items[0] && !items[0].web) s.returnId = items[0].id;
  for (const it of items) {
    const card = buildCard(it);
    swList.append(card.el);
    s.cards.push(card);
  }
  s.loaded = true;
  // Tracked open from an app (pill drag): the card under the finger is that app. Its fresh picture
  // goes in as soon as it decodes, mid-drag; without it the card showed only the icon until the lift.
  if (s.fromApp && s.returnId && s.cards[0]) swTrackThumb(s, s.cards[0]);
  s.hadCards = s.cards.length > 0;
  swClearBtn(s);
  if (s.cards.length) {
    // Let the browser lay out the newly appended cards at the frame boundary when not finger-tracking, then batch
    // every geometry read before any style write (#169: 6 forced layouts -> 0).
    if (!s.track) {
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (sw !== s) return;
    }
    const c0 = s.cards[0];
    const cw = c0.el.offsetWidth, ch = c0.el.offsetHeight;
    const origins = s.cards.map((c) => c.thumb.offsetTop + c.thumb.offsetHeight / 2);
    const tw = s.fromApp ? c0.thumb.offsetWidth : 0;
    const listTop = Math.round((s.H - ch) / 2);
    s.pitch = cw * 1.12;
    swList.style.height = ch + "px";
    swList.style.top = listTop + "px";
    for (let i = 0; i < s.cards.length; i++) s.cards[i].el.style.transformOrigin = "50% " + origins[i] + "px";
    s.cards.forEach((c, i) => c.slot.set(i));
    // From an app's pill (phonePill): the first card is that app, drawn full screen and shrunk by the finger.
    if (s.fromApp) {
      s.zoomS = s.W / tw;
      s.zoomDy = s.H / 2 - (listTop + origins[0]);
      c0.zoom.set(Math.max(0, 1 - Math.min(1, s.reveal.v)));
      c0.el.style.zIndex = 6;
    }
  } else $("sw-empty").hidden = false;
  swRender(s);
  if (!s.revealed) {
    const imgs = [...swList.querySelectorAll("img")];
    await Promise.race([Promise.all(imgs.map((i) => i.decode().catch(() => {}))),
      new Promise((r) => setTimeout(r, Math.max(0, 150 - (performance.now() - t0))))]);
    // One frame with the cards in it (styled, laid out and painted at SW_LO, unseen) before the reveal moves
    // anything: started in the frame that built the cards, the reveal's first frame did all of it (issue #582).
    await new Promise((r) => requestAnimationFrame(() => r()));
    reveal();
  }
  // Opened by the shell at the end of a pill hold whose card was on its motion layer: the first card stays
  // hidden until the layer has moved its card onto it (motion-cardrect, then __motionGave): one card on screen.
  const viaLayer = !!(opts && opts.motion && s.cards[0] && s.cards[0].thumb);
  if (viaLayer) {
    const c0 = s.cards[0];
    // near-zero opacity, not visibility: a card hidden with visibility came back one frame without its picture
    c0.el.style.opacity = "0.001";
    // The fresh pictures (below) wait for the layer to give its card over: their window captures at 380 ms stalled
    // the compositor in the layer's settle onto the card (24 to 33 ms frames, motion3 lane 2026-10-22).
    window.__motionGave = () => { c0.el.style.opacity = String(SW_OP); window.__motionGave = null; s.freshDue = true; swFreshWhenStill(s); };   // not "": see swRender
    setTimeout(() => {
      if (sw !== s || !window.__motionGave) return;
      const sendRect = () => {
        if (sw !== s || !window.__motionGave) return;
        const r = c0.thumb.getBoundingClientRect();
        const rad = parseFloat(getComputedStyle(c0.thumb).borderTopLeftRadius) || 28;
        hostMsg({ op: "motion-cardrect", rect: [r.left, r.top, r.width, r.height], r: rad });
      };
      requestAnimationFrame(sendRect);
    }, 380);
    setTimeout(() => { if (window.__motionGave) window.__motionGave(); }, 1500);   // never left hidden
  }
  // Fresh pictures of the cards in view (POST /api/windows/snap: one window capture each, skipped when under
  // 4 s old), swapped in after they decoded, once the switcher is still: 380 ms after it opened at the earliest,
  // else when its springs rest with no finger on it (swFreshWhenStill). A capture has Hyprland render the window
  // and read it back, and the swap paints the card: at a fixed 380 ms they landed inside the reveal of an open
  // from /api/navigate (a 111 to 121 ms frame there, issue #566) and in the finger phase of a tracked open.
  if (!viaLayer) setTimeout(() => { s.freshDue = true; swFreshWhenStill(s); }, 380);
}
function swFreshWhenStill(s) {
  if (!s.freshDue || sw !== s || s.raf || s.track || s.held || s.busy) return;
  s.freshDue = false;
  swFreshThumbs(s);
}
window.__motionSwitcher = () => { goHome(true); openSwitcher({ returnTo: true, motion: true }); };

async function swTrackThumb(s, c) {
  let r = null;
  try { r = await api("/api/windows/snap", { ids: [c.it.id] }); } catch (e) { return; }
  const t = r && r.thumbs && r.thumbs[c.it.id];
  if (!t || t === c.it.thumb || sw !== s || c.dying) return;
  const img = new Image();
  img.draggable = false;
  img.src = t;
  try { await img.decode(); } catch (e) { return; }
  if (sw !== s || c.dying) return;
  c.it.thumb = t;
  const old = c.thumb.querySelector("img, .sbig");
  if (old) old.replaceWith(img); else c.thumb.prepend(img);
}

async function swFreshThumbs(s) {
  if (sw !== s || s.busy) return;
  const near = s.cards.filter((c, i) => Math.abs(i - s.index) <= 1 && c.it.id && /^0x/.test(c.it.id) && !c.it.killed && !c.it.background);
  if (!near.length) return;
  let r = null;
  try { r = await api("/api/windows/snap", { ids: near.map((c) => c.it.id) }); } catch (e) { return; }
  for (const c of near) {
    const t = r && r.thumbs && r.thumbs[c.it.id];
    if (!t || t === c.it.thumb || sw !== s || c.dying) continue;
    const img = new Image();
    img.draggable = false;
    img.src = t;
    try { await img.decode(); } catch (e) { continue; }
    if (sw !== s || c.dying || (c.zoom.v && s.zoomCard === c)) continue;
    c.it.thumb = t;
    const shot = c.thumb;
    const old = shot.querySelector("img, .sbig");
    if (old) old.replaceWith(img); else shot.prepend(img);
  }
}

// After arriving home from an app, a picture of the app just left (Hyprland can capture a window on a
// hidden workspace), once the arrival motion is over. One capture per arrival, nothing while idle.
let snapTimer = 0;
// (The capture 700 ms after arriving home is gone: grabbing the hidden window then made Hyprland draw 2 full
// black frames over home, 2026-10-19 applaunch recordings. phone-shell.py grabs it before a flick home
// instead, while it is still on screen; the pill's tracked drag and `hypr home` already did.)

function closeSwitcher() {
  const s = sw;
  if (s) cancelAnimationFrame(s.raf);
  sw = null;
  switcher.classList.remove("open");
  switcher.setAttribute("aria-hidden", "true");
  switcher.style.opacity = "";       // the CSS fade takes it from where the reveal left it
  const token = ++swToken;
  setTimeout(() => {
    if (sw || token !== swToken) return;
    swList.textContent = "";
    swList.style.transform = swList.style.opacity = switcher.style.opacity = "";
  }, 260);
}

// The app's own icon (GET /api/appicon), or today's glyph when there is none.
function cardIcon(it, cls) {
  const box = el("div", cls);
  const glyph = () => { box.textContent = ""; if (it.emoji) box.textContent = it.emoji; else box.innerHTML = it.icon || ""; };
  if (it.iconUrl) {
    const img = new Image();
    img.draggable = false;
    img.alt = "";
    img.onerror = glyph;
    img.src = it.iconUrl;
    box.append(img);
  } else glyph();
  return box;
}

// A card is the app's snapshot with its icon and name above it.
function buildCard(it) {
  const card = el("div", "scard");
  const head = el("div", "shead");
  head.append(cardIcon(it, "sicon"), el("div", "sname", it.name));
  // Snapshot of the app when it was last left; its icon on the surface color until there is one.
  const shot = el("div", "sthumb");
  if (it.thumb) {
    const img = new Image();
    img.draggable = false;
    img.onerror = () => img.remove();
    img.src = it.thumb;
    shot.append(img);
  } else {
    shot.append(cardIcon(it, "sbig"));
  }
  // An app the phone closed to free memory: its last snapshot, dimmed, tap to start it again.
  if (it.killed) { card.classList.add("closed"); shot.append(el("div", "sreopen", "Tap to reopen")); }
  // An app still running with no window (Steam after its window closed): what it costs; swipe up quits it.
  if (it.background) {
    card.classList.add("closed", "bg");
    const cost = [it.cpuPct >= 1 ? it.cpuPct + "% CPU" : "", it.memMB ? it.memMB + " MB" : ""].filter(Boolean).join(" · ");
    shot.append(el("div", "sreopen", "In background" + (cost ? " · " + cost : "")));
  }
  card.append(head, shot);
  return {
    it, el: card, head, thumb: shot, dying: false, fx: 0,
    slot: new Spring(0, 0.0005),   // position in the row (card index), animates when a card leaves
    y: new Spring(0, 0.1),         // vertical offset while it is swiped up
    scale: new Spring(1, 0.0005),
    zoom: new Spring(0, 0.0005),   // 0 in the row, 1 filling the screen
  };
}

const swSprings = (s) => {
  const a = [s.scroll, s.reveal, s.dismiss];
  for (const c of s.cards.concat(s.dying)) a.push(c.slot, c.y, c.scale, c.zoom);
  return a;
};

// Frame stats of the last switcher motion (open, scroll, kill, zoom, dismiss), from the wake to
// rest, for /api/ui-text (switcher). gaps = ms between frames.
const swStat = { kind: "", frames: 0, ms: 0, first: 0, gap: 0, t0: 0, gaps: [] };
function swWake(s, kind) {
  if (s.raf) return;
  s.last = performance.now();
  Object.assign(swStat, { kind: kind || "move", frames: 0, ms: 0, first: 0, gap: 0, t0: s.last, gaps: [] });
  s.raf = requestAnimationFrame((t) => swFrame(s, t));
}

function swFrame(s, now) {
  s.raf = 0;
  if (sw !== s) return;
  if (swStat.frames) { const g = Math.round(now - s.last); if (g > swStat.gap) swStat.gap = g; if (swStat.gaps.length < 64) swStat.gaps.push(g); }
  else swStat.first = Math.round(now - swStat.t0);
  swStat.frames++;
  const dt = Math.min(0.033, Math.max(0.001, (now - s.last) / 1000));
  s.last = now;
  let active = false;
  for (const sp of swSprings(s)) if (!sp.rest) { sp.step(dt); active = true; }
  // Closed cards are done once they are off the top of the screen.
  s.dying = s.dying.filter((c) => {
    if (c.y.v > -(s.H + 120) && !c.y.rest) return true;
    c.el.remove();
    return false;
  });
  swRender(s);
  if (s.loaded && !s.cards.length && !s.dying.length) {
    // The last card was swiped away: leave for the home screen, as iOS and Android do. A switcher
    // opened with no apps keeps its empty state.
    if (s.hadCards && !s.busy && !s.leaving) { s.leaving = true; setTimeout(() => { if (sw === s) swDismiss(s, true); }, 60); }
    else if (!s.hadCards) $("sw-empty").hidden = false;
  }
  if (active) s.raf = requestAnimationFrame((t) => swFrame(s, t));
  else swStat.ms = Math.round(now - swStat.t0);
  if (!active && s.onRest) { const f = s.onRest; s.onRest = null; f(); }
  if (!active) swFreshWhenStill(s);
}

function swRender(s) {
  const r = Math.max(0, s.reveal.v);          // a little past 1 while a finger pulls (rubber band)
  const rc = Math.min(1, r);
  const dm = s.dismiss.v;
  const ds = 1 - Math.min(0.15, Math.max(0, dm) / s.H * 0.35);
  // Opened by a finger on the home bar: the row rises with the finger (1:1 while it tracks).
  const rise = s.rise ? (1 - r) * s.H * SW_TRACK : 0;
  swList.style.transform = "translate3d(0," + (dm + rise) + "px,0) scale(" + (s.fromApp ? 1 : 0.9 + 0.1 * rc) * ds + ")";
  // Opacities stop at 0.999 (SW_OP): on this WebKit a layer whose opacity goes between 1 and less is painted again
  // with every layer inside it, so the backdrop, the row and its cards were repainted each time the reveal or its
  // overshoot crossed 1 (WebKit Timeline 2026-10-22). The backdrop has its own layer (#switcher, style.css).
  swList.style.opacity = s.fromApp ? SW_OP : Math.max(SW_LO, s.rise ? Math.min(SW_OP, r * 2.5) : Math.min(SW_OP, rc));
  if (!s.zoomCard) switcher.style.opacity = Math.max(SW_LO, Math.min(SW_OP, r * 1.8));
  const zc = s.zoomCard;
  const app0 = s.fromApp ? s.cards[0] : null;
  if (s.fromApp) switcher.style.opacity = SW_OP;
  for (const c of s.cards.concat(s.dying)) {
    let x = c.dying ? c.fx : s.scroll.v - c.slot.v * s.pitch;     // older apps on the left (iOS)
    let y = c.y.v, sc = c.scale.v;
    const z = c.zoom.v;
    if (z) {
      x *= 1 - z;
      y += z * (s.zoomDy - (c === app0 ? rise : 0));
      sc *= 1 + z * (s.zoomS - 1);
    }
    if (app0 && c !== app0) c.el.style.opacity = Math.min(SW_OP, rc);
    const d = Math.min(1, Math.abs(c.dying ? 0 : x) / s.pitch);     // distance from the middle, in cards
    if (!z) sc *= 1 - 0.07 * d;
    // Written only when they change: an unchanged card costs nothing in the frame. The head has its own
    // layer (.shead will-change: opacity), so fading it does not repaint the card and its picture.
    const tf = "translate3d(" + x.toFixed(1) + "px," + y.toFixed(1) + "px,0) scale(" + sc.toFixed(4) + ")";
    if (tf !== c._tf) { c._tf = tf; c.el.style.transform = tf; }
    const ho = Math.min(SW_OP, z ? Math.max(0, 1 - z * 2.5) : 1 - 0.5 * d).toFixed(3);
    if (ho !== c._ho) { c._ho = ho; c.head.style.opacity = ho; }
    if (zc && c !== zc) c.el.style.opacity = Math.max(0, Math.min(SW_OP, 1 - zc.zoom.v * 2));
  }
  if (zc) switcher.style.opacity = Math.max(0, Math.min(SW_OP, 1 - (zc.zoom.v - 0.6) / 0.4));
}

// Kill a card: it flies off the top, the others slide together.
function swKill(s, c, vy, quiet, noClose) {
  const i = s.cards.indexOf(c);
  if (i < 0) return;
  s.cards.splice(i, 1);
  c.dying = true;
  c.fx = s.scroll.v - c.slot.v * s.pitch;
  s.dying.push(c);
  c.y.to(-(s.H + 400), Math.min(vy * 1000, -900));
  s.cards.forEach((k, j) => k.slot.to(j));
  const max = Math.max(0, s.cards.length - 1) * s.pitch;
  if (s.scroll.t > max) s.scroll.to(max);
  s.index = Math.min(s.index, Math.max(0, s.cards.length - 1));
  if (!quiet) haptic("thud");
  if (swClear && s.cards.length < 2 && !s.busy) swClear.hidden = true;
  if (!noClose) closeWindow(c.it);
  swWake(s, "kill");
}

// "Close all" under the cards (two or more): one POST /api/windows/clear stops every app that is not
// exempt; their cards fly off one after the other. Kept cards (music playing, the allow list,
// terminals: keep from /api/windows) stay with a toast; with none kept it goes home.
let swClear = null;
function swClearBtn(s) {
  if (!swClear) {
    swClear = el("button", "sw-clear", "Close all");
    swClear.type = "button";
    swClear.addEventListener("pointerdown", (e) => e.stopPropagation());
    swClear.onclick = () => {
      const s2 = sw;
      if (!s2 || s2.busy) return;
      s2.busy = true;
      haptic("thud");
      const list = s2.cards.filter((c) => !c.it.keep);
      const kept = s2.cards.filter((c) => c.it.keep);
      if (list.some((c) => !c.it.web)) api("/api/windows/clear", {}).catch(() => toast("Could not close all apps"));
      if (list.some((c) => c.it.web)) closeApp();
      list.forEach((c, i) => setTimeout(() => { if (sw === s2) swKill(s2, c, -1.4, true, true); }, i * (motionOff() ? 0 : 70)));
      setTimeout(() => {
        if (sw !== s2) return;
        if (!kept.length) { closeSwitcher(); goHome(); return; }
        s2.busy = false;
        swClearBtn(s2);
        s2.scroll.to(0);
        swWake(s2, "move");
        const why = { audio: "playing", allowed: "allowed in background", terminal: "terminal" };
        toast("Kept " + kept.map((c) => c.it.name + " (" + (why[c.it.keep] || c.it.keep) + ")").join(", "));
      }, list.length * 70 + 420);
    };
    switcher.append(swClear);
  }
  swClear.hidden = s.cards.length < 2 || s.track;     // shown once a tracked open has committed
}

// Open a card: it zooms to full width, then the switcher goes away.
function swOpenCard(s, c) {
  s.busy = true;
  if (swClear) swClear.hidden = true;
  haptic("tap");
  if (motionHosted() && c.it && !c.it.web && !c.it.killed && c.it.cls && c.thumb) {
    // The card grows into the app on the shell's motion layer (shell/motion.py), which switches to the app
    // under it; the page hides its card once the layer has drawn it, and closes the switcher once the layer
    // covers the screen (so the page's last frame before it is hidden is the plain home screen).
    const r = c.thumb.getBoundingClientRect();
    const rad = parseFloat(getComputedStyle(c.thumb).borderTopLeftRadius) || 28;
    window.__motionTook = () => { c.el.style.visibility = "hidden"; window.__motionTook = null; };
    hostMsg({ op: "motion-card", from: [r.left, r.top, r.width, r.height], r: rad, cls: c.it.cls, addr: c.it.id });
    setTimeout(() => {
      if (sw !== s) return;
      switcher.style.transition = "none";
      closeSwitcher();
      requestAnimationFrame(() => requestAnimationFrame(() => { switcher.style.transition = ""; }));
    }, MOTION_GROW - 40);
    return;
  }
  s.zoomCard = c;
  s.zoomS = s.W / c.thumb.offsetWidth;
  s.zoomDy = s.H / 2 - (swList.offsetTop + c.thumb.offsetTop + c.thumb.offsetHeight / 2);
  c.el.style.zIndex = 6;
  c.zoom.to(1);
  if (c.it.killed) toast("Reopening " + c.it.name);
  setTimeout(() => { if (!c.it.web) focusNative(c.it); }, 120);
  const finish = () => { if (sw === s) closeSwitcher(); };
  s.onRest = finish;
  setTimeout(finish, 520);
  swWake(s, "zoom");
}

// The window list, read at most once per 1.5 s: a finger landing on the home bar asks for it
// (swPrefetch) and decodes the pictures, so the tracked open builds its cards on its first frame
// instead of while the finger moves.
let swPre = null;
function swWindows() {
  if (swPre && performance.now() - swPre.t < 1500) { const p = swPre.p; swPre = null; return p; }
  return api("/api/windows");
}
function swPrefetch() {
  if (swPre && performance.now() - swPre.t < 1500) return;
  const p = api("/api/windows");
  swPre = { t: performance.now(), p };
  p.then((wins) => { for (const w of wins || []) if (w.thumb) { const i = new Image(); i.src = w.thumb; i.decode().catch(() => {}); } }).catch(() => {});
}

// Snap the carousel to a card after a sideways drag or a tracked open: the finger's speed carries
// it (velocity times SW_MOMENTUM_MS, at most 4 cards), a tick when it lands on another card.
function swSnap(s, vx) {
  const n = s.cards.length;
  if (!n) return;
  const carry = Math.max(-4 * s.pitch, Math.min(4 * s.pitch, vx * SW_MOMENTUM_MS));
  const target = Math.max(0, Math.min(n - 1, Math.round((s.scroll.v + carry) / s.pitch)));
  if (target !== s.index) { s.index = target; haptic("tick"); }
  s.scroll.to(target * s.pitch, vx * 1000);
}

// Tracked open from the home bar (see the #indicator gesture): swTrackStart() opens the switcher with
// nothing shown, swTrackMove(dx, up) sets the reveal from the finger (up / SW_TRACK of the height,
// rubber band past it) and moves the row sideways with it, swTrackEnd(commit, vx, vy) hands the
// finger's speed to the springs: open and snap to a card, or fall back and close.
const SW_TRACK = 0.26;
function swTrackStart() {
  if (sw) return;
  openSwitcher({ track: true });
  mprobe("swTrack", 4000);
}
function swTrackMove(dx, up) {
  const s = sw;
  if (!s || !s.track) return;
  let r = up / (s.H * SW_TRACK);
  r = r < 0 ? 0 : r > 1 ? 1 + rubber(r - 1, 0.25) : r;
  s.reveal.set(r);
  if (s.fromApp && s.cards[0]) s.cards[0].zoom.set(Math.max(0, 1 - Math.min(1, r)));
  if (s.cards.length) {
    const max = (s.cards.length - 1) * s.pitch;
    let t = dx;
    if (t < 0) t = rubber(t, s.pitch); else if (t > max) t = max + rubber(t - max, s.pitch);
    s.scroll.set(t);
  }
  swRender(s);
}
function swTrackEnd(commit, vx, vy) {
  const s = sw;
  mpStop("swTrack");
  if (!s || !s.track) return;
  s.track = false;
  const rv = -vy * 1000 / (s.H * SW_TRACK);           // finger speed in reveal units per second
  if (commit) {
    s.revealed = true;
    haptic("thud");
    if (s.fromApp && s.cards[0]) s.cards[0].zoom.to(0);
    if (s.loaded) swClearBtn(s);
    s.reveal.to(1, Math.max(-6, Math.min(6, rv)));
    swSnap(s, vx);
    swWake(s, "open");
  } else {
    s.busy = true;
    s.reveal.to(0, Math.min(0, rv));
    s.scroll.to(0);
    const finish = () => { if (sw === s) closeSwitcher(); };
    s.onRest = finish;
    setTimeout(finish, 420);
    swWake(s, "dismiss");
  }
}

// The native pill (phone-shell.py) can drive the same tracked open from inside an app:
//   phonePill("start")            the shell has just shown the home workspace (no crossfade); the app
//                                 is drawn as a full screen card from its last picture
//   phonePill("move", dx, dy)     finger offset since the touch, px, dy negative upwards
//   phonePill("end", dx, dy, how) how: "switcher" (open it), "home" (flick: go home), "app" (back to it)
// An "end" that never comes (2026-10-21: phone-shell.py lost the lift, or its evaluate_javascript call failed)
// left the switcher in track mode, and it ate the next tap. phone-shell.py sends a move on every drag update
// (every touch frame, about 8 to 16 ms, while the finger moves) and none while the finger rests, so a dwell
// (PAUSE_MS, 170 ms) or a short hold is quiet too. With no start or move for PILL_QUIET_MS the tracked open
// ends as cancelled, back to the app like the shell's own "app" lift; the page going hidden (an app is in front
// already) ends it the same way without focusing anything.
const PILL_QUIET_MS = 5000;
let pillQuiet = 0;
function pillWatch() {
  clearTimeout(pillQuiet);
  const s = sw;
  pillQuiet = s && s.track && s.fromApp ? setTimeout(() => { if (sw === s && s.track) window.phonePill("end", 0, 0, "app"); }, PILL_QUIET_MS) : 0;
}
document.addEventListener("visibilitychange", () => {
  const s = sw;
  if (!document.hidden || !pillQuiet || !s || !s.track || !s.fromApp) return;
  s.returnId = null;            // whatever is in front stays there
  window.phonePill("end", 0, 0, "app");
});
window.phonePill = (phase, dx, dy, how) => {
  if (phase === "start") {
    if (sw) return;
    goHome(true);
    openSwitcher({ track: true, fromApp: true, returnTo: true });
    mprobe("swTrack", 4000);
    pillWatch();
  } else if (phase === "move") { swTrackMove(dx || 0, -(dy || 0)); pillWatch(); }
  else if (phase === "end") {
    clearTimeout(pillQuiet); pillQuiet = 0;
    const s = sw;
    if (!s || !s.track) { mpStop("swTrack"); return; }
    if (how === "switcher") { swTrackEnd(true, 0, 0); return; }
    mpStop("swTrack");
    s.track = false;
    s.busy = true;
    if (how === "app") {
      if (s.cards[0]) s.cards[0].zoom.to(1);
      s.reveal.to(0);
      if (s.returnId) focusNative({ id: s.returnId });
    } else {
      // Home: the card flies into the app's icon on the shell's motion layer (shell/motion.py) while the
      // switcher fades as before; the page hides its own card once the layer has drawn it (__motionTook).
      const c = s.cards[0];
      if (motionHosted() && c && c.it && c.it.cls && !c.it.web && c.thumb) {
        const r = c.thumb.getBoundingClientRect();
        const rad = parseFloat(getComputedStyle(c.thumb).borderTopLeftRadius) || 28;
        // the card is on the layer now: the switcher fades at once (200 ms), so the grid shows behind the flight
        window.__motionTook = () => { c.el.style.visibility = "hidden"; window.__motionTook = null; if (sw === s) closeSwitcher(); };
        hostMsg({ op: "motion-close", from: [r.left, r.top, r.width, r.height], r: rad, cls: c.it.cls,
          icon: window.__iconFor(c.it.cls), thumb: c.it.thumb || "", addr: c.it.id });
      }
      s.reveal.to(0);
    }
    const finish = () => { if (sw === s) closeSwitcher(); };
    s.onRest = finish;
    setTimeout(finish, 420);
    swWake(s, "dismiss");
  }
};

// Leave the switcher: back to the app it was opened from, else home. home = true (a tap on the
// empty space) always goes home and closes whatever sits above it.
function swDismiss(s, home) {
  if (s.busy) return;
  s.busy = true;
  if (!home && s.returnId && s.cards.some((c) => c.it.id === s.returnId)) focusNative({ id: s.returnId });
  s.reveal.to(0);
  const finish = () => { if (sw === s) { closeSwitcher(); if (home) goHome(); } };
  s.onRest = finish;
  setTimeout(finish, 420);
  swWake(s, "dismiss");
}

// Confirmation that an app is gone (after a swipe it stops 1 s later, see background.mjs). Stops that
// arrive together (Close all) make one toast.
let swStoppedNames = [], swStoppedTimer = 0;
function swStopped(name) {
  swStoppedNames.push(name || "App");
  clearTimeout(swStoppedTimer);
  swStoppedTimer = setTimeout(() => {
    const n = swStoppedNames;
    swStoppedNames = [];
    toast(n.length === 1 ? n[0] + " stopped" : "Stopped " + n.length + " apps");
  }, 350);
}

async function focusNative(it) {
  try { await api("/api/windows/focus", { id: it.id }); } catch (e) { toast("Could not switch"); }
}
async function closeWindow(it) {
  if (it.web) { closeApp(); return; }
  try { await api("/api/windows/close", { id: it.id }); } catch (e) { toast("Could not close"); }
}

gesture(switcher, {
  filter: () => !!sw && !sw.busy && switcher.classList.contains("open"),
  start(g) {
    const s = g.s = sw;
    s.held = true;             // no fresh pictures swapped in under a finger (swFreshWhenStill)
    s.scroll.t = s.scroll.v;   // a touch stops the momentum where it is
    s.scroll.vel = 0;
    g.card = s.cards.find((c) => c.el.contains(g.e.target));
    g.base = s.scroll.v;
    g.samples = [[g.t0, 0, 0]];
  },
  move(g) {
    const s = g.s;
    if (sw !== s || s.busy) return;
    if (!g.axis) {
      if (Math.hypot(g.dx, g.dy) < 8) return;
      g.axis = Math.abs(g.dx) >= Math.abs(g.dy) ? "x" : g.dy > 0 ? "dismiss" : g.card ? "kill" : "none";
      // Track from here: the 8 px it took to pick the axis are not added at once (no jump), and a
      // card caught while it springs back is picked up where it is.
      g.sx = g.dx; g.sy = g.dy;
      // Not g.y0: that is the gesture helper's touch origin (g.dy = clientY - g.y0). Overwriting it
      // with the card offset made g.dy the absolute finger y, so a swipe up never closed a card.
      g.cy0 = g.card ? g.card.y.v : 0;
      g.d0 = s.dismiss.v;
    }
    const now = performance.now();
    g.samples.push([now, g.dx, g.dy]);
    while (g.samples.length > 2 && now - g.samples[0][0] > 90) g.samples.shift();
    const mx = g.dx - g.sx, my = g.dy - g.sy;
    if (g.axis === "x") {
      const max = (s.cards.length - 1) * s.pitch;
      let t = g.base + mx;
      if (t < 0) t = rubber(t, s.pitch);
      else if (t > max) t = max + rubber(t - max, s.pitch);
      s.scroll.set(t);
    } else if (g.axis === "kill") {
      const y0 = g.cy0 + my;
      const y = y0 < 0 ? y0 : rubber(y0, s.H * 0.1);
      g.card.y.set(y);
      g.card.scale.set(Math.max(0.8, 1 + Math.min(0, y) / (s.H * 4)));
      g.card.el.style.zIndex = 5;
    } else if (g.axis === "dismiss") {
      s.dismiss.set(Math.max(0, g.d0 + my));
    }
    swRender(s);
  },
  end(g, cancelled) {
    const s = g.s;
    swStat.end = { axis: g.axis || "", cancelled: !!cancelled, dy: Math.round(g.dy), dx: Math.round(g.dx), busy: !!(s && s.busy), n: g.samples.length };
    if (s) { s.held = false; queueMicrotask(() => swFreshWhenStill(s)); }   // after the springs below are woken
    if (!s || sw !== s || s.busy) return;
    const last = g.samples[g.samples.length - 1], first = g.samples[0];
    const span = last[0] - first[0];
    const fresh = performance.now() - last[0] < 80;     // finger held still before lifting: no velocity
    const vx = fresh && span > 0 ? (last[1] - first[1]) / span : 0;
    const vy = fresh && span > 0 ? (last[2] - first[2]) / span : 0;
    if (!g.axis) {                                       // a tap
      if (cancelled) return;
      if (g.card) swOpenCard(s, g.card); else swDismiss(s, true);
      return;
    }
    if (g.axis === "x") {
      const n = s.cards.length;
      if (!n) return;
      swSnap(s, vx);
    } else if (g.axis === "kill") {
      const c = g.card;
      if (!cancelled && (g.dy < -s.H * SW_KILL_DIST || (vy < -SW_KILL_VEL && g.dy < -24))) swKill(s, c, vy);
      else {
        c.y.to(0, vy * 1000);
        c.scale.to(1);
        setTimeout(() => { if (!c.dying) c.el.style.zIndex = ""; }, 400);
      }
    } else if (g.axis === "dismiss") {
      if (!cancelled && (g.dy > s.H * SW_KILL_DIST || (vy > SW_KILL_VEL && g.dy > 30))) swDismiss(s);
      else s.dismiss.to(0, vy * 1000);
    }
    swWake(s, g.axis);
  },
});

// ---------- PIN pad (lock screen and Settings > Security) ----------
// pinPad({title, sub, minLen, maxLen, autoLen, cancelLabel, submitLabel, onCancel, onSubmit})
// returns {el, error(msg), lockout(seconds), clear(), set(title, sub), destroy()}.
// autoLen submits as soon as that many digits are typed (the lock screen knows the PIN
// length); without it a Continue button submits once minLen digits are in.
// onSubmit(code) returns true on success or an error message (shown with a shake).
function pinPad(o) {
  const min = o.minLen || 4, max = o.maxLen || 6;
  const root = el("div", "pinpad");
  const title = el("div", "pin-title", o.title || "");
  const sub = el("div", "pin-sub", o.sub || "");
  const dots = el("div", "pin-dots");
  const keys = el("div", "pin-keys");
  let code = "", busy = false, cd = 0, goBtn = null;
  const draw = () => {
    dots.textContent = "";
    const n = o.autoLen || Math.max(min, code.length);
    for (let i = 0; i < n; i++) dots.append(el("i", i < code.length ? "on" : ""));
    if (goBtn) goBtn.disabled = code.length < min;
  };
  const submit = async () => {
    if (busy || !code) return;
    busy = true;
    let r = false;
    try { r = await o.onSubmit(code); } catch (e) { r = "Something went wrong"; }
    busy = false;
    if (r !== true) api_error(r);
  };
  const api_error = (msg) => {
    sub.textContent = typeof msg === "string" ? msg : "";
    code = "";
    draw();
    dots.classList.remove("shake");
    void dots.offsetWidth;
    dots.classList.add("shake");
    haptic("error");
  };
  const press = (d) => {
    if (busy || root.classList.contains("disabled")) return;
    haptic("tick");
    if (d === "<") code = code.slice(0, -1);
    else if (code.length < max) code += d;
    draw();
    if (o.autoLen && code.length === o.autoLen) submit();
  };
  const key = (label, cls, fn) => {
    const b = el("button", "pin-key" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.onclick = fn;
    keys.append(b);
    return b;
  };
  for (const d of "123456789") key(d, "", () => press(d));
  if (o.onCancel) key(o.cancelLabel || "Cancel", "txt", () => { haptic("tick"); o.onCancel(); }); else keys.append(el("span"));
  key("0", "", () => press("0"));
  const back = key("", "txt", () => press("<"));
  back.setAttribute("aria-label", "Delete");
  back.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7z"/><path d="M13 10l4 4M17 10l-4 4"/></svg>';
  root.append(title, sub, dots, keys);
  if (!o.autoLen) {
    goBtn = el("button", "st-btn primary big", o.submitLabel || "Continue");
    goBtn.type = "button";
    goBtn.onclick = () => { haptic("tap"); submit(); };
    root.append(goBtn);
  }
  draw();
  return {
    el: root,
    error: api_error,
    clear() { code = ""; draw(); },
    set(t, s) { title.textContent = t; sub.textContent = s || ""; code = ""; draw(); },
    lockout(sec) {
      clearInterval(cd);
      root.classList.add("disabled");
      let left = sec;
      const tick = () => {
        if (left <= 0) { clearInterval(cd); root.classList.remove("disabled"); sub.textContent = ""; return; }
        sub.textContent = "Try again in " + left + "s";
        left--;
      };
      tick();
      cd = setInterval(tick, 1000);
    },
    destroy() { clearInterval(cd); },
  };
}

// ---------- lock screen ----------
// Clock, date, notification summary (content hidden for apps with Show on lock screen
// off), charging status, media controls. Swipe up follows the finger; releasing hands
// the finger velocity to a spring that either carries the screen off the top or settles
// it back. With a PIN set (Settings > Security) a swipe up shows the keypad instead.
const lock = $("lock");
const lockSp = new Spring(0, 0.5);
let lockRaf = 0, lockLast = 0, lockOnRest = null, lockPin = null, unlocking = false;
let unlockSeq = 0;     // bumped by each unlock and each showLock (finishUnlock)
let seenDone = 0;      // when the last POST /api/seen finished (pollStatus ignores older answers)

// The page's own copy of the lock across a phone-server restart (issue #508, 2026-10-21). lockServer is the
// `started` (GET /api/status) of the server this page last saw while the phone was locked, 0 while unlocked;
// it is kept in sessionStorage, so a reload of this page in the same moment keeps it (a phone-shell restart or
// a boot starts with none, the boot policy). A restarted server (another `started`) that says unlocked although
// nobody unlocked it since it started (`unlockedAt` null) lost the lock: the page locks it again with
// POST /api/lock {"restore":true} (no lock event) and keeps, or brings back, the lock screen. An unlock on the
// new server whose event the page missed while it reconnected counts like the unlock event.
let lockServer = 0;
try { lockServer = Number(sessionStorage.getItem("phone-lock-server")) || 0; } catch (e) { /* no storage */ }
// The same key puts the lock screen up before the first paint of a reload (index.html, html.boot-lock; start below):
// a reload under the lit lock screen (an agent's UI change) showed the Agents page with the composer's draft for
// 0.4 s, then slid the lock in (lock-wall lane, 2026-10-22). bootLock: the first status read still has to agree.
let bootLock = false;
function noteLockServer(v) {
  if (v === lockServer) return;
  lockServer = v;
  try { if (v) sessionStorage.setItem("phone-lock-server", String(v)); else sessionStorage.removeItem("phone-lock-server"); } catch (e) { /* no storage */ }
}
function lockAfterRestart(st, asked) {
  if (!st || !st.started || unlocking || asked <= seenDone) return;   // an older server, an unlock on its way, a stale answer
  if (lockServer && lockServer !== st.started && !st.locked) {
    if (st.unlockedAt == null) {
      console.log("lock: the restarted server lost the lock, locking it again");
      api("/api/lock", { restore: true }).catch(() => {});
      st.locked = true;                // pollStatus shows the lock screen if it is not up (this page was reloaded)
    } else if (lock.classList.contains("show") && !security.has()) { hideLock(); wake(); }
  }
  noteLockServer(st.locked || lock.classList.contains("show") ? st.started : 0);
}

function lockFrame(now) {
  lockRaf = 0;
  const dt = Math.min(0.033, Math.max(0.001, (now - lockLast) / 1000));
  lockLast = now;
  lockSp.step(dt);
  lock.style.transform = "translate3d(0," + lockSp.v + "px,0)";
  if (!lockSp.rest) { lockRaf = requestAnimationFrame(lockFrame); return; }
  mpStop(lockSp.t < 0 ? "unlock" : "lockBack");
  lock.classList.remove("drag");
  lock.style.willChange = "";
  if (lockSp.t === 0) lock.style.transform = "";
  const f = lockOnRest;
  lockOnRest = null;
  if (f) f();
}
function lockAnimate(target, vel, onRest) {
  lockSp.to(target, vel);
  mprobe(target < 0 ? "unlock" : "lockBack", 1500);
  lockOnRest = onRest || null;
  lock.classList.add("drag");
  lock.style.willChange = "transform";
  if (!lockRaf) { lockLast = performance.now(); lockRaf = requestAnimationFrame(lockFrame); }
}
function lockReset() {
  cancelAnimationFrame(lockRaf);
  lockRaf = 0;
  lockOnRest = null;
  lockSp.set(0);
  lock.style.transform = "";
  lock.style.willChange = "";
  lock.classList.remove("drag");
}

// phone-shell.py keeps its bars (pill bar, keyboard bar, status bar) off the lock screen and
// learns about it here (issue #363).
function tellHostLock(on) {
  try { window.webkit.messageHandlers.host.postMessage(JSON.stringify({ op: "lock", v: on })); } catch (e) { /* not hosted */ }
}
// bin/aod and bin/power-key change the brightness once the frame with the always-on view ("aod") or, at a wake from
// it, the lock screen ("lock") went out: the second rAF runs after that frame (lock3 lane, 2026-10-22). Before, the
// brightness dropped first and the home screen showed dim for 100 to 130 ms before the always-on view.
function tellHostDrawn(v) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    try { window.webkit.messageHandlers.host.postMessage(JSON.stringify({ op: "lock-drawn", v })); } catch (e) { /* not hosted */ }
  }));
}
// Show or hide the lock screen without its 200 ms slide: the screen is going dark (power key), a reload finds the
// lock up already, or the lock has flown off the top (finishUnlock: the slide went on 200 ms off screen).
function lockNoSlide(f) { lock.style.transition = "none"; f(); void getComputedStyle(lock).transform; lock.style.transition = ""; }
function showLock(quiet, instant) {
  if (instant && !lock.classList.contains("show")) { lockNoSlide(() => showLock(quiet)); return; }
  if (!quiet && !lock.classList.contains("show")) haptic("thud");
  lockReset();
  closePin();
  unlocking = false;
  unlockSeq++;                 // an unlock still flying off (finishUnlock) or retrying is void now
  lock.classList.add("show");
  lock.setAttribute("aria-hidden", "false");
  if (state.status && state.status.started) noteLockServer(state.status.started);   // issue #508
  tellHostLock(true);
  goHome();
  tickClock();
  lockRefresh();
  api("/api/alarms").then((r) => lockAlarm(r && r.ringing)).catch(() => {});
}

// A ringing alarm or timer on the lock screen: Snooze and Stop work without unlocking.
let alarmCard = null, alarmRinging = null;
function lockAlarm(r) {
  alarmRinging = r || null;
  if (!r || !r.items || !r.items.length || !lock.classList.contains("show")) {
    if (alarmCard) { alarmCard.remove(); alarmCard = null; }
    return;
  }
  if (!alarmCard) {
    alarmCard = el("div", "lock-alarm");
    alarmCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    $("lock-notifs").before(alarmCard);
  }
  alarmCard.textContent = "";
  const title = r.items.map((i) => (i.kind === "timer" ? (i.label || "Timer") : ((i.time || "") + " " + (i.label || "")).trim())).join(", ");
  alarmCard.append(el("div", "la-title", title));
  const row = el("div", "la-btns");
  const btn = (label, path, cls) => {
    const b = el("button", "la-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.onclick = () => { haptic("click"); api(path, {}).catch(() => toast("Could not " + label.toLowerCase())); };
    row.append(b);
  };
  if (r.items.some((i) => i.kind === "alarm")) btn("Snooze", "/api/alarms/snooze");
  btn("Stop", "/api/alarms/stop", "primary");
  alarmCard.append(row);
}
function hideLock() {
  lockReset();
  closePin();
  lock.classList.remove("show");
  lock.setAttribute("aria-hidden", "true");
  noteLockServer(0);
  tellHostLock(false);
  lockMediaStop();
  $("lock-notifs").textContent = "";
  lastNotifSig = "";
}

// Unlock: the screen flies off the top, then the server is told. With a PIN the server checks it
// too (it refuses apps and views while locked); a refusal brings the lock screen back.
// The server is told at once, not after the fly-off, and a timer ends the fly-off if frames stop
// (issue #363: the unlock used to wait for the spring to rest, so a page without frames, as on a
// kernel whose GPU stalled, never unlocked and the swipe stayed blocked). A failed request (server
// restarting) is retried; a refused PIN (403/429) brings the lock screen back.
function sendSeen(pin, seq, tries) {
  seenDone = Infinity;            // until it finishes, every status answer may predate the unlock
  api("/api/seen", pin ? { pin } : {})
    .then(() => { seenDone = performance.now(); })
    .catch((e) => {
      seenDone = performance.now();
      if (/ returned 4(03|29)$/.test(e.message)) { if (seq === unlockSeq) showLock(true); return; }
      if (tries > 0 && seq === unlockSeq) setTimeout(() => { if (seq === unlockSeq) sendSeen(pin, seq, tries - 1); }, 1000);
    });
}
function finishUnlock(vel, pin) {
  if (unlocking) return;
  unlocking = true;
  const seq = ++unlockSeq;
  haptic("success");
  closePin();
  sendSeen(pin, seq, 5);
  const done = () => {
    clearTimeout(safety);
    if (seq !== unlockSeq || !unlocking) return;   // showLock() came in between
    lockNoSlide(hideLock);
    unlocking = false;
    if (state.status) state.status.unseen = 0;
    renderStatus();
    refreshIfStale();
  };
  const safety = setTimeout(done, 1200);
  // No zoom of the home pages under the lock screen here: a pager scale animation at this moment cost a
  // 95 ms frame at the start of the unlock (p95 10 -> 49 ms, 2026-10-16).
  lockAnimate(-(window.innerHeight + 80), vel, done);
}
function requestUnlock(vel) {
  if (!security.has()) { finishUnlock(vel); return; }
  lockAnimate(0, vel);
  openPin();
}

function openPin() {
  if (lockPin) return;
  const pane = $("lock-pin");
  // Fallback keys (phone-locker's session lock normally takes the input; passcode.js, docs/SECURITY.md): the
  // passcode goes straight to POST /api/seen, which asks phone-pin (PAM). The Security routes answer 423 while locked.
  lockPin = passcodeEntry({
    kind: ui.pin && ui.pin.kind === "text" ? "text" : "digits", len: security.len() || 6, look: "lock",
    title: "Enter Passcode", haptic, cancelLabel: "Cancel", onCancel: closePin, submitLabel: "Unlock",
    onSubmit: async (code) => {
      let r;
      try { r = await fetch("/api/seen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: code }) }); }
      catch (e) { return "Could not reach the phone's server"; }
      if (r.ok) { finishUnlock(0); return true; }
      let d = {};
      try { d = await r.json(); } catch (e) { /* no body */ }
      const wait = Math.ceil((d.retryMs || 0) / 1000);
      if (r.status === 503) return "Passcode check unavailable";
      const note = r.status === 429 ? "Too many tries" : "Wrong passcode";
      return wait > 0 ? { error: note, wait } : note;
    },
  });
  pane.textContent = "";
  pane.className = "pc-pane in " + (ui.pin && ui.pin.kind === "text" ? "text" : "digits");
  pane.append(lockPin.el);
  pane.hidden = false;
  pane.animate([{ opacity: 0, transform: "translate3d(0,24px,0)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
}
function closePin() {
  if (!lockPin) return;
  lockPin.destroy();
  lockPin = null;
  $("lock-pin").hidden = true;
  $("lock-pin").textContent = "";
}

// Swipe a notification sideways to dismiss it, as on Android's lock screen (owner 2026-10-29). The lock's own gesture
// has the finger: a first move that is mostly sideways on a card makes it that card's drag instead of the swipe up.
// Past 40% of the card's width (or a flick) it slides out, the gap closes, and notifyd dismisses it.
const LN_FAR = 0.4;
function lnMove(g) {
  const row = g.row, x = g.dx - g.xslop, w = row.offsetWidth || 1;
  row.style.transform = "translate3d(" + x + "px,0,0)";
  row.style.opacity = String(1 - Math.min(0.75, Math.abs(x) / w));
  const far = Math.abs(x) > w * LN_FAR;
  if (far !== !!g.far) { g.far = far; haptic("tick"); }
}
function lnEnd(g, cancelled) {
  const row = g.row, x = g.dx - g.xslop, w = row.offsetWidth || 1;
  const flick = g.dt > 0 && Math.abs(g.dx) / g.dt > 0.6 && Math.abs(x) > 40;
  row.classList.remove("drag");
  if (cancelled || !row._n || !(Math.abs(x) > w * LN_FAR || flick)) {
    row.style.transform = "";
    row.style.opacity = "";
    return;
  }
  const dir = Math.sign(x) || 1;
  row.classList.add("leaving");
  row.style.transform = "translate3d(" + dir * 110 + "%,0,0)";
  row.style.opacity = "0";
  row.style.maxHeight = row.offsetHeight + "px";
  setTimeout(() => requestAnimationFrame(() => row.classList.add("gone")), 160);
  setTimeout(() => { row.remove(); lastNotifSig = ""; }, 420);
  api("/api/notifications/dismiss", { id: row._n.id }).catch(() => {});
}
gesture(lock, {
  filter: () => !unlocking && !lockPin,
  start(g) {
    cancelAnimationFrame(lockRaf);
    lockRaf = 0;
    g.base = lockSp.v;
    lockSp.t = lockSp.v;
    lockSp.vel = 0;
    g.samples = [[g.t0, 0]];
    // Make the layer when the finger lands, not on the first move, so the first moved frame does
    // not also pay for creating a full-screen layer.
    lock.classList.add("drag");
    lock.style.willChange = "transform";
  },
  move(g) {
    if (!g.moved) return;
    if (g.axis === undefined) {
      const row = g.e.target.closest(".ln");
      g.axis = row && Math.abs(g.dx) > Math.abs(g.dy) * 1.2 ? "x" : "y";
      if (g.axis === "x") { g.row = row; g.xslop = g.dx; row.classList.add("drag"); lock.classList.remove("drag"); lock.style.willChange = ""; }
    }
    if (g.axis === "x") { lnMove(g); return; }
    // Track from where the 8 px slop was crossed, so the screen does not jump by the slop.
    if (!g.probed) { g.probed = true; g.slop = g.dy; mprobe("lockDrag", 5000, g.ts); }
    const now = performance.now();
    g.samples.push([now, g.dy]);
    while (g.samples.length > 2 && now - g.samples[0][0] > 80) g.samples.shift();
    const y = g.base + g.dy - g.slop;
    // Down past the rest position it gives a little, like a rubber band.
    lockSp.set(y < 0 ? y : rubber(y, window.innerHeight * 0.25));
    lock.style.transform = "translate3d(0," + lockSp.v + "px,0)";
  },
  end(g, cancelled) {
    if (g.axis === "x") { lnEnd(g, cancelled); return; }
    const first = g.samples[0], last = g.samples[g.samples.length - 1];
    const fresh = performance.now() - last[0] < 80;      // a finger held still before lifting has no velocity
    const vy = fresh && last[0] > first[0] ? (last[1] - first[1]) / (last[0] - first[0]) : 0;   // px per ms
    const y = lockSp.v;
    const tapIndicator = !g.moved && g.e.target.id === "lock-indicator";
    mpStop("lockDrag");
    if (!cancelled && (y < -window.innerHeight * 0.18 || (vy < -0.5 && y < -40) || tapIndicator)) requestUnlock(vy * 1000);
    else if (g.moved || y !== 0) lockAnimate(0, vy * 1000);
    else { lock.classList.remove("drag"); lock.style.willChange = ""; }
  },
});

// Charging line.
let chargeSig = "";
function renderCharge() {
  const b = state.status && state.status.battery;
  const plugged = !!b && (b.status === "Charging" || b.status === "Full");
  const text = plugged ? (b.status === "Full" ? "Fully charged" : "Charging") + " · " + b.capacity + "%" : "";
  if (text === chargeSig) return;
  chargeSig = text;
  const box = $("lock-charge");
  box.hidden = !plugged;
  box.textContent = "";
  if (plugged) { const i = el("span", "ico"); i.innerHTML = SB.bolt; box.append(i, el("span", "", text)); }
}

// Notification summary (newest four). GET /api/notifications on show and when an event
// says something changed; never polled.
let lastNotifSig = "", lockNotifT = 0;
const notifIcon = (icon) => {
  if (!icon) return null;
  if (/^(https?:|data:|\/api\/|\/theme\/|\/apps\/)/.test(icon)) return icon;
  return icon.startsWith("/") ? "/api/notifications/icon?path=" + encodeURIComponent(icon) : "/api/notifications/icon?name=" + encodeURIComponent(icon);
};
function agoShort(ms) {
  const m = Math.max(0, Math.round((Date.now() - toMs(ms)) / 60000));
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d";
}
async function lockNotifs() {
  if ($("lock-notifs").querySelector(".ln.leaving")) { clearTimeout(lockNotifT); lockNotifT = setTimeout(lockNotifs, 250); return; }   // a swiped card finishes first
  if (!lock.classList.contains("show")) return;
  let items = [];
  try { const r = await api("/api/notifications"); items = (r && r.items) || []; } catch (e) { /* notifyd not running */ }
  if (!lock.classList.contains("show")) return;
  aodNotifs = items;
  if (aodOn) renderAod();
  const shown = items.slice(0, 4);
  const sig = items.length + (ui.hideContent ? "h" : "") + JSON.stringify(shown.map((n) => [n.id, n.updated, n.lockscreen]));
  if (sig === lastNotifSig) return;
  lastNotifSig = sig;
  const box = $("lock-notifs");
  box.textContent = "";
  for (const n of shown) {
    const row = el("div", "ln");
    row._n = n;
    const hide = ui.hideContent || n.lockscreen === false;     // Settings > Security > Hide notification content, as lock.js
    const badge = el("span", "ln-icon");
    const url = hide ? null : notifIcon(n.icon);
    const letter = () => { badge.textContent = (n.app || "?")[0].toUpperCase(); };
    if (url && /^\/theme\/[\w\/.-]+\.svg$/.test(url)) {
      // Theme glyphs (agent logos) are single-colour masks, as in the notification center (checked and quoted as lock.js).
      badge.classList.add("mask");
      badge.style.setProperty("--m", 'url("' + url + '")');
    } else if (url) {
      const img = new Image();
      img.alt = "";
      img.onerror = () => { img.remove(); letter(); };
      img.src = url;
      badge.append(img);
    } else letter();
    const txt = el("div", "ln-text");
    const top = el("div", "ln-top");
    top.append(el("span", "ln-app", n.app || "Notification"), el("span", "ln-time", agoShort(n.time)));
    txt.append(top);
    if (hide) txt.append(el("div", "ln-title", "Notification"));
    else {
      if (n.summary) txt.append(el("div", "ln-title", n.summary));
      if (n.body) txt.append(el("div", "ln-body", n.body));
    }
    row.append(badge, txt);
    box.append(row);
  }
  if (items.length > shown.length) box.append(el("div", "ln-more", "+" + (items.length - shown.length) + " more"));
}
function lockNotifsSoon() {
  if (!lock.classList.contains("show")) return;
  clearTimeout(lockNotifT);
  lockNotifT = setTimeout(lockNotifs, 250);
}

// ---------- always-on display ----------
// Black page above everything: date, big thin clock, battery and charging, and one small
// circle per app with notifications. No timers of its own: tickClock redraws it on the minute
// and lockNotifs when the notifications change. Content moves a few px each minute (burn-in).
function renderAod(hm, d) {
  if (!aodOn) return;
  d = d || new Date();
  // The owner's clock style (clocks.js, Settings > Security > Lock screen), the same drawing as the locker's AOD.
  if (typeof clocks.renderClock === "function") clocks.renderClock($("aod-clock"), d, document.documentElement.dataset.lockClock || "stacked", { aod: true });
  setText($("aod-date"), d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }));
  const b = state.status && state.status.battery;
  const chg = !!b && (b.status === "Charging" || b.status === "Full");
  setText($("aod-batt"), b ? b.capacity + "%" + (chg ? (b.status === "Full" ? " full" : " charging") : "") : "");
  const apps = [];
  for (const n of aodNotifs) { const a = n.lockscreen === false ? "?" : (n.app || "?"); if (!apps.includes(a)) apps.push(a); }
  const sig = apps.join("|");
  const box = $("aod-icons");
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.textContent = "";
    for (const a of apps.slice(0, 5)) box.append(el("span", "", a[0].toUpperCase()));
    if (apps.length > 5) box.append(el("span", "more", "+" + (apps.length - 5)));
  }
  const m = Math.floor(d.getTime() / 60000);
  $("aod-in").style.transform = "translate(" + (((m * 7) % 17) - 8) + "px," + (((m * 11) % 17) - 8) + "px)";
}
function showAod() {
  aodOn = true;
  aodTicks = 0;
  $("aod").classList.add("show");
  $("aod").setAttribute("aria-hidden", "false");
  renderAod();
  pollStatus().then(() => renderAod());   // battery now, then every fifth minute
  if (!document.hidden) { const d = new Date(); clearTimeout(clockTimer); clockTimer = setTimeout(tickClock, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50); }   // the minute tick, stopped at screen off
  lockNotifs();                           // fills aodNotifs
}
function hideAod() {
  if (!aodOn) return;
  aodOn = false;
  $("aod").classList.remove("show");
  $("aod").setAttribute("aria-hidden", "true");
}

// Media controls: shown while an MPRIS player is not stopped. Read from GET /api/controls
// when the lock screen appears, then every 10 s only while something is playing.
let mediaT = 0;
const MEDIA_ICON = {
  prev: '<svg viewBox="0 0 24 24"><path d="M6 5v14M19 5L9 12l10 7z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M18 5v14M5 5l10 7-10 7z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5l12 7.5-12 7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>',
};
function lockMediaStop() { clearTimeout(mediaT); mediaT = 0; }
async function lockMedia() {
  lockMediaStop();
  if (!lock.classList.contains("show") || idle()) return;
  let c = null;
  try { c = await api("/api/controls"); } catch (e) { /* keep what is shown */ }
  if (!lock.classList.contains("show")) return;
  if (c) { state.controls = c; renderStatus(); }
  const m = c && c.media;
  const box = $("lock-media");
  box.hidden = !m;
  if (!m) return;
  $("lm-title").textContent = m.title || m.player || "Playing";
  $("lm-artist").textContent = m.artist || "";
  $("lm-play").innerHTML = m.playing ? MEDIA_ICON.pause : MEDIA_ICON.play;
  $("lm-play").setAttribute("aria-label", m.playing ? "Pause" : "Play");
  mediaT = setTimeout(lockMedia, 10000);
}
async function mediaAction(action) {
  haptic("tick");
  try { await api("/api/controls/media", { action }); } catch (e) { toast("Could not control the player"); }
  setTimeout(lockMedia, 450);
}
$("lm-prev").innerHTML = MEDIA_ICON.prev;
$("lm-next").innerHTML = MEDIA_ICON.next;
$("lm-prev").onclick = () => mediaAction("previous");
$("lm-next").onclick = () => mediaAction("next");
$("lm-play").onclick = () => mediaAction("play-pause");

function lockRefresh() {
  if (!lock.classList.contains("show")) return;
  renderCharge();
  lockNotifs();
  lockMedia();
}

// ---------- live events and reload ----------
// A pending reload is retried every 2 s, but only while one is pending.
let reloadPending = false, reloadTimer = 0;
function maybeReload() {
  if (!reloadPending) return;
  // Only the owner's own use of the chat holds a reload back (its thread view or the composer open). A turn that is
  // running does not: an agent checks its UI change with a screenshot while its turn runs, and a page kept on the old
  // files showed it nothing, so a Tron wallpaper that worked was reported as not working (2026-10-22). The chat
  // reconnects to the running turn after the reload.
  // The always-on view and the lit lock screen hold it too, until the screen goes off or the owner unlocks: a new
  // page starts without the always-on view (the dim panel then showed the full lock screen and wallpaper for the
  // rest of the AOD minute) and with the lock screen's backdrop still loading (lock-wall lane, 2026-10-22).
  // So does anything the owner is in the middle of on the page itself: an in-page app, Settings, a folder, search, the
  // switcher, edit mode or an icon drag (a reload put them back on Apps 1 with it gone, #146). The page they are on is
  // kept for the new page (sessionStorage "phone-page", read once at start).
  // First-boot setup and the welcome tour hold it too (#344): keeping the zone the location suggested sets it, and the
  // "timezone" reload closed setup before its last steps; the reload goes once they are closed.
  // A preview (POST /api/setup/preview, nothing saved) does not hold it: on 2026-11-26 a preview left open on the phone
  // held every reload, so the page kept old code whose close command reopened the preview, for hours.
  const firstRun = (document.documentElement.classList.contains("su-open") || document.documentElement.classList.contains("wl-open")) &&
    !document.querySelector("#welcome .wl-preview");
  if (firstRun || chat.sheetOpen() || document.activeElement === $("tr-input") || aodOn || (lock.classList.contains("show") && !screenOff) ||
      state.openApp || settings.isOpen() || fo || dnd || dropping || editing || search.isOpen() || switcher.classList.contains("open")) {
    // Dark or hidden: nothing to wait for until the owner is back; wake() and visibilitychange look again (#147: a 2 s
    // interval ran all night behind an open app or edit mode).
    if (idle()) { clearInterval(reloadTimer); reloadTimer = 0; return; }
    if (!reloadTimer) reloadTimer = setInterval(maybeReload, 2000);
    return;
  }
  try { sessionStorage.setItem("phone-page", String(page)); } catch (e) { /* no storage */ }
  location.reload();
}

// True while the owner is looking at the home screen itself (no sheet, app or lock on top).
const homeVisible = () => !document.hidden && !state.openApp && !settings.isOpen() &&
  !lock.classList.contains("show") && !switcher.classList.contains("open") && !chat.sheetOpen();


// ---------- pull down on the home screen: the pull-down from the top band, search below it ----------
// A downward drag that starts in the status bar band brings the pull-down (quick settings and
// notifications) under the finger; one that starts lower (not in the composer, a sheet or
// something scrolled down) opens search.
// The host (phone-shell.py on_home_message) feeds it into the overlay's pull, the same
// path as the top-edge strip, so tracking, flick and spring behave the same. Touch
// events, not pointer events: WebKit cancels pointers when it starts a native pan.
// Owner, 2026-11-08 evening (modern Android): on the Apps pages a pull DOWN anywhere brings the shade and a swipe UP
// anywhere above the dock opens search (it rises from below, following the finger). The Agents page and the App
// Library scroll themselves, so there only the status bar pulls the shade. Not in edit mode, a folder, over a list
// that can scroll up first, or from the dock and the bottom edge (home and the switcher).
const gridPage = (t) => { const pg = t && t.closest && t.closest(".page"); return !!pg && pg.id !== "page-lib"; };
(function homePull() {
  const host = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.host;
  if (!host) return;
  const send = (m) => { try { host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
  const blocked = (t) => !t.closest || t.closest(
    "#bottom, #agentbar, #composer, #editdone, input, textarea, select, #switcher, #lock, #transcript, #appview, .sheet, .appmenu-wrap, #popup, .scard, #search, .lib-index");   // the App Library's letter index scrubs (#100)
  const scrolled = (t) => {
    for (let n = t; n && n !== document.body; n = n.parentElement)
      if (n.scrollTop > 0 && n.scrollHeight > n.clientHeight) return true;
    return false;
  };
  let g = null;
  // Owner, 2026-10-19 evening (shade lane): the shade comes only from the top edge, the status bar band
  // (and the native strip above it); a pull down anywhere below it, on any home page, opens search
  // (search.js, iOS style). Not in a folder, while icons are arranged, over a list that can scroll up
  // first, or while the customize sheet is up (it owns its own drag down).
  let barB = 40;
  const syncBarB = () => { const b = $("statusbar"); barB = b ? b.getBoundingClientRect().bottom : 40; };
  if ($("statusbar") && window.ResizeObserver) new ResizeObserver(syncBarB).observe($("statusbar"));
  window.addEventListener("resize", syncBarB);
  syncBarB();
  const barBottom = () => barB;
  document.addEventListener("touchstart", (e) => {
    // One finger down now means the last gesture's finger is gone even if its touchend never came (an app window
    // took the touch, 2026-10-21): end it as cancelled, or g stays set and no pull down ever starts again.
    if (g && e.touches.length === 1) finish(true);
    if (g || e.touches.length !== 1) return;
    const t = e.touches[0];
    const inBar = t.clientY <= barBottom();
    // The status bar band pulls the shade over an app or Settings in the page too (toppull lane, 2026-11-18): the bar
    // stays drawn over them, but until then only the 14 px native strip above it and the app's own band under it
    // (theme/toppull.js) pulled, so a pull starting on the bar itself did nothing there. Only a drag claims it.
    const overApp = inBar && !document.hidden && (state.openApp || settings.isOpen()) && !lock.classList.contains("show") &&
      !switcher.classList.contains("open") && e.target.closest && e.target.closest("#statusbar");
    if (!overApp && (!homeVisible() || blocked(e.target))) return;
    if (!inBar && !gridPage(e.target)) return;         // the Agents page and the Library: their own scroll
    if (!inBar && (editing || fo || (t.target.closest && t.target.closest(".fo-wrap")))) return;
    // Grid pages do not scroll; only check scrolled() when starting inside the bar or an unexpected scroller (#169).
    if (!inBar && e.target.closest && !e.target.closest(".agrid, #dock") && scrolled(e.target)) return;
    // down: the shade (from anywhere on a grid page, or the bar on any page); up: search (grid pages only)
    g = { x0: t.clientX, y0: t.clientY, dx: 0, dy: 0, active: false, dead: false, raf: 0, upOk: !inBar };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    if (!g || g.dead) return;
    if (tileHold) { g.dead = true; return; }          // an icon is lifted: this finger drags it
    const t = e.touches[0];
    g.dx = t.clientX - g.x0;
    g.dy = t.clientY - g.y0;
    if (!g.active && !g.pulling) {
      if (Math.hypot(g.dx, g.dy) < 12) return;
      if (Math.abs(g.dy) < 12 || Math.abs(g.dx) * 1.4 > Math.abs(g.dy) || (g.dy < 0 && !g.upOk)) { g.dead = true; return; }
      g.search = g.dy < 0;
      vPullOwns = true;
      if (g.search) {
        // Search follows the finger (upward, so its distances are -dy) and opens (or not) when it lifts.
        g.pulling = true; g.sy = -g.dy; g.hist = [[e.timeStamp, -g.dy]];
        mprobe("searchPull", 5000, e.timeStamp);
      } else {
        g.active = true;
        send({ op: "pull", phase: "begin", dx: g.dx, dy: g.dy });
        return;
      }
    }
    if (g.pulling) {
      g.hist.push([e.timeStamp, -g.dy]);
      while (g.hist.length > 2 && e.timeStamp - g.hist[0][0] > 80) g.hist.shift();
      // the newest sample per frame, with its time (search.js measures finger-to-frame lag); up = it rises from below
      if (!g.raf) g.raf = requestAnimationFrame(() => { if (!g) return; g.raf = 0; search.pull(-g.dy - g.sy, g.hist[g.hist.length - 1][0], true); });
      return;
    }
    if (!g.raf) g.raf = requestAnimationFrame(() => {
      if (!g) return;
      g.raf = 0;
      send({ op: "pull", phase: "move", dx: g.dx, dy: g.dy });
    });
  }, { passive: true, capture: true });
  const finish = (cancelled) => {
    vPullOwns = false;
    if (!g) return;
    const done = g;
    g = null;
    if (done.raf) cancelAnimationFrame(done.raf);
    if (done.active) send({ op: "pull", phase: "end", dx: done.dx, dy: done.dy, cancelled });
    if (done.pulling) {
      mpStop("searchPull");
      const a = done.hist[0], b = done.hist[done.hist.length - 1];
      const v = b[0] > a[0] && performance.now() - b[0] < 80 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;   // px per ms, up > 0
      const d = -done.dy - done.sy;
      const go = !cancelled && !tileHold && (d > 70 || (d > 24 && v > 0.3)) && v > -0.2;
      if (go) mprobe("searchOpen", 220);
      search.pull(d, b[0]);      // the last sample, which a cancelled frame did not draw
      search.endPull(go, v);     // the spring starts where the finger left it, at its speed
    }
  };
  document.addEventListener("touchend", () => finish(false), { passive: true, capture: true });
  document.addEventListener("touchcancel", () => finish(true), { passive: true, capture: true });
  // The home view went away under the finger (an app opened, the screen went off): no touchend will come.
  const drop = () => { finish(true); search.cancelPull(); };
  document.addEventListener("visibilitychange", () => { if (document.hidden) drop(); });
  window.addEventListener("phone-away", drop);
})();

// ---------- screen as text (GET /api/ui-text) ----------
// For agents whose model cannot read screenshots: every visible element that is on top
// at its own center (so things under a sheet, app or the lock screen drop out), with
// its text and its box in panel pixels, ready for phone-touch. An open web app is
// walked too (same origin).
// The walk itself is theme/ui-walk.js (shared with theme/app-bridge.js, which answers for an app on its own origin).
// Items are in device px of the whole screen, the app's part first; 300 at most in all.
async function uiDump() {
  // Panel px per CSS px. Not devicePixelRatio: WebKitGTK renders at a whole scale (4 at the 3.375 display size) and the
  // compositor scales that down, so dpr was 18% off and agents' taps at these boxes missed (issue #1508). The home
  // window spans the panel's full 1080 px width, so the true ratio is 1080 / the page width.
  const dpr = window.innerWidth > 0 ? 1080 / window.innerWidth : (window.devicePixelRatio || 1);
  const items = [];
  const put = (list, ox, oy, where) => {
    for (const it of list) {
      if (items.length >= 300) return;
      if (!it || typeof it !== "object") continue;
      const item = { where, role: String(it.role || "text").slice(0, 24), text: String(it.text || "").slice(0, 80),
        x: Math.round((ox + Number(it.x || 0)) * dpr), y: Math.round((oy + Number(it.y || 0)) * dpr), w: Math.round(Number(it.w || 0) * dpr), h: Math.round(Number(it.h || 0) * dpr) };
      if (typeof it.label === "string" && it.label) item.label = it.label.slice(0, 80);
      if (typeof it.on === "boolean") item.on = it.on;
      if (it.focused === true) item.focused = true;
      if (it.password === true) item.password = true;
      items.push(item);
    }
  };
  const walk = (doc, ox, oy, where) => put(uiWalk(doc, 300 - items.length), ox, oy, where);
  if (state.openApp) {
    const f = $("appframe"), fr = f.getBoundingClientRect(), where = "app:" + state.openApp.id;
    if (FB.origin) {          // the app's own origin: it walks itself (theme/app-bridge.js); no answer in 300 ms, nothing
      const r = await frameAsk("dump", {}, 300);
      if (r && Array.isArray(r.items)) put(r.items.slice(0, 300), fr.left, fr.top, where);
    } else walk(frameDoc(), fr.left, fr.top, where);
  }
  walk(document, 0, 0, "home");
  return {
    dpr, width: Math.round(innerWidth * dpr), height: Math.round(innerHeight * dpr),
    view: { app: state.openApp ? state.openApp.id : null, settings: settings.isOpen(), locked: lock.classList.contains("show"), page: onLib() ? "library" : "apps " + (page + 1) },
    items,
    // What keeps the page painting: every running CSS animation or transition (an idle home
    // screen should list none; each one costs frames, GPU time and battery).
    animations: runningAnimations(),
    // The last window resizes (ms since page start, inner height, visual viewport height): the keyboard and rotation resize the home window.
    resizes: (window.__rs || []).map((r) => r.join(":")).join(" "),
    // every Web Animation and CSS transition in any state (running ones are in "animations"): pending, paused or finished-but-held ones still wake WebKit's animation controller
    animAll: (() => { try { return document.getAnimations().slice(0, 30).map((a) => { const t = a.effect && a.effect.target; return a.playState + ":" + (a.transitionProperty || a.animationName || a.constructor.name) + ":" + (t ? (t.tagName || "").toLowerCase() + (t.id ? "#" + t.id : "") + (t.classList && t.classList.length ? "." + [...t.classList].join(".") : "") : "?"); }); } catch (e) { return [String(e)]; } })(),
    marks: (window.__marks || []).join(" "), now: Math.round(performance.now()),
    // The last page settle: frames placed and its length (frames * 1000 / ms = the settle's frame rate).
    pager: { settleFrames: settleStat.frames, settleMs: settleStat.ms, firstFrameMs: settleStat.first, longestGapMs: settleStat.gap, gapsMs: settleStat.gaps.join(" ") },
    motion: window.__motion || null,
    switcher: { end: swStat.end, kind: swStat.kind, frames: swStat.frames, ms: swStat.ms, firstFrameMs: swStat.first, longestGapMs: swStat.gap, gapsMs: swStat.gaps.join(" ") },
    // The last run of each other motion (pagerDrag, launch, arrive, lockDrag, unlock, folderOpen, ...): see mprobe().
    motionHome: motionStat,
    // Live wallpaper state and its last moment's frames (livewall.js), null without one.
    liveWall: window.phoneLiveWall ? window.phoneLiveWall() : null,
    homeEdit: { log: editLog.join(" | "), editing, drag: !!dnd, dropping, folder: !!fo, layoutOk, curDrag: !!curDrag, pages: hs.pages.length, rows: gm && gm.rows, rows2: gm && gm.rows2, dock: hs.dock.join(",") },
  };
}

function runningAnimations() {
  const out = [];
  try {
    for (const a of document.getAnimations()) {
      if (a.playState !== "running") continue;
      const t = a.effect && a.effect.target;
      const desc = t ? (t.tagName || "").toLowerCase() + (t.id ? "#" + t.id : "") + (t.classList && t.classList.length ? "." + [...t.classList].join(".") : "") : "?";
      const timing = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
      const where = t && t.closest ? (t.closest("[data-id]") || {}).dataset : null;
      out.push({ name: a.animationName || a.transitionProperty || a.constructor.name, target: desc.slice(0, 80),
        app: where && where.id ? where.id : undefined, ms: Math.round(Number(a.currentTime) || 0),
        dur: timing.duration, infinite: timing.iterations === Infinity, visible: !!(t && t.getClientRects && t.getClientRects().length) });
      if (out.length >= 40) break;
    }
  } catch (e) { out.push({ error: String(e) }); }
  return out;
}

function onEvent(ev) {
  // Add-on scripts (screenrec.js and the like) listen to this instead of opening their own
  // EventSource: WebKit allows 6 connections per host, and each stream holds one for ever.
  try { window.dispatchEvent(new CustomEvent("phone-event", { detail: ev })); } catch (e) { /* ignore */ }
  widgetSourceEvent(ev);
  switch (ev.type) {
    // The grid is measured and warmed again only when something but the widgets changed: the server echoes every save
    // (a widget pick included) as the whole appearance, and a layoutPages + warmPages per echo was the 53-64 ms gap
    // left in a widget change after the theme.css fix (#21, 2026-11-01). Widgets are layout items since #79.
    // The owner's mods changed (#267): the open app loads its mods sheet again (theme/app-kit.js __pkMods). The shell
    // pages swap their own sheets in mods.js.
    case "mods": if (state.openApp && typeof ev.v === "string") frameMods(ev.v); break;
    case "appearance": { const apSig = apSigOf(ev);
      applyAppearance(ev); document.documentElement.dataset.lockClock = ev.lockClock || "";
      if (typeof ev.screenReader === "boolean" && window.srSync) window.srSync(ev.screenReader);   // Screen reader (#200, sr-boot.js)
      if (apSig !== lastApSig) { lastApSig = apSig; warmPages(); setTimeout(layoutPages, 150); } }
      if (state.openApp || stBar) setTimeout(() => (stBar ? appBar(true, getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()) : appBar(true)), 300); break;
    case "reload":
      if ((ev.path || "").startsWith("theme/")) { $("theme-link").href = "/theme/theme.css?t=" + Date.now(); frameRetheme(); }
      // A new or changed app only needs the grid redrawn, even while a turn runs (an open
      // app is reloaded in place so its author sees the change).
      else if ((ev.path || "").startsWith("apps/")) {
        loadApps();
        if (state.openApp && ev.path.startsWith(`apps/${state.openApp.id}/`)) { if (!framePost("reload")) $("appframe").contentWindow.location.reload(); }
      }
      else { reloadPending = true; maybeReload(); }
      break;
    case "login": settings.onEvent(ev); break;
    case "security": loadUi(); break;
    case "alarm": lockAlarm(ev.ringing); break;
    case "lock":                                       // power key: locked, screen going dark
      showLock(false, true); pausePolling();           // no slide: the screen is going dark
      if (ev.aod) { showAod(); tellHostDrawn("aod"); } else hideAod();   // aod: panel stays lit, dim clock view
      maybeReload();                                   // a reload held by the lit lock screen goes now, in the dark
      break;
    case "unlock":
      if (unlocking) break;                            // the server sends this only after a good PIN (or none set)
      // Unlocked elsewhere (the locker's swipe or PIN, the API): this page's lock is under the session lock, and its
      // 200 ms slide was still running when the locker let go, the second lock seen sliding off a dark page (#21).
      lockNoSlide(hideLock);
      wake();
      unlockArrive();
      break;
    case "notification": case "notification-closed": case "notification-state":
      if (ev.dnd !== undefined && state.controls && state.controls.dnd !== !!ev.dnd) { state.controls.dnd = !!ev.dnd; renderStatus(); }
      lockNotifsSoon();
      break;
    case "name": setPhoneName(ev.name); break;      // the agent's name changed (#122, shell/name.mjs)
    case "privacy":
      if (state.status) { state.status.privacy = { mic: ev.mic || [], cam: ev.cam || [] }; renderStatus(); }
      break;
    case "location":
      if (state.status) { state.status.location = { enabled: ev.enabled, engine: ev.engine, clients: ev.clients, active: ev.active }; renderStatus(); }
      break;
    case "controls":
      if (ev.cellular === "on" || ev.cellular === "off") pollControls();
      break;
    case "turn": case "text": case "tool": case "thinking": case "status": case "error":
    case "done": case "queued": case "thread": case "thread-deleted": case "active":
      chat.onEvent(ev);
      break;
    case "compose":        // share sheet "Ask agent" (shell/share.mjs): the text goes into the Agents app's chat box
      composeToAgents(ev.text);
      break;
    case "undone":
      chat.onEvent(ev);
      settings.refreshHistory();
      break;
    case "switcher":       // long swipe up on a native app's home indicator
      goHome(true); openSwitcher({ returnTo: true });
      break;
    case "app-stopped":    // shell/background.mjs: a swiped or "Close all" app has really stopped
      swStopped(ev.name);
      break;
    case "app-close":      // an app finished itself (Screenshots editor Done, shell/shots.mjs)
      if (state.openApp && state.openApp.id === ev.app) closeApp();
      break;
    case "ui-dump":
      probeUntil = performance.now() + 15 * 60e3;     // arms the frame probes (mprobe) for the next 15 min
      uiDump().then((dump) => api("/api/ui-text/result", { id: ev.id, dump })).catch(() => {});
      break;
    case "navigate":       // POST /api/navigate: agents can show the owner a view
      wake();
      // From one app to another (Camera's All Photos opens Photos): the open one goes at once. Its close motion
      // ended after the new app had opened and closed that one too (2026-10-29).
      // The Agents app already open and asked for a chat: it opens that one in place.
      if (ev.view === "app" && ev.app === "agents" && ev.thread && state.openApp && state.openApp.id === "agents") {
        if (framePost("open-thread", { thread: String(ev.thread) })) return;
        try { $("appframe").contentWindow.phoneOpenThread(ev.thread); return; } catch (e) { /* reload below */ }
      }
      // The app asked for is the one already open (Photos asked to show a photo while it is in front): it stays as it is
      // and takes its own event (photos-open). Reloading it lost the item: the running copy marked the request as
      // handled just before the reload, so the new copy skipped it (2026-10-29, Camera's All Photos often did nothing).
      if (ev.view === "app" && ev.app && !ev.thread && state.openApp && state.openApp.id === ev.app) {
        settings.close(); closeSwitcher(); hidePopups(); closeAppMenu();
        // a link for it (issue #1045): over the bridge for an app on its own origin, else straight into its hash
        if (ev.link && !framePost("link", { link: ev.link })) { try { frameWin().location.hash = ev.link; } catch (e) { /* not ready */ } }
        return;
      }
      // The Agents app is where chats are (2026-11-14): already in front, it stays (the share sheet's Ask agent then
      // puts its text in the open chat box) and a transcript request opens the chat in place.
      if ((ev.view === "agents" || ev.view === "transcript") && state.openApp && state.openApp.id === AGENTS_ID) {
        settings.close(); closeSwitcher(); hidePopups(); closeAppMenu();
        if (ev.view === "transcript") showAgentsApp(null, true);
        return;
      }
      if (ev.view === "app" && ev.app && state.openApp) closeApp(true);
      goHome();
      if (ev.view === "apps" || ev.view === "home") setPage(HOME_PAGE);
      else if (ev.view === "agents") showAgentsApp();
      else if (ev.view === "app" && ev.app) {
        // Open a web app by id (agents use this to screenshot their own app).
        api("/api/apps").then((list) => {
          const a = list.find((x) => x.id === ev.app);
          if (a && typeof a.exec === "string") api("/api/open", { app: a.id });
          else if (a) { appHash = a.id === "agents" && ev.thread ? "#thread=" + encodeURIComponent(ev.thread) : ev.link ? "#" + ev.link : ""; openApp(a); }
          else toast("No app " + ev.app);
        }).catch(() => {});
      }
      else if (ev.view === "settings") settings.open(ev.section, { app: ev.app });
      else if (ev.view === "ask") search.ask(ev.text);       // the ask sheet with a starter in its field (docs/ASK.md)
      else if (ev.view === "transcript") showAgentsApp(null, true);
      else if (ev.view === "switcher") openSwitcher();
      else if (ev.view === "lock") { showLock(); tellHostDrawn("lock"); }
      break;
  }
}

// One EventSource carries everything. Reconnect if it drops.
// again: a stream opened after a closed one, so its first open re-reads the state too (the lock among it,
// issue #508; before 2026-10-21 a stream that closed came back without that re-read).
function watchEvents(again) {
  const es = new EventSource("/api/events");
  let dropped = !!again;
  es.onmessage = (m) => {
    try { onEvent(JSON.parse(m.data)); } catch (e) { /* ignore bad event */ }
  };
  // The apps, their layout and the appearance may have changed while the stream was down (#146): read them again.
  es.onopen = () => { if (dropped) { dropped = false; chat.reconnect(); refreshState(); loadApps();
    api("/api/appearance").then((ap) => { if (ap && typeof ap === "object") onEvent({ ...ap, type: "appearance" }); }).catch(() => {}); try { window.dispatchEvent(new Event("phone-events-open")); } catch (e) { /* ignore */ } } };
  es.onerror = () => {
    dropped = true;
    if (es.readyState === EventSource.CLOSED) setTimeout(() => watchEvents(true), 3000);
  };
}

// ---------- start ----------
// phone-shell.py's ?boot= flags (read by index.html) are for this load only: a later reload goes by sessionStorage.
if (location.search) history.replaceState(null, "", location.pathname + location.hash);
const uiReady = loadUi();
$("theme-link").addEventListener("load", fixAccentText);
fixAccentText();
// A reload made by a UI change comes back on the page the owner was on (maybeReload); any other start is on Home.
let bootPage = HOME_PAGE;
try { const v = sessionStorage.getItem("phone-page"); sessionStorage.removeItem("phone-page"); if (v != null && /^\d+$/.test(v)) bootPage = Number(v); } catch (e) { /* no storage */ }
setPage(bootPage, 0, true);
// A reload under the lock (html.boot-lock, set by index.html from sessionStorage): take the lock screen over as it is.
if (document.documentElement.classList.contains("boot-lock")) {
  bootLock = true;
  lockNoSlide(() => { showLock(true); document.documentElement.classList.remove("boot-lock"); });
}
const firstAppearance = api("/api/appearance").then((ap) => {
  applyAppearance(ap);
  document.documentElement.dataset.lockClock = (ap && ap.lockClock) || "";
  if (ap && typeof ap === "object") lastApSig = apSigOf(ap);    // the page is laid out and warmed at load already
  // First start with the setting only in this page's storage: tell the server once.
  if (ap && ap.reduceMotion === undefined && document.documentElement.dataset.rm === "1") api("/api/appearance", { reduceMotion: true }).catch(() => {});
}).catch(() => {});
window.addEventListener("load", () => setTimeout(warmPages, 600));
$("theme-link").addEventListener("load", () => setTimeout(() => { layoutPages(); warmPages(); }, 100));
tickClock();
const firstRefresh = refreshState();
scheduleRefresh();
// A reload in the dark under the lock (html.boot-veil, index.html; issue #587, lock3 lane): the page gets no frames
// on the panel until the wake, so the black cover stays until the lock screen is complete (the wallpaper and its
// live still from the appearance, the status bar, the notifications that showLock asked for), then goes in the same
// dark. The wake's first frames are then black (Hyprland's fade from black hides them) and the next one is the
// whole lock screen. 3 s at most.
if (document.documentElement.classList.contains("boot-veil")) {
  const unveil = () => document.documentElement.classList.remove("boot-veil");
  Promise.allSettled([firstAppearance, firstRefresh]).then(() => setTimeout(unveil, 300));
  setTimeout(unveil, 3000);
}
loadApps();
chat.loadAgents();
chat.loadSession();
watchEvents();
onViewport();

// Home freeze probe (issue #805; owner 2026-10-29: "home page is frozen ... can see app grid, can't swipe between
// pages, can pull notification shade down, can't open apps"; a lock and unlock brought it back). Touches still reached
// the page (the live wallpaper moved under them), so something in this page's state or in WebKit's touch state ate
// them. Two signs are logged to the journal ("home stuck", CONSOLE LOG) with the page's state, at most every 10 s:
// a touch WebKit calls non-primary while none of ours is live (it still holds an older finger whose lift was lost),
// and a tap on an icon that no click followed. Only while probing at load (localStorage motionProbe "1"; #147: it put a
// click listener and a 700 ms timer on every icon tap).
let stuckLogAt = 0, iconTap = null;
function stuckLog(why, e) {
  const now = performance.now();
  if (now - stuckLogAt < 10000) return;
  stuckLogAt = now;
  const t = e && e.target;
  console.log("home stuck: " + why + " " + JSON.stringify({
    id: e && e.pointerId, primary: e && e.isPrimary, type: e && e.pointerType,
    target: t && t.nodeType === 1 ? t.tagName.toLowerCase() + (t.id ? "#" + t.id : "") + (t.className && typeof t.className === "string" ? "." + t.className.split(" ").join(".") : "") : null,
    page, pagerX: Math.round(pagerX), settleRaf: !!settleRaf, settleAge: settleRaf ? Math.round(now - settleT) : 0, settling, pagerDragging,
    editing, dnd: !!dnd, curDrag: !!curDrag, tileHold, fo: !!fo, menu: !!menuEl, launchWait: !!launchWait,
    openApp: state.openApp && state.openApp.id, settings: settings.isOpen(), covered: homeCovered(), live: liveGestures.size,
    lock: lock.classList.contains("show"), hidden: document.hidden, holdAgo: Date.now() - lastHold,
  }));
}
if (probing()) window.addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "touch") return;
  if (!e.isPrimary && !liveGestures.size) stuckLog("non-primary touch with no live gesture", e);
  const tile = e.target.closest && e.target.closest(".agrid .app, #dock .app");
  iconTap = tile && !editing ? { tile, x: e.clientX, y: e.clientY, e } : null;
}, true);
if (probing()) window.addEventListener("pointerup", (e) => {
  const it = iconTap;
  iconTap = null;
  if (!it || e.pointerType !== "touch" || Math.hypot(e.clientX - it.x, e.clientY - it.y) > 10) return;
  let clicked = false;
  const on = () => { clicked = true; };
  window.addEventListener("click", on, { capture: true, once: true });
  setTimeout(() => {
    window.removeEventListener("click", on, true);
    if (!clicked && !document.hidden && !editing && Date.now() - lastHold > 600) stuckLog("icon tap with no click", it.e);
  }, 700);
}, true);
