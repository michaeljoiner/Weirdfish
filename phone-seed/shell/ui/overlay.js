// Overlay page: heads-up banners, notification center (nc) and control center (cc).
// Runs in the transparent layer-shell surface hosted by shell/phone-shell.py (class
// OverlayHost), which maps the surface only while something is visible. Plain ES module, no dependencies.
// Sections: helpers, host link, notification data, banner, notification center,
// control center, trays (open, close, pull), HUD pills (volume, brightness, charging), events, start.
// Test in a desktop browser: /overlay.html#nc or #cc (no layer shell, no banners).

import { BACK, backTracker, backSpeed, createBackHint } from "./backhint.js";
import { applyGlass } from "./glass.js";     // Liquid Glass level from /api/appearance (glass.css)
import { springMotion as springBase } from "./springmotion.js";   // banner, HUD and toast springs (shared with hudpill.js)
import { clock as clockHM, time as timeText, setClock24 } from "./timefmt.js";   // 12 or 24-hour (#150)
import { createHud } from "./hudpill.js";                         // the volume and brightness pill (shared with lock.js, sweep #129)
import { stackModel, visible, swipeTargets, tapAction, shapeOf as stackShape, SEP } from "./notif-stacks.js";   // stacks by app and conversation (#294)
import { rows as outRows } from "./outputs.js";                         // the audio output picker (#191, shared with hudpill.js)
import { createMediaCards } from "./mediacard.js";                  // the media cards, shared with lock.js (board #50)

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
// Writing the same text still replaces the text node (layout and repaint): write only changes.
const setText = (e, s) => { if (e.textContent !== s) e.textContent = s; };

// ---------- helpers ----------
async function api(path, body) {
  const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  try {
    const r = await fetch(path, opts);
    const text = await r.text();
    return text ? JSON.parse(text) : {};
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}

function store(key, val) {
  try {
    if (val === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, val);
  } catch (e) { /* storage unavailable */ }
  return null;
}

// Haptics: POST /api/haptic {pattern}, never awaited. Ticks are throttled to one per 40 ms.
let lastTick = 0;
function hap(pattern) {
  if (pattern === "tick") {
    const t = performance.now();
    if (t - lastTick < 40) return;
    lastTick = t;
  }
  try {
    fetch("/api/haptic", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pattern }) }).catch(() => {});
  } catch (e) { /* no haptics */ }
}

// Pointer-event helper (same idea as gesture() in app.js): start, move, end, long.
// g has dx, dy, dt, moved (over 8 px) and the first event e. The element is captured
// after movement, so plain taps still click.
// A lift that never came (2026-10-21) left g set for good: the element ignored every later touch, and a banner
// whose drag started (its hide timer cleared) stayed at the top of the screen for ever, holding the input region.
// A new first finger (window, capture phase) or the page going hidden ends every live drag as cancelled;
// emulated mouse events do not end a touch drag.
const liveDrags = new Set();
const dropDrags = (e) => { for (const f of [...liveDrags]) f(e); };
window.addEventListener("pointerdown", (e) => { if (e.isPrimary && liveDrags.size) dropDrags(e); }, true);
document.addEventListener("visibilitychange", () => { if (document.hidden) dropDrags(null); });
function drag(elem, h) {
  let g = null;
  const drop = (e) => {
    if (!g || (e && e.pointerType !== g.type)) return;
    finish({ pointerId: g.id }, true);
  };
  elem.addEventListener("pointerdown", (e) => {
    if (g || (h.filter && !h.filter(e))) return;
    g = { id: e.pointerId, type: e.pointerType, x0: e.clientX, y0: e.clientY, t0: performance.now(), dx: 0, dy: 0, moved: false, e };
    liveDrags.add(drop);
    if (h.start) h.start(g);
    if (h.long) g.timer = setTimeout(() => { if (g && !g.moved) { g.longed = true; h.long(g); } }, 480);
  });
  elem.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    g.dx = e.clientX - g.x0;
    g.dy = e.clientY - g.y0;
    if (!g.moved && Math.hypot(g.dx, g.dy) > 8) {
      g.moved = true;
      clearTimeout(g.timer);
      try { elem.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    if (h.move) h.move(g);
  });
  function finish(e, cancelled) {
    if (!g || e.pointerId !== g.id) return;
    const done = g;
    g = null;
    liveDrags.delete(drop);
    clearTimeout(done.timer);
    done.dt = Math.max(1, performance.now() - done.t0);
    if (h.end) h.end(done, cancelled);
    if (!liveDrags.size && S.dirty && S.tray) scheduleRender();     // a render that waited for this lift (renderHeld)
  }
  elem.addEventListener("pointerup", (e) => finish(e, false));
  elem.addEventListener("pointercancel", (e) => finish(e, true));
}

const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
};

// The shade's header (issue #917): at a large text size "Notifications" was cut to "Notificatio..." next to
// Do Not Disturb and Clear all. The title keeps its word: Do Not Disturb becomes its moon first ("tight"), and only
// if that is not enough the buttons go under the title ("wrap"). Checked whenever the header changes size.
let ncHeadRaf = 0;
function fitNcHead() {
  const h = document.getElementById("nc-head"), t = h && h.querySelector("h1");
  if (!t) return;
  const had = h.classList.contains("tight") || h.classList.contains("wrap");
  if (!had) {
    if (!t.clientWidth || t.scrollWidth <= t.clientWidth + 1) return;
    h.classList.add("tight");
    if (t.scrollWidth > t.clientWidth + 1) h.classList.add("wrap");
    return;
  }
  h.classList.remove("tight", "wrap");
  if (!t.clientWidth || t.scrollWidth <= t.clientWidth + 1) return;
  h.classList.add("tight");
  if (t.scrollWidth > t.clientWidth + 1) h.classList.add("wrap");
}
function scheduleFitNcHead() {
  if (ncHeadRaf) return;
  ncHeadRaf = requestAnimationFrame(() => { ncHeadRaf = 0; whenStill(fitNcHead); });
}
if (window.ResizeObserver) new ResizeObserver(() => scheduleFitNcHead()).observe(document.getElementById("nc-head"));
const ICON = {
  wifi: '<svg viewBox="0 0 24 24"><path d="M2.5 9a14 14 0 0 1 19 0M5.7 12.5a9.5 9.5 0 0 1 12.6 0M9 16a5 5 0 0 1 6 0"/><circle cx="12" cy="19.2" r="1" fill="currentColor"/></svg>',
  bt: '<svg viewBox="0 0 24 24"><path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/></svg>',
  cell: '<svg viewBox="0 0 24 24"><path d="M4 20v-3M9 20v-6M14 20V9M19 20V4"/></svg>',
  // A flashlight: the lens rim, the head tapering into the barrel, the switch (owner 2026-11-18 disliked the old wedge).
  flash: '<svg viewBox="0 0 24 24"><rect x="6.75" y="2.75" width="10.5" height="3.5" rx="1.2"/><path d="M6.9 6.25L9 10.75V19.6a1.65 1.65 0 0 0 1.65 1.65h2.7A1.65 1.65 0 0 0 15 19.6V10.75l2.1-4.5"/><path d="M12 13.4v2.4"/></svg>',
  // A padlock inside a clockwise arrow (owner 2026-10-29: the phone-and-arrow glyph read poorly)
  rotate: '<svg viewBox="0 0 24 24"><path d="M16.04 4.41A8.6 8.6 0 1 1 6.71 5.22"/><path d="M3.31 4.99L6.71 5.22L6.11 8.57"/><rect x="8.6" y="11.2" width="6.8" height="5.3" rx="1.3"/><path d="M10.1 11.2V9.6a1.9 1.9 0 0 1 3.8 0v1.6"/></svg>',
  moon: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.5 4 6.5 6.5 0 0 0 20 14.5z"/></svg>',
  sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>',
  auto: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M6 6l1.4 1.4M16.6 16.6L18 18M6 18l1.4-1.4M16.6 7.4L18 6"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5"/></svg>',
  theme: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/></svg>',
  size: '<svg viewBox="0 0 24 24"><path d="M3.5 18l4.6-11.5h.8L13.5 18M5.4 14h6.2M14.5 18l3.2-8h.6l3.2 8M15.6 15.5h4.8"/></svg>',
  bell: '<svg viewBox="0 0 24 24"><path d="M6 17V11a6 6 0 0 1 12 0v6l1.5 2h-15zM10 21h4"/></svg>',
  chev: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/></svg>',
  clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM19 5v14L9 12z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM5 5v14l10-7z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
  vibrate: '<svg viewBox="0 0 24 24"><rect x="8" y="4" width="8" height="16" rx="1.6"/><path d="M5 8v8M2.5 10v4M19 8v8M21.5 10v4"/></svg>',
  bellOff: '<svg viewBox="0 0 24 24"><path d="M8.2 5.4A6 6 0 0 1 18 11v4.5M6 9.6V17l-1.5 2H17M10 21h4M3.5 3.5l17 17"/></svg>',
  leaf: '<svg viewBox="0 0 24 24"><rect x="2.8" y="7" width="16" height="10" rx="2.6"/><path d="M21.2 10.5v3M8 12h5.6M10.8 9.2v5.6"/></svg>',
  night: '<svg viewBox="0 0 24 24"><path d="M3 17h18M6.5 17a5.5 5.5 0 0 1 11 0M12 5.5V8M5 8.8l1.7 1.7M19 8.8l-1.7 1.7M8 20.5h8"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>',
  shot: '<svg viewBox="0 0 24 24"><path d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5"/><circle cx="12" cy="12" r="2.6"/></svg>',
  alarm: '<svg viewBox="0 0 24 24"><circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.6M4.3 5l3-2.3M19.7 5l-3-2.3"/></svg>',
  camera: '<svg viewBox="0 0 24 24"><path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.5-2.2h5.6L16.3 7h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.8" r="3.4"/></svg>',
  pencil: '<svg viewBox="0 0 24 24"><path d="M4.5 19.5l1-4.4L15.6 5a2.1 2.1 0 0 1 3 3L8.5 18.4zM13.6 7l3 3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  minus: '<svg viewBox="0 0 24 24"><path d="M6 12h12"/></svg>',
  chevR: '<svg viewBox="0 0 24 24"><path d="M9.5 6l6 6-6 6"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M9 17.5V5.5l10-2V15.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg>',
};

// ---------- host link (shell/phone-shell.py, class OverlayHost) ----------
const S = {
  items: [], dnd: false, muted: [], apps: new Map(), panel: null, reveal: null, hold: {}, tray: null, locked: false, mapped: false, caps: { banner: true },
  expanded: new Set(), ccExpanded: false, fresh: new Set(), cc: null, banner: null, pullDy: 0, focusReply: null,
  hud: null, toast: null,      // the volume/brightness pill and the charging toast while shown
  undo: null,                  // Clear all waiting out its Undo: {ids, timer} (nothing is cleared on the server yet)
  stackedAt: 0,                // when a stack last opened or folded (restack)
  holdUntil: 0,                // a shade motion (a group sliding out) owns the list until then: renders wait
  drafts: new Map(),           // inline reply text per notification id, kept until the send succeeds
};
const CLAIMS = new Map();      // other overlay modules holding the surface: id -> {since, at} (window.phoneOverlay)
const FLOATS = new Map();      // other overlay modules' small touchable pieces (screenshot thumbnail): id -> element
const hosted = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.host);
if (!hosted) S.mapped = true;      // plain browser: always "on screen"

function host(m) {
  if (!hosted) return;
  try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ }
}

// The panel scans at 60 Hz from 2 s after the last touch (phone-idled, shell/refreshgov.py), and WebKit then draws
// these motions at 60 fps or less. A motion that starts without a finger (banner, HUD, toast, POST /api/tray, the
// assistant) or runs past the hold asks the host to keep the full rate for its length (the refresh-busy hint, as
// livewall.js does). Measured 2026-10-22: tray springs and banners from the API ran at 60 fps (16-17 ms gaps).
let fastUntil = 0;
function fastHz(ms) {
  const end = performance.now() + ms;
  if (end < fastUntil + 150) return;      // the last hint covers it
  fastUntil = end;
  host({ op: "refresh-busy", secs: ms / 1000 });
}
// A switch from 60 to 120 Hz delays the next vblank by 9 to 27 ms (tools/perf/hzswitch.py), so a hint sent with a motion's
// first frame request made that frame later, not sooner. Motions the server starts are covered by its own hint (shell/util.mjs
// refreshSoon); one a timer starts here (the timed exit of a banner, the HUD or the toast) asks 80 ms ahead (issue #581).
const preHz = (ms) => setTimeout(() => fastHz(600), Math.max(0, ms - 80));

// Ask the host to map the surface, then run fn once it is on screen.
let waiters = [], mapWait = 0;
function needSurface(mode, kb, fn) {
  // A claim (the assistant) holds the whole surface and its input: a banner or the HUD arriving then must not
  // switch the host to banner mode, whose input region is empty until sendRegion, which a claim skips. The
  // assistant took no touch after a "volume up" (its HUD) or a notification until it closed (2026-10-22).
  if (CLAIMS.size && mode === "banner") mode = "tray";
  startBeat();
  host({ op: "show", mode, kb });
  if (S.mapped) { fn(); return; }
  waiters.push(fn);
  // The host answers with __tray.mapped(). If that never comes (seen after a resume, issue
  // #192), say so in the journal and let the next request try again instead of waiting for ever.
  if (!mapWait) mapWait = setTimeout(() => {
    mapWait = 0;
    if (S.mapped || !waiters.length) return;
    console.log("overlay: the surface did not map within 1.5 s (" + mode + "), request dropped");
    waiters = [];
    if (S.tray && !T.which) S.tray = null;
    maybeHide();
  }, 1500);
}
// linger (ms): keep the surface (input region already empty) that long before handing it back. After the shade
// closes, a pull that came within about a second found the surface being unmapped and mapped again: 32 to 44 ms panel
// gaps in it, against 10 to 16 ms two seconds later (board task #20, tmp/shell/remap.sh, 2026-11-01). The host's
// watchdog still unmaps an idle surface after about a second, so this never holds it longer.
let hideLater = 0;
function maybeHide(linger) {
  clearTimeout(hideLater); hideLater = 0;
  if (CLAIMS.size) return;
  if (S.tray || S.banner || S.hud || S.toast || T.which) return;
  if (FLOATS.size) { sendRegion(); return; }      // a float keeps the surface, with its own input region
  if (linger > 0) { hideLater = setTimeout(() => maybeHide(), linger); return; }
  S.mapped = !hosted;
  waiters = [];
  host({ op: "hide" });
}

const EDGE_PX = 14;      // the top edge strip's height (phone-shell.py STRIP_HEIGHT)
// Input region while no tray is up: the banner and the HUD pill take touches, everything
// else (the charging toast included) goes through to the app below. Layout rectangles, so
// slide transforms do not matter; the animated parts sit inside these boxes.
function sendRegion() {
  if (CLAIMS.size) return;      // a claim takes the whole surface
  if (S.tray || T.which) return;       // a tray owns the region
  const rects = [];
  const add = (e, pad) => {
    if (!e || !e.offsetWidth) return;
    const r = e.getBoundingClientRect();
    rects.push([Math.max(0, Math.floor(r.left - pad)), Math.max(0, Math.floor(r.top - pad)), Math.ceil(r.width + 2 * pad), Math.ceil(r.height + 2 * pad)]);
  };
  // The banner's box, not the top edge above it: that stays the strip's (phone-shell.py STRIP_HEIGHT, 14 px), so a
  // pull from the edge brings the shade down with the finger over a banner too. Its rectangle used to start at
  // y 0 and took that pull itself: the banner rubber-banded and the shade only sprang open at the lift (2026-10-22).
  const b = $("banners").firstElementChild;
  if (S.banner && b && !S.banner.guard) { const top = Math.max(EDGE_PX, b.offsetTop - 4); rects.push([Math.max(0, b.offsetLeft - 4), top, b.offsetWidth + 8, b.offsetTop + b.offsetHeight + 10 - top]); }
  if (S.hud) add($("hud"), 6);
  for (const e of FLOATS.values()) add(e, 4);
  const r = JSON.stringify(rects);
  if (r !== lastRegion) console.log("overlay: region " + r);      // only on a change (#310)
  lastRegion = r;
  host({ op: "region", rects });
  commitFrame();
}
// #310: GTK hands a surface's input region to the compositor only with the surface's next commit, that is the next
// frame drawn. The banner's region comes BANNER_GUARD_MS after it appears, when its slide-in (about 290 ms) is over
// and nothing draws any more, so a banner standing still kept the empty region it had while it slid in: every touch
// on it went to the app or the Apps grid below, until something else drew a frame (a critical one stays, so for
// minutes). One frame drawn after each region (a 1 px see-through dot changes its alpha) commits it.
let nudgeEl = null, nudgeOn = false;
function commitFrame() {
  if (!hosted) return;
  if (!nudgeEl) {
    nudgeEl = document.createElement("div");
    nudgeEl.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;pointer-events:none;z-index:2147483647;background:rgba(0,0,0,0.004)";
    document.body.append(nudgeEl);
  }
  requestAnimationFrame(() => { nudgeOn = !nudgeOn; nudgeEl.style.background = nudgeOn ? "rgba(0,0,0,0.008)" : "rgba(0,0,0,0.004)"; });
}
// #310: a critical Weather banner sat over the Apps grid for 12 minutes and every swipe on it paged the grid. Its
// region was right but never reached the compositor (commitFrame below). Besides that, the region is sent again
// whenever the surface is mapped or the page becomes visible with a banner, the HUD or a float up (a remap must not
// keep the host's empty banner-mode region), and the heartbeat sends it when the banner's box is not the one sent.
let lastRegion = "";
const regionUp = () => !!(S.banner || S.hud || FLOATS.size) && !CLAIMS.size && !S.tray && !T.which;
function resendRegion(force) {
  if (S.banner && S.mapped && !regionUp() && !S.banner.why) {
    S.banner.why = CLAIMS.size ? "claim" : S.tray ? "tray " + S.tray : "pull " + T.which + " " + T.mode;
    console.log("overlay: banner up, its region not sent: " + S.banner.why);
  }
  if (!S.mapped || !regionUp()) return;
  if (force) { sendRegion(); return; }
  const b = $("banners").firstElementChild;
  if (!S.banner || !b || S.banner.guard) return;
  const top = Math.max(EDGE_PX, b.offsetTop - 4);
  if (!lastRegion.includes("[" + [Math.max(0, b.offsetLeft - 4), top, b.offsetWidth + 8, b.offsetTop + b.offsetHeight + 10 - top].join(",") + "]")) sendRegion();
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) resendRegion(true); });

// Compositor hints only while something moves: will-change keeps a layer (and its memory)
// alive, so it is set for the length of the animation and then dropped.
function animate(elem, ms) {
  elem.classList.add("anim");
  clearTimeout(elem._anim);
  elem._anim = setTimeout(() => elem.classList.remove("anim"), ms);
}

// ---------- notification data ----------
function icon(src) {
  if (!src) return null;
  if (src.startsWith("data:") || src.startsWith("/theme/") || src.startsWith("/apps/")) return src;
  if (src.startsWith("file://") || src.startsWith("/")) return "/api/notifications/icon?path=" + encodeURIComponent(src);
  return "/api/notifications/icon?name=" + encodeURIComponent(src);
}

// App icon: the notification's icon, a mask for theme glyphs (agent logos), else the app's home screen icon, else none.
function iconEl(n) {
  const box = el("span", "ic");
  // #167: with no icon of its own, the app's home screen icon (by the name it shows, then its app id; icons.mjs also matches our web apps by name; 404 when none) before a letter,
  // as iOS and Android always show the app's icon (Gmail's mail showed a grey "G")
  const fall = [];
  for (const c of new Set([n.app, n.appId].filter(Boolean))) fall.push("/api/appicon?class=" + encodeURIComponent(c) + "&size=96");
  const src = icon(n.icon) || fall.shift();
  const letter = () => {
    const next = fall.shift();
    if (next) { const im = new Image(); im.onerror = () => { im.remove(); letter(); }; im.src = next; box.append(im); return; }
    box.classList.add("none");   // no letter circles (owner 2026-11-18): no icon at all, the text takes the room
  };
  if (!src) { letter(); return box; }
  // Theme SVG glyphs (agent logos) take the text colour as a mask; raster icons (files.png and
  // the generated app icons) are drawn as they are, like the lock screen does (app.js notifIcon).
  // checked and quoted as lock.js: an icon path from a notification must not end the url() and add CSS of its own
  if (/^\/theme\/[\w\/.-]+\.svg(\?[\w=&.-]*)?$/i.test(src)) { box.classList.add("mask"); box.style.setProperty("--m", 'url("' + src + '")'); return box; }
  const img = new Image();
  img.onerror = () => { img.remove(); letter(); };
  img.src = src;
  box.append(img);
  return box;
}

// Body markup is already filtered by notifyd; this keeps only b, i, u, br and
// http(s)/mailto links in case the saved file was edited by hand.
function safeHtml(html) {
  const t = document.createElement("template");
  t.innerHTML = html || "";
  const out = document.createDocumentFragment();
  const walk = (node, into) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { into.append(c.textContent); continue; }
      if (c.nodeType !== 1) continue;
      const tag = c.tagName.toLowerCase();
      if (tag === "br") { into.append(document.createElement("br")); continue; }
      if (["b", "i", "u"].includes(tag)) { const e = document.createElement(tag); walk(c, e); into.append(e); continue; }
      if (tag === "a") {
        // Only web links are links: the shade opens them in the browser. A mailto: (or any other) link stays as
        // its text; there is no mail handler to send it to, and a link that does nothing on a tap is worse.
        const href = c.getAttribute("href") || "";
        if (!/^https?:\/\//i.test(href)) { walk(c, into); continue; }
        const e = document.createElement("a");
        e.setAttribute("href", href);
        walk(c, e);
        into.append(e);
        continue;
      }
      walk(c, into);
    }
  };
  walk(t.content, out);
  return out;
}

async function loadItems() {
  const r = await api("/api/notifications");
  if (!r || !Array.isArray(r.items)) return;
  S.items = r.items;
  S.dnd = !!r.dnd;
  S.muted = r.muted || [];
  scheduleRender();
}

function upsert(n) {
  const i = S.items.findIndex((x) => x.id === n.id);
  if (i >= 0) S.items[i] = n; else { S.items.push(n); S.fresh.add(n.id); }
}

async function openNotif(id) {
  hap("tap");
  hideBanner(false);
  closeTray();
  await api("/api/notifications/open", { id });
}

async function act(n, key) {
  hideBanner(false);
  await api("/api/notifications/action", { id: n.id, key });
}

// A card or banner body: header line, title, text, image, progress, buttons.
function body(n, { showApp, banner }) {
  // noicon: a card inside an app's group, under the group's own icon and name (no left room for an icon)
  const c = el("div", (banner ? "banner" : "card") + (n.urgency === 2 ? " crit" : "") + (!showApp && !banner ? " noicon" : ""));
  c.dataset.part = banner ? "banner" : "notification-card";   // mod hook (docs/MODS.md)
  const head = el("div", "c-head");
  if (showApp) head.append(iconEl(n), el("span", "c-app", n.app));
  const time = el("span", "c-time", ago(n.time));
  time.dataset.id = n.id;
  head.append(time);
  const main = el("div", "c-main");
  const text = el("div", "c-text");
  if (n.summary) text.append(el("div", "c-title", n.summary));
  if (n.body) {
    const b = el("div", "c-body");
    if (banner || n.bodyHtml == null) b.textContent = n.body; else b.append(safeHtml(n.bodyHtml));     // no bodyHtml: an older stored one
    text.append(b);
  }
  main.append(text);
  const img = n.image && icon(n.image);
  if (img) { const i = new Image(); i.className = "c-img"; i.onerror = () => i.remove(); i.src = img; main.append(i); }
  c.append(head, main);
  if (n.progress != null) { const p = el("div", "prog"); const f = el("i"); f.style.width = n.progress + "%"; p.append(f); c.append(p); }
  return c;
}

// ---------- banner ----------
function bannerMs(n) {
  if (n.urgency === 2) return 0;                      // critical stays until acted on
  return n.timeout > 0 ? Math.min(n.timeout, 15000) : 5000;
}

// Banner, HUD and toast motion: springmotion.js (one spring per axis, transform and opacity only, journaled as
// "banner in|out|fling|back" frame lines); here with the overlay's reduce-motion switch and full-rate hint.
const springMotion = (el, name, measure, opacity) => springBase(el, name, measure, opacity, { reduced, onStart: () => fastHz(500) });
const bannerMotion = (b) => springMotion(b, "banner",
  (m) => { m.w = b.offsetWidth || 1; m.off = b.offsetTop + b.offsetHeight + 16; },     // off: fully above the edge
  (m) => clamp01(1 + m.y / m.off) * clamp01(1 - Math.abs(m.x) / m.w));
const uPx = () => uiScale || 1;
// The volume and brightness pill slides in from the left edge, the charging toast down from the top.
let toastM_ = null;
// off: above the top edge from where it sits (below the camera hole, --top-inset)
const toastM = () => toastM_ || (toastM_ = springMotion($("toast-pill"), "toast", (m) => { m.w = 1; m.off = ($("toast").offsetTop + $("toast-pill").offsetHeight + 16) || 90 * uPx(); }, (m) => clamp01(1 + m.y / m.off)));
// Finger velocity (px/ms) from [t, x, y] samples of the last 100 ms; 0 if the finger stopped.
function sampleVel(s) {
  if (s.length < 2 || performance.now() - s[s.length - 1][0] > 60) return { x: 0, y: 0 };
  const a = s[0], z = s[s.length - 1], dt = Math.max(1, z[0] - a[0]);
  return { x: (z[1] - a[1]) / dt, y: (z[2] - a[2]) / dt };
}

// #186: one banner at a time. Another one that lands while a banner is up waits in bannerQ (the same id replaces
// its entry, a critical one goes to the front) and takes over once the shown one has had BANNER_MIN_MS on screen,
// as Android's heads-up does. For BANNER_GUARD_MS after a banner first appears it takes no input (its rectangle is left
// out of the region, so the tap lands on the app underneath): a tap meant for the app no longer opens a banner that
// slid in under the finger. The same notification posted again while it is up is redrawn in place, keeping its time and guard.
const BANNER_MIN_MS = 2000, BANNER_GUARD_MS = 700, BANNER_QUEUE = 4;
let bannerQ = [];
const bannerOk = () => !S.locked && !S.tray && S.caps.banner && hosted;

function showBanner(n) {
  if (!bannerOk()) return;
  const cur = S.banner;
  if (!cur) { presentBanner(n); return; }
  if (cur.id === n.id) { presentBanner(n, cur); return; }
  bannerQ = bannerQ.filter((q) => q.id !== n.id);
  if (n.urgency === 2) bannerQ.unshift(n); else bannerQ.push(n);
  while (bannerQ.length > BANNER_QUEUE) {
    const i = bannerQ.findIndex((q) => q.urgency !== 2);
    bannerQ.splice(i < 0 ? 0 : i, 1);
  }
  armBanner();
}

// The next waiting banner, if any can show now; false leaves the surface to maybeHide.
function nextBanner() {
  if (!bannerOk()) { bannerQ = []; return false; }
  const q = bannerQ.shift();
  if (!q) return false;
  presentBanner(S.items.find((i) => i.id === q.id) || q);
  return true;
}

// was: the banner on screen for the same id (an update keeps its time on screen and does not slide in again).
function presentBanner(n, was) {
  hideBanner(true, null, true);
  const now = performance.now(), at = was ? was.at : now;
  const mine = (S.banner = { id: n.id, timer: 0, ms: bannerMs(n), at, guard: now < at + BANNER_GUARD_MS });
  if (mine.guard) setTimeout(() => { if (S.banner === mine) { mine.guard = false; sendRegion(); } }, at + BANNER_GUARD_MS - now);
  needSurface("banner", false, () => {
    if (S.banner !== mine) return;
    const b = body(n, { showApp: true, banner: true });
    const acts = el("div", "c-acts");
    for (const a of n.actions.slice(0, 3)) {
      const btn = el("button", "", a.label);
      btn.onclick = () => { if (mine.guard) return; hap("tap"); act(n, a.key); };
      acts.append(btn);
    }
    if (n.reply) {
      const r = el("button", "", n.reply.label);
      r.onclick = () => { if (mine.guard) return; hap("tap"); S.focusReply = n.id; hideBanner(true); openTray("nc"); };
      acts.append(r);
    }
    if (acts.children.length) b.append(acts);
    $("banners").textContent = "";
    $("banners").append(b);
    // Limit the surface's input region to the banner (layout size, ignoring the slide transform).
    sendRegion();
    const m = (b._m = bannerMotion(b));
    m.measure();
    if (was) m.set(0, 0);
    else {
      m.set(0, -m.off);
      requestAnimationFrame(() => { if (S.banner === mine) m.to(0, 0, 0, 0, "in"); });   // the first frame shows it above the edge
    }
    armBanner();
    // Up or sideways: follows the finger 1:1 and flies off at its speed; down: a rubber band, and
    // past 40 px it opens the shade (the whole notification); a tap opens it.
    let base = null, axis = 0, samples = [];
    drag(b, {
      filter: (e) => !e.target.closest("button"),
      start() { mine.held = true; clearTimeout(mine.timer); m.stop(); m.measure(); base = { x: m.x, y: m.y }; axis = 0; samples = []; },
      move(g) {
        if (!g.moved || S.banner !== mine) return;
        if (!axis) { axis = Math.abs(g.dx) > Math.abs(g.dy) ? 1 : 2; b.classList.add("anim"); }
        const t = performance.now();
        samples.push([t, g.dx, g.dy]);
        while (samples.length > 2 && t - samples[0][0] > 100) samples.shift();
        if (axis === 1) m.x = base.x + g.dx;
        else { const d = base.y + g.dy, lim = 40 * (uiScale || 1); m.y = d <= 0 ? d : lim * (1 - 1 / (d / lim + 1)); }
        m.paint();
      },
      end(g, cancelled) {
        mine.held = false;
        if (S.banner !== mine) return;
        if (mine.guard && !g.moved) cancelled = true;      // the touch guard (input region aside, a tap on it is dropped)
        const v = cancelled ? { x: 0, y: 0 } : sampleVel(samples);
        if (!cancelled && !g.moved) { openNotif(n.id); return; }
        if (!cancelled && axis === 1 && (Math.abs(m.x) > m.w * 0.35 || Math.abs(v.x) > 0.5)) {
          hap("tick");
          hideBanner(false, { tx: Math.sign(m.x || v.x) * (m.w + 24), ty: m.y, vx: v.x * 1000, vy: 0, kind: "fling" });
          return;
        }
        if (!cancelled && axis === 2 && (m.y < -28 || v.y < -0.5)) {
          hap("tick");
          hideBanner(false, { tx: 0, ty: -m.off, vx: 0, vy: Math.min(v.y, 0) * 1000, kind: "fling" });
          return;
        }
        if (!cancelled && axis === 2 && g.dy > 40) { hideBanner(true); openTray("nc"); return; }
        m.to(0, 0, axis === 1 ? v.x * 1000 : 0, axis === 2 && m.y < 0 ? v.y * 1000 : 0, "back");
        armBanner();
      },
    });
  });
}

// Its own timeout, or with banners waiting its BANNER_MIN_MS (a critical one stays until acted on all the same).
function armBanner() {
  const b = S.banner;
  if (!b || b.held) return;
  clearTimeout(b.timer);
  clearTimeout(b.pre);
  if (!(b.ms > 0)) return;
  const ms = bannerQ.length ? Math.min(b.ms, Math.max(0, b.at + BANNER_MIN_MS - performance.now())) : b.ms;
  b.timer = setTimeout(() => hideBanner(false), ms);
  b.pre = preHz(ms);
}

// immediate: remove at once and keep the surface (a tray or another banner takes over); waiting banners are dropped
// too (they are in the shade) unless keep. Otherwise the next waiting banner follows once this one is out.
// fling: {tx, ty, vx, vy, kind} where the banner leaves to (a swipe); default: up and out.
function hideBanner(immediate, fling, keep) {
  if (immediate && !keep) bannerQ = [];
  const b = S.banner;
  if (!b) return;
  clearTimeout(b.timer);
  clearTimeout(b.pre);
  S.banner = null;
  const box = $("banners");
  const cur = box.firstElementChild;
  if (immediate) { if (cur && cur._m) cur._m.stop(); box.textContent = ""; if (S.hud) sendRegion(); return; }
  if (!cur) { if (!nextBanner()) maybeHide(); return; }
  if (S.hud) sendRegion();
  const done = () => { if (!S.banner && box.firstElementChild === cur) { box.textContent = ""; if (!nextBanner()) maybeHide(); } };
  const m = cur._m;
  if (!m) { done(); return; }
  const f = fling || { tx: m.x, ty: -m.off, vx: m.vx, vy: Math.min(m.vy, 0), kind: "out" };
  m.to(f.tx, f.ty, f.vx, f.vy, f.kind, done, true);
  setTimeout(done, 1000);           // failsafe: never leave a dead banner holding the surface
}

// ---------- notification center ----------
let renderQueued = false;
const renderNow = () => { if (S.tray) { renderNC(); paintCC(); } };
function scheduleRender() {
  S.ncStale = true;      // the shade is redrawn on the next open even if it is closed now
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; whenStill(renderNow); });
}

const typing = () => document.activeElement && document.activeElement.tagName === "INPUT" && $("nc").contains(document.activeElement);

// The stacks on screen (notif-stacks.js, docs/NOTIFICATIONS.md): apps, and conversations inside an open app.
function groups() {
  return stackModel(S.items, { expanded: S.expanded, gone: S.undo ? S.undo.ids : null });   // gone: cleared, waiting out the Undo
}

// Cards are kept between renders, keyed by id (sweep #128): a notification that changes (a progress update, a new
// message in a thread) replaces only its own card, and a list whose shape is the same is patched in place, so a
// download ticking every second no longer rebuilds 22 cards (about 60 ms each time) and a card under a finger
// is never destroyed by someone else's update. sig: everything a card shows; base: the same without the progress.
const cards = new Map();       // id -> { sw, base, prog }
let lastShape = "";
function cardBase(n, showApp) {
  const ui = (S.panel && S.panel.id === n.id ? "p" + S.panel.kind : "") + (S.reveal && S.reveal.id === n.id ? "r" + S.reveal.side : "");
  return [showApp ? 1 : 0, n.updated, n.time, n.urgency, n.summary, n.body, n.bodyHtml, n.image,
    JSON.stringify(n.actions || []), n.reply ? n.reply.placeholder || "-" : "", n.progress == null ? "" : "#", ui].join("\u0001");
}
function cardFor(n, showApp) {
  const base = cardBase(n, showApp), c = cards.get(n.id);
  if (c && c.base === base) {
    if (c.prog !== n.progress) setProgress(c.sw, n.progress);
    c.prog = n.progress;
    const card = c.sw.querySelector(".card");
    if (card) card.classList.remove("fresh");      // put back in a new list: its pop animation would play again
    return c.sw;
  }
  const sw = cardEl(n, showApp);
  cards.set(n.id, { sw, base, prog: n.progress });
  return sw;
}
function setProgress(sw, v) {
  const f = sw.querySelector(".card > .prog > i");
  if (f && v != null) f.style.width = v + "%";
}
// "Show more" for clamped bodies, on cards not measured yet (data-m). Measure them all first, then add the buttons:
// reading after each insert forced one layout per card (22 cards: most of the 60 ms an open spent here). A card
// with no layout yet (folded inside a closed group) is measured when its group opens.
function addShowMore(root) {
  const todo = [...root.querySelectorAll(".card:not([data-m])")].map((c) => [c, c.querySelector(".c-body")]);
  const clamped = [];
  for (const [c, b] of todo) {
    if (!b) { c.dataset.m = "1"; continue; }
    if (!b.clientHeight) continue;
    c.dataset.m = "1";
    if (b.scrollHeight > b.clientHeight + 2) clamped.push(c);
  }
  for (const c of clamped) {
    const more = el("button", "chip", "Show more");
    more.style.alignSelf = "flex-start";
    more.onclick = () => { c.classList.toggle("exp"); more.textContent = c.classList.contains("exp") ? "Show less" : "Show more"; };
    c.querySelector(".c-body").after(more);
  }
}
let showMoreRaf = 0;
function scheduleShowMore(root) {
  if (showMoreRaf) cancelAnimationFrame(showMoreRaf);
  showMoreRaf = requestAnimationFrame(() => { showMoreRaf = 0; whenStill(() => addShowMore(root)); });
}
// The list's shape: the stacks, their order, open state and the cards on screen, and the muted chips. Same shape: patch cards.
const shapeOf = (gs, off) => stackShape(gs) + "|" + off.map((a) => a.appId + ":" + a.name).join(",");
const mutedApps = () => [...S.apps.values()].filter((a) => !a.allow);

// Renders wait while a finger drags a card or a group head (liveDrags) or a motion owns the list (holdUntil),
// and run when it ends; a drag whose lift never came holds them at most 4 s.
let deferSince = 0, deferTimer = 0;
function renderHeld() {
  const held = liveDrags.size > 0 || performance.now() < S.holdUntil;
  if (!held) { deferSince = 0; return false; }
  if (!deferSince) deferSince = performance.now();
  if (performance.now() - deferSince > 4000) { deferSince = 0; return false; }
  S.dirty = true;
  clearTimeout(deferTimer);
  deferTimer = setTimeout(scheduleRender, liveDrags.size ? 250 : Math.max(16, S.holdUntil - performance.now() + 16));
  return true;
}

function renderNC() {
  if (H.on) { renderHistory(); return; }
  if (typing()) { S.dirty = true; return; }
  if (renderHeld()) return;
  S.dirty = false;
  S.ncStale = false;
  const list = $("nc-list");
  const top = list.firstChild ? list.scrollTop : 0;
  const gs = groups();
  const off = mutedApps();
  $("nc-date").textContent = shadeDate(new Date());
  const dndLabel = S.dnd ? "Do not disturb on" : "Do not disturb";
  if ($("nc-dnd").dataset.label !== dndLabel) {
    $("nc-dnd").dataset.label = dndLabel;
    $("nc-dnd").innerHTML = ICON.moon + "<span></span>";
    $("nc-dnd").lastChild.textContent = dndLabel;
    $("nc-dnd").setAttribute("aria-label", dndLabel);
  }
  $("nc-dnd").setAttribute("aria-pressed", String(S.dnd));
  ncMode(false);
  scheduleFitNcHead();
  const clr = $("nc-clear");
  clr.hidden = !gs.length && !S.undo;
  if (S.undo) { clr.textContent = "Undo"; clr.setAttribute("aria-label", "Undo clear all"); }
  else clr.removeAttribute("aria-label");
  if (S.panel && !S.items.some((n) => n.id === S.panel.id)) S.panel = null;
  if (S.reveal && !S.items.some((n) => n.id === S.reveal.id)) S.reveal = null;
  const shape = shapeOf(gs, off);
  if (shape === lastShape && list.firstChild) {
    // the same groups and cards: only the cards that changed are replaced, where they are
    for (const g of gs) {
      for (const n of visible(g)) {
        const was = (cards.get(n.id) || {}).sw || list.querySelector('.sw[data-id="' + n.id + '"]');
        const sw = cardFor(n, !g.multi);
        if (was && was !== sw && was.isConnected) was.replaceWith(sw);
      }
      const cnt = g.multi && list.querySelector('.grp[data-app="' + CSS.escape(g.appId) + '"] .g-head .count');
      if (cnt) setText(cnt, String(g.items.length));
    }
  } else {
    lastShape = shape;
    list.textContent = "";
    if (!gs.length) {
      const e = el("div", "empty");
      e.innerHTML = ICON.bell;
      e.append(el("div", "", "No notifications"));
      list.append(e);
    }
    for (const g of gs) list.append(groupEl(g, gs.length === 1));
    S.only = gs.length === 1;
    // an app with nothing left to stack forgets that it was open: its next stack starts collapsed
    // (counted from what the phone holds, not from what is drawn: a Clear all waiting out its Undo keeps the open stacks)
    const multi = new Set(stackModel(S.items).filter((g) => g.multi).map((g) => g.appId));
    for (const k of [...S.expanded]) if (!multi.has(k.split(SEP)[0])) S.expanded.delete(k);
    if (off.length) {
      const m = el("div", "", "");
      m.id = "nc-muted";
      m.append(el("span", "", "Turned off:"));
      for (const a of off) {
        const c = el("button", "chip", a.name + "  ×");
        c.setAttribute("aria-label", "Turn notifications from " + a.name + " back on");
        c.onclick = () => setApp(a, { allow: true });
        m.append(c);
      }
      list.append(m);
    }
    // forget the cards that left (their elements go with them)
    const ids = new Set(gs.flatMap((g) => g.items.map((n) => n.id)));
    for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
  }
  scheduleShowMore(list);
  S.fresh.clear();
  list.scrollTop = top;
  if (S.focusReply) {
    const inp = list.querySelector('.card[data-id="' + S.focusReply + '"] input');
    S.focusReply = null;
    if (inp) setTimeout(() => inp.focus(), 280);
  }
}

// The shade's date beside its clock: short, as Pixel's ("Mon, Nov 9"), so the pair stays left of the camera hole
// (sweep #129; the long form ran into it at large text sizes).
const shadeDate = (d) => d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
// Timestamps change every minute: update the text in place so an open panel or a swipe is not disturbed.
// The tick lands just after each minute turns, so the shade's clock changes with the status bar's.
function startTicker() {
  clearTimeout(S.ticker);
  const next = () => { S.ticker = setTimeout(() => { if (S.tray) tickTimes(); next(); }, 60000 - (Date.now() % 60000) + 40); };
  next();
}
function tickTimes() {
  for (const t of $("nc-list").querySelectorAll(".c-time")) {
    const n = S.items.find((x) => x.id === Number(t.dataset.id));
    if (n) t.textContent = ago(n.time);
  }
  const now = new Date();
  $("nc-date").textContent = shadeDate(now);
  setText($("qs-time"), clockText(now));       // the shade's clock at the middle stop and the control center's
  setText($("cc-time"), clockText(now));
  setText($("cc-date"), shadeDate(now)); // #167: short form, the long one was cut off beside the clock
}

// ---- per-app settings (Android 17 style panel inside the card) ----
const DEFAULT_APP = { allow: true, banner: true, haptic: true, lockscreen: true };

async function loadApps() {
  const r = await api("/api/notifications/apps");
  if (!Array.isArray(r)) return;
  S.apps = new Map(r.map((a) => [a.appId, a]));
  refreshPanels();
  if (S.tray === "nc") scheduleRender();
}

// The settings of the app behind a notification (or a settings entry), with defaults until the list arrives.
const appOf = (n) => S.apps.get(n.appId) || { appId: n.appId, name: n.name || n.app, icon: n.icon || "", ...DEFAULT_APP };

// Change settings: update locally at once, send, then take the server's answer (or undo on failure).
function setApp(a, patch) {
  const before = appOf({ appId: a.appId, name: a.name, icon: a.icon });
  S.apps.set(a.appId, { ...before, ...patch });
  hap("click");
  refreshPanels();
  if (S.tray === "nc") scheduleRender();
  api("/api/notifications/app", { appId: a.appId, name: before.name, ...patch }).then((r) => {
    if (r && r.appId === a.appId) S.apps.set(a.appId, r);
    else { S.apps.set(a.appId, before); hap("error"); }
    refreshPanels();
    if (S.tray === "nc") scheduleRender();
  });
}

function closeReveal() {
  const r = S.reveal;
  if (!r) return;
  S.reveal = null;
  const sw = $("nc-list").querySelector('.sw[data-id="' + r.id + '"]');
  if (!sw) return;
  const c = sw.querySelector(".card");
  c.style.transform = "";
  setTimeout(() => { if (!S.reveal || S.reveal.id !== r.id) sw.classList.remove("peek", "l", "r"); }, 230);
}

function closePanel() {
  const p = S.panel;
  if (!p) return;
  S.panel = null;
  const c = $("nc-list").querySelector('.card[data-id="' + p.id + '"]');
  if (c) { c.classList.remove("pan"); const x = c.querySelector(".c-panel"); if (x) x.remove(); }
}

function openPanel(id, kind) {
  const n = S.items.find((x) => x.id === id);
  const c = $("nc-list").querySelector('.card[data-id="' + id + '"]');
  if (!n || !c) return;
  if (S.panel && S.panel.id !== id) closePanel();
  closeReveal();
  S.panel = { id, kind };
  c.classList.add("pan");
  const old = c.querySelector(".c-panel");
  if (old) old.remove();
  c.append(panelEl(n, kind));
  const sw = c.closest(".sw");
  if (sw) setTimeout(() => sw.scrollIntoView({ block: "nearest", behavior: "smooth" }), 30);
}

function refreshPanels() {
  const p = S.panel;
  if (!p || p.kind !== "app") return;
  const c = $("nc-list").querySelector('.card[data-id="' + p.id + '"]');
  const n = S.items.find((x) => x.id === p.id);
  const old = c && c.querySelector(".c-panel");
  if (c && n && old) old.replaceWith(panelEl(n, "app"));
}

function toggleRow(label, hint, on, enabled, fn) {
  const b = el("button", "row");
  b.setAttribute("role", "switch");
  b.setAttribute("aria-checked", String(on));
  b.disabled = !enabled;
  const t = el("span", "row-t");
  t.append(el("span", "row-l", label));
  if (hint) t.append(el("span", "row-h", hint));
  const knob = el("i", "tg" + (on ? " on" : ""));
  b.append(t, knob);
  b.onclick = () => fn(!on);
  return b;
}

function panelEl(n, kind) {
  const p = el("div", "c-panel");
  const head = el("div", "p-head");
  const close = el("button", "p-x");
  close.innerHTML = ICON.x;
  close.setAttribute("aria-label", "Close");
  close.onclick = () => { hap("tap"); closePanel(); };
  if (kind === "snooze") {
    head.append(el("span", "p-name", "Snooze"), close);
    p.append(head);
    const row = el("div", "p-snooze");
    for (const [label, min] of [["15 min", 15], ["1 hour", 60], ["2 hours", 120]]) {
      const b = el("button", "chip", label);
      b.onclick = () => snoozeCard(n, min);
      row.append(b);
    }
    p.append(row);
    return p;
  }
  const a = appOf(n);
  head.append(iconEl({ icon: a.icon, app: a.name }), el("span", "p-name", a.name), close);
  p.append(head);
  const silent = !a.banner && !a.haptic;
  p.append(toggleRow("Allow notifications", "", a.allow, true, (v) => setApp(a, { allow: v })));
  p.append(toggleRow("Pop on screen", "Show a banner over other apps", a.banner, a.allow, (v) => setApp(a, { banner: v })));
  p.append(toggleRow("Vibrate", "", a.haptic, a.allow, (v) => setApp(a, { haptic: v })));
  p.append(toggleRow("Show on lock screen", "", a.lockscreen, a.allow, (v) => setApp(a, { lockscreen: v })));
  const seg = el("div", "seg");
  const dflt = el("button", silent ? "" : "on", "Default");
  const sil = el("button", silent ? "on" : "", "Silent");
  dflt.disabled = sil.disabled = !a.allow;
  dflt.onclick = () => { if (silent) setApp(a, { banner: true, haptic: true }); };
  sil.onclick = () => { if (!silent) setApp(a, { banner: false, haptic: false }); };
  seg.append(dflt, sil);
  p.append(seg);
  const more = el("button", "p-more", "More settings");
  more.onclick = () => { hap("tap"); closeTray(); api("/api/notifications/settings", { appId: a.appId }); };
  p.append(more);
  return p;
}

function snoozeCard(n, minutes) {
  hap("tap");
  const sw = $("nc-list").querySelector('.sw[data-id="' + n.id + '"]');
  S.panel = null;
  if (sw) collapseCard(sw, 1, n);
  api("/api/notifications/snooze", { id: n.id, minutes });
}

// ---- groups and cards ----
// A stack's "+N": what is behind its newest card. Not a button: the card it sits on takes the tap.
function morePill(more) {
  const p = el("span", "stack-more", "+" + more);
  p.setAttribute("aria-hidden", "true");
  return p;
}
// only: the one group in the list, open with nothing to collapse to. Only the cards on screen are built: a collapsed
// stack is its newest card, the rest are made when it opens.
function groupEl(g, only) {
  const grp = el("div", "grp" + (g.multi ? " multi" : "") + (g.open ? " open" : ""));
  grp.dataset.app = g.appId;
  if (g.multi) {
    const head = el("div", "g-head");
    head.dataset.part = "notification-group";      // mod hook (docs/MODS.md)
    head.append(iconEl(g.items[0]), el("span", "g-name", g.app), el("span", "count", String(g.items.length)));
    const chev = el("button", "chev"); chev.innerHTML = ICON.chev;
    chev.setAttribute("aria-label", (g.open ? "Collapse " : "Expand ") + g.app); chev.setAttribute("aria-expanded", String(g.open));
    if (only) chev.hidden = true;
    const gear = el("button", "gear"); gear.innerHTML = ICON.gear; gear.setAttribute("aria-label", g.app + " notification settings");
    gear.onclick = (e) => { e.stopPropagation(); hap("tap"); openPanel(g.items[0].id, "app"); };
    const clr = el("button", "clr", ""); clr.innerHTML = ICON.x; clr.setAttribute("aria-label", "Clear " + g.app);
    clr.onclick = (e) => { e.stopPropagation(); hap("thud"); clearApp(g.appId); };
    head.append(chev, gear, clr);
    head.addEventListener("click", (e) => { if (!e.target.closest("button.gear, button.clr") && !only) restack(g.key); });
    drag(head, { filter: (e) => !e.target.closest("button"), long: () => { hap("press"); openPanel(g.items[0].id, "app"); } });
    grp.append(head);
  }
  const items = el("div", "g-items" + (g.more ? " stk" : ""));
  for (const r of g.rows) {
    if (r.kind === "card") { items.append(cardFor(r.n, !g.multi)); continue; }
    const thr = el("div", "thr" + (r.open ? " open" : " stk"));
    thr.dataset.k = r.key;
    if (r.open) {
      // an open conversation: a line with its name that folds it back
      const less = el("button", "thr-head");
      less.append(el("span", "thr-name", r.title), el("span", "count", String(r.items.length)));
      const ch = el("i", "thr-chev"); ch.innerHTML = ICON.chev; less.append(ch);
      less.setAttribute("aria-label", "Collapse " + r.title); less.setAttribute("aria-expanded", "true");
      // (the line appears under the finger that opened the conversation: the click of that same tap is not for it)
      less.onclick = () => { if (performance.now() - S.stackedAt > 400) restack(r.key); };
      thr.append(less);
    }
    for (const n of r.cards) thr.append(cardFor(n, false));
    if (r.more) thr.append(morePill(r.more));
    items.append(thr);
  }
  if (g.more) items.append(morePill(g.more));
  grp.append(items);
  return grp;
}

// Open or fold a stack (an app's group, or a conversation in it) where it is: only that group's element is rebuilt,
// from cards that are kept, so the list does not scroll or redraw. The rows after it move from where they were to
// where they land with a transform (FLIP); the positions are read before anything is written and, after it, in a
// ResizeObserver, which runs once layout is done, so no layout is forced. New cards settle in over the same time.
// One line per open or fold for perf (as "tray spring"): frames drawn while the motion runs, the wait from the tap to
// the first frame (the rebuild), the longest gap after it and how many frames came later than 12.5 ms (120 Hz is 8.3).
function stackStat(tag, ms) {
  const t0 = performance.now();
  let prev = t0, n = 0, first = 0, max = 0, late = 0;
  const f = () => {
    const now = performance.now(), g = now - prev;
    prev = now;
    if (!n) first = g; else { if (g > max) max = g; if (g > 12.5) late++; }
    n++;
    if (now - t0 < ms) requestAnimationFrame(f);
    else console.log(tag + ": " + n + " frames " + Math.round(now - t0) + " ms first " + first.toFixed(1) + " gap max " + max.toFixed(1) + " late " + late);
  };
  requestAnimationFrame(f);
}
const FLIP_MS = 220, FLIP_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
function restack(key) {
  const appId = key.split(SEP)[0], list = $("nc-list");
  const old = [...list.children].find((x) => x.dataset && x.dataset.app === appId);
  hap("tick");
  S.stackedAt = performance.now();
  if (S.expanded.has(key)) S.expanded.delete(key); else S.expanded.add(key);
  const gs = groups(), g = gs.find((x) => x.appId === appId);
  if (!old || !g || gs.length === 1 !== !!S.only) { lastShape = ""; renderNC(); return; }
  closeReveal();
  if (S.panel) closePanel();
  const anim = !reduced();
  const was = new Map();
  if (anim) {
    for (const x of old.querySelectorAll(".sw, .thr-head")) was.set(x, x.getBoundingClientRect().top);
    for (let x = old.nextElementSibling; x; x = x.nextElementSibling) was.set(x, x.getBoundingClientRect().top);
  }
  const grp = groupEl(g, !!S.only);
  old.replaceWith(grp);
  lastShape = shapeOf(gs, mutedApps());
  scheduleShowMore(grp);
  if (!anim) return;
  fastHz(500);
  stackStat("stack " + (S.expanded.has(key) ? "open" : "fold"), FLIP_MS + 40);
  S.holdUntil = Math.max(S.holdUntil, performance.now() + FLIP_MS + 40);     // a render now would cut the motion short
  let i = 0;
  for (const sw of grp.querySelectorAll(".sw")) {
    if (was.has(sw)) continue;
    sw.animate([{ opacity: 0, transform: "translate3d(0," + (-14 * uPx()) + "px,0) scale(0.97)" }, { opacity: 1, transform: "none" }],
      { duration: FLIP_MS, delay: Math.min(i++, 5) * 22, easing: FLIP_EASE, fill: "backwards" });
  }
  const ro = new ResizeObserver(() => {
    ro.disconnect();
    for (const [x, top] of was) {
      if (!x.isConnected) continue;
      const d = top - x.getBoundingClientRect().top;
      if (Math.abs(d) > 0.5) x.animate([{ transform: "translate3d(0," + d + "px,0)" }, { transform: "none" }], { duration: FLIP_MS, easing: FLIP_EASE });
    }
  });
  ro.observe(grp);
}

// A card sits in a .sw wrapper: the buttons revealed by a partial swipe (settings, snooze) are
// behind it. Swipe far or flick to dismiss, swipe a little to reveal, long press for the app panel.
function cardEl(n, showApp) {
  const sw = el("div", "sw");
  sw.dataset.id = n.id;
  const bg = el("div", "sw-bg");
  const btns = el("div", "sw-acts");
  const gear = el("button", "", ""); gear.innerHTML = ICON.gear; gear.setAttribute("aria-label", "Notification settings");
  const zz = el("button", "", ""); zz.innerHTML = ICON.clock; zz.setAttribute("aria-label", "Snooze");
  gear.onclick = () => { hap("tap"); openPanel(n.id, "app"); };
  zz.onclick = () => { hap("tap"); openPanel(n.id, "snooze"); };
  btns.append(gear, zz);
  bg.append(btns);
  const c = body(n, { showApp, banner: false });
  c.dataset.id = n.id;
  sw.append(bg, c);
  if (S.fresh.has(n.id)) c.classList.add("fresh");
  if (n.actions.length) {
    const acts = el("div", "c-acts");
    for (const a of n.actions) { const b = el("button", "", a.label); b.onclick = () => { hap("tap"); act(n, a.key); }; acts.append(b); }
    c.append(acts);
  }
  if (n.reply) {
    const form = el("form", "c-reply");
    const inp = el("input");
    inp.type = "text"; inp.placeholder = n.reply.placeholder; inp.enterKeyHint = "send"; inp.autocomplete = "off";
    inp.value = S.drafts.get(n.id) || "";
    inp.setAttribute("aria-label", n.reply.placeholder || "Reply");
    inp.addEventListener("input", () => { if (inp.value) S.drafts.set(n.id, inp.value); else S.drafts.delete(n.id); form.classList.remove("err"); });
    const send = el("button"); send.type = "submit"; send.innerHTML = ICON.send; send.setAttribute("aria-label", "Send");
    const note = el("div", "c-reply-err", "Not sent. Tap send to try again.");
    note.setAttribute("role", "status");
    form.append(inp, send, note);
    // The text stays in the field until the reply is sent: a failed send (the app gone, the server
    // down) keeps it, says so and lets the owner send again (sweep #128; before, it was cleared first).
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = inp.value.trim();
      if (!text || form.classList.contains("sending")) return;
      hap("tap");
      form.classList.add("sending");
      form.classList.remove("err");
      const r = await api("/api/notifications/reply", { id: n.id, text });
      form.classList.remove("sending");
      if (!r || r.ok === false || r.error) {
        hap("error");
        form.classList.add("err");
        return;
      }
      S.drafts.delete(n.id);
      if (inp.value.trim() === text) inp.value = "";
      inp.blur();
    };
    inp.addEventListener("focus", () => {
      $("nc-list").style.paddingBottom = "46vh";
      setTimeout(() => c.scrollIntoView({ block: "center", behavior: "smooth" }), 260);
    });
    inp.addEventListener("blur", () => { $("nc-list").style.paddingBottom = ""; if (S.dirty) scheduleRender(); });
    c.append(form);
  }
  if (S.panel && S.panel.id === n.id) { c.classList.add("pan"); c.append(panelEl(n, S.panel.kind)); }
  if (S.reveal && S.reveal.id === n.id) { sw.classList.add("peek", S.reveal.side > 0 ? "l" : "r"); c.style.transform = "translateX(" + S.reveal.side * revWidth(sw) + "px)"; }

  let marked = 0;         // threshold crossed in this drag: 0 none, 1 reveal, 2 dismiss (tick once per crossing)
  // Smooth swipe (owner 2026-11-25, "janky"): one style write per frame (pointer events can come faster than frames),
  // translate3d so the card stays on its own layer, the panel held at 120 Hz while the finger is on it, and the release
  // speed measured over the last moves (not the whole drag) so a flick flies off as fast as it was thrown.
  let frame = 0, pend = null;
  const paint = () => {
    frame = 0;
    if (!pend) return;
    const { x, op } = pend; pend = null;
    c.style.transform = "translate3d(" + x + "px,0,0)";
    c.style.opacity = op;
  };
  drag(c, {
    filter: (e) => !e.target.closest("button,input,a,.c-panel"),
    long: () => { hap("press"); openPanel(n.id, "app"); },
    start() { marked = 0; },
    move(g2) {
      if (!g2.horiz && Math.abs(g2.dx) > 10 && Math.abs(g2.dx) > Math.abs(g2.dy) * 1.3) {
        g2.rw = revWidth(sw);
        g2.cw = c.offsetWidth || 1;
        g2.base = S.reveal && S.reveal.id === n.id ? S.reveal.side * g2.rw : 0;
        g2.horiz = true;
        c.classList.add("drag");
        fastHz(1500);
      }
      if (!g2.horiz) return;
      const now = performance.now();
      if (g2.lt != null && now - g2.lt > 4) { const v = (g2.dx - g2.lx) / (now - g2.lt); g2.vx = g2.vx == null ? v : g2.vx * 0.4 + v * 0.6; }
      g2.lx = g2.dx; g2.lt = now;
      if (now > fastUntil - 400) fastHz(1500);
      const x = g2.base + g2.dx, rw = g2.rw, cw = g2.cw;
      sw.classList.add("peek");
      sw.classList.toggle("l", x > 0);
      sw.classList.toggle("r", x < 0);
      pend = { x, op: String(1 - Math.min(0.7, Math.max(0, Math.abs(x) - rw) / cw)) };
      if (!frame) frame = requestAnimationFrame(paint);
      // Two thresholds, each with a tick: past half the buttons a release reveals them; past 40% of
      // the card a release dismisses it (the buttons give way and the card dims, so it shows).
      const far = Math.abs(x) > cw * 0.4;
      const past = far ? 2 : Math.abs(x) > rw * 0.5 ? 1 : 0;
      if (past !== marked) { marked = past; hap("tick"); sw.classList.toggle("far", far); }
    },
    end(g2, cancelled) {
      const rev = S.reveal && S.reveal.id === n.id ? S.reveal : null;
      if (!g2.horiz && !rev) {
        if (!g2.moved && !cancelled && !g2.longed) { if (S.panel) { closeReveal(); return; } tapCard(n); }
        return;
      }
      const rw = g2.rw != null ? g2.rw : revWidth(sw);
      const cw = g2.cw != null ? g2.cw : (c.offsetWidth || 1);
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      paint();       // the last move, so the release starts from where the finger was
      c.classList.remove("drag");
      sw.classList.remove("far");
      const x = (rev ? rev.side * rw : 0) + g2.dx;
      const vx = g2.vx != null ? g2.vx : g2.dx / Math.max(1, g2.dt);
      // A flick toward the side it moves (not a flick back) dismisses too.
      const flick = Math.abs(vx) > 0.6 && Math.abs(g2.dx) > 40 && Math.sign(vx) === Math.sign(x);
      const far = marked === 2 || Math.abs(x) > cw * 0.4 || flick;
      if (g2.horiz && !cancelled && far) { dismissCard(sw, n, Math.sign(x), vx); return; }
      c.style.opacity = "";
      if (g2.horiz && !cancelled && Math.abs(x) > rw * 0.5) {
        S.reveal = { id: n.id, side: Math.sign(x) };
        c.style.transform = "translate3d(" + S.reveal.side * rw + "px,0,0)";
        return;
      }
      if (g2.horiz || rev) {
        if (rev) S.reveal = null;
        c.style.transform = "";
        setTimeout(() => { if (!S.reveal || S.reveal.id !== n.id) sw.classList.remove("peek", "l", "r"); }, 230);
      }
      if (!g2.moved && !cancelled && !g2.longed) { if (rev || S.panel) { closeReveal(); return; } tapCard(n); }
    },
  });
  return sw;
}
// A tap on a card: the newest card of a collapsed stack opens the stack (Android), any other opens its notification.
function tapCard(n) {
  const t = tapAction(groups(), n.id);
  if (t.do === "expand") restack(t.key); else openNotif(n.id);
}

const revWidth = (sw) => { const a = sw.querySelector(".sw-acts"); return a ? a.offsetWidth + 2 * (parseFloat(getComputedStyle(a).paddingLeft) || 0) : 120; };

// Slide a card away and close up the gap. dir is the side it leaves on; vx the release speed (px/ms, from the drag).
// 8.2 (owner: "janky"): the card flies on from where the finger let go, as fast as it was thrown (110 to 220 ms); then
// the gap closes as a FLIP: the card (or its stack, or its whole group when nothing else is left in it) leaves the flow
// at once and everything below starts where it was and slides up, on transforms only. Before, the card's max-height,
// padding and margins were animated, which laid the whole list out again on every frame, and the list was rebuilt at
// 360 ms whether or not the motion had finished.
const CLOSE_MS = 210;
function collapseCard(sw, dir, n, ids, vx) {
  const c = sw.querySelector(".card"), list = $("nc-list");
  const anim = !reduced();
  fastHz(900);
  sw.classList.add("peek", dir > 0 ? "l" : "r");
  const m = /translate(?:3d|X)?\(\s*(-?[\d.]+)px/.exec(c.style.transform || "");
  const x0 = m ? parseFloat(m[1]) : 0, w = c.offsetWidth || 1, to = dir * w * 1.08;
  const speed = Math.min(4, Math.max(1.3, Math.abs(vx || 0)));
  const fly = anim ? Math.round(Math.min(220, Math.max(110, Math.abs(to - x0) / speed))) : 0;
  c.style.transition = anim ? "transform " + fly + "ms cubic-bezier(0.22, 0.9, 0.32, 1), opacity " + fly + "ms linear" : "none";
  c.style.transform = "translate3d(" + to + "px,0,0)";
  c.style.opacity = "0";
  S.holdUntil = Math.max(S.holdUntil, performance.now() + fly + CLOSE_MS + 80);     // an update now would cut the motion short
  const drop = () => { S.items = S.items.filter((x) => (ids ? !ids.has(x.id) : x.id !== n.id)); };
  setTimeout(() => {
    let box = (ids && sw.closest(".stk")) || sw;
    const grp = sw.closest(".grp");
    if (grp && [...grp.querySelectorAll(".sw")].every((x) => box.contains(x))) box = grp;
    if (!box.isConnected || !anim) { drop(); S.holdUntil = 0; scheduleRender(); return; }
    const movers = [];
    for (let node = box; node && node !== list && list.contains(node); node = node.parentElement)
      for (let s = node.nextElementSibling; s; s = s.nextElementSibling) movers.push(s);
    const before = movers.map((e) => e.getBoundingClientRect().top);
    box.style.display = "none";
    drop();
    movers.forEach((e, i) => {
      const d = before[i] - e.getBoundingClientRect().top;
      if (Math.abs(d) > 0.5) e.animate([{ transform: "translate3d(0," + d + "px,0)" }, { transform: "translate3d(0,0,0)" }], { duration: CLOSE_MS, easing: FLIP_EASE });
    });
    setTimeout(() => { S.holdUntil = 0; scheduleRender(); }, CLOSE_MS + 30);
  }, fly);
}

// A swipe on the newest card of a collapsed stack dismisses the stack (its ids: one that arrives meanwhile stays).
function dismissCard(sw, n, dir, vx) {
  hap("tick");
  if (S.reveal && S.reveal.id === n.id) S.reveal = null;
  const t = swipeTargets(groups(), n.id);
  if (t.ids.length > 1) {
    const ids = new Set(t.ids), box = sw.closest(".stk");
    if (box) box.classList.add("leaving");          // the edges behind the card go with it
    collapseCard(sw, dir || 1, n, ids, vx);
    api("/api/notifications/clear", { ids: t.ids });
    return;
  }
  collapseCard(sw, dir || 1, n, null, vx);
  api("/api/notifications/dismiss", { id: n.id });
}

// Clear one app's group: it slides out to the right like a dismissed card, the gap closes, then the list renders.
function clearApp(appId) {
  S.items = S.items.filter((n) => n.appId !== appId);
  api("/api/notifications/clear", { appId });
  const g = [...$("nc-list").querySelectorAll(".grp")].find((x) => x.dataset.app === appId);
  if (!g || reduced()) { renderNC(); return; }
  S.holdUntil = Math.max(S.holdUntil, performance.now() + 460);
  g.style.height = g.offsetHeight + "px";
  g.style.transition = "transform 220ms var(--ease), opacity 200ms";
  g.style.transform = "translate3d(110%,0,0)";
  g.style.opacity = "0";
  setTimeout(() => {
    g.style.transition = "height 200ms var(--ease), margin 200ms var(--ease)";
    g.style.height = "0px";
    g.style.marginTop = g.style.marginBottom = "0px";
  }, 200);
  setTimeout(() => { S.holdUntil = 0; renderNC(); }, 440);
}

// Links in a notification open in the browser, never inside this surface.
$("nc-list").addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href");
  if (href && /^https?:/i.test(href)) { api("/api/open", { url: href }); closeTray(); }
});
// A touch anywhere else puts a revealed card back.
$("nc-list").addEventListener("pointerdown", (e) => {
  if (S.reveal && !e.target.closest('.sw[data-id="' + S.reveal.id + '"]')) closeReveal();
}, true);
$("nc-list").addEventListener("scroll", () => { if (S.reveal) closeReveal(); }, { passive: true });

// Clear all: the cards on screen slide out to the right one after another (transform and opacity,
// the card's own transition), then the list empties.
// Clear all has an Undo (sweep #128): the cards go at once, the pill turns into Undo for 5 s, and only then does the
// server clear them (closing the shade or opening History ends the wait early). Notifications that arrive in
// the meantime are not part of it: they show, and the clear then dismisses only the cleared ones.
const UNDO_MS = 5000;
$("nc-clear").onclick = () => {
  if (H.on) { clearHistory(); return; }
  if (S.undo) { undoClear(); return; }
  hap("thud");
  S.panel = null; S.reveal = null;
  const ids = new Set(S.items.map((n) => n.id));
  const list = $("nc-list"), top = list.scrollTop, bottom = top + list.clientHeight;
  const shown = [...list.querySelectorAll(".grp")].filter((g) => g.offsetTop < bottom && g.offsetTop + g.offsetHeight > top).slice(0, 8);
  shown.forEach((g, i) => { g.style.transition = "transform 220ms var(--ease) " + i * 35 + "ms, opacity 200ms " + i * 35 + "ms"; g.style.transform = "translate3d(110%,0,0)"; g.style.opacity = "0"; });
  const wait = shown.length ? 230 + shown.length * 35 : 0;
  S.holdUntil = performance.now() + wait;
  S.undo = { ids, timer: setTimeout(commitClear, UNDO_MS + wait) };
  setTimeout(() => { S.holdUntil = 0; renderNC(); }, wait);
};
function undoClear() {
  if (!S.undo) return;
  hap("tap");
  clearTimeout(S.undo.timer);
  S.undo = null;
  lastShape = "";
  renderNC();
}
function commitClear() {
  const u = S.undo;
  if (!u) return;
  clearTimeout(u.timer);
  S.undo = null;
  // nothing new came in: one clear, as before; otherwise only the cleared ones go
  if (S.items.every((n) => u.ids.has(n.id))) api("/api/notifications/clear", {});
  else for (const id of u.ids) api("/api/notifications/dismiss", { id });
  S.items = S.items.filter((n) => !u.ids.has(n.id));
  if (S.tray === "nc") renderNC(); else scheduleRender();
}
document.addEventListener("visibilitychange", () => { if (document.hidden) commitClear(); });
$("nc-dnd").onclick = () => { hap("click"); S.dnd = !S.dnd; renderNC(); api("/api/notifications/dnd", { on: S.dnd }); };
$("nc-manage").onclick = () => { hap("tap"); openSettings("notifications"); };

// ---------- notification history (ui lane, board #72, parity B04) ----------
// History next to Manage at the foot of the shade (Android 16): what was dismissed, cleared or opened, newest first,
// in days (Today, Yesterday, Mon, Oct 19), from phone-notifyd's history (GET /api/notifications/history, 200 at most,
// kept in its state file). While it shows, the header says History with Clear (POST, at once, as Clear all) and Done;
// a card's tap shows all of its text. Done goes back to the notifications, and the next pull of the shade starts there. Nothing loads until it opens.
const H = { on: false, items: null, seq: 0 };
function ncMode(hist) {
  const h1 = $("nc-head").querySelector("h1");
  const t = hist ? "History" : "Notifications";
  if (h1 && h1.textContent !== t) h1.textContent = t;
  $("nc-dnd").hidden = hist;
  $("nc-hdone").hidden = !hist;
  $("nc-history").hidden = hist;
  $("nc-clear").textContent = hist ? "Clear" : "Clear all";
  $("nc").classList.toggle("hist", !!hist);      // the heading shows only in History (Pixel's shade has none, overlay.css)
}
async function openHistory() {
  hap("tap");
  commitClear();          // History lists what was cleared, so the clear happens first
  H.on = true; H.items = null; S.panel = null; S.reveal = null;
  const seq = ++H.seq;
  renderHistory();
  const r = await api("/api/notifications/history");
  if (!H.on || seq !== H.seq) return;
  H.items = r && Array.isArray(r.history) ? r.history : [];
  renderHistory();
}
function closeHistory() {
  if (!H.on) return;
  H.on = false; H.items = null; H.seq++;
  renderNC();
}
function dayLabel(t) {
  const d = new Date(t), n = new Date(), y = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
  if (d.toDateString() === n.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === n.getFullYear() ? undefined : "numeric" });
}
function renderHistory() {
  const list = $("nc-list");
  list.textContent = "";
  lastShape = "";          // the notifications list is gone: the next renderNC builds it whole
  ncMode(true);
  scheduleFitNcHead();
  $("nc-clear").hidden = !(H.items && H.items.length);
  if (!H.items) return;
  if (!H.items.length) {
    const e = el("div", "empty");
    e.innerHTML = ICON.bell;
    e.append(el("div", "", "No history yet"), el("div", "h-note", "Notifications you dismiss, clear or open stay here, the last 200."));
    list.append(e);
    return;
  }
  let day = "";
  for (const n of H.items) {
    const t = n.closedAt || n.updated || n.time;
    const dl = dayLabel(t);
    if (dl !== day) { day = dl; list.append(el("div", "h-day", dl)); }
    const c = body(n, { showApp: true, banner: false });
    c.classList.add("hist");
    const tm = c.querySelector(".c-time");
    if (tm) { tm.textContent = timeText(n.time); delete tm.dataset.id; }
    c.onclick = (e) => { if (e.target.closest("a")) return; c.classList.toggle("exp"); };
    list.append(c);
  }
}
async function clearHistory() {
  hap("thud");
  const r = await api("/api/notifications/history", {});
  if (r && r.ok === false) return;
  H.items = [];
  renderHistory();
}
$("nc-history").onclick = openHistory;
// Pixel's end of the list (owner 2026-11-08): "Clear all" as a pill in the middle of the footer, History on its left and
// Manage on its right as round icon buttons (their names stay as the accessible labels).
{
  const links = $("nc-foot").querySelector(".nc-links"), clr = $("nc-clear"), hb = $("nc-history"), mb = $("nc-manage");
  hb.setAttribute("aria-label", "Notification history"); hb.innerHTML = ICON.clock; hb.classList.add("nc-ib");
  mb.setAttribute("aria-label", "Manage notifications"); mb.innerHTML = ICON.gear; mb.classList.add("nc-ib");
  clr.classList.add("nc-clearall");
  links.replaceChildren(hb, clr, mb);
}
$("nc-hdone").onclick = () => { hap("tap"); closeHistory(); };

// ---------- control center ----------
// Layout (after iOS 26 and Android 16): a header (clock, battery, edit, settings), the media player
// while something plays (MPRIS), a grid of tiles the owner arranges, then the brightness and volume
// sliders. A tile is large (two columns: icon, name, state, and a chevron to its Settings page) or
// small (one column: icon and name). On is the accent fill, off the plain surface. Long press opens
// the tile's Settings page. The pencil starts edit mode: drag to move, tap to change the size, the
// minus hides a tile, the "Add tiles" pool below brings one back. The layout is kept in the overlay
// page's localStorage as "ov.ccLayout" {tiles: [[id, "l"|"s"]], hidden: [id]}.
const SIZES = ["small", "default", "large", "larger", "largest"];      // shell/appearance.mjs SCALES (2026-11-18)
const SIZE_LABEL = { small: "Small", default: "Default", large: "Large", larger: "Larger", largest: "Largest" };
let ccRefresh = 0;

function openSettings(section) {
  closeTray();
  api("/api/navigate", { view: "settings", section });
}
function openApp(app) {
  closeTray();
  api("/api/navigate", { view: "app", app });
}

// Optimistic update: change the local state at once, hold it against stale reads for a
// moment, send, then re-read the truth a few times (the radios take a while to settle).
// holds: [[key, sub, value]]; sub is a field of an object (wifi.on) or null for a plain value.
function holdValues(holds) {
  for (const [key, sub, val] of holds) S.hold[key + "." + (sub || "")] = { key, sub, val, until: performance.now() + (holds.long ? 6000 : 2500) };
}
function applyHolds(c) {
  const now = performance.now();
  for (const k of Object.keys(S.hold)) {
    const h = S.hold[k];
    if (now > h.until) { delete S.hold[k]; continue; }
    if (h.sub) c[h.key] = { ...(c[h.key] || {}), [h.sub]: h.val }; else c[h.key] = h.val;
  }
}
async function change(patch, call, holds, opts = {}) {
  hap(opts.haptic || "click");
  Object.assign(S.cc, patch);
  const hv = holds || Object.keys(patch).map((k) => [k, null, patch[k]]);
  if (opts.long) hv.long = true;
  holdValues(hv);
  paintCC();
  const r = await call();
  if (r && r.ok === false) {
    hap("error");
    for (const [key, sub] of hv) delete S.hold[key + "." + (sub || "")];    // the server said no: show the truth
  }
  for (const ms of opts.long ? [900, 3000, 7000] : [500, 2000, 5000]) setTimeout(refreshCC, ms);
}

// tile id -> {icon, label, short?, page? (Settings section for long press and the chevron),
// on(c), sub(c), tap(c), long(c)?, busy(c)?, avail(c)? (shown only when true), action? (not a switch)}
const onOff = (v) => (v ? "On" : "Off");
const SOUND_NAME = { ring: "Ring", vibrate: "Vibrate", silent: "Silent" }, SOUND_NEXT = { ring: "vibrate", vibrate: "silent", silent: "ring" };
const TILES = {
  wifi: { icon: ICON.wifi, label: "Wi-Fi", page: "wifi", on: (c) => c.wifi && c.wifi.on, sub: (c) => (c.wifi ? (c.wifi.on ? c.wifi.ssid || "Not connected" : "Off") : ""),
    tap: (c) => { const on = !c.wifi.on; change({ wifi: { ...c.wifi, on, ssid: on ? c.wifi.ssid : null } }, () => api("/api/wifi/power", { on }), [["wifi", "on", on]]); } },
  bluetooth: { icon: ICON.bt, label: "Bluetooth", page: "bluetooth", on: (c) => c.bluetooth && c.bluetooth.on, sub: (c) => (c.bluetooth ? (c.bluetooth.on ? c.bluetooth.device || "On" : "Off") : ""),
    tap: (c) => { const on = !c.bluetooth.on; change({ bluetooth: { ...c.bluetooth, on, device: on ? c.bluetooth.device : null } }, () => api("/api/bluetooth/power", { on }), [["bluetooth", "on", on]]); } },
  cellular: { icon: ICON.cell, label: "Cellular", on: (c) => c.cellular && c.cellular.on, busy: (c) => c.cellular && c.cellular.busy,
    sub: (c) => (c.cellular && c.cellular.busy ? (c.cellular.busy === "starting" ? "Starting..." : "Stopping...") : onOff(c.cellular && c.cellular.on)),
    // The route answers at once; the modem needs about 15 s and reports through a controls event.
    tap: (c) => { if (c.cellular.busy) return; const on = !c.cellular.on; change({ cellular: { ...c.cellular, on, busy: on ? "starting" : "stopping" } }, () => api("/api/controls/cellular", { on }), [["cellular", "busy", on ? "starting" : "stopping"]]); } },
  // Airplane mode (board #73): the radios that were on go off and come back after; the glyph is a raster mask (gl/plane.png)
  airplane: { icon: '<i class="rgl" style="--m:url(gl/plane.png)"></i>', label: "Airplane mode", on: (c) => !!c.airplane, sub: (c) => onOff(c.airplane),
    tap: (c) => {
      const on = !c.airplane;
      const radios = on ? { wifi: { ...(c.wifi || {}), on: false, ssid: null }, bluetooth: { ...(c.bluetooth || {}), on: false, device: null } } : {};
      change({ airplane: on, ...radios }, () => api("/api/controls/airplane", { on }), [["airplane", null, on], ...(on ? [["wifi", "on", false], ["bluetooth", "on", false]] : [])], { long: true });
    } },
  // With a Focus on (board #76) the tile says which ("Sleep"); a tap turns it off, as it turns Do Not Disturb off
  // #167: "Focus" as on iOS (the long name was cut to "Do not di..."); the line under it names the mode when on
  dnd: { icon: ICON.moon, label: "Focus", page: "notifications", on: () => S.dnd, sub: (c) => (!S.dnd ? "Off" : c.focus && c.focus.name && c.focus.active !== "dnd" ? c.focus.name : "Do not disturb"),
    tap: () => { S.dnd = !S.dnd; change({ dnd: S.dnd }, () => api("/api/notifications/dnd", { on: S.dnd })); renderNC(); } },
  flashlight: { icon: ICON.flash, label: "Flashlight", avail: (c) => !!c.flashlight, on: (c) => c.flashlight && c.flashlight.on, sub: (c) => onOff(c.flashlight && c.flashlight.on),
    tap: (c) => { const on = !c.flashlight.on; change({ flashlight: { on } }, () => api("/api/controls/flashlight", { on }), [["flashlight", "on", on]]); } },
  rotate: { icon: ICON.rotate, label: "Rotation lock", page: "display", on: (c) => c.autoRotate === false, sub: (c) => (c.autoRotate === false ? "Portrait" : "Auto"),
    tap: (c) => { const autoRotate = c.autoRotate === false; change({ autoRotate }, () => api("/api/display", { autoRotate })); } },
  // #183: the ringer mode, as Android's Sound tile and iOS's ring switch: a tap cycles Ring, Vibrate, Silent (the same three
  // as Settings > Sound, POST /api/sounds {mode}); media volume is the slider's business. The id stays "mute" so saved layouts keep it.
  mute: { icon: ICON.bell, glyph: (c) => (c.sound === "silent" ? ICON.bellOff : c.sound === "vibrate" ? ICON.vibrate : ICON.bell), label: "Sound", page: "sound",
    avail: (c) => !!c.sound, on: (c) => c.sound === "vibrate" || c.sound === "silent", sub: (c) => SOUND_NAME[c.sound] || "Ring",
    tap: (c) => { const mode = SOUND_NEXT[c.sound] || "vibrate"; change({ sound: mode }, () => api("/api/sounds", { mode }), [["sound", null, mode]], { haptic: mode === "vibrate" ? "notify" : "click" }); } },
  saver: { icon: ICON.leaf, label: "Battery saver", page: "battery", on: (c) => !!c.saver, sub: (c) => onOff(c.saver),
    tap: (c) => { const saver = !c.saver; change({ saver }, () => api("/api/power", { saver })); } },
  nightlight: { icon: ICON.night, label: "Night light", page: "display", avail: (c) => !!(c.nightlight && c.nightlight.installed), on: (c) => !!(c.nightlight && c.nightlight.on),
    sub: (c) => (c.nightlight && c.nightlight.on ? "On" : c.nightlight && c.nightlight.schedule ? "Scheduled" : "Off"),
    tap: (c) => { const on = !c.nightlight.on; change({ nightlight: { ...c.nightlight, on } }, () => api("/api/nightlight", { on }), [["nightlight", "on", on]]); } },
  location: { icon: ICON.pin, label: "Location", page: "location", avail: (c) => !!c.location, on: (c) => !!(c.location && c.location.enabled), sub: (c) => onOff(c.location && c.location.enabled),
    tap: (c) => { const enabled = !c.location.enabled; change({ location: { ...c.location, enabled } }, () => api("/api/location", { enabled }), [["location", "enabled", enabled]]); } },
  autobright: { icon: ICON.auto, label: "Auto brightness", page: "display", on: (c) => c.autoBrightness, sub: (c) => onOff(c.autoBrightness),
    tap: (c) => { const autoBrightness = !c.autoBrightness; change({ autoBrightness }, () => api("/api/display", { autoBrightness })); } },
  // Dark mode: the From wallpaper theme switches its own light and dark palettes; other themes go to
  // the light theme and back to the last dark one.
  theme: { icon: ICON.theme, label: "Dark mode", page: "appearance", avail: (c) => !!c.appearance, on: (c) => !!(c.appearance && c.appearance.dark), sub: (c) => onOff(c.appearance && c.appearance.dark),
    tap: (c) => {
      const a = c.appearance;
      if (!a) return;
      if (a.theme === "dynamic") {
        const dynamicMode = a.dark ? "light" : "dark";
        change({ appearance: { ...a, dark: !a.dark } }, () => api("/api/appearance", { dynamicMode }), [["appearance", "dark", !a.dark]], { long: true });
        return;
      }
      let target;
      if (a.dark) { store("ov.lastDark", a.theme); target = a.lightId; } else target = store("ov.lastDark") || a.darkId;
      if (!target) return;
      change({ appearance: { ...a, dark: !a.dark } }, () => api("/api/appearance", { theme: target }), [["appearance", "dark", !a.dark]], { long: true });
    } },
  size: { icon: ICON.size, label: "Display size", page: "display", action: true, on: () => false, sub: (c) => SIZE_LABEL[(c.appearance && c.appearance.display) || "default"] || "",
    tap: (c) => {
      const a = c.appearance || {};
      const next = SIZES[(SIZES.indexOf(a.display || "default") + 1) % SIZES.length];
      change({ appearance: { ...a, display: next } }, () => api("/api/appearance", { display: next }), [["appearance", "display", next]], { long: true });
    } },
  // Actions (not switches): they close the tray and do one thing.
  screenshot: { icon: ICON.shot, label: "Screenshot", action: true, on: () => false, sub: () => "Capture",
    tap: () => { hap("click"); closeTray(); setTimeout(() => api("/api/screenshot", {}), 650); } },     // after the tray has gone
  alarm: { icon: ICON.alarm, label: "Alarms", page: "alarms", action: true, on: () => false, sub: () => "Clock", tap: () => { hap("tap"); openApp("clock"); } },
  camera: { icon: ICON.camera, label: "Camera", action: true, on: () => false, sub: () => "Open", tap: () => { hap("tap"); openApp("camera"); } },
};

// Default layout: four full rows on this phone. Tiles not listed here or in the saved layout's
// hidden list (cellular, display size, alarms, camera, and tiles added later by other modules
// unless listed) start in the "Add tiles" pool.
const CC_DEFAULT = [["wifi", "l"], ["bluetooth", "l"], ["dnd", "s"], ["flashlight", "s"], ["rotate", "s"], ["mute", "s"],
  ["saver", "s"], ["nightlight", "s"], ["theme", "s"], ["location", "s"], ["autobright", "s"], ["record", "s"], ["share", "s"], ["screenshot", "s"]];

// Tiles from other modules (shell/ui/screenrec-cc.js): window.phoneCC.addTile(id, def), def shaped
// like the entries above; CC_DEFAULT places them, else they start in the Add tiles pool. set(patch) merges into the
// control center state and repaints; onEvent(fn) receives every /api/events message.
const EXTRA = [], EXTRA_EV = [];
window.phoneCC = {
  addTile(id, def) { TILES[id] = def; if (!EXTRA.includes(id)) EXTRA.push(id); buildCC(); paintCC(); },
  set(patch) { Object.assign(S.cc, patch); paintCC(); },
  onEvent(fn) { EXTRA_EV.push(fn); },
  hap, closeTray: () => closeTray(),
};
window.dispatchEvent(new Event("phonecc"));
// Other overlay modules that need the surface with full input (the assistant):
// window.phoneOverlay.claim(id, true) maps it and keeps it mapped, claim(id, false) lets go.
// A claim takes the whole surface and all touches, so it must stay alive: call claim(id, true)
// again at least every 30 s, and a claim ends after 60 s anyway (then that id is refused until it
// calls claim(id, false)). A module whose surface legitimately stays up longer (the assistant while a
// task runs) passes claim(id, true, { maxMs }), at most 10 minutes. A dropped claim is logged in the
// journal. So a stuck module can never hold the surface and its input for long.
const CLAIM_RENEW_MS = 30000, CLAIM_MAX_MS = 60000, CLAIM_CAP_MS = 600000;
const capped = new Set();
let claimTimer = 0;
function afterClaims() { if (!S.tray && !S.banner && !S.hud && !S.toast && !T.which) maybeHide(); else sendRegion(); }
function checkClaims() {
  const now = Date.now();
  for (const [id, c] of CLAIMS) {
    const why = now - c.since > c.max ? `held for ${Math.round(c.max / 1000)} s` : now - c.at > CLAIM_RENEW_MS ? "not renewed for 30 s" : "";
    if (!why) continue;
    CLAIMS.delete(id);
    if (why.startsWith("held")) capped.add(id);
    console.log("overlay: claim " + id + " dropped (" + why + ")");
  }
  if (CLAIMS.size) return;
  clearInterval(claimTimer); claimTimer = 0;
  afterClaims();
}
window.phoneOverlay = {
  // float(id, element): keep the surface mapped in banner mode with element's box (plus 4 px) added to
  // the input region, touches elsewhere reach the app; float(id, null) lets go (shell/ui/capture.js).
  float(id, elem) {
    id = String(id);
    if (elem) {
      FLOATS.set(id, elem);
      if (CLAIMS.size || S.tray || T.which) return true;
      needSurface("banner", false, sendRegion);
      return true;
    }
    if (!FLOATS.delete(id)) return false;
    afterClaims();
    return true;
  },
  locked: () => S.locked,
  claim(id, on, opts) {
    id = String(id);
    if (on) {
      if (capped.has(id)) return false;
      const now = Date.now(), c = CLAIMS.get(id);
      const max = Math.min(CLAIM_CAP_MS, Math.max(CLAIM_MAX_MS, Number(opts && opts.maxMs) || 0));
      CLAIMS.set(id, { since: c ? c.since : now, at: now, max });
      if (!c) console.log("overlay: claim " + id + " taken");
      if (!c || !S.mapped) needSurface("tray", false, () => {});
      if (!claimTimer) claimTimer = setInterval(checkClaims, 2000);
      return true;
    }
    capped.delete(id);
    if (!CLAIMS.delete(id)) return false;
    console.log("overlay: claim " + id + " released");
    if (!CLAIMS.size) { clearInterval(claimTimer); claimTimer = 0; }
    afterClaims();
    return true;
  },
};

const tiles = {};      // tile id -> {el, sub} for the tiles in the grid
let sliders = {};      // brightness, volume

// ---- layout ----
// The layout lives in settings.json (GET/POST /api/controls/layout, so agents can read and change it); localStorage is the
// cache this page starts from (issue #238).
function loadLayout(L) {
  if (L === undefined) { try { L = JSON.parse(store("ov.ccLayout") || "null"); } catch (e) { L = null; } }
  if (!L || !Array.isArray(L.tiles)) L = { tiles: CC_DEFAULT.map((t) => t.slice()), hidden: [] };
  if (!Array.isArray(L.hidden)) L.hidden = [];
  L.tiles = L.tiles.filter((t) => Array.isArray(t) && typeof t[0] === "string").map((t) => [t[0], t[1] === "l" ? "l" : "s"]);
  // tiles that arrived after the layout was saved: in place if the default shows them, else in the pool
  const known = new Set([...L.tiles.map((t) => t[0]), ...L.hidden]);
  for (const t of CC_DEFAULT) if (!known.has(t[0])) { L.tiles.push(t.slice()); known.add(t[0]); }
  return L;
}
let LAYOUT = loadLayout();
function saveLayout() {
  const j = JSON.stringify(LAYOUT);
  store("ov.ccLayout", j);
  if (j !== serverLayout) { serverLayout = j; api("/api/controls/layout", LAYOUT); }
}
// The server's copy: adopt it when it differs (an agent changed it, or another start of this page), send ours when it has none.
let serverLayout = "";
function adoptLayout(L) {
  if (L === null || L === undefined) return;
  const next = loadLayout(L);
  const j = JSON.stringify(next);
  serverLayout = j;
  if (j === JSON.stringify(LAYOUT)) return;
  LAYOUT = next;
  store("ov.ccLayout", j);
  if (!S.ccEdit) { buildCC(); paintCC(); }
}
async function loadServerLayout() {
  const r = await api("/api/controls/layout");
  if (!r || !r.ok) return;
  if (r.layout) adoptLayout(r.layout);
  else if (JSON.stringify(LAYOUT) !== JSON.stringify(loadLayout(null))) saveLayout();     // first run after the move: keep what this phone had
}
const avail = (id, c) => { const d = TILES[id]; if (!d) return false; try { return !d.avail || !!d.avail(c); } catch (e) { return false; } };
const shownTiles = (c) => LAYOUT.tiles.filter((t) => avail(t[0], c));
const poolTiles = (c) => { const on = new Set(LAYOUT.tiles.map((t) => t[0])); return Object.keys(TILES).filter((id) => !on.has(id) && avail(id, c)); };
// What the grid was built for: rebuilt when a tile becomes available or goes away (flashlight, location...).
const availKey = (c) => Object.keys(TILES).map((id) => (avail(id, c) ? 1 : 0)).join("") + (S.ccEdit ? "e" : "");

const safe = (f, c, dflt) => { try { return f(c); } catch (e) { return dflt; } };

function tileEl(id, size, pooled) {
  const d = TILES[id];
  const b = el("button", "tile " + (size === "l" ? "l" : "s"));
  b.dataset.id = id;
  b.dataset.part = "cc-tile";   // mod hook (docs/MODS.md)
  b.setAttribute("aria-label", d.label);
  const ic = el("span", "t-ic");
  ic.innerHTML = d.icon;
  const txt = el("span", "t-txt");
  const s = el("span", "t-s");
  txt.append(el("span", "t-l", size === "l" ? d.label : d.short || d.label), s);
  b.append(ic, txt);
  if (size === "l" && d.page && !S.ccEdit) { const go = el("span", "t-go"); go.innerHTML = ICON.chevR; b.append(go); }
  if (S.ccEdit) { const x = el("span", "t-x" + (pooled ? " add" : "")); x.innerHTML = pooled ? ICON.plus : ICON.minus; b.append(x); }
  if (!pooled) tiles[id] = { el: b, sub: s, ic, g: d.icon };
  pressable(b, d);
  return b;
}

// Tap and long press on a tile (grid or quick settings row). Taps count only once the pull-down is
// still (trayStill) and the finger did not slide (a vertical slide moves the pull-down instead).
function pressable(b, d) {
  let longed = false, timer = 0, x0 = 0, y0 = 0;
  const longAct = d.long ? () => d.long(S.cc) : d.page ? () => openSettings(d.page) : null;
  let ready = false;
  b.addEventListener("pointerdown", (e) => {
    longed = false; x0 = e.clientX; y0 = e.clientY;
    ready = trayStill();
    if (S.ccEdit || !ready) return;
    if (longAct) timer = setTimeout(() => { longed = true; hap("press"); longAct(); }, 450);
  });
  b.addEventListener("pointermove", (e) => { if (Math.hypot(e.clientX - x0, e.clientY - y0) > 10) clearTimeout(timer); });
  // WebKitGTK sends a touch pointer and then an emulated mouse pointer for one tap, so a
  // pointerup handler ran twice and toggled the tile back. click fires once.
  b.addEventListener("pointerup", () => clearTimeout(timer));
  b.addEventListener("pointercancel", () => clearTimeout(timer));
  b.addEventListener("click", (e) => {
    if (S.ccEdit) return;                                            // edit mode: ccEditing() handles it
    if (!ready) return;                                              // touched while the tray still moved
    if (Math.hypot(e.clientX - x0, e.clientY - y0) > 10) return;   // a slide (scroll or tray drag), not a tap
    if (longed) { longed = false; return; }
    if (d.page && e.target.closest(".t-go")) { hap("tap"); openSettings(d.page); return; }
    try { d.tap(S.cc); } catch (err) { /* no data yet */ }
  });
}

// ---- quick settings (top of the pull-down) ----
// Pixel's first stage (owner 2026-11-08, from his Pixel): the first QS_N tiles of the control center layout as a 2x2 of
// big tiles, icon in a rounded square, name and state beside it; no slider here (brightness is on the full control
// center, as on Android 16). Built with the grid (buildCC), painted with it (paintCC); the edit mode arranges both.
const QS_N = 4;
const qsTiles = {};
function buildQS() {
  const row = $("qs-row");
  row.textContent = "";
  for (const k of Object.keys(qsTiles)) delete qsTiles[k];
  for (const [id] of shownTiles(S.cc || {}).slice(0, QS_N)) {
    const d = TILES[id];
    const b = el("button", "tile q l");
    b.dataset.id = id;
    b.setAttribute("aria-label", d.label);
    const ic = el("span", "t-ic");
    ic.innerHTML = d.icon;
    const txt = el("span", "t-txt"), s = el("span", "t-s");
    txt.append(el("span", "t-l", d.label), s);
    b.append(ic, txt);
    pressable(b, d);
    qsTiles[id] = { el: b, sub: s, ic, g: d.icon };
    row.append(b);
  }
}

// Horizontal slider (see .slider in overlay.css). paint(v) moves the fill and its counter-moving
// icon layer with transforms only; the icon markup is replaced only when the glyph changes.
function sliderEl(kind, svg, set, min, key = kind) {
  const s = el("div", "slider");
  s.setAttribute("role", "slider");
  s.setAttribute("aria-label", kind.charAt(0).toUpperCase() + kind.slice(1));
  s.setAttribute("aria-valuemin", String(min));
  s.setAttribute("aria-valuemax", "100");
  const base = el("span", "sl-ic base");
  const fill = el("div", "fill");
  const cnt = el("div", "cnt");
  const top = el("span", "sl-ic");
  fill.append(cnt);
  cnt.append(top);
  s.append(base, fill);
  const sl = { el: s, fill, cnt, base, top, glyph: "", v: 0, raf: 0 };
  sl.glyphs = (g, markup) => { if (sl.glyph === g) return; sl.glyph = g; base.innerHTML = top.innerHTML = markup; };
  sl.glyphs(kind, svg);
  const draw = () => {
    sl.raf = 0;
    fill.style.transform = "translate3d(" + (sl.v - 100).toFixed(2) + "%,0,0)";
    cnt.style.transform = "translate3d(" + (100 - sl.v).toFixed(2) + "%,0,0)";
  };
  sl.paint = (v) => {
    v = Math.max(0, Math.min(100, v));
    if (sl.v === v && sl.painted) return;
    sl.v = v;
    sl.painted = true;
    s.setAttribute("aria-valuenow", String(Math.round(v)));
    s.setAttribute("aria-valuetext", Math.round(v) + "%");
    if (!sl.raf) sl.raf = requestAnimationFrame(draw);
  };
  // A touch does not jump the value to the finger: it moves with the finger from where it was,
  // and only once the finger has gone sideways (a pull of the tray that ends on a slider, or a
  // touch while the tray still moves, changes nothing).
  let last = 0, pending = null, notch = -1, width = 1, x0 = 0, y0 = 0, v0 = 0, id = null;
  const apply = (e) => {
    const v = Math.max(min, Math.min(100, Math.round(v0 + ((e.clientX - x0) / width) * 100)));
    sl.paint(v);
    s.dataset.v = String(v);
    s.holdUntil = performance.now() + 1500;           // ignore stale reads while and just after dragging
    const nt = Math.round(v / 10);
    if (nt !== notch) { if (notch >= 0) hap("tick"); notch = nt; }
    const now = performance.now();
    if (now - last > 70) { last = now; set(v); pending = null; } else pending = v;
  };
  s.addEventListener("pointerdown", (e) => {
    // A drag whose lift never came kept id set, and the slider ignored every later touch (2026-10-21).
    if (id != null && e.isPrimary) up({ pointerId: id });
    if (id != null || !trayStill()) return;
    width = s.getBoundingClientRect().width || 1;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY; v0 = sl.v; notch = -1;
    s.setPointerCapture(e.pointerId);
  });
  s.addEventListener("pointermove", (e) => {
    if (e.pointerId !== id) return;
    if (!s.dragging) {
      const dx = Math.abs(e.clientX - x0), dy = Math.abs(e.clientY - y0);
      // up or down moves the pull-down (its grip decides at 8 px the same way): not meant for the slider
      if (dx < 8 || dy >= dx) { if (dy >= 8 && dy >= dx) id = null; return; }
      s.dragging = true;
      x0 = e.clientX; v0 = sl.v;                          // no jump: the slop is not added
      notch = Math.round(v0 / 10);
    }
    apply(e);
  });
  const up = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    s.dragging = false;
    if (pending != null) { set(pending); pending = null; }
  };
  s.addEventListener("pointerup", up);
  s.addEventListener("pointercancel", up);
  sliders[key] = sl;
  return s;
}

// Small tile labels wrap only between words. A word wider than its tile gets the label one step
// smaller, and only if that is still too wide may it break mid-word. Measured when the grid is built
// and when the control center opens (a theme change can swap the font), about 20 labels.
let fitDirty = true;      // set when the grid or the theme changed while the control center was away
const fitIfDirty = () => { if (fitDirty) fitLabels(); };
// Reads and writes in batches (#169): measuring each label right after changing its class was one synchronous
// layout per label (12 in the harness's first pull of the shade); now it is two for the whole grid.
function fitLabels() {
  fitDirty = false;
  const ls = [...$("cc-grid").querySelectorAll(".tile.s .t-l")];
  for (const l of ls) if (l.classList.contains("tight") || l.classList.contains("tight2")) l.classList.remove("tight", "tight2");
  const wide = ls.filter((l) => l.scrollWidth > l.clientWidth + 1);
  if (!wide.length) return;
  for (const l of wide) l.classList.add("tight");
  const wider = wide.filter((l) => l.scrollWidth > l.clientWidth + 1);
  for (const l of wider) l.classList.add("tight2");
}

// Build the grid (and in edit mode the pool); paintCC() only changes classes and text.
function buildCC() {
  const c = S.cc || {};
  const g = $("cc-grid");
  g.textContent = "";
  for (const k of Object.keys(tiles)) delete tiles[k];
  for (const [id, size] of shownTiles(c)) g.append(tileEl(id, size));
  const pool = $("cc-pool");
  pool.textContent = "";
  if (S.ccEdit) for (const id of poolTiles(c)) pool.append(tileEl(id, "s", true));
  $("cc-add").hidden = !S.ccEdit;
  if (!sliders.brightness) {
    $("cc-sliders").append(sliderEl("brightness", ICON.sun, (v) => api("/api/brightness", { value: v }), 1),
      sliderEl("volume", ICON.vol, (v) => api("/api/controls/volume", { value: v }), 0));
  }
  S.ccAvail = availKey(c);
  buildQS();
  if (X.live) fitLabels(); else fitDirty = true;
  M.dirty = true;     // otherwise measured when the control center next comes out
}

const clockText = clockHM;
document.addEventListener("clock24", () => { const now = new Date(); setText($("cc-time"), clockText(now)); setText($("qs-time"), clockText(now)); });
// a tile whose icon follows its state (#183, the ringer mode) redraws it only when it changes
function paintGlyph(d, t, c) {
  if (!d.glyph || !t.ic) return;
  const g = safe(d.glyph, c, d.icon);
  if (g !== t.g) { t.g = g; t.ic.innerHTML = g; }
}
function paintCC() {
  const c = S.cc || {};
  if (availKey(c) !== S.ccAvail) buildCC();
  for (const id of Object.keys(tiles)) {
    const d = TILES[id], t = tiles[id];
    const on = !!safe(d.on, c, false);
    t.el.classList.toggle("on", on);
    if (!d.action && t.el.getAttribute("aria-pressed") !== String(on)) t.el.setAttribute("aria-pressed", String(on));
    t.el.classList.toggle("busy", !!(d.busy && safe(d.busy, c, false)));
    setText(t.sub, safe(d.sub, c, "") || " ");
    paintGlyph(d, t, c);
  }
  const setSlider = (k, v, svg) => {
    const s = sliders[k];
    if (!s || s.el.dragging || v == null || performance.now() < (s.el.holdUntil || 0)) return;
    s.paint(v);
    if (svg) s.glyphs(svg === ICON.mute ? "mute" : "vol", svg);
  };
  for (const id of Object.keys(qsTiles)) {
    const d = TILES[id], t = qsTiles[id];
    const on = !!safe(d.on, c, false);
    t.el.classList.toggle("on", on);
    if (!d.action && t.el.getAttribute("aria-pressed") !== String(on)) t.el.setAttribute("aria-pressed", String(on));
    t.el.classList.toggle("busy", !!(d.busy && safe(d.busy, c, false)));
    if (t.sub) setText(t.sub, safe(d.sub, c, "") || (on ? "On" : "Off"));
    paintGlyph(d, t, c);
  }
  setSlider("brightness", c.brightness);
  setSlider("qsbright", c.brightness);
  if (c.volume) setSlider("volume", c.volume.muted ? 0 : c.volume.value, c.volume.muted || c.volume.value <= 0 ? ICON.mute : ICON.vol);
  const b = c.battery;
  setText($("cc-batt"), b && b.capacity != null ? b.capacity + "%" : "");
  $("cc-batt").classList.toggle("chg", !!(b && b.status === "Charging"));
  setText($("qs-batt"), $("cc-batt").textContent);
  $("qs-batt").classList.toggle("chg", !!(b && b.status === "Charging"));
  const bl = "Battery " + (b && b.capacity != null ? b.capacity + " percent" : "") + (b && b.status === "Charging" ? ", charging" : "");
  if ($("cc-batt").getAttribute("aria-label") !== bl) $("cc-batt").setAttribute("aria-label", bl);
  const now = new Date();
  setText($("cc-time"), clockText(now));
  setText($("qs-time"), clockText(now));
  setText($("cc-date"), shadeDate(now)); // #167: short form, the long one was cut off beside the clock
  paintMedias();
  // While the control center is live the morph writes the other tiles' opacity inline, which hides .busy: a tile
  // that turned busy or stopped being busy gets its opacity written again.
  if ((X.live || X.warm) && M.p >= 0) {
    const bk = [...M.rest.map((r) => r.el), ...M.pairs.flatMap((m) => [m.el, m.qs])].map((e) => (e.classList.contains("busy") ? 1 : 0)).join("");
    if (bk !== M.busy) { M.busy = bk; const p = M.p; M.p = -1; morph(p); }
  }
}

// ---- media player (MPRIS through playerctl: GET /api/controls/media, or players in /api/controls) ----
// Board #50: Android's media controls, one card per player (mediacard.js draws them). The shade (#nc-media) shows the
// compact row, the control center (#cc-media) the full card with the cover, the seek bar and the output chip. A tap
// opens the player's app; a swipe sideways dismisses a paused card (the server stops the player and keeps the card
// away until it plays again), while a playing card stretches and springs back, as on Android. The swipe is the
// notification cards' (cardEl): the same rAF paint, 120 Hz hint, release speed, 40% threshold and fly-out.
// #191: the full card's output chip opens the audio output list (outputs.js) under the first card.
// S.mdOuts: undefined closed, else {list} (list undefined while the first read is out).
const mediaList = () => (S.cc && (Array.isArray(S.cc.players) ? S.cc.players : S.cc.media ? [S.cc.media] : [])) || [];
const mediaCfg = (compact) => ({
  compact, api, hap, fast: fastHz, refresh: refreshMedia, attach: mediaSwipe,
  output: compact ? null : () => {
    if (S.outs === undefined) { S.outs = null; readOuts(); }
    const a = (S.outs || []).find((x) => x.active);
    return { name: a ? a.name : "", on: !!S.mdOuts, click() { hap("tap"); mediaOuts(!S.mdOuts); }, list: S.mdOuts ? JSON.stringify(S.mdOuts.list === undefined ? "?" : S.mdOuts.list) : "" };
  },
  extra(card, m) {            // the output list under the first card
    const mo = S.mdOuts, first = mediaList()[0];
    if (!mo || !first || first.player !== m.player) return;
    const l = el("div", "md-outs");
    l.setAttribute("role", "menu");
    l.append(outRows(mo.list, mediaPick));
    card.querySelector(".mc-in").append(l);
  },
});
const ncCards = createMediaCards($("nc-media"), mediaCfg(true));
const ccCards = createMediaCards($("cc-media"), mediaCfg(false));
async function readOuts() {
  const r = await api("/api/controls/output");
  if (r && r.ok && Array.isArray(r.outputs)) S.outs = r.outputs;
  if (S.mdOuts) S.mdOuts = { list: r && r.ok && Array.isArray(r.outputs) ? r.outputs : null };
  whenStill(paintMedias);
}
function mediaOuts(on) {
  S.mdOuts = on ? { list: S.outs || undefined } : undefined;
  paintMedias();
  if (on) readOuts();
}
async function mediaPick(id) {
  if (id === null) { mediaOuts(false); return; }
  hap("tap");
  S.outs = (S.outs || []).map((o) => ({ ...o, active: o.id === id }));
  S.mdOuts = { list: S.outs };
  paintMedias();
  const r = await api("/api/controls/output", { id });
  if (r && Array.isArray(r.outputs)) S.outs = r.outputs; else { hap("error"); await readOuts(); }
  setTimeout(() => { S.mdOuts = undefined; paintMedias(); }, 250);
}
function paintMedias() {
  const l = mediaList(), cc = $("cc-media");
  const h0 = cc.hidden ? -1 : cc.offsetHeight;
  ncCards.paint(l);
  ccCards.paint(l);
  if (h0 !== (cc.hidden ? -1 : cc.offsetHeight)) { try { ccFit(); } catch (e) { /* before the tray code has run */ } }
}
// A tap on a card's body: its app, as a tap on a notification opens its app.
function openMedia(m) {
  if (!m || !m.open) return;
  hap("tap");
  api("/api/open", m.open);
  closeTray();
}
// The swipe (the notification card's, cardEl above): sideways past 40% of the card or a flick dismisses a paused card;
// a playing one follows the finger at a third of its travel and springs back (Android keeps a playing player's card).
function mediaSwipe(c) {
  let frame = 0, pend = null, marked = false;
  const paint = () => {
    frame = 0;
    if (!pend) return;
    const { x, op } = pend; pend = null;
    c.style.transform = "translate3d(" + x + "px,0,0)";
    c.style.opacity = op;
  };
  drag(c, {
    filter: (e) => !c._leaving && !e.target.closest("button,.mc-bar,.md-outs"),
    start() { marked = false; },
    move(g) {
      if (!g.horiz && Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy) * 1.3) {
        g.horiz = true;
        g.cw = c.offsetWidth || 1;
        g.stay = !!(c._m && c._m.playing);
        c._held = true;
        c.classList.add("drag");
        fastHz(1500);
      }
      if (!g.horiz) return;
      const now = performance.now();
      if (g.lt != null && now - g.lt > 4) { const v = (g.dx - g.lx) / (now - g.lt); g.vx = g.vx == null ? v : g.vx * 0.4 + v * 0.6; }
      g.lx = g.dx; g.lt = now;
      if (now > fastUntil - 400) fastHz(1500);
      const x = g.stay ? Math.sign(g.dx) * g.cw * 0.35 * (1 - Math.exp(-Math.abs(g.dx) / g.cw)) : g.dx;
      pend = { x, op: g.stay ? "1" : String(1 - Math.min(0.7, Math.max(0, Math.abs(x) - g.cw * 0.1) / g.cw)) };
      if (!frame) frame = requestAnimationFrame(paint);
      const far = !g.stay && Math.abs(x) > g.cw * 0.4;
      if (far !== marked) { marked = far; hap("tick"); }
    },
    end(g, cancelled) {
      if (!g.horiz) {
        if (!g.moved && !cancelled && !g.longed) openMedia(c._m);
        return;
      }
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      paint();
      c._held = false;
      c.classList.remove("drag");
      const vx = g.vx != null ? g.vx : g.dx / Math.max(1, g.dt);
      const flick = Math.abs(vx) > 0.6 && Math.abs(g.dx) > 40 && Math.sign(vx) === Math.sign(g.dx);
      if (!cancelled && !g.stay && (marked || Math.abs(g.dx) > g.cw * 0.4 || flick)) { dismissMedia(c, Math.sign(g.dx) || 1, vx); return; }
      c.style.transform = "";
      c.style.opacity = "";
      if (!cancelled && g.stay && Math.abs(g.dx) > g.cw * 0.4) hap("tick");      // it stays: the spring back says so
      whenStill(paintMedias);
    },
  });
}
// Fly out as collapseCard does (from where the finger let go, as fast as it was thrown), then the gap closes as a FLIP
// of what is below the card in its tray. Both trays' cards for the player go: the server stops it.
function dismissMedia(c, dir, vx) {
  hap("tick");
  const m = c._m, anim = !reduced();
  c._leaving = true;
  fastHz(900);
  for (const cards of [ncCards, ccCards]) cards.forget(c);
  const twin = [...document.querySelectorAll(".mc")].find((x) => x !== c && x._m && x._m.player === m.player);
  const mx = /translate3d\(\s*(-?[\d.]+)px/.exec(c.style.transform || ""), x0 = mx ? parseFloat(mx[1]) : 0;
  const w = c.offsetWidth || 1, to = dir * w * 1.08, speed = Math.min(4, Math.max(1.3, Math.abs(vx || 0)));
  const fly = anim ? Math.round(Math.min(220, Math.max(110, Math.abs(to - x0) / speed))) : 0;
  c.style.transition = anim ? "transform " + fly + "ms cubic-bezier(0.22, 0.9, 0.32, 1), opacity " + fly + "ms linear" : "none";
  c.style.transform = "translate3d(" + to + "px,0,0)";
  c.style.opacity = "0";
  S.cc.players = mediaList().filter((x) => x.player !== m.player);
  S.cc.media = S.cc.players[0] || null;
  api("/api/controls/media", { action: "dismiss", player: m.player }).then((r) => { if (r && r.ok === false) refreshMedia(); });
  setTimeout(() => {
    const box = c.parentElement, list = box && box.closest(".tray");
    const movers = [];
    if (box && anim) {
      for (let s = c.nextElementSibling; s; s = s.nextElementSibling) movers.push(s);
      for (let s = box.nextElementSibling; s; s = s.nextElementSibling) movers.push(s);
    }
    const before = movers.map((e) => e.getBoundingClientRect().top);
    for (const cards of [ncCards, ccCards]) cards.gone(c);
    if (twin) { twin._leaving = true; for (const cards of [ncCards, ccCards]) { cards.forget(twin); cards.gone(twin); } }
    movers.forEach((e, i) => {
      const d = before[i] - e.getBoundingClientRect().top;
      if (Math.abs(d) > 0.5) e.animate([{ transform: "translate3d(0," + d + "px,0)" }, { transform: "translate3d(0,0,0)" }], { duration: CLOSE_MS, easing: FLIP_EASE });
    });
    if (list) { try { ccFit(); } catch (e) { /* not built */ } }
    paintMedias();
  }, fly);
}
// Live cards (#237): while a tray is open the server follows MPRIS and sends `media` events; nothing runs closed.
let mediaWatching = false;
function watchMedia(on) {
  if (mediaWatching === on) return;
  mediaWatching = on;
  api("/api/controls/media-watch", { on });
}
async function refreshMedia() {
  const r = await api("/api/controls/media");
  if (!r || !("media" in r) || !S.tray) return;
  S.cc.media = r.media;
  if (Array.isArray(r.players)) S.cc.players = r.players; else delete S.cc.players;
  whenStill(paintMedias);
}

// ---- edit mode ----
function setEdit(on) {
  if (S.ccEdit === on) return;
  S.ccEdit = on;
  $("cc").classList.toggle("editing", on);
  for (const id of ["cc-edit", "cc-set", "cc-batt"]) $(id).hidden = on;
  $("cc-reset").hidden = $("cc-done").hidden = !on;
  if (!on) $("cc-body").scrollTop = 0;
  buildCC();
  paintCC();
}
function syncLayout() {
  // the grid's order and sizes; tiles that are not available now keep their place at the end
  const dom = [...$("cc-grid").children].filter((t) => t.dataset.id).map((t) => [t.dataset.id, t.classList.contains("l") ? "l" : "s"]);
  const seen = new Set(dom.map((t) => t[0]));
  LAYOUT.tiles = [...dom, ...LAYOUT.tiles.filter((t) => !seen.has(t[0]))];
  saveLayout();
}
function editTile(id, how) {
  const i = LAYOUT.tiles.findIndex((t) => t[0] === id);
  if (how === "hide" && i >= 0) { LAYOUT.tiles.splice(i, 1); if (!LAYOUT.hidden.includes(id)) LAYOUT.hidden.push(id); hap("click"); }
  else if (how === "add" && i < 0) { LAYOUT.hidden = LAYOUT.hidden.filter((x) => x !== id); LAYOUT.tiles.push([id, "s"]); hap("click"); }
  else if (how === "size" && i >= 0) { LAYOUT.tiles[i][1] = LAYOUT.tiles[i][1] === "l" ? "s" : "l"; hap("tick"); }
  else return;
  saveLayout();
  buildCC();
  paintCC();
}
// Move tiles to their new places with a short slide instead of a jump (FLIP: transform only).
function flip(grid, mutate, skip) {
  const before = new Map();
  for (const t of grid.children) if (t !== skip) before.set(t, [t.offsetLeft, t.offsetTop]);
  mutate();
  const moved = [];
  for (const [t, [x, y]] of before) {
    const dx = x - t.offsetLeft, dy = y - t.offsetTop;
    if (!dx && !dy) continue;
    t.classList.add("snap");
    t.style.transform = "translate3d(" + dx + "px," + dy + "px,0)";
    moved.push(t);
  }
  if (moved.length) requestAnimationFrame(() => { for (const t of moved) { t.classList.remove("snap"); t.style.transform = ""; } });
}
(function ccEditing() {
  const grid = $("cc-grid");
  let d = null;      // the tile under the finger: {el, id, pid, x0, y0, moved, minus, gl, gt, ox, oy, last, at}
  grid.addEventListener("pointerdown", (e) => {
    // A tile drag whose lift never came kept d set: the lifted tile stayed under no finger and the grid took no
    // more touches (2026-10-21). A new first finger puts it down.
    if (d && e.isPrimary) up({ pointerId: d.pid }, true);
    if (!S.ccEdit || d) return;
    const t = e.target.closest(".tile");
    if (!t) return;
    d = { el: t, id: t.dataset.id, pid: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, minus: !!e.target.closest(".t-x") };
  });
  grid.addEventListener("pointermove", (e) => {
    if (!d || e.pointerId !== d.pid) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 8) return;
      d.moved = true;
      try { grid.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      const r = grid.getBoundingClientRect();
      d.gl = r.left; d.gt = r.top;
      d.ox = d.x0 - d.gl - d.el.offsetLeft; d.oy = d.y0 - d.gt - d.el.offsetTop;
      d.el.classList.add("lift");
      hap("press");
    }
    const gx = e.clientX - d.gl, gy = e.clientY - d.gt, now = performance.now();
    for (const t of grid.children) {
      if (t === d.el || (t === d.last && now - d.at < 220)) continue;    // no ping-pong between two tiles of different sizes
      if (gx < t.offsetLeft || gx >= t.offsetLeft + t.offsetWidth || gy < t.offsetTop || gy >= t.offsetTop + t.offsetHeight) continue;
      const kids = [...grid.children];
      const after = kids.indexOf(t) > kids.indexOf(d.el);
      flip(grid, () => grid.insertBefore(d.el, after ? t.nextSibling : t), d.el);
      d.last = t; d.at = now;
      hap("tick");
      break;
    }
    d.el.style.transform = "translate3d(" + (gx - d.ox - d.el.offsetLeft).toFixed(1) + "px," + (gy - d.oy - d.el.offsetTop).toFixed(1) + "px,0) scale(1.05)";
  });
  const up = (e, cancelled) => {
    if (!d || e.pointerId !== d.pid) return;
    const x = d;
    d = null;
    if (x.moved) { x.el.classList.remove("lift"); x.el.style.transform = ""; syncLayout(); return; }
    if (cancelled) return;
    editTile(x.id, x.minus ? "hide" : "size");
  };
  grid.addEventListener("pointerup", (e) => up(e, false));
  grid.addEventListener("pointercancel", (e) => up(e, true));
  $("cc-pool").addEventListener("click", (e) => {
    const t = e.target.closest(".tile");
    if (t && S.ccEdit) editTile(t.dataset.id, "add");
  });
})();
$("cc-edit").innerHTML = ICON.pencil;
$("cc-set").innerHTML = ICON.gear;
$("cc-edit").onclick = () => { hap("tap"); setEdit(true); };
$("cc-done").onclick = () => { hap("tap"); setEdit(false); };
$("cc-reset").onclick = () => { LAYOUT = { tiles: CC_DEFAULT.map((t) => t.slice()), hidden: [] }; saveLayout(); hap("thud"); buildCC(); paintCC(); };
$("cc-set").onclick = () => { hap("tap"); openSettings(); };
$("cc-batt").onclick = () => { hap("tap"); openSettings("battery"); };
$("qs-set").innerHTML = ICON.gear;
$("qs-set").onclick = () => { hap("tap"); openSettings(); };
$("qs-batt").onclick = () => { hap("tap"); openSettings("battery"); };

async function refreshCC() {
  const c = await api("/api/controls");
  if (!c || c.wifi === undefined) return;
  applyHolds(c);                    // a toggle just made keeps its new value until the radios catch up
  S.cc = c;
  if (c.dnd !== undefined) S.dnd = c.dnd;
  store("ov.cc", JSON.stringify(c));
  whenStill(paintCC);
}

// ---- the expand: quick settings morph into the control center (shared elements, after Android 17) ----
// Progress p = X.pos / X.h (0 compact, 1 full), X.h = how much taller the full control center is than the
// quick settings block, so a drag moves the content 1:1. Both layouts are measured once (offsets, which
// transforms do not change) when the control center comes out or its grid is rebuilt; each frame then
// writes only transforms and opacity (ccmorph lane, 2026-11-17: the owner found the push back up from full to
// compact not smooth):
//   - each quick settings tile and its full-grid tile travel together along one box, from the small tile's box to
//     the full one (translate and scale), crossfading in the motion: the compact tile (in the shade) fades out over
//     p 0.25..0.55 while the full one (in #cc, above it) fades in over 0.15..0.45, so at
//     p 0 the screen is exactly the compact shade and at p 1 exactly the full grid. Before, the compact row was
//     hidden outright the moment the control center went live and the full tiles stood in for it without labels,
//     with the full tile's corners and a glyph twice the size: a jump at the start of an expand and at the end of
//     every collapse. The icons of both share one path (centre and glyph size), counter-scaled so they stay round.
//   - the compact tile's text keeps its size beside the icon (counter-scaled) and leaves over p 0.22..0.52, the full
//     tile's label comes in over 0.35..0.75, so a label is always on screen
//   - the other tiles, the sliders, the player and the footer fade and grow in place in rows, top row first on the
//     way out, bottom row first on the way back, with a short slide (they no longer slide up over the morphing tiles)
//   - the compact clock row crossfades into the full header as it moves into place
//   - the notifications slide down by the growth and fade out under it
const M = { dirty: true, pairs: [], rest: [], head: null, slider: null, shift: 0, ncParts: [], p: -1 };
function relBox(el, root) {
  let x = 0, y = 0;
  for (let n = el; n && n !== root; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
  return { x, y, w: el.offsetWidth || 1, h: el.offsetHeight || 1 };
}
function morphMeasure() {
  const nc = $("nc"), cc = $("cc");
  M.dirty = false;
  M.p = -1;
  M.pairs = [];
  const paired = new Set();
  for (const id of Object.keys(qsTiles)) {
    const f = tiles[id];
    if (!f) continue;
    const s = qsTiles[id].el, si = s.querySelector(".t-ic"), fi = f.el.querySelector(".t-ic");
    const S = relBox(s, nc), SI = relBox(si, nc);
    M.pairs.push({ el: f.el, ic: fi, txt: [...f.el.querySelectorAll(".t-txt, .t-go")], S, D: relBox(f.el, cc),
      SI, SIl: { x: SI.x - S.x, y: SI.y - S.y }, DI: relBox(fi, f.el), pad: parseFloat(getComputedStyle(fi).paddingLeft) || 0,
      qs: s, qic: si, qtxt: s.querySelector(".t-txt"), spad: parseFloat(getComputedStyle(si).paddingLeft) || 0 });
    const m = M.pairs[M.pairs.length - 1];
    if (m.qtxt) { const b = relBox(m.qtxt, nc); m.ST = { x: b.x - S.x, y: b.y - S.y, dx: b.x - (SI.x + SI.w / 2), dy: b.y - (SI.y + SI.h / 2) }; }
    paired.add(f.el);
  }
  const qb = sliders.qsbright, fb = sliders.brightness;
  M.slider = qb && fb ? { el: fb.el, S: relBox(qb.el, nc), D: relBox(fb.el, cc) } : null;
  const qs = $("qs"), qsBottom = qs.offsetTop + qs.offsetHeight;
  const els = [...[...$("cc-grid").children].filter((t) => !paired.has(t)),
    ...[...$("cc-sliders").children].filter((x) => !M.slider || x !== M.slider.el), $("cc-media"), $("cc-foot"), $("cc-add")];
  M.rest = els.map((el) => { const b = relBox(el, cc); return { el, d: Math.max(0, b.y + b.h - qsBottom) }; });
  // rows in order: where each one starts fading in (the top row first)
  const dMax = Math.max(1, ...M.rest.map((r) => r.d));
  for (const r of M.rest) { r.at = 0.28 + 0.32 * (r.d / dMax); r.slide = Math.min(r.d * 0.25, 36 * (T.u || 1)); }
  const qt = relBox($("qs-top"), nc), ch = relBox($("cc-head"), cc);
  M.head = { dy: qt.y + qt.h / 2 - (ch.y + ch.h / 2) };
  M.shift = Math.max(0, cc.offsetHeight - qsBottom);
  M.ncParts = ["nc-head", "nc-media", "nc-list", "nc-foot"].map($);
  X.h = Math.max(160, M.shift);
  // Classes last: one written between the reads above made each next read lay the page out again (7 layouts in
  // the first frame of the first expand after a build, WebKit Timeline 2026-10-22).
  for (const m of M.pairs) { m.el.classList.add("mp"); m.qs.classList.add("mp"); }
  if (M.slider) M.slider.el.classList.add("mp");
}
const lerp = (a, b, p) => a + (b - a) * p;
const smooth = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };
// Rest values of the pull-down's moving layers while they are on screen (issue #571). On this WebKit a composited
// layer whose transform goes between none and a value, or whose opacity goes between 1 and less, is painted again
// together with every layer inside it. Motions that ended by writing "" made the next one start with that (WebKit
// Timeline 2026-10-22): 34 layer paints in the first frame of a close of the expanded control center from rest, 21 at
// the start of an expand, one of the whole shade at the start of a plain close; an identity transform turned into a
// translate, or 0.999 turned into 0.9, paints nothing. So a layer on screen rests at ID and at most 0.999 opacity
// (op), and goes back to "" only once it is hidden. Faded out it stays at 0.001 (invisible, the compositor skips it):
// WebKit does not paint a layer at opacity 0, so the control center's other tiles and labels, laid out at 0 while it
// is warm, were painted in the middle of the expand (10 and 8 layers in one frame each).
const ID = "translate3d(0,0,0)";
const op = (v) => (v > 0.999 ? 0.999 : v > 0.001 ? v : 0.001).toFixed(3);
const tf = (x, y, sx, sy) => "translate3d(" + x.toFixed(2) + "px," + y.toFixed(2) + "px,0) scale(" + sx.toFixed(4) + "," + sy.toFixed(4) + ")";
function morph(p) {
  if (M.dirty) morphMeasure();
  if (p === M.p) return;
  M.p = p;
  // At progress 1 too every layer keeps a transform and an opacity under 1 (see ID and op): set back to "" there,
  // the end of an expand and the start of a collapse painted every tile again (34 layers).
  const oFull = smooth((p - 0.15) / 0.3), oComp = 1 - smooth((p - 0.25) / 0.3);
  const oLab = smooth((p - 0.35) / 0.4), oCompTxt = 1 - smooth((p - 0.22) / 0.3);
  for (const m of M.pairs) {
    // the shared box
    const x = lerp(m.S.x, m.D.x, p), y = lerp(m.S.y, m.D.y, p), w = lerp(m.S.w, m.D.w, p), h = lerp(m.S.h, m.D.h, p);
    // the shared icon: centre and glyph size (the box minus its padding) go from the compact tile's to the full one's
    const sg = Math.max(1, m.SI.w - 2 * m.spad), fg = Math.max(1, m.DI.w - 2 * m.pad), g = lerp(sg, fg, p);
    const cx = lerp(m.SI.x + m.SI.w / 2, m.D.x + m.DI.x + m.DI.w / 2, p), cy = lerp(m.SI.y + m.SI.h / 2, m.D.y + m.DI.y + m.DI.h / 2, p);
    // full tile and its icon
    const sx = w / m.D.w, sy = h / m.D.h, k = g / fg;
    m.el.style.transform = tf(x - m.D.x, y - m.D.y, sx, sy);
    m.el.style.opacity = op(oFull * (m.el.classList.contains("busy") ? 0.6 : 1));   // inline beats .busy: written here
    m.ic.style.transform = tf((cx - (m.DI.w * k) / 2 - x) / sx - m.DI.x, (cy - (m.DI.h * k) / 2 - y) / sy - m.DI.y, k / sx, k / sy);
    for (const t of m.txt) t.style.opacity = op(t.classList.contains("t-go") ? 0.55 * oLab : oLab);   // .t-go rests at 0.55
    // compact tile and its icon, on the same box and the same icon path
    const qx = w / m.S.w, qy = h / m.S.h, kq = g / sg;
    m.qs.style.transform = tf(x - m.S.x, y - m.S.y, qx, qy);
    m.qs.style.opacity = op(oComp * (m.qs.classList.contains("busy") ? 0.6 : 1));
    m.qic.style.transform = tf((cx - (m.SI.w * kq) / 2 - x) / qx - m.SIl.x, (cy - (m.SI.h * kq) / 2 - y) / qy - m.SIl.y, kq / qx, kq / qy);
    if (m.qtxt) {
      // the compact text keeps its size and its place beside the icon (counter-scaled; the tile clips it)
      m.qtxt.style.transform = tf((cx + m.ST.dx - x) / qx - m.ST.x, (cy + m.ST.dy - y) / qy - m.ST.y, 1 / qx, 1 / qy);
      m.qtxt.style.opacity = op(oCompTxt);
    }
  }
  if (M.slider) {
    const m = M.slider;
    const x = lerp(m.S.x, m.D.x, p), y = lerp(m.S.y, m.D.y, p), sx = lerp(m.S.w, m.D.w, p) / m.D.w, sy = lerp(m.S.h, m.D.h, p) / m.D.h;
    m.el.style.transform = tf(x - m.D.x, y - m.D.y, sx, sy);
  }
  for (const r of M.rest) {
    const st = r.el.style;
    const e = smooth((p - r.at) / 0.4);
    // a busy tile (.busy, 0.6 in overlay.css) is dimmed here: the inline opacity overrides the class
    st.opacity = op(e * (r.el.classList.contains("busy") ? 0.6 : 1));
    const sc = 0.92 + 0.08 * e;
    st.transform = "translate3d(0," + (-(1 - e) * r.slide).toFixed(2) + "px,0) scale(" + sc.toFixed(4) + ")";
  }
  const head = $("cc-head"), qt = $("qs-top");
  head.style.opacity = op(smooth((p - 0.1) / 0.5));
  head.style.transform = "translate3d(0," + (M.head.dy * (1 - p)).toFixed(2) + "px,0)";
  qt.style.opacity = op(1 - smooth(p / 0.45));
  qt.style.transform = "translate3d(0," + (-M.head.dy * p).toFixed(2) + "px,0)";
  $("qs-grab").style.opacity = op(0.8 * (1 - smooth(p / 0.4)));     // 0.8: its resting opacity (overlay.css)
  const nf = op(1 - smooth(p / 0.7)), dy = (M.shift * p).toFixed(2);
  for (const n of M.ncParts) { n.style.transform = "translate3d(0," + dy + "px,0)"; n.style.opacity = nf; }
}
function morphClear() {
  M.p = -1;
  for (const m of M.pairs) {
    m.el.style.transform = ""; m.el.style.opacity = ""; m.ic.style.transform = ""; for (const t of m.txt) t.style.opacity = "";
    m.qs.style.transform = ""; m.qs.style.opacity = ""; m.qic.style.transform = ""; if (m.qtxt) { m.qtxt.style.opacity = ""; m.qtxt.style.transform = ""; }
  }
  if (M.slider) M.slider.el.style.transform = "";
  for (const r of M.rest) { r.el.style.opacity = ""; r.el.style.transform = ""; }
  for (const id of ["cc-head", "qs-top", "qs-grab"]) { $(id).style.opacity = ""; $(id).style.transform = ""; }
  for (const n of M.ncParts) { n.style.transform = ""; n.style.opacity = ""; }
}

// ---------- the pull-down: open, close, pull, expand ----------
// One shade (#nc: clock, quick settings row, brightness, then the notifications) and, over it, the
// full control center (#cc), after Android 17. Two springs share one rAF loop: T is the shade (pos =
// px of it revealed, 0 closed, h open) and X the control center over it (pos 0 collapsed, h expanded).
// While a finger is down, raw is where the finger puts them and pos follows it; on release pos and the
// finger velocity go to a spring that a touch can catch again. Only transform and opacity are written,
// once per animation frame, so the compositor does the rest.
//   - A pull from the top edge (native strip, app status bar, home status bar) brings the shade down at
//     PULL_GAIN times the finger; fully down is the middle stop (a tick), sticky (owner, 2026-11-04): the same
//     finger brings the control center over it only past X_DETENT times the shade (then X_PULL more), and a
//     flick on that first pull always lands at the middle stop.
//   - On the open shade a pull down on the quick settings or the notifications header brings it (the second pull).
//   - On the control center a swipe up puts it back; a hard flick up or a swipe past its top closes all.
//   - A tap on the dimmed part, the back gesture from a side edge, Back over the surface, or
//     POST /api/tray {which:"close"}: everything closes.
const trayEl = (which) => $(which);
const T = {
  which: null, el: null, kids: [], mode: "idle",   // idle, drag, spring or hold (caught mid-flight)
  pos: 0, vel: 0, target: 0, h: 0, u: 1, raw: 0, base: 0, full: 0, drive: "",
  fromOpen: false, opened: false, host: false, page: null,
  samples: [], raf: 0, last: 0, fresh: false, painted: -1, crossed: false, tapPending: false, restAt: 0,
};
// The control center over the shade. live: #cc and #xscrim are shown (only while X.pos > 0 or it moves); warm: #cc
// is live but invisible under the open shade (xWarm).
const X = { mode: "idle", pos: 0, vel: 0, target: 0, h: 0, raw: 0, base: 0, fromOpen: false, crossed: false, restAt: 0,
  kids: [], live: false, warm: false, warmAt: 0, painted: NaN };
const PULL_GAIN = 2;        // shade px per finger px on a pull from the top edge (fully down after half the screen)
const X_PULL = 0.3;         // ... then this much more of the screen height brings the whole control center
const X_DETENT = 1.5;       // a first pull from the closed shade rests at the middle stop until full is this times the shade
const FLICK_ALL = 1.5;      // px per ms: a flick up this fast on the control center closes everything
const xGain = () => (X.h || 1) / Math.max(1, X_PULL * (T.h || 800));
// Controls take touches only once the pull-down has come to rest open, plus a short beat: the finger
// that pulled it down, or one that lands while it still springs, must not flip a switch.
const trayStill = () => !!S.tray && T.mode === "idle" && X.mode === "idle" && performance.now() - Math.max(T.restAt || 0, X.restAt || 0) > 150;
// Past the point where letting go opens the shade (35% from closed, 65% when it started open).
const crossedAt = (pos) => (T.fromOpen ? pos > T.h * 0.65 : pos > T.h * 0.35);
const xCrossedAt = (pos) => (X.fromOpen ? pos > X.h * 0.65 : pos > X.h * 0.35);
const SPRING = { k: 520, c: 40 };          // stiffness and damping, mass 1 (critical damping is 45.6): quick, with a hint of overshoot
const SPRING_FAST = { k: 1100, c: 66 };    // prefers-reduced-motion
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
// The Reduce motion switch (Settings > Appearance) is html[data-rm] on the home page; this page is the same origin, so it reads the
// same localStorage key at start and the server's value (appearance event) after that (issue #201).
try { if (localStorage.getItem("reduceMotion") === "1") document.documentElement.dataset.rm = "1"; } catch (e) { /* no storage */ }
const reduced = () => reduceMotion.matches || document.documentElement.dataset.rm === "1";
const FLICK = 0.6;          // px per ms: a faster flick decides the direction
// a closing flick's throw (stepSpring, issue #990). 400 ms, not 340: a 1 to 1.5 px/ms flick across a 700 px shade
// had to speed up to 2.5 to 3x the finger by the top edge to make 340 ms; now about 1.3 to 2.3x (2 px/ms and faster: even).
const THROW_MIN_MS = 180, THROW_MAX_MS = 400;
const VEL_WINDOW = 80;      // ms of finger samples used for the release velocity
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// Work that relayouts or repaints the pull-down (renderNC, paintCC after a fetch) waits while it
// moves: done mid-spring it cost 30-50 ms frames (issue #182). rest(), xRest() and swapOut() run it
// on the next frame so reads inside deferred callbacks never force a layout right after rest()'s class writes (#169).
const later = new Set();
let laterRaf = 0;
const still = () => T.mode === "idle" && X.mode === "idle";
function whenStill(fn) { if (still()) fn(); else later.add(fn); }
function runLater() {
  if (!still() || !later.size || laterRaf) return;
  laterRaf = requestAnimationFrame(() => {
    laterRaf = 0;
    if (!still()) return;
    const fns = [...later];
    later.clear();
    for (const fn of fns) { try { fn(); } catch (e) { console.error(e); } }
  });
}

// rAF may not fire while the freshly mapped surface has not been presented yet, so a timer
// runs the same frame when rAF is late (whichever comes first cancels the other).
function kick() {
  if (T.raf) return;
  T.last = performance.now();
  T.raf = requestAnimationFrame((now) => { clearTimeout(T.fallback); frame(now); });
  clearTimeout(T.fallback);
  T.fallback = setTimeout(() => {
    if (!T.raf) return;
    cancelAnimationFrame(T.raf);
    if (T.st) T.st.timer++;
    frame(performance.now());
  }, 50);
}

// Heights. Measured while the surface is still hidden or unconfigured the layout can be 0 or a
// stale size, so they are measured again whenever they are used.
// #169: the height is kept until the surface or the window changes size (a ResizeObserver marks it stale), since a
// read on every drag frame, after the frame's own style writes, was a forced layout (4 in one pull of the shade).
let hEl = null, hStale = true, vwH = window.innerHeight || 1005, uiScale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--u")) || 1;
const hRO = new ResizeObserver(() => { hStale = true; });
addEventListener("resize", () => { hStale = true; vwH = window.innerHeight || vwH; uiScale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--u")) || uiScale; });
const themeLinkEl = document.getElementById("theme-link");
if (themeLinkEl) themeLinkEl.addEventListener("load", () => { hStale = true; uiScale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--u")) || uiScale; });
function measure() {
  if (!hStale && hEl === T.el && T.h > 0) return T.h;
  // #nc is position:fixed top:0 bottom:0, so when its height is stale right after a class write use vwH first
  if (T.el && T.el.id === "nc" && vwH > 0) {
    T.h = vwH;
    if (hEl !== T.el) { if (hEl) hRO.unobserve(hEl); hEl = T.el; hRO.observe(hEl); }
    hStale = false;
    return T.h;
  }
  const h = (T.el && T.el.offsetHeight) || vwH || document.documentElement.clientHeight || 0;
  if (h > 0) T.h = h;
  if (T.el && T.el.offsetHeight > 0) { if (hEl !== T.el) { if (hEl) hRO.unobserve(hEl); hEl = T.el; hRO.observe(hEl); } hStale = false; }
  return T.h;
}
function xMeasure() {
  morphMeasure();
  return X.h;
}

// Finger position to shade position: 1:1, with a light resistance past fully open.
function band(x) {
  if (x <= 0) return 0;
  if (x <= T.h) return x;
  const limit = Math.min(80, T.h * 0.12) || 1;
  const o = x - T.h;
  return T.h + limit * (1 - 1 / (o / limit + 1));
}
function xband(x) {
  if (x <= 0) return 0;
  if (x <= X.h) return x;
  const limit = Math.min(60, X.h * 0.1) || 1;
  const o = x - X.h;
  return X.h + limit * (1 - 1 / (o / limit + 1));
}

// Frame stats of the last spring (open, close, expand, collapse), one journal line at rest (perf,
// docs/SHELL.md): journalctl --user -u phone-shell | grep "tray spring". gaps = ms between frames, late =
// the longest wait of a rAF callback after its frame time (main thread busy), timer = frames the 50 ms
// fallback in kick() had to run because no rAF came.
function statStart(which, open) {
  if (T.st) {
    if (T.st.open === open) return;
    statDone();           // turned around mid-flight: two lines, not one open line that holds the close too
  }
  T.st = { which, open, t0: performance.now(), frames: 0, gap: 0, first: 0, prev: 0, gaps: [], late: 0, timer: 0,
    wait: open && T.askedAt ? Math.round(performance.now() - T.askedAt) : 0 };   // open request to motion start
  T.askedAt = 0;
}
function statFrame(now) {
  const s = T.st;
  if (!s) return;
  const late = performance.now() - now;
  if (late > s.late) s.late = Math.round(late);
  if (s.frames) { const g = Math.round(now - s.prev); if (g > s.gap) s.gap = g; if (s.gaps.length < 64) s.gaps.push(g); }
  else s.first = Math.round(now - s.t0);
  s.prev = now;
  s.frames++;
}
// The same for a finger drag (pull from the strip or a page grip), logged at release as
// "tray drag": lag = px between where the finger puts the tray and where it was painted (0 since tracking is 1:1).
function dragBegin(from) { T.dst = { which: T.drive === "x" ? "cc" : "nc", from, t0: performance.now(), frames: 0, prev: 0, gap: 0, gaps: [], lag: 0, lagMax: 0 }; }
function dragStat(now) {
  const s = T.dst;
  if (!s) return;
  if (s.frames) { const g = Math.round(now - s.prev); if (g > s.gap) s.gap = g; if (s.gaps.length < 64) s.gaps.push(g); }
  s.prev = now;
  s.frames++;
  const lag = T.drive === "x" ? Math.abs(xband(X.raw) - X.pos) : Math.abs(band(T.raw) - T.pos);
  s.lag += lag;
  if (lag > s.lagMax) s.lagMax = lag;
}
function dragDone() {
  const s = T.dst;
  T.dst = null;
  if (s && s.frames) console.log("tray drag " + s.which + " " + s.from + ": " + s.frames + " frames " + Math.round(performance.now() - s.t0) + " ms lag " + (s.lag / s.frames).toFixed(1) + " max " + s.lagMax.toFixed(1) + " gap " + s.gap + " gaps " + s.gaps.join(" "));
}
function statDone() {
  const s = T.st;
  T.st = null;
  if (s && s.frames) console.log("tray spring " + s.which + " " + (s.open ? "open" : "close") + ": " + s.frames + " frames " + Math.round(performance.now() - s.t0) + " ms wait " + s.wait + " first " + s.first + " late " + s.late + " timer " + s.timer + " gap " + s.gap + (s.note || "") + " gaps " + s.gaps.join(" "));
}

// One spring step (semi-implicit Euler in 4 ms substeps); false once it has come to rest.
function stepSpring(o, dt) {
  // A flick that closes the shade: a throw instead of the spring (issue #990, ui lane 2026-11-06). The spring's pull
  // over about 800 px turned a 2.4 px/ms flick into 6.9 px/ms in one frame; the throw starts at the finger's speed and
  // speeds up evenly so the shade is gone within THROW_MAX_MS. The shade leaves past the top edge, so it need not slow
  // down. o.vel stays the throw's speed, so a finger that catches it carries on from there.
  const th = o.throw;
  // (only while nothing else moved it: a finger that caught it, or a turn-around, put pos somewhere else)
  if (th && th.target === o.target && (th.last === undefined || Math.abs(o.pos - th.last) < 0.5)) {
    th.t = Math.min(th.T, th.t + dt);
    o.pos = th.x0 + th.v0 * th.t + 0.5 * th.a * th.t * th.t;
    o.vel = th.v0 + th.a * th.t;
    th.last = o.pos;
    if (th.t >= th.T || (th.v0 < 0 ? o.pos <= o.target : o.pos >= o.target)) { o.pos = o.target; o.vel = 0; o.throw = null; return false; }
    return true;
  }
  o.throw = null;
  const s = reduced() ? SPRING_FAST : SPRING;
  const n = Math.max(1, Math.ceil(dt / 0.004));
  const step = dt / n;
  for (let i = 0; i < n; i++) {
    o.vel += (-s.k * (o.pos - o.target) - s.c * o.vel) * step;
    o.pos += o.vel * step;
  }
  if (Math.abs(o.pos - o.target) < 0.4 && Math.abs(o.vel) < 8) { o.pos = o.target; o.vel = 0; return false; }
  return true;
}

function frame(now) {
  T.raf = 0;
  if (!T.which) return;
  const j0 = performance.now(), wasLive = X.live;
  if (T.mode === "spring" || X.mode === "spring") statFrame(now);
  if (T.mode === "drag") measure();
  const dt = T.fresh ? 0 : Math.min(Math.max((now - T.last) / 1000, 0), 1 / 30);
  T.fresh = false;
  T.last = now;
  let again = false, tDone = false, xDone = false;
  let rT = T.raw, rX = X.raw;
  if (T.mode === "drag" || X.mode === "drag") { [rT, rX] = rawsAt(now); again = true; }   // a frame every vblank while a finger is down
  if (T.mode === "drag") {
    T.pos = band(rT);
    dragStat(now);
    const cr = crossedAt(T.pos);
    if (cr !== T.crossed) { T.crossed = cr; if (X.mode !== "drag") hap("tick"); }
  } else if (T.mode === "spring") {
    if (stepSpring(T, dt)) again = true; else tDone = true;
  }
  if (X.mode === "drag") {
    X.pos = xband(rX);
    if (T.mode !== "drag") dragStat(now);
    const cr = xCrossedAt(X.pos);
    if (cr !== X.crossed) { X.crossed = cr; hap("tick"); }
  } else if (X.mode === "spring") {
    if (stepSpring(X, dt)) again = true; else xDone = true;
    // a collapse lands on the compact shade without dipping under it (the morph clamps at 0, so a dip only showed as
    // a stall and could take the control center down and up again)
    if (X.target === 0 && X.pos < 0 && !xDone) { X.pos = 0; X.vel = 0; xDone = true; }
  }
  const j1 = performance.now();
  paint();
  const j2 = performance.now();
  if (j2 - j0 > 12) console.log("tray slow frame: js " + (j2 - j0).toFixed(1) + " ms (paint " + (j2 - j1).toFixed(1) + ", late " + (j0 - now).toFixed(1) + ")" + (X.live !== wasLive ? " xlive " + X.live : "") + " T " + T.mode + " X " + X.mode);
  if (xDone) xRest();
  if (tDone) rest();
  if ((tDone || xDone) && T.mode !== "spring" && X.mode !== "spring") statDone();
  if (again && T.which) kick();
}

// Shade slide, scrim fade and the content easing in, all from pos; then the control center, which
// rides with the shade and slides down from its top edge, and the dim layer between them.
function easeKids(kids, q) {
  for (let i = 0; i < kids.length; i++) {
    const k = clamp01((q - i * 0.07) / 0.75);
    const st = kids[i].style;
    if (k >= 1) { if (st.transform !== ID) { st.transform = ID; st.opacity = op(1); } continue; }    // not "": see ID
    const e = 1 - (1 - k) * (1 - k) * (1 - k);
    st.transform = "translate3d(0," + ((e - 1) * 18 * T.u).toFixed(2) + "px,0) scale(" + (0.985 + 0.015 * e).toFixed(4) + ")";
    st.opacity = op(e);
  }
}
function paint() {
  const el = T.el;
  if (!el) return;
  const h = T.h;
  if (T.pos !== T.painted) {
    T.painted = T.pos;
    el.style.transform = Math.abs(T.pos - h) < 0.01 ? ID : "translate3d(0," + (T.pos - h).toFixed(2) + "px,0)";
    const q = h > 0 ? clamp01(T.pos / h) : 0;
    $("scrim").style.opacity = op(q);
    // While the control center is out its morph owns the shade's children: their easing waits (xLive
    // catches it up when the control center goes away).
    if (!X.live) easeKids(T.kids, q);
  }
  const showX = X.pos > 0.01 || X.mode === "drag" || (X.mode === "spring" && X.target > 0);
  if (!showX) { if (X.live) xLive(false); return; }
  if (!X.live) xLive(true);
  // The control center rides with the shade (same offset) and morphs in place.
  const off = T.pos - h;
  if (off !== X.painted) { X.painted = off; $("cc").style.transform = Math.abs(off) < 0.01 ? ID : "translate3d(0," + off.toFixed(2) + "px,0)"; }
  morph(X.h > 0 ? clamp01(X.pos / X.h) : 0);
}

// will-change while the shade moves or is open (see .tray.anim in overlay.css). Dropping it at
// rest made every close start by creating and painting the tray's layers again: two frames of
// 30-50 ms (issue #182). clearTray drops it once the tray is closed.
const will = (on) => { if (T.el) T.el.classList.toggle("anim", on); };

// Once the warm-up has run (board task #20) the shade keeps its layers when it closes: .anim (will-change) stays, and
// its children rest at ID and 0.999 instead of "" (see ID: from "" the next pull created and painted every layer of the
// shade again in its first frame, 21 to 33 ms, WebKit Timeline 2026-11-01). Closed, it is hidden (visibility), so the
// kept layers cost memory only, not drawing.
const KEEP = true;        // keep the layers after the warm-up (false: drop them at every close, as before)
const keepLayers = (el) => KEEP && WARM.done && el && el.id === "nc";
function clearTray(el) {
  const keep = keepLayers(el);
  el.classList.remove("live", "open");
  if (!keep) el.classList.remove("anim");
  el.style.transform = "";
  for (const k of el.children) { k.style.transform = keep ? ID : ""; k.style.opacity = keep ? op(1) : ""; }
}
// The dim layer behind the shade at rest: the same (kept at 0.001, which the compositor skips, or dropped)
function scrimRest(sc) {
  sc.classList.remove("on");
  if (KEEP && WARM.done) { sc.classList.add("anim"); sc.style.opacity = op(0); return; }
  sc.classList.remove("anim");
  sc.style.opacity = "";
}

// The control center and its dim layer are shown only while they are out (or moving). Put back under a shade that
// stays open it goes warm (xWarm); with drop, or under a closing shade, it is hidden and cleared.
function xLive(on, drop) {
  X.live = on;
  X.painted = NaN;
  const cc = $("cc"), xs = $("xscrim");
  if (on) {
    if (M.dirty) morphMeasure();
    cc.classList.add("live", "morph");
    cc.classList.remove("warm");
    X.warm = false;
    cc.style.opacity = op(1);       // from warm's 0.001 nothing is painted again (both under 1, see ID)
    $("nc").classList.add("xlive");
    xs.classList.add("on");
    M.p = -1;
    return;
  }
  // The morph's last frame can be a hair above 0 (the spring hands over below 0.01): leave the compact tiles exactly at
  // their rest, so nothing moves when the control center goes warm.
  if (!drop && M.p > 0) morph(0);
  $("nc").classList.remove("xlive");
  xs.classList.remove("on");
  if (!drop && S.tray && T.which && T.target > 0 && !S.ccEdit) {
    X.warm = true;                  // the morph left it at progress 0: hide it as it is
    cc.style.opacity = "0.001";
    cc.classList.add("warm");
  } else if (KEEP && WARM.done && !S.ccEdit) {
    ccRestWarm(cc);                 // closed too: it stays warm (see ccRestWarm)
  } else {
    X.warm = false;
    morphClear();
    clearTray(cc);
    cc.classList.remove("morph", "warm");
    cc.style.opacity = "";
  }
  if (T.el && T.h > 0) easeKids(T.kids, clamp01(T.pos / T.h));    // the shade's easing that waited under it
}
// After the warm-up (board task #20) the control center also stays warm while the shade is closed: a pull that went on
// past the shade made it live from cold, painting about 26 layers in that frame (29 to 48 ms panel gaps at the crossing,
// trayflip.sh 2026-11-01). Hidden like this it costs memory only (the same as under an open shade).
function ccRestWarm(cc) {
  X.warm = true;
  cc.style.opacity = "0.001";
  cc.style.transform = ID;
  cc.classList.add("live", "morph", "warm");
  if (M.dirty) morphMeasure();
  M.p = -1;
  morph(0);
}
// Warm: while the shade rests open, the control center is live and laid out at progress 0 (morph), but invisible
// (opacity 0.001, which the compositor skips) and untouchable (.warm: no pointer events). An expand then changes only
// transforms and opacity; made live at its start, the control center painted all its layers in that first frame
// (about 26, issue #571). Its layers stay in memory while the shade is open; they are painted once, after the
// shade has come to rest (rest(), 150 ms later), and again only when a tile changes.
function xWarm() {
  if (X.live || X.warm || !S.tray || !T.which || T.target <= 0 || !still() || S.ccEdit || S.locked) return;
  const cc = $("cc");
  X.warm = true;
  fitIfDirty();
  cc.style.opacity = "0.001";
  cc.style.transform = ID;
  cc.classList.add("live", "morph", "warm");
  morphMeasure();
  morph(0);
}
function xReset() {
  X.mode = "idle"; X.pos = 0; X.vel = 0; X.target = 0; X.raw = 0;
  S.ccExpanded = false;
  if (X.live || X.warm) xLive(false, true);
  clearInterval(ccRefresh);
}

// First-pull warm-up (board task #20, issue #839). The first pull after the page loads (a boot, a phone-shell
// restart) painted every layer of the shade and the control center for the first time: its finger frames ran 20 to
// 59 ms (port/tmp/shell/trayab.sh, 2026-11-01; warm pulls 8 to 9 ms). So once, when the page is up and the phone
// unlocked, the surface is taken with no input (banner mode: the host sets an empty input region), the open shade and
// the control center (collapsed, then expanded) are laid out at opacity 0.001 (painted, not shown, as xWarm) for a
// few frames, and put back. The first real pull then finds its textures, glyphs and shaders ready. It costs the memory
// the first pull would have taken anyway. Anything that opens the shade meanwhile ends it at once (begin()); without
// frames (the screen off) it is not counted and the next unlock tries again.
const WARM = { done: false, on: false, drawn: false, t: 0, t0: 0, guard: 0, n: 0 };
function warmSoon(ms) {
  if (WARM.done || !hosted) return;
  clearTimeout(WARM.t);
  WARM.t = setTimeout(warmUp, ms);
}
function warmUp() {
  if (WARM.done || WARM.on || !hosted || S.locked) return;           // locked: the next unlock tries again
  if (S.tray || T.which || S.banner || S.hud || S.toast || CLAIMS.size || FLOATS.size) { warmSoon(3000); return; }
  WARM.on = true; WARM.drawn = false; WARM.n = 0; WARM.t0 = performance.now();
  clearTimeout(WARM.guard);
  WARM.guard = setTimeout(() => warmEnd(false), 2000);      // no map or no frames: give up quietly
  needSurface("banner", false, () => {
    if (!WARM.on) return;
    if (S.tray || T.which || S.locked) { warmEnd(false); return; }
    const nc = $("nc"), cc = $("cc"), sc = $("scrim");
    prepare();
    T.h = nc.offsetHeight || T.h;
    nc.style.opacity = "0.001"; nc.style.transform = ID;
    nc.classList.add("live", "anim");
    sc.classList.add("anim"); sc.style.opacity = "0.001";
    for (const k of nc.children) if (k.id !== "xscrim") { k.style.transform = ID; k.style.opacity = op(1); }
    fitIfDirty();
    cc.style.opacity = "0.001"; cc.style.transform = ID;
    cc.classList.add("live", "morph", "warm");
    morphMeasure(); morph(0);
    const step = () => {
      if (!WARM.on) return;
      WARM.n++;
      if (WARM.n === 2) morph(1);          // the expanded control center's layers too
      if (WARM.n === 3) morph(0);
      if (WARM.n < 4) { requestAnimationFrame(step); return; }
      WARM.drawn = true;
      warmEnd(false);
    };
    requestAnimationFrame(step);
  });
}
// quiet: a real open takes over (begin()), so the surface stays and no region is sent
function warmEnd(quiet) {
  if (!WARM.on) return;
  WARM.on = false;
  clearTimeout(WARM.guard);
  const nc = $("nc"), cc = $("cc"), sc = $("scrim");
  WARM.done = WARM.drawn;
  if (!X.live && !X.warm) {
    if (KEEP && WARM.done && !S.ccEdit) ccRestWarm(cc);
    else { morphClear(); clearTray(cc); cc.classList.remove("morph", "warm"); cc.style.opacity = ""; cc.style.transform = ""; M.p = -1; }
  }
  nc.style.opacity = "";
  if (!T.which) { clearTray(nc); scrimRest(sc); }
  console.log("overlay: warm-up " + (WARM.drawn ? "done" : quiet ? "cut short by an open" : "not drawn") + ", " + WARM.n + " frames, " + Math.round(performance.now() - WARM.t0) + " ms");
  if (quiet) return;
  sendRegion();
  maybeHide();
}

// Shade spring came to rest: an open shade stays up, a closed one lets go of the surface.
// One journal line each time the pull-down comes to rest in a new state ("tray rest mid", "tray rest full"; the
// pull-down sweep reads it, and so can anyone checking which state a pull landed in). The spring lines cannot tell:
// an expand that runs with the shade's own spring logs only "tray spring nc open".
let restSeen = "";
function restLog() {
  const st = !S.tray ? "" : S.ccExpanded ? "full" : "mid";
  if (!st) restSeen = "";
  else if (st !== restSeen && still()) { restSeen = st; console.log("tray rest " + st); }
}
function rest() {
  T.mode = "idle";
  if (T.target > 0) {
    T.restAt = performance.now();
    T.el.classList.add("open");
    if (T.tapPending) { T.tapPending = false; hap("tap"); }     // it settled open
    restLog();
    runLater();
    clearTimeout(X.warmAt);
    X.warmAt = setTimeout(xWarm, 150);       // not in the frame it landed in
    return;
  }
  const sc = $("scrim");
  clearTray(T.el);
  xReset();
  scrimRest(sc);
  T.which = null; T.el = null; T.kids = []; T.pos = 0; T.painted = -1;
  restSeen = "";
  if (S.ccEdit) setEdit(false);
  runLater();
  // A banner or the HUD that came up while the shade closed sent no region then (the tray owned it): without
  // this it stayed untouchable for its whole life (2026-10-22). Nothing up: the surface goes (maybeHide). (Keeping it
  // 1.2 s longer did not help a quick next pull, and it kept the host's top strip parked, so that pull went through the
  // page's own, slower touch path: tmp/shell/remap.sh 2026-11-01.)
  sendRegion();
  maybeHide();
}
// Control center spring came to rest: expanded, or back under the shade.
function xRest() {
  X.mode = "idle";
  X.restAt = performance.now();
  if (X.target > 0) {
    $("cc").classList.add("open");
    S.ccExpanded = true;
  } else {
    S.ccExpanded = false;
    if (X.live) xLive(false);                // warm again under the open shade
    clearInterval(ccRefresh);
    if (S.ccEdit) setEdit(false);
  }
  restLog();
  runLater();
}

// Drop whatever is showing at once (no animation).
function swapOut() {
  if (T.raf) { cancelAnimationFrame(T.raf); T.raf = 0; }
  for (const t of ["nc", "cc"]) clearTray(trayEl(t));
  scrimRest($("scrim"));
  X.live = true; xReset();
  T.which = null; T.el = null; T.kids = []; T.mode = "idle"; T.pos = 0; T.vel = 0; T.painted = -1;
  T.opened = false; T.tapPending = false; T.host = false; T.page = null; T.st = null; T.dst = null;
  G = null; B = null;
  clearTimeout(S.ticker); clearInterval(ccRefresh);
  watchMedia(false);
  runLater();
}

// Make the shade the animated one. Keeps its position when it is already showing (closing, say).
function begin() {
  if (WARM.on) warmEnd(true);         // the warm-up gives way to a real open
  const el = trayEl("nc");
  if (T.which !== "nc") {
    T.which = "nc"; T.el = el; T.kids = [...el.children].filter((k) => k.id !== "xscrim");
    T.pos = 0; T.vel = 0; T.mode = "idle"; T.opened = false; T.painted = -1;
    X.mode = "idle"; X.pos = 0; X.vel = 0; X.target = 0;
  }
  el.classList.add("live", "anim");
  $("scrim").classList.add("anim");
  T.h = measure() || vwH || 1005;
  T.u = uiScale || 1;
  T.fresh = true;
}

// An unchanged shade is not rebuilt on open (22 cards took about 60 ms before the spring could
// start); the times and date are refreshed instead. Cards that arrived while it was closed do not
// play their pop animation inside the opening shade. The quick settings paint from the last known
// state at once; the fresh answer lands once the spring rests.
function prepare() {
  S.fresh.clear();
  if (S.ncStale || S.dirty || !$("nc-list").firstChild) renderNC(); else tickTimes();
  paintCC();
  refreshCC();
  refreshMedia();
}

// Marking read answers with a notification-state event and loadApps with a list: both re-render
// the shade, so they run once the spring rests (whenStill).
const ncOpened = () => { api("/api/notifications/read", {}); loadApps(); };
function afterOpen() {
  watchMedia(true);
  whenStill(ncOpened);
  for (const n of S.items) n.read = true;
  startTicker();
}

// Let go of the shade: spring to open or closed, starting at the finger's velocity (px/s). Closing
// sends the control center back with it.
function settle(open, v0) {
  if (!T.which) return;
  const sc = $("scrim");
  will(true);
  // The shade can change height while open: measure again so the spring starts from what is on screen.
  const full = T.mode === "idle" && T.pos === T.h;
  measure();
  if (full) T.pos = T.h;
  T.mode = "spring";
  statStart(X.pos > 0 && !open ? "cc" : "nc", open);
  T.target = open ? T.h : 0;
  T.vel = Math.max(-6000, Math.min(6000, v0 || 0));
  T.throw = null;
  // Closing on a flick (finger moving up faster than FLICK): the throw in stepSpring. Duration from the distance at the
  // finger's speed, 180 to 340 ms; the even acceleration makes up the rest. Reduce motion keeps its short spring.
  if (!open && T.vel < -FLICK * 1000 && !reduced() && T.pos > 1) {
    const d = T.pos, v0 = T.vel / 1000;                         // px, px per ms (negative: up)
    const Tms = Math.max(THROW_MIN_MS, Math.min(THROW_MAX_MS, d / -v0));
    const a = 2 * (-d - v0 * Tms) / (Tms * Tms);                 // px per ms²: lands at 0 at Tms
    T.throw = { target: 0, x0: d, v0: T.vel, a: a * 1e6, T: Tms / 1000, t: 0 };   // in seconds, as stepSpring's dt
    if (T.st) T.st.note = " throw v " + v0.toFixed(2) + " end " + (v0 + a * Tms).toFixed(2) + " px/ms";   // statDone: the feel check's numbers
  } else if (T.st && !open) T.st.note = " spring v " + (T.vel / 1000).toFixed(2) + " px/ms";
  // The frame request goes out before the host messages below (hint, region): the UI process handles them in order,
  // so WebKit's display link started about 4 ms later behind them (issue #581). frame() runs after all of this.
  kick();
  fastHz(650);
  if (open) {
    clearTimeout(T.failsafe);
    S.tray = "nc";
    sc.classList.add("on");
    host({ op: "region", x: 0, y: 0, w: 8192, h: 8192 });   // open (or caught again while closing): take input
    if (!T.opened) { T.opened = true; T.tapPending = true; afterOpen(); }
  } else {
    S.tray = null;
    T.opened = false;
    T.tapPending = false;
    G = null; B = null;
    // The control center rides out with the shade where it is (its offset adds the shade's): one spring,
    // not two, so the close costs what a plain shade close does. rest() puts it away.
    if (X.mode === "drag" || X.mode === "hold" || X.mode === "spring") { X.mode = "idle"; X.vel = 0; X.raw = X.pos; }
    if (X.pos <= 0.01) X.pos = 0;
    host({ op: "region", x: 0, y: 0, w: 0, h: 0 });     // closing: touches go through to the app below
    // Failsafe: if the spring never reaches rest, drop the shade and unmap the surface anyway. Cleared when it
    // opens again, so the timer of an earlier close cannot cut a later close short.
    clearTimeout(T.failsafe);
    T.failsafe = setTimeout(() => { if (!S.tray && T.which && T.mode !== "drag") { swapOut(); sendRegion(); maybeHide(); } }, 1200);
    sc.classList.remove("on");
    clearTimeout(S.ticker); clearInterval(ccRefresh);
    watchMedia(false);
    if (S.panel || S.reveal) S.ncStale = true;
    S.panel = null; S.reveal = null;
    commitClear();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }
  kick();
}

// Let go of the control center: spring to expanded or back under the shade.
function xSettle(open, v0) {
  if (!T.which) return;
  if (open && S.locked) open = false;
  xMeasure();
  X.mode = "spring";
  statStart("cc", open);
  X.target = open ? X.h : 0;
  X.vel = Math.max(-6000, Math.min(6000, v0 || 0));
  kick();             // before the hint, as in settle()
  fastHz(650);
  if (open && !S.ccExpanded) {
    S.ccExpanded = true;
    hap("tick");
    clearInterval(ccRefresh);
    ccRefresh = setInterval(refreshCC, 4000);
  }
  if (!open) S.ccExpanded = false;
  kick();
}

function openTray(which) {
  S.mdOuts = undefined;             // #191: the output list opens closed; the route glyph reads the active output
  if (S.cc && S.cc.media) readOuts();
  if (S.locked) return;
  if (H.on && !S.tray) { H.on = false; H.items = null; H.seq++; renderNC(); }      // a new pull starts on the notifications
  const exp = which === "cc";
  if (S.tray && T.which) {             // already down: expand or collapse the control center
    if (exp !== (X.target > 0)) { if (exp) fitIfDirty(); xSettle(exp, exp ? 600 : 0); }
    return;
  }
  // Still closing (a close and an open back to back): turn the spring around where the shade is. Dropping it and
  // sliding a new one in from the top edge showed as a jump (2026-10-22). Its content is what was just on screen;
  // a stale list is redrawn once it rests (scheduleRender waits for that).
  if (T.which && S.mapped) {
    T.askedAt = performance.now();
    hideBanner(true);
    dropPills();
    if (S.ncStale || S.dirty) scheduleRender();
    refreshCC();
    refreshMedia();
    if (exp) fitIfDirty();
    needSurface("tray", true, () => {
      if (!T.which) return;
      settle(true, 600);
      if (exp) xSettle(true, 600);
    });
    return;
  }
  if (T.which) swapOut();
  S.tray = "nc";
  T.askedAt = performance.now();
  hideBanner(true);
  dropPills();
  prepare();
  if (exp) fitIfDirty();
  needSurface("tray", true, () => {
    if (S.tray !== "nc") return;
    begin();
    settle(true, 600);
    if (exp) xSettle(true, 600);
  });
}

function closeTray(v0) {
  if (!S.tray) {
    if (T.which && T.mode === "hold") resumeHold();       // a touch caught it while it closed
    return;
  }
  if (!T.which) { S.tray = null; maybeHide(); return; }   // still waiting for the surface
  settle(false, typeof v0 === "number" ? v0 : 0);
}

// Finger samples (time ms, raw position px): keep ~120 ms, slope of the last 80 ms by least squares.
function pushSample(t, y) {
  const s = T.samples;
  s.push({ t, y });
  while (s.length > 2 && s[0].t < t - 120) s.shift();
}

// The finger, resampled at each frame (board task #20). A drag used to paint only in frames where a finger sample had
// arrived: touches come at 120 Hz like the frames, so with any jitter on the way (the host's strip, its idle flush,
// the page's event loop) some frames got none and the shade stood still for 16 ms, then jumped (trayab.sh 2026-11-01:
// single 15-25 ms gaps in most drags). Now every frame runs while a finger is down and paints where the finger was
// RS_DELAY ms before it, between the two samples around that time (Android resamples the same way), or a little past
// the newest one along its last slope when that is late (at most one sample interval). The samples' clock (the host's
// touch times, or the page's event times) is matched to the frame clock by the smallest arrival delay seen in the drag.
// T.raw and X.raw stay the finger's own last position: a release springs from there.
const RS_DELAY = 5;
function sample(kind, t, y) {
  if (!T.samples.length) T.rsOff = Infinity;
  T.rsKind = kind;                     // "full" (pullApply), "t" (T.raw) or "x" (X.raw)
  const off = performance.now() - t;
  if (!(off >= T.rsOff)) T.rsOff = off;
  pushSample(t, y);
}
function resampled(now) {
  const s = T.samples;
  if (!s.length || !isFinite(T.rsOff)) return null;
  const te = now - T.rsOff - RS_DELAY, last = s[s.length - 1];
  if (te >= last.t) {
    if (s.length < 2) return last.y;
    const prev = s[s.length - 2], dt = last.t - prev.t;
    if (!(dt > 0)) return last.y;
    return last.y + ((last.y - prev.y) / dt) * Math.min(te - last.t, dt);
  }
  for (let i = s.length - 1; i > 0; i--) {
    const a = s[i - 1], b = s[i];
    if (a.t <= te) return b.t > a.t ? a.y + ((b.y - a.y) * (te - a.t)) / (b.t - a.t) : b.y;
  }
  return s[0].y;
}
// [shade raw, control center raw] to paint this frame
function rawsAt(now) {
  const y = resampled(now);
  if (y === null) return [T.raw, X.raw];
  if (T.rsKind === "full") return [Math.min(y, T.h), X.mode === "drag" ? (y > xFrom() ? ((y - xFrom()) / PULL_GAIN) * xGain() : 0) : X.raw];
  return T.rsKind === "x" ? [T.raw, y] : [y, X.raw];
}

function velocity(tEnd) {
  const s = T.samples;
  if (s.length < 2) return 0;
  const end = tEnd || s[s.length - 1].t;
  const w = s.filter((p, i) => p.t >= end - VEL_WINDOW && (i === 0 || p.t >= s[i - 1].t));
  if (w.length < 2) return 0;
  const t0 = w[0].t;
  let st = 0, sy = 0, stt = 0, sty = 0;
  for (const p of w) { const x = p.t - t0; st += x; sy += p.y; stt += x * x; sty += x * p.y; }
  const n = w.length;
  const den = n * stt - st * st;
  if (den < 1) return 0;
  return (n * sty - st * sy) / den;
}

// A pull from the top edge: full is the finger's travel times PULL_GAIN from where the shade was. The
// shade takes it up to fully down: the middle stop (quick settings row and notifications), with a tick. The middle
// stop is sticky (owner, 2026-11-04: "too easy to get to the control center and not notifications"): a first pull
// from the closed shade goes on into the control center only once full passes X_DETENT times the shade (the finger
// still down after about 75% of the screen); until then the shade rests there. A pull caught on a shade that was
// still open has no detent. Not in edit mode or locked.
// A two-finger pull (issue #916, phone-shell.py on_strip_touch) has no detent either and starts the control center
// at 60% of the shade, so the two fingers bring both down together.
const xFrom = () => (T.two ? T.h * 0.6 : T.fromOpen ? T.h : T.h * X_DETENT);
function pullApply(full, t) {
  T.full = full;
  T.raw = Math.min(full, T.h);
  if (full >= T.h && !T.midTick && !T.fromOpen && !T.two) { T.midTick = true; hap("tick"); }
  if (full > xFrom() && !S.locked) {
    if (X.mode !== "drag") {
      if (!X.h || (!X.live && (!X.warm || M.dirty || fitDirty))) { fitIfDirty(); xMeasure(); }   // warm: measured already
      X.mode = "drag"; X.fromOpen = false; X.crossed = false; X.target = 0;
    }
    X.raw = ((full - xFrom()) / PULL_GAIN) * xGain();
  } else if (X.mode === "drag") X.raw = 0;
  sample("full", t || 0, full);
}

// Finger lifted. The shade opens past 35% (or 65% of the way back when it started open), or follows a
// flick; a pull that went on into the control center keeps the shade open and expands it past 35%.
function release(tEnd, cancelled) {
  const tDrag = T.mode === "drag", xDrag = X.mode === "drag";
  if (!tDrag && !xDrag) return;
  dragDone();
  const v = cancelled ? 0 : velocity(tEnd);
  const drive = T.drive;
  T.host = false; T.page = null; T.drive = "";
  measure();
  // Speak Screen: the shade goes back up and the reading starts (shell/speakscreen.mjs; its bar is ui/speakscreen.js)
  if (T.speak) { T.speak = false; settle(false, 0); if (!cancelled) speakNow(); return; }
  if (drive === "x") { xRelease(v, cancelled); return; }
  T.pos = band(T.raw);
  let open;
  if (v > FLICK) open = true;
  else if (v < -FLICK) open = false;
  else open = T.fromOpen ? T.pos > T.h * 0.65 : T.pos > T.h * 0.35;
  if (xDrag && X.pos > X.h * 0.12 && v > -FLICK) open = true;
  if (open) host({ op: "kb", on: true });
  if (!open) { settle(false, v * 1000); return; }
  settle(true, xDrag ? 0 : v * 1000);
  if (T.two && !xDrag) { T.two = false; fitIfDirty(); xSettle(true, 600); return; }   // two fingers, let go early
  if (xDrag) {
    const vx = drive === "pull" ? (v / PULL_GAIN) * xGain() : v;
    X.pos = xband(X.raw);
    // A first pull (from the closed shade) expands only when the finger let go slowly past 35% of the control
    // center: a flick, however long, lands at the middle stop (owner, 2026-11-04).
    const first = drive === "pull" && !T.fromOpen;
    // Two fingers: open is the whole control center, a flick included (as Android's two-finger pull).
    if (T.two) { T.two = false; xSettle(true, Math.max(0, vx * 1000)); return; }
    xSettle(first ? Math.abs(vx) <= FLICK && X.pos > X.h * 0.35
      : vx > FLICK ? X.pos > X.h * 0.12 : vx < -FLICK ? false : X.pos > X.h * 0.35, vx * 1000);
  }
}
function xRelease(v, cancelled) {
  if (T.mode === "hold") resumeHold();
  X.pos = xband(X.raw);
  let open;
  if (v > FLICK) open = true;
  else if (v < -FLICK) open = false;
  else open = xCrossedAt(X.pos);
  // From the expanded control center a hard flick up, or a swipe on past its top, closes everything.
  if (!cancelled && X.fromOpen && !open && (v < -FLICK_ALL || X.raw < -X.h * 0.2)) { settle(false, v * 1000); return; }
  xSettle(open, v * 1000);
}

// Speak Screen (#193): read the screen now. A refusal (the assistant is talking, a call) is a thud; a failed read
// shows its reason on the bar (the speak event).
function speakNow() {
  api("/api/speak/start", {}).then((r) => { if (r && r.ok === false && r.busy) hap("thud"); });
}

// Called by phone-shell.py while a finger drags down from the top edge strip (or the home page's status
// bar). Times are the host's touch timestamps (ms); move carries every sample since the last call.
// The zone (left or right) no longer matters: there is one pull-down.
function pull(zone, phase, dy, t, extra) {
  if (phase === "two") {                           // a second finger on the strip during this pull
    // Speak Screen on (Settings > Accessibility, #193): two fingers read the screen instead, at the lift (release)
    if (S.speakScreen && T.mode === "drag" && T.host && !S.locked && !T.two && !T.speak) { T.speak = true; hap("tick"); return; }
    if (T.speak) return;
    if (T.mode === "drag" && T.host && !S.locked && !T.two) { T.two = true; hap("tick"); pullApply(T.full, T.samples.length ? T.samples[T.samples.length - 1].t : 0); kick(); }
    return;
  }
  if (phase === "start") {
    T.two = false; T.speak = false;
    if (S.locked) return;
    S.tray = "nc";
    hideBanner(true);
    dropPills();
    if (T.which !== "nc") prepare();
    begin();
    G = null; B = null;
    T.mode = "drag";
    T.drive = "pull";
    T.host = true; T.page = null; T.hostAt = performance.now();
    T.fromOpen = T.opened;
    T.midTick = T.opened;
    T.full = T.pos;
    // From the first move: the strip's start threshold (PULL_START) is subtracted, not caught up.
    T.base = T.pos - (dy || 0) * PULL_GAIN;
    T.crossed = crossedAt(T.pos);
    T.raw = T.pos;
    T.samples = [];
    dragBegin("strip");
    sample("full", t || 0, T.pos);
    $("scrim").classList.remove("on");
    kick();
    return;
  }
  if (T.mode !== "drag" || !T.host) return;     // the page took over, or nothing is pulled
  T.hostAt = performance.now();
  if (T.page && performance.now() - (T.page.at || 0) < 150) { if (phase === "move") return; }
  else if (T.page) T.page = null;                  // the page stopped seeing the finger: the host drives
  if (phase === "move") {
    if (Array.isArray(extra)) for (const p of extra) pullApply(T.base + p[1] * PULL_GAIN, p[0]);
    pullApply(T.base + (dy || 0) * PULL_GAIN, t || 0);
    kick();
    return;
  }
  if (!T.page) {
    // the end time can come from a different clock than the move samples: only use it when it fits
    const last = T.samples.length ? T.samples[T.samples.length - 1].t : null;
    if (last == null || (t && Math.abs(t - last) < 5000)) pullApply(T.base + (dy || 0) * PULL_GAIN, t || 0);
    else { t = last; pullApply(T.base + (dy || 0) * PULL_GAIN, last); }
  }
  release(t, extra === true);
}

// Page-side finger tracking. Normally the host strip keeps the finger for the whole pull (a Wayland
// touch stays with the surface it started on), but if the page sees it, follow it from the current
// position and ignore the host. The same code drags the open shade and the control center.
// G: the finger on the pull-down {id, x0, y0, zone, at, track, catchT, catchX}. zone: "nc" (the shade
// below its top block), "qs" (the quick settings block or the notifications header), "cc" (the
// control center), "x" (the dimmed shade under it) or "scrim".
let G = null;
function grip(elem, zone, ok) {
  elem.addEventListener("pointerdown", (e) => {
    if (e.gripped || T.page || !T.which || (B && B.id === e.pointerId)) return;     // gripped: an inner element took it (#xscrim in #nc)
    // A finger whose lift never arrived (the surface was unmapped under it) must not block the next one.
    if (G && (G.id === e.pointerId || performance.now() - G.at > 1500 || !G.track)) G = null;
    if (G || (ok && !ok(e))) return;
    const z = typeof zone === "function" ? zone(e) : zone;
    G = { id: e.pointerId, el: elem, x0: e.clientX, y0: e.clientY, zone: z, at: performance.now(), track: false,
      catchT: T.mode === "spring", catchX: X.mode === "spring", tTarget: T.target, xTarget: X.target };
    e.gripped = true;
    if (G.catchT) T.mode = "hold";      // a touch catches the pull-down mid-flight
    if (G.catchX) X.mode = "hold";
  });
}
function resumeHold() {
  let go = false;
  if (T.mode === "hold") { T.mode = "spring"; go = true; }
  if (X.mode === "hold") { X.mode = "spring"; go = true; }
  if (go) { T.fresh = true; kick(); }
}

// Which spring a vertical drag on the pull-down moves: the control center while it is out (or
// a pull down on the open shade's top block brings it), else the shade.
function gripStart(g, dy) {
  const xOut = (g.catchX ? g.xTarget : X.target) > 0 || X.pos > 1;
  const shadeOpen = (g.catchT ? g.tTarget : T.target) > 0;
  const toX = g.zone === "cc" || g.zone === "x" ? xOut || X.live
    : (g.zone === "qs" || (g.zone === "nc" && ncFits())) && dy > 0 && shadeOpen && !S.ccEdit && !S.locked;
  T.samples = [];
  if (toX) {
    if (T.mode === "hold") { T.mode = "spring"; }
    if (S.ccEdit) setEdit(false);     // the morph runs between the plain layouts
    // Warm (xWarm) it was measured at rest; measuring again forced a layout of both trays in the expand's first frame.
    if (!xOut && (!X.warm || M.dirty || fitDirty)) { fitIfDirty(); xMeasure(); }
    T.drive = "x";
    X.fromOpen = xOut;
    X.mode = "drag";
    X.base = X.pos - dy;
    X.crossed = xCrossedAt(X.pos);
    X.raw = X.pos;
    dragBegin("page");
  } else {
    if (X.mode === "hold") X.mode = "spring";
    will(true);
    T.drive = "t";
    T.fromOpen = g.catchT ? g.tTarget > 0 : T.opened;
    T.mode = "drag";
    T.base = T.pos - dy;        // 1:1 from here: the touch slop is subtracted
    T.crossed = crossedAt(T.pos);
    dragBegin("page");
    S.tray = T.which;
    $("scrim").classList.remove("on");
  }
  kick();
}

window.addEventListener("pointermove", (e) => {
  const j0 = performance.now();
  pageMove(e);
  const dj = performance.now() - j0;
  if (dj > 12) console.log("tray slow pointermove: " + dj.toFixed(1) + " ms, T " + T.mode + " X " + X.mode);
});
function pageMove(e) {
  if (B && e.pointerId === B.id) { backMove(e); return; }
  if (G) {
    if (e.pointerId !== G.id) return;
    const dx = e.clientX - G.x0, dy = e.clientY - G.y0;
    if (!G.track) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy)) { G = null; resumeHold(); return; }    // sideways: not a pull-down gesture
      G.track = true;
      // Captured from here: each move goes to the grip without a hit test of the whole page (board task #20: the
      // frames that carried pointer moves took 9 to 21 ms of the page's time, those without 6 to 8).
      try { G.el.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is gone */ }
      gripStart(G, dy);
    }
    if (G.host) return;                 // a host feeds this finger (gripHost)
    gripApply(e.clientY, e.timeStamp);
    kick();
    return;
  }
  if (T.page) {
    if (e.pointerId !== T.page.id) return;
    T.page.at = performance.now();
    pullApply(T.page.full0 + (e.clientY - T.page.y0) * PULL_GAIN, e.timeStamp);
    kick();
    return;
  }
  if (T.mode !== "drag" || !T.host) return;
  if (e.pointerType === "mouse" && !e.buttons) return;
  if (performance.now() - (T.hostAt || 0) < 150) return;   // the host strip is delivering this finger
  T.page = { id: e.pointerId, y0: e.clientY, full0: T.full || T.raw, at: performance.now() };
  T.samples = [];
  sample("full", e.timeStamp, T.page.full0);
}
// One position of the finger on a grip (page or host clock), 1:1 from where the drag started
function gripApply(y, t) {
  const dy = y - G.y0;
  if (T.drive === "x") { X.raw = X.base + dy; sample("x", t, X.raw); }
  else { T.raw = T.base + dy; sample("t", t, T.raw); }
}
// A host's feed of a grip drag (__tray.grip): "start", "move" with samples [[t, y]...], "end" at the lift; the samples
// start afresh at "start" (one clock). Not asked for now: fed by phone-shell.py through raw touch events (2026-11-01),
// in-page drags missed frames as often as with WebKit's own events (trayflip.sh 10 runs: collapse 9.0% vs 10.5% of
// commits over 12 ms, expand 32% vs 30%), so the input path is not what holds them back; the host side was removed.
function gripHost(phase, y, t, extra) {
  if (!G || !G.track) return;
  if (phase === "start") {
    if (G.host) return;
    G.host = true;
    T.samples = [];
    gripApply(y, t);
    kick();
    return;
  }
  if (!G.host) return;
  if (phase === "move") {
    if (Array.isArray(extra)) for (const p of extra) gripApply(p[1], p[0]);
    gripApply(y, t);
    kick();
    return;
  }
  if (phase === "end") {
    gripApply(y, t);
    G = null;
    release(t, !!extra);
  }
}
const ungrip = (e, cancelled) => {
  if (B && e.pointerId === B.id) { backEnd(cancelled); return; }
  if (T.page && e.pointerId === T.page.id) { release(e.timeStamp, cancelled); return; }
  if (!G || e.pointerId !== G.id) return;
  if (G.host) return;                 // the host ends it (gripHost "end")
  const g = G;
  G = null;
  if (g.track) { release(e.timeStamp, cancelled); return; }
  if (g.catchT || g.catchX) { resumeHold(); return; }       // a tap while moving: let it carry on
  if ((g.zone === "scrim" || g.zone === "x") && !cancelled) { hap("tick"); closeTray(); }
};
window.addEventListener("pointerup", (e) => ungrip(e, false));
window.addEventListener("pointercancel", (e) => ungrip(e, true));

// Back over the pull-down: the overlay sits above the side edge strips (phone-shell.py BackEdge), so it
// takes the back gesture itself. A swipe inward from either edge (over 64 px, or a quick flick over 26 px)
// closes everything, like the native back. Escape (a key Back) does the same.
const backHint = createBackHint();     // the same pill the home page and the native strips draw (backhint.js)
let B = null;
// A new first finger means every finger this page was following is gone (2026-10-21): a lost lift used to keep B
// set (no back gesture over the pull-down after that), or T.page or a tracking G set with the shade held mid-drag
// (T.page also made every grip ignore its touches). Registered before the back listener below, so it runs first.
window.addEventListener("pointerdown", (e) => {
  if (!e.isPrimary || e.pointerType === "mouse") return;
  if (B) backHint.hide();
  B = null;
  if (T.page) { release(e.timeStamp, true); return; }
  if (G) { const g = G; G = null; if (g.track) release(e.timeStamp, true); else if (g.catchT || g.catchX) resumeHold(); }
}, true);
window.addEventListener("pointerdown", (e) => {
  if (!S.tray || B) return;
  const w = window.innerWidth;
  if (e.clientX > BACK.EDGE && e.clientX < w - BACK.EDGE) return;
  B = { id: e.pointerId, x0: e.clientX, y0: e.clientY, side: e.clientX <= BACK.EDGE ? 1 : -1, armed: false, sp: backSpeed(), bt: backTracker(), dx: 0, dy: 0 };
  B.sp.add(e.timeStamp, 0);
}, true);
function backMove(e) {
  const dx = (e.clientX - B.x0) * B.side, dy = e.clientY - B.y0;
  B.sp.add(e.timeStamp, dx);
  const armed = B.bt.move(e.timeStamp, dx, dy, B.sp.get());
  if (armed !== B.armed) { B.armed = armed; hap(armed ? "tap" : "tick"); }     // arming: "tap", firmer than a tick (owner 2026-11-14)
  B.dx = dx; B.dy = dy;
  if (dx >= 2) backHint.track(B.side, dx, B.y0 + dy, armed);
}
function backEnd(cancelled) {
  const b = B;
  B = null;
  const fire = !cancelled && b.bt.fires(b.dx, b.dy, b.sp.get()) && S.tray;
  if (fire && !b.armed) hap("tap");
  backHint.release(!!fire);
  if (fire) { console.log("overlay: back closes the pull-down"); closeTray(); }
}
window.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.tray) closeTray(); });

window.__tray = {
  host(caps) { Object.assign(S.caps, caps || {}); },
  // The host forwards the home page's lock screen state (it draws the lock screen), so a lock or
  // unlock event this page missed cannot keep the trays shut (issue #192, #363).
  locked(v) {
    v = !!v;
    if (S.locked === v) return;
    console.log("overlay: lock state from the home page: " + (v ? "locked" : "unlocked"));
    S.locked = v;
    if (v) { hideBanner(false); closeTray(); } else warmSoon(800);
  },
  mapped() {
    const was = S.mapped;
    S.mapped = true;
    clearTimeout(mapWait); mapWait = 0;
    startBeat();
    const w = waiters;
    waiters = [];
    for (const fn of w) fn();
    resendRegion(true);       // #310: a remap with a banner up must not leave the region empty
    // The surface is on screen: draw the pull-down where the finger or the spring has it now.
    // (Already on screen, a show for a spring turned around: no fresh start, which would hold it for a frame.)
    if (T.which) { T.painted = -1; X.painted = NaN; if (!was) T.fresh = true; paint(); kick(); }
  },
  hidden() { S.mapped = !hosted; waiters = []; },     // the host dropped a surface it mapped early
  grip: gripHost,
  // timed (board task #20): a call over 12 ms (a missed frame at 120 Hz) is logged
  pull(zone, phase, dy, t, extra) {
    const j0 = performance.now();
    pull(zone, phase, dy, t, extra);
    const dj = performance.now() - j0;
    if (dj > 12) console.log("tray slow pull " + phase + ": " + dj.toFixed(1) + " ms, X " + X.mode + (X.live ? " live" : X.warm ? " warm" : ""));
  },
  // Tests: put the open pull-down at expand progress p (0 compact, 1 full) and leave it there.
  expandTo(p) { if (!S.tray || !T.which) return false; xMeasure(); X.mode = "idle"; X.target = p >= 1 ? X.h : 0; X.pos = p * X.h; paint(); return true; },
  // Back from the host (a key or gesture it got while the pull-down is up): true when it closed something.
  back() { if (!S.tray) return false; closeTray(); return true; },
};

// Close gestures: pull the shade's handle, header, background or scrim up; tap the scrim or the dimmed
// shade under the control center. Swipe up anywhere on the shade pushes it back, from the list too when
// the list fits on screen (then .fits gives it touch-action: none, so WebKit leaves the drag to us). A
// list that scrolls keeps native scrolling; the top block, header and footer still move it.
grip($("scrim"), "scrim");
grip($("xscrim"), "x");
let ncFitsVal = true;
const ncFits = () => ncFitsVal;
// Once a frame at most and only when no spring/drag is active (#169): reading scrollHeight/clientHeight inside a
// running animation frame after paint() wrote transforms forced a synchronous layout.
let fitsRaf = 0;
function markFits() {
  if (fitsRaf) return;
  fitsRaf = requestAnimationFrame(() => {
    fitsRaf = 0;
    whenStill(() => {
      const l = $("nc-list");
      ncFitsVal = l.scrollHeight <= l.clientHeight + 1;
      if (l.classList.contains("fits") !== ncFitsVal) l.classList.toggle("fits", ncFitsVal);
    });
  });
}
new ResizeObserver(markFits).observe($("nc-list"));
new MutationObserver(markFits).observe($("nc-list"), { childList: true, subtree: true });
markFits();
grip($("nc"), (e) => (e.target.closest("#qs, #nc-head") ? "qs" : "nc"),
  (e) => (e.target.closest("#qs") && !e.target.closest("#qs-top button")) || (e.target.closest("#nc-head, #nc-foot") && !e.target.closest("#nc-head button")) ||
    (e.target.closest("#nc-list") && ncFits() && !e.target.closest("button, input, textarea, a, .c-panel")));
// A control center taller than the screen (many tiles, a large display size) scrolls its body;
// then, as in edit mode, only the header and the handle move it. Otherwise a vertical drag from
// anywhere on it does, tiles and sliders too (a tile's tap and a slider's sideways drag are told
// apart by the first 8 px: issue #496, most of the old control center was tiles that ignored it).
const ccScrolls = () => { const b = $("cc-body"); return b.scrollHeight > b.clientHeight + 1; };
let ccFitRaf = 0;
const ccFit = () => { if (!ccFitRaf) ccFitRaf = requestAnimationFrame(() => { ccFitRaf = 0; whenStill(() => { const b = $("cc-body"), sc = ccScrolls(); if (b.classList.contains("scrolls") !== sc) b.classList.toggle("scrolls", sc); }); }); };
const ccRO = new ResizeObserver(ccFit);
ccRO.observe($("cc-grid"));
ccRO.observe($("cc-body"));
grip($("cc"), "cc", (e) => (S.ccEdit || $("cc-body").classList.contains("scrolls") ? !!e.target.closest("#cc-foot") || (!!e.target.closest("#cc-head") && !e.target.closest("button"))
  : !e.target.closest("#cc-head button, .mc button, .mc-bar, .md-outs")));

// ---------- HUD pills: volume, brightness, charging ----------
// The server sends {type:"hud", kind, value, muted?} when a volume or brightness key is
// pressed (POST /api/hud, see bin/vol and bin/bright) and {type:"charger", plugged, capacity}
// when the charger connects. The pill is an unanimated box (#hud, whose rectangle becomes the
// input region) holding an animated child: only transform and opacity move. The charging
// toast takes no input at all.
const HUD_MS = 1500;
const TOAST_MS = 2600;
const surfaceThen = (fn) => { if (S.tray || T.which) fn(); else needSurface("banner", false, fn); };
const pillsOk = () => !hosted || S.caps.banner;

// The volume and brightness pill lives in hudpill.js (sweep #129: lock.js shows the same pill on the lock screen,
// whose surface covers this one). Here it maps the surface first, joins the input region and mirrors S.hud.
const hud = createHud({
  hap, api, ok: pillsOk, surface: surfaceThen, region: sendRegion, state: (h) => { S.hud = h; }, gone: maybeHide, preHz,
  motion: { reduced, onStart: () => fastHz(500) },
});
const showHud = (kind, value, muted) => { if (!S.locked) hud.show(kind, value, muted); };   // locked: the lock page draws it

function showToast(capacity) {
  if (!pillsOk()) return;
  const cap = Math.max(0, Math.min(100, Math.round(Number(capacity))));
  if (!Number.isFinite(cap)) return;
  const box = $("toast");
  const t = S.toast || (S.toast = { timer: 0, out: false, shown: false, pending: false });
  t.out = false;
  $("toast-pct").textContent = cap + "%";
  $("toast-ic").innerHTML = ICON.flash;
  const fill = $("toast-fill");
  const start = () => {
    clearTimeout(t.timer);
    clearTimeout(t.pre);
    t.timer = setTimeout(hideToast, TOAST_MS);
    t.pre = preHz(TOAST_MS);
    // fill from empty to the current level once the pill is in (transform only)
    fill.style.transition = "none";
    fill.style.transform = "scaleX(0)";
    requestAnimationFrame(() => requestAnimationFrame(() => {
      fill.style.transition = "";
      fill.style.transform = "scaleX(" + (cap / 100).toFixed(3) + ")";
    }));
  };
  if (t.shown) { box.classList.add("in"); toastM().to(0, 0, 0, toastM().vy, "in"); start(); return; }
  if (t.pending) return;
  t.pending = true;
  surfaceThen(() => {
    if (S.toast !== t) return;
    t.pending = false;
    t.shown = true;
    sendRegion();
    const m = toastM();
    m.measure();
    m.set(0, -m.off);
    requestAnimationFrame(() => { if (S.toast === t) { box.classList.add("in"); m.to(0, 0, 0, 0, "in"); start(); } });
  });
}

function hideToast() {
  const t = S.toast;
  if (!t) return;
  t.out = true;
  const box = $("toast");
  box.classList.remove("in");
  const done = () => {
    if (S.toast !== t || !t.out) return;
    S.toast = null;
    maybeHide();
  };
  const m = toastM();
  m.to(0, -m.off, 0, m.vy, "out", done, true);
  setTimeout(done, 900);            // failsafe
}

// A tray is opening: the pills give way at once (no surface release, the tray keeps it).
function dropPills() {
  hud.drop();
  const x = S.toast;
  if (!x) return;
  clearTimeout(x.timer);
  S.toast = null;
  $("toast").classList.remove("in", "anim", "drag");
  if (toastM_) { toastM_.measure(); toastM_.set(0, -toastM_.off); }
}

// ---------- live events ----------
function onEvent(ev) {
  try { window.dispatchEvent(new CustomEvent("phone-event", { detail: ev })); } catch (e) { /* ignore */ }   // mods.js: the mods sheet and script mods' events (docs/MODS.md)
  for (const f of EXTRA_EV) { try { f(ev); } catch (e) { /* a broken extra must not stop the trays */ } }
  switch (ev.type) {
    case "notification":
      S.dnd = !!ev.dnd;
      upsert(ev.n);
      if (ev.banner) showBanner(ev.n);
      scheduleRender();
      break;
    case "notification-closed":
      S.items = S.items.filter((n) => n.id !== ev.id);
      bannerQ = bannerQ.filter((q) => q.id !== ev.id);
      if (S.banner && S.banner.id === ev.id) hideBanner(false);
      scheduleRender();
      break;
    case "notification-state": {
      const changed = JSON.stringify(ev.muted || []) !== JSON.stringify(S.muted);
      S.dnd = !!ev.dnd;
      S.muted = ev.muted || [];
      if (!ev.unread) for (const n of S.items) n.read = true;
      if (changed) { loadItems(); loadApps(); } else scheduleRender();
      break;
    }
    case "focus":                   // a Focus went on or off (shell/focus.mjs, board #76): the Do Not Disturb tile names it
      S.cc.focus = ev.active ? { active: ev.active, name: ev.name } : null;
      paintCC();
      break;
    case "notification-app":        // settings of one app changed (here, in Settings or from a script)
      S.dnd = !!ev.dnd;
      S.muted = ev.muted || [];
      if (ev.app) {
        S.apps.set(ev.app.appId, ev.app);
        if (!ev.app.allow) S.items = S.items.filter((n) => n.appId !== ev.app.appId);
      }
      refreshPanels();
      scheduleRender();
      break;
    case "cc-layout":
      if (ev.layout) adoptLayout(ev.layout);
      else { LAYOUT = loadLayout(null); serverLayout = ""; store("ov.ccLayout", ""); if (!S.ccEdit) { buildCC(); paintCC(); } }
      break;
    case "tray":
      if (ev.which === "close") closeTray();
      else openTray(ev.which === "controls" ? "cc" : "nc");
      break;
    case "media":
      if (S.tray && S.cc) { S.cc.media = ev.media; if (Array.isArray(ev.players)) S.cc.players = ev.players; else delete S.cc.players; whenStill(paintMedias); }
      break;
    case "audio-output":            // #191: an output switch from any page
      if (Array.isArray(ev.outputs)) { S.outs = ev.outputs; hud.outputsChanged(ev.outputs); if (S.mdOuts) S.mdOuts = { list: ev.outputs }; if (S.tray) whenStill(paintMedias); }
      break;
    case "sounds": if (S.cc && ev.mode) { S.cc.sound = ev.mode; delete S.hold["sound."]; whenStill(paintCC); } break;   // #183: Settings > Sound or another client
    case "hud": showHud(ev.kind, ev.value, ev.muted); break;
    case "charger": if (ev.plugged) showToast(ev.capacity); break;
    case "lock": S.locked = true; host({ op: "locked", v: true }); hideBanner(false); closeTray(); break;
    case "unlock": S.locked = false; host({ op: "locked", v: false }); warmSoon(800); break;
    case "controls":
      if (ev.cellular && S.cc) {
        const busy = ev.cellular === "starting" || ev.cellular === "stopping" ? ev.cellular : null;
        delete S.hold["cellular.busy"];
        S.cc.cellular = { ...(S.cc.cellular || {}), busy, on: ev.cellular === "on" || ev.cellular === "starting" };
        paintCC();
        if (!busy) { hap(ev.error ? "error" : "success"); setTimeout(refreshCC, 500); }
      }
      break;
    case "appearance":
      applyGlass(ev.glass);
      if (typeof ev.reduceMotion === "boolean") document.documentElement.dataset.rm = ev.reduceMotion ? "1" : "";
      setClock24(ev.clock24);
      if (typeof ev.boldText === "boolean") { if (ev.boldText) document.documentElement.dataset.bold = "1"; else delete document.documentElement.dataset.bold; }
      if (typeof ev.contrast === "boolean") { if (ev.contrast) document.documentElement.dataset.contrast = "1"; else delete document.documentElement.dataset.contrast; }
      if (typeof ev.speakScreen === "boolean") S.speakScreen = ev.speakScreen;
      if (typeof ev.screenReader === "boolean" && window.srSync) window.srSync(ev.screenReader);   // Screen reader (#200, sr-boot.js)
      break;
    case "reload":
      if ((ev.path || "").startsWith("theme/")) { $("theme-link").href = "/theme/theme.css?t=" + Date.now(); fitDirty = true; }
      else if (/(^|\/)(overlay|assistant|trays)\.(js|css|html)$/.test(ev.path || "")) location.reload();
      break;
  }
}

function watchEvents() {
  const es = new EventSource("/api/events");     // the browser reconnects after a dropped stream,
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* ignore bad event */ } };
  es.onopen = () => { loadItems(); loadApps(); loadLock(); loadGlass(); loadServerLayout(); };
  // but gives up for good after an answer that is not an event stream: start a new one then.
  es.onerror = () => {
    if (es.readyState !== EventSource.CLOSED) return;
    console.log("overlay: event stream closed, reconnecting in 3 s");
    setTimeout(watchEvents, 3000);
  };
}

async function loadGlass() {
  const a = await api("/api/appearance");
  if (a && a.glass !== undefined) applyGlass(a.glass);
  if (a && typeof a.reduceMotion === "boolean") document.documentElement.dataset.rm = a.reduceMotion ? "1" : "";
  if (a) setClock24(a.clock24);
  if (a && typeof a.boldText === "boolean") { if (a.boldText) document.documentElement.dataset.bold = "1"; else delete document.documentElement.dataset.bold; }   // Bold text (overlay.css)
  if (a && typeof a.contrast === "boolean") { if (a.contrast) document.documentElement.dataset.contrast = "1"; else delete document.documentElement.dataset.contrast; }   // Increase contrast (theme.css)
  if (a && typeof a.speakScreen === "boolean") S.speakScreen = a.speakScreen;   // the two-finger pull reads the screen (#193)
  if (a && typeof a.screenReader === "boolean" && window.srSync) window.srSync(a.screenReader);   // Screen reader (#200, sr-boot.js)
}

async function loadLock() {
  const s = await api("/api/status");
  if (s && typeof s.locked === "boolean") { S.locked = s.locked; host({ op: "locked", v: s.locked }); }
  if (!S.locked) warmSoon(1500);       // the first-pull warm-up (a locked phone warms at its unlock)
}

// ---------- start ----------
try { S.cc = JSON.parse(store("ov.cc") || "null"); } catch (e) { S.cc = null; }
if (!S.cc) S.cc = {};
if (S.cc.cellular) S.cc.cellular.busy = null;      // a cached "starting" must not stick
buildCC();
paintCC();
watchEvents();
// Tile labels are fitted once the fonts are in (then again only when the grid or the theme changes).
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!X.live) fitLabels(); });
if (location.hash === "#nc") setTimeout(() => openTray("nc"), 100);
if (location.hash === "#cc") setTimeout(() => openTray("cc"), 100);

// Tell the host whether anything is up or moving; its watchdog unmaps the surface when the
// page says "idle" (or says nothing) for about a second, so a stuck state cannot block touches.
// The report runs only while the surface is mapped (started when it is requested or mapped,
// stops itself once the page has handed the surface back), so an idle phone sends nothing.
const busy = () => !!(CLAIMS.size || FLOATS.size || S.tray || S.banner || S.hud || S.toast || (T.which && (T.mode !== "idle" || X.mode !== "idle")));
let beat = 0;
function heartbeat() {
  if (!S.mapped) { clearInterval(beat); beat = 0; return; }
  if (T.which && !S.tray && T.mode === "idle") { swapOut(); sendRegion(); maybeHide(); }
  // A spring caught by a finger whose lift never came (issue #496): let it carry on.
  if (!G && (T.mode === "hold" || X.mode === "hold")) resumeHold();
  resendRegion(false);
  host({ op: "busy", v: busy() });
}
function startBeat() { if (hosted && !beat) beat = setInterval(heartbeat, 500); }
// The scripts ran to the end: the host stops its check (a page whose scripts or styles failed to load while
// the server restarted never gets here, and the host reloads it, issue #192).
host({ op: "ready" });
