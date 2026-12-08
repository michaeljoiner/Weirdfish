// Fingerprint UI pieces shared by Settings > Security > Fingerprints (settings-fingerprints.js) and the lock screen
// (lock-fp.js). Docs: docs/SECURITY.md (Fingerprints), docs/FINGERPRINT-BACKEND.md (the touch sequence).
//
// - Glyph: a generated raster fingerprint (fp/glyph.png; its red channel is the fill order, core first) drawn on a
//   canvas, so it can light up ridge by ridge as enrol stages pass, or flash on a match. No SVG.
// - Sensor: the JV0301 sits under the panel at 540,2182 of 1080x2412, 171 px across. ring() puts a glowing ring there.
// - Touch: a press in the ring dims everything but a white spot by what HBM adds (HBM lights the whole panel; #87,
//   fp-dim.js: it was an opaque blackout, which read as a black flash on every unlock), waits until that frame is on glass, then POST /api/fingerprints/spot
//   {on, finger, x, y}. The server writes HBM, tells fpjvd to capture, and turns HBM off as soon as the frame is taken
//   (about 200 ms, `fingerprint-captured`); the page lifts the blackout at that moment.
// - Visuals (v2): ring() draws nothing itself. It keeps the hit target and the same api, and hands the look to fp-ui2.js
//   (idle breathing, touch-down bloom, scan sweep after the frame is taken, check on a match, shake and red on a miss,
//   always-on and Night Light looks). touch(), bindRing(), the blackout and endCapture() are unchanged.

import { createFp } from "./fp-ui2.js";
import { dimAlpha, layerBackground } from "./fp-dim.js";

export const SENSOR = { x: 540, y: 2182, d: 171 };
// The keep-out zone (owner, 2026-11-04): nothing but the ring, the spot and its effects may draw here on any screen that
// can arm the sensor (lock, always-on view, the enrol and Try it sheets, the confirm sheet). Panel px: a circle of
// radius 120 (the 171 px spot plus a margin for the finger's edge and the bloom), i.e. the box below. In CSS:
// calc(N * 100vw / 1080) is N panel px; lock.css and fp-ui.css keep the band y >= 2062 clear in the middle column.
export const FP_KEEPOUT = { cx: 540, cy: 2182, r: 120, x: 420, y: 2062, w: 240, h: 240 };
if (!document.getElementById("fp-ui-css")) {
  const l = document.createElement("link");
  l.id = "fp-ui-css"; l.rel = "stylesheet"; l.href = "fp-ui.css";
  document.head.append(l);
}
if (!document.getElementById("fp-ui2-css")) {
  const l = document.createElement("link");
  l.id = "fp-ui2-css"; l.rel = "stylesheet"; l.href = "fp-ui2.css";
  document.head.append(l);
}
const scale = () => window.innerWidth / 1080;      // CSS px per panel px (the page covers the whole panel)
export const PRESS_R = 120;                         // panel px: where a press counts as a fingerprint try (the keep-out circle)

let glyphImg = null, glyphData = null;
function loadGlyph() {
  if (glyphImg) return glyphImg;
  glyphImg = new Promise((ok, bad) => {
    const im = new Image();
    im.onload = () => {
      const c = document.createElement("canvas");
      c.width = im.width; c.height = im.height;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(im, 0, 0);
      glyphData = g.getImageData(0, 0, c.width, c.height);
      ok(glyphData);
    };
    im.onerror = bad;
    im.src = "/fp/glyph.png";
  });
  return glyphImg;
}
const rgb = (css) => {
  const m = /^#([0-9a-f]{6})$/i.exec(css.trim());
  if (m) { const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
  const r = /rgba?\(([^)]+)\)/.exec(css);
  return r ? r[1].split(",").slice(0, 3).map((v) => parseFloat(v)) : [255, 255, 255];
};

// A canvas that shows the glyph with ridges lit up to `progress` (0..1). glyph(size).set(p, {animate, color}).
export function glyph(cssSize, o = {}) {
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const cv = document.createElement("canvas");
  cv.className = "fpg";
  cv.width = cv.height = Math.round(cssSize * dpr);
  cv.style.width = cv.style.height = cssSize + "px";
  const g = cv.getContext("2d");
  let shown = 0, target = 0, anim = 0, lit = null, dim = null, out = null, src = null;
  const colors = () => {
    const cs = getComputedStyle(document.documentElement);
    lit = rgb(o.lit || cs.getPropertyValue("--accent") || "#ff4f6d");
    dim = rgb(o.dim || "rgba(255,255,255,.26)");
  };
  function paint(p) {
    if (!glyphData) return;
    if (!src) {
      src = glyphData;
      out = g.createImageData(src.width, src.height);
    }
    const s = src.data, d = out.data, edge = p * 255, soft = 10;
    for (let i = 0; i < s.length; i += 4) {
      const a = s[i + 3];
      if (!a) { d[i + 3] = 0; continue; }
      // a soft front: ridges just past the front blend from lit to dim
      const t = Math.max(0, Math.min(1, (edge - s[i]) / soft + 0.5));
      d[i] = dim[0] + (lit[0] - dim[0]) * t;
      d[i + 1] = dim[1] + (lit[1] - dim[1]) * t;
      d[i + 2] = dim[2] + (lit[2] - dim[2]) * t;
      d[i + 3] = a * (0.55 + 0.45 * t) * (o.alpha ?? 1);
    }
    // draw at the canvas size through a scratch canvas (putImageData does not scale)
    const tmp = paint.tmp || (paint.tmp = document.createElement("canvas"));
    tmp.width = out.width; tmp.height = out.height;
    tmp.getContext("2d").putImageData(out, 0, 0);
    g.clearRect(0, 0, cv.width, cv.height);
    g.imageSmoothingQuality = "high";
    g.drawImage(tmp, 0, 0, cv.width, cv.height);
  }
  function step() {
    const d = target - shown;
    shown = Math.abs(d) < 0.002 ? target : shown + d * 0.14;
    paint(shown);
    anim = shown !== target ? requestAnimationFrame(step) : 0;
  }
  const api = {
    el: cv,
    set(p, opt = {}) {
      target = Math.max(0, Math.min(1, p));
      if (opt.color) o.lit = opt.color;
      colors();
      if (!opt.animate) { shown = target; cancelAnimationFrame(anim); anim = 0; paint(shown); return api; }
      if (!anim) anim = requestAnimationFrame(step);
      return api;
    },
    recolor(color) { o.lit = color; colors(); paint(shown); return api; },
    get progress() { return target; },
  };
  colors();
  loadGlyph().then(() => paint(shown)).catch(() => { /* no image: the canvas stays empty */ });
  return api;
}

// The ring over the sensor: a hit target (draws nothing) plus the fp-ui2 visuals in a fixed layer above the page.
// ring({parent, cls, api, haptic, sweepDuringCapture}) -> {el, fx, show, hide, pulse(kind), state(cls, on), captured(), release(),
// refreshAmbient(), remove, contains}. api(path) is the page's GET helper (default: fetch + json), used for Night Light.
//   state("held", true/false)  finger down / up (called by touch() and its lift)
//   pulse("match" | "miss" | "stage")   check morph / shake and red / a short bloom
//   captured()                 the frame is taken (`fingerprint-captured`): the scan sweep runs, outside the white disc
// The look follows Night Light (GET /api/nightlight -> {ok, on}), read when the ring is shown. No light sensor.
export function ring(o = {}) {
  const k = scale(), d = SENSOR.d * k;
  const el = document.createElement("div");
  el.className = "fp-ring2" + (o.cls ? " " + o.cls : "");
  el.hidden = true;
  el.style.cssText = `width:${d}px;height:${d}px;left:${(SENSOR.x - SENSOR.d / 2) * k}px;top:${(SENSOR.y - SENSOR.d / 2) * k}px`;
  const parent = o.parent || document.body;
  parent.append(el);
  const fx = createFp({ parent, cls: o.cls, haptic: o.haptic, sweepDuringCapture: !!o.sweepDuringCapture, scale });
  fx.el.hidden = true;
  const getJson = o.api || ((p) => fetch(p).then((r) => r.json()));
  let gone = false;
  async function refreshAmbient() {
    try {
      const n = await getJson("/api/nightlight");
      if (!gone) fx.setAmbient(!!(n && n.ok && n.on));
    } catch (e) { /* no answer: keep the last look */ }
  }
  return {
    el, fx,
    show() { el.hidden = false; fx.el.hidden = false; fx.idle(); fx.resize(); refreshAmbient(); },
    hide() { el.hidden = true; fx.idle(); fx.el.hidden = true; },
    pulse(kind) {
      if (kind === "match") fx.success();
      else if (kind === "miss") fx.failure();
      else if (kind === "stage") fx.bump();
    },
    state(cls, on = true) {
      if (cls !== "held") return;
      if (on) fx.touchDown(); else fx.release();
    },
    capturing() { fx.capturing(); },
    captured() { fx.captured(); },
    release() { fx.release(); },
    refreshAmbient,
    remove() { gone = true; fx.destroy(); el.remove(); },
    // a press counts inside the keep-out circle, 120 panel px from the sensor's centre (owner, 2026-11-07: it was 0.85 x the
    // ring's width, 145 px, so a swipe starting just above the band was taken for a fingerprint try)
    contains(x, y) {
      const b = el.getBoundingClientRect();
      return Math.hypot(x - (b.left + b.width / 2), y - (b.top + b.height / 2)) <= PRESS_R * scale();
    },
  };
}

const frames = () => new Promise((ok) => {
  const t = setTimeout(ok, 60);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); ok(); }));
});

// One touch on the ring: the capture layer and spot, two frames, the capture request. post(path, body) is the page's
// POST helper. Returns {lift()} for the pointerup; the layer ends at `fingerprint-captured` (endCapture()) or lift.
// The layer (#87, fp-dim.js): on a lit screen it dims by what HBM adds ("dim"), so the screen keeps its brightness and
// only the spot lights up; a finger from the always-on view holds it fully black ("full", holdBlack) through the match,
// so that wake goes always-on -> black -> home. With the owner's level unknown (setDimLevel never called: Settings,
// the confirm sheet) "dim" is the old full blackout.
let blackout = null, held = false, capTimer = 0, lastTouch = null, mode = "", dimPct = null, spent = false, forUnlock = false;
export function setDimLevel(pct) { dimPct = pct; }
function blackoutEl() {
  if (blackout) return blackout;
  blackout = document.createElement("div");
  blackout.className = "fp-blackout";
  document.body.append(blackout);
  return blackout;
}
function layerOn(m) {
  const el = blackoutEl();
  // a layer already up from the always-on wake stays full black: the lock face never shows under a dim layer there
  if (el.classList.contains("on") && mode === "full") m = "full";
  mode = m;
  el.dataset.mode = m;
  el.style.background = layerBackground(m, SENSOR, scale(), m === "dim" ? dimAlpha(dimPct) : 1);
  el.classList.add("on");
}
export function layerMode() { return blackout && blackout.classList.contains("on") ? mode : ""; }
export function endCapture() {
  clearTimeout(capTimer);
  if (blackout) blackout.classList.remove("on");
  mode = ""; spent = false; forUnlock = false;
}
// True while a match from the always-on wake holds the black for the unlock: fpStop() (finishUnlock) leaves it up.
export function unlockHeld() { return forUnlock; }
// After the frame is taken on a capture from the always-on wake: the spot goes (HBM is off) and the screen stays black
// until the verify answers. holdUntilUnlocked() keeps it over a match, until the session lock lets go and home shows;
// a miss or anything else ends it as before.
export function captureSpent() {
  if (mode !== "full" || !blackout) return false;
  blackout.style.background = layerBackground("spent", SENSOR, scale());
  spent = true;
  return true;
}
export function holdUntilUnlocked(ms = 1500) {
  if (mode !== "full" || !blackout) return false;
  captureSpent();
  forUnlock = true;
  clearTimeout(capTimer);
  capTimer = setTimeout(endCapture, ms);       // the lock surface is gone well before this; a cap so it never sticks
  return true;
}
// The blackout and spot without a capture yet: a finger on the sensor under the always-on view (lock-fp.js, #162) holds
// the screen black while the wake runs. touch() takes it over (its own 3.1 s cap); endCapture() or `ms` ends it.
export function holdBlack(ms) {
  layerOn("full");
  clearTimeout(capTimer);
  capTimer = setTimeout(endCapture, ms);
}
// Android/OnePlus-style held-finger auto-retry (#293): if a frame missed while the finger is still pressed on the
// sensor (e.g. landing slightly off-center, mid-press, or slow cold-start wake), take another frame after a short
// settle pause without making the owner lift.
export function retryCapture(post, ringApi, opts = {}) {
  const maxRetries = opts.maxRetries ?? 2;
  const delayMs = opts.delayMs ?? 60;
  if (!held || !lastTouch || lastTouch.retries >= maxRetries) return false;
  lastTouch.retries++;
  const { x, y } = lastTouch;
  const go = () => {
    if (!held) return;
    layerOn(mode || "dim");
    clearTimeout(capTimer);
    capTimer = setTimeout(endCapture, 3100);
    frames().then(() => {
      if (ringApi && ringApi.capturing) ringApi.capturing();
      if (held) post("/api/fingerprints/spot", { on: true, finger: true, x, y });
    });
  };
  if (delayMs > 0) setTimeout(go, delayMs); else go();
  return true;
}
export async function touch(e, post, ringApi) {
  if (held) return null;
  held = true;
  const k = scale();
  const x = Math.round(e.clientX / k), y = Math.round(e.clientY / k);
  lastTouch = { x, y, retries: 0 };
  if (ringApi) ringApi.state("held");
  layerOn("dim");
  clearTimeout(capTimer);
  capTimer = setTimeout(endCapture, 3100);           // the server's HBM cap is 3.0 s
  await frames();
  if (ringApi && ringApi.capturing) ringApi.capturing();      // visuals only: the sweep stays off until `captured` by default
  if (held) post("/api/fingerprints/spot", { on: true, finger: true, x, y });
  return {
    lift() {
      if (ringApi) ringApi.state("held", false);
      if (!held) return;
      held = false;
      lastTouch = null;
      // a capture from the always-on wake whose frame is taken stays black until the verify answers (a lift usually
      // comes before the match): the answer ends it, or carries it to home; 1.5 s at most
      if (spent && mode === "full") { if (!forUnlock) { clearTimeout(capTimer); capTimer = setTimeout(endCapture, 1500); } return; }
      endCapture();
    },
  };
}
// The page's pointer handling for a ring: press in the ring starts touch(), lift ends it.
export function bindRing(target, ringApi, post, onPress) {
  let cur = null;
  const up = () => {
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
    if (cur) cur.then((t) => t && t.lift());
    cur = null;
  };
  const begin = (e) => {
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    cur = touch(e, post, ringApi);
  };
  const down = (e) => {
    if (cur || ringApi.el.hidden || !ringApi.contains(e.clientX, e.clientY)) return;
    if (onPress && onPress() === false) return;       // not ours now: the press goes on to the page (keys, swipe)
    e.preventDefault();
    e.stopPropagation();
    begin(e);
  };
  target.addEventListener("pointerdown", down, true);
  const off = () => { target.removeEventListener("pointerdown", down, true); up(); };
  // A finger that is already down on the ring (it landed under the always-on view, lock-fp.js): start its capture now.
  // p: {clientX, clientY}. Its lift still ends the capture through the window's pointerup.
  off.press = (p) => {
    if (cur || ringApi.el.hidden || !ringApi.contains(p.clientX, p.clientY)) return false;
    begin(p);
    return true;
  };
  return off;
}

export const FINGERS = [
  ["right-thumb", "Right thumb"], ["right-index-finger", "Right index"], ["left-thumb", "Left thumb"], ["left-index-finger", "Left index"],
  ["right-middle-finger", "Right middle"], ["left-middle-finger", "Left middle"], ["right-ring-finger", "Right ring"], ["left-ring-finger", "Left ring"],
  ["right-little-finger", "Right little"], ["left-little-finger", "Left little"],
];
export const FINGER_LABEL = Object.fromEntries(FINGERS);
