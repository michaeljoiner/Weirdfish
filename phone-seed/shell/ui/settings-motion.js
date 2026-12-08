// Motion helpers for Settings and the chat (settings.js, chat.js).
// The spring is app.js springEasing (a mass-spring as a CSS linear() easing), handed over by
// the chat section of app.js through useMotion(). Moves run as Web Animations on transform and
// opacity only, so the compositor plays them; nothing runs while the screen is still.

let springFn = null;
let offFn = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
export function useMotion(springEasing, off) {
  springFn = springEasing;
  if (off) offFn = off;
  // CSS gets the thumb spring too (switches in style.css, settings section).
  const t = spring("thumb");
  document.documentElement.style.setProperty("--spring-thumb", t.css);
  document.documentElement.style.setProperty("--spring-thumb-ms", t.ms + "ms");
}
export const motionOff = () => offFn();

// Frame probe (motion-pages audit): rAF gaps for `ms` after an action, kept in window.__motion
// (shown by GET /api/ui-text as "motion"). sync = ms the action itself blocked the main thread.
// Runs only after an action and only while probing (useProbeGate: app.js passes its probing(), armed for 15 min by a
// GET /api/ui-text or by localStorage motionProbe "1"): unarmed, every push, pop and open ran 700 to 900 ms of rAF
// callbacks for nobody (board #169).
let probeGate = () => { try { return localStorage.getItem("motionProbe") === "1"; } catch { return false; } };
export function useProbeGate(fn) { probeGate = fn; }
export function probe(name, sync, ms) {
  if (!probeGate()) return;
  const t0 = performance.now();
  let last = t0;
  const gaps = [];
  const end = t0 + (ms || 700);
  const hid = document.hidden;
  const f = (now) => {
    gaps.push(Math.round(now - last));
    last = now;
    if (now < end) { requestAnimationFrame(f); return; }
    const rest = gaps.slice(1);
    const m = window.__motion || (window.__motion = {});
    m[name] = { hidden: hid, at: Math.round(t0), sync: Math.round(sync || 0), first: gaps[0], max: Math.max(0, ...rest),
      over12: rest.filter((g) => g > 12).length, n: gaps.length, gaps: gaps.join(" ") };
  };
  requestAnimationFrame(f);
}

// Spring presets as [k, c] for springEasing (mass 1): response = 2*pi/sqrt(k), damping ratio
// = c / (2*sqrt(k)).
const SPRINGS = {
  page: [230, 29],    // 0.41 s, 0.96: push, pop, the back swipe
  sheet: [290, 31],   // 0.37 s, 0.91: bottom sheets, the Settings sheet
  pop: [420, 36],     // 0.31 s, 0.88: menus and popups
  thumb: [480, 36],   // 0.29 s, 0.82: switch thumbs
};
// spring(kind, v0) -> {css, ms}. v0 is the start speed as a fraction of the distance per second.
export function spring(kind, v0) {
  const [k, c] = SPRINGS[kind] || SPRINGS.page;
  if (!springFn) return { css: "cubic-bezier(0.2, 0.9, 0.1, 1)", ms: 420 };
  return springFn(v0 || 0, k, c);
}

// Rubber band past an end: x px of finger travel shows as this many px, never more than d.
export const rubber = (x, d) => (1 - 1 / (x * 0.55 / d + 1)) * d;

// Finger speed over the last 80 ms, px per ms.
export function tracker() {
  const h = [];
  return {
    add(v) {
      const t = performance.now();
      h.push([t, v]);
      while (h.length > 2 && t - h[0][0] > 80) h.shift();
    },
    v() {
      if (h.length < 2) return 0;
      const a = h[0], b = h[h.length - 1];
      if (performance.now() - b[0] > 100) return 0;     // the finger rested before lifting
      return (b[1] - a[1]) / Math.max(1, b[0] - a[0]);
    },
  };
}

// Where an element is drawn now (a move in progress included), as {x, y, o}.
export function now(elem) {
  const cs = getComputedStyle(elem);
  const m = cs.transform && cs.transform !== "none" ? new DOMMatrix(cs.transform) : null;
  return { x: m ? m.m41 : 0, y: m ? m.m42 : 0, o: Number(cs.opacity) };
}

// ---------- the move engine ----------
// One requestAnimationFrame loop drives every move and stops when none is left. Each frame writes
// an inline transform or opacity (no layout), sampled from springEasing's curve, so the spring
// physics are app.js's and the finger speed carries over. Not CSS transitions or Web Animations:
// in WebKitGTK 2.54 the end of an accelerated transform transition shows one frame of the element
// back at its start (the pager's "icons flash" bug, docs/SHELL.md Pager), and spring Web
// Animations ran on the main thread anyway. At the end the inline style is cleared, so the
// element rests where its classes put it; callers set the classes for the end place first.
const moves = new Set();
let loop = 0;
function frame(t) {
  loop = 0;
  for (const m of [...moves]) {
    // The clock starts at the first frame (one frame in), so work done right after starting a
    // move (building a sheet's rows) delays it instead of skipping its first part.
    if (m.t0 == null) m.t0 = m.lead ? m.lead.t0 : t - 8;
    const p = Math.min(1, Math.max(0, (t - m.t0) / m.ms));
    m.apply(m.ease(p));
    if (p >= 1) { moves.delete(m); m.end(); }
  }
  if (moves.size) loop = requestAnimationFrame(frame);
}
const curves = new Map();
function curveOf(sp) {
  let f = curves.get(sp.css);
  if (f) return f;
  if (sp.css.startsWith("linear(")) {
    const pts = sp.css.slice(7, -1).split(",").map(Number), n = pts.length - 1;
    f = (p) => { const i = Math.min(n - 1, Math.floor(p * n)), r = p * n - i; return pts[i] + (pts[i + 1] - pts[i]) * r; };
  } else f = (p) => 1 - Math.pow(1 - p, 3);
  curves.set(sp.css, f);
  return f;
}
// run(elem, slot, ms, ease, apply, keep) -> handle {onfinish, oncancel, cancel()}. slot is
// "t" (transform) or "o" (opacity): a new move on the same slot cancels the old one. apply(e)
// gets the eased progress (a spring may pass 1). keep: leave the last inline value in place.
function run(elem, slot, ms, ease, apply, keep) {
  const key = "_mp" + slot;
  if (elem[key]) elem[key].cancel(true);
  const h = { onfinish: null, oncancel: null, ms, ease, t0: null, lead: null, apply,
    end() {
      elem[key] = null;
      if (!keep) { if (slot === "t") elem.style.transform = ""; else elem.style.opacity = ""; }
      if (slot === "t" && !keep) elem.style.transition = "";
      if (h.onfinish) h.onfinish();
    },
    cancel() {
      if (!moves.has(h)) return;
      moves.delete(h);
      elem[key] = null;
      if (h.oncancel) h.oncancel();
    },
  };
  elem[key] = h;
  if (slot === "t") elem.style.transition = "none";   // a CSS transition must never chase the frames
  apply(ease(0));
  moves.add(h);
  if (!loop) loop = requestAnimationFrame(frame);
  return h;
}
// Stops the moves on elem where they are (the inline style stays); clear: drop it too.
export function stop(elem, clear) {
  for (const slot of ["t", "o"]) if (elem["_mp" + slot]) elem["_mp" + slot].cancel();
  if (clear) { elem.style.transform = ""; elem.style.opacity = ""; }
}

// Move elem from translate (fx, fy) to (tx, ty) with the spring. vpx = finger speed along the
// move in px per s (0 for a tap). keep: the end transform stays inline (switching a layer from
// translate3d back to "none" cost a 20 to 40 ms frame at the end of every page move).
// Returns the move handle (null when nothing moves).
export function glide(elem, from, to, vpx, kind, keep) {
  const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
  if (dist < 0.5) { stop(elem); elem.style.transform = ""; return null; }
  const dir = (to[0] - from[0] + to[1] - from[1]) >= 0 ? 1 : -1;
  const sp = spring(kind, (vpx || 0) * dir / dist);
  return run(elem, "t", sp.ms, curveOf(sp), (e) => {
    elem.style.transform = "translate3d(" + (from[0] + (to[0] - from[0]) * e) + "px," + (from[1] + (to[1] - from[1]) * e) + "px,0)";
  }, keep);
}
// Opacity in step with a glide (same curve and clock), so a shade keeps pace with its page.
// keep: the end value stays inline (for a shade that is hidden by its caller afterwards).
export function fadeWith(elem, from, to, mv, keep) {
  if (from === to) return null;
  const h = run(elem, "o", mv ? mv.ms : 200, mv ? mv.ease : (p) => 1 - Math.pow(1 - p, 3),
    (e) => { elem.style.opacity = String(Math.max(0, Math.min(1, from + (to - from) * e))); }, keep);
  if (mv) h.lead = mv;
  return h;
}
// Reduce motion: a short fade in place of a slide.
export function crossfade(elem, show) {
  return run(elem, "o", 180, (p) => 1 - Math.pow(1 - p, 3), (e) => { elem.style.opacity = String(show ? e : 1 - e); });
}
// Any other move with a named spring: apply(e) writes transform and opacity itself; both are
// cleared at the end.
export function springMove(elem, kind, apply) {
  const sp = spring(kind, 0);
  const h = run(elem, "t", sp.ms, curveOf(sp), apply);
  const end = h.end;
  h.end = () => { elem.style.opacity = ""; end(); };
  return h;
}
// A short eased move (ms) for things going away, e.g. a menu.
export function easeMove(elem, ms, apply) {
  const h = run(elem, "t", ms, (p) => p * p, apply);
  const end = h.end;
  h.end = () => { elem.style.opacity = ""; end(); };
  return h;
}

// Rubber band past either end of a scroller while a finger drags it (issue #210). Passive pointer
// listeners only, so native scrolling is untouched and costs nothing more; nothing runs without a finger.
// WebKitGTK keeps sending pointer events while it scrolls (measured on the phone, no pointercancel),
// so a drag that goes past an end is followed here: the scroller is held at the end and moved with
// rubber(), then glides back on release. h.top / h.bottom: {move(raw), end(raw, v, cancelled)} replace
// the default move of the scroller itself (raw is the finger's travel past the end, px; v px/s down).
export function edgePull(sc, h = {}) {
  let g = null, raf = 0, pend = 0;
  const atTop = () => sc.scrollTop <= 0;
  const atBottom = () => sc.scrollHeight - sc.clientHeight - sc.scrollTop <= 1;
  const D = () => Math.max(60, Math.min(160, sc.clientHeight * 0.18));
  const hook = (raw) => (raw > 0 ? h.top : h.bottom);
  const shown = (raw) => (raw < 0 ? -1 : 1) * rubber(Math.abs(raw), D());
  const draw = () => {
    raf = 0;
    const hk = hook(pend);
    if (hk && hk.move) hk.move(pend);
    else sc.style.transform = pend ? "translate3d(0," + shown(pend) + "px,0)" : "";
  };
  const finish = (e, cancelled) => {
    if (!g || e.pointerId !== g.id) return;
    const d = g;
    g = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (d.ref == null) return;
    const raw = d.raw, v = d.tr.v() * 1000;
    const hk = hook(raw);
    if (hk && hk.end) { hk.end(raw, v, cancelled); return; }
    glide(sc, [0, shown(raw)], [0, 0], v, "sheet");
  };
  sc.addEventListener("pointerdown", (e) => {
    // A pull past an end whose lift never came left the scroller held off its place (2026-10-21): let it go back first.
    if (g && e.isPrimary) finish({ pointerId: g.id }, true);
    if (!e.isPrimary || motionOff() || sc._mpt) return;
    g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, last: e.clientY, ref: null, raw: 0, tr: tracker() };
  }, { passive: true });
  sc.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    const step = e.clientY - g.last;
    g.last = e.clientY;
    if (g.ref == null) {
      if (Math.abs(e.clientX - g.x0) > 12 && Math.abs(e.clientX - g.x0) > Math.abs(e.clientY - g.y0)) { g = null; return; }   // sideways: not ours
      if (step > 0 && atTop()) g.ref = e.clientY - step;
      else if (step < 0 && atBottom()) g.ref = e.clientY - step;
      else return;
      g.side = step > 0 ? 1 : -1;
    }
    const raw = e.clientY - g.ref;
    if (raw * g.side <= 0) {                                                            // back past the start: scrolling again
      const hk = hook(g.side), r0 = g.raw;
      g.ref = null; g.raw = 0; pend = 0;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (hk && hk.end) hk.end(0, 0, true); else sc.style.transform = "";
      return;
    }
    sc.scrollTop = g.side > 0 ? 0 : sc.scrollHeight - sc.clientHeight;                // hold the end while the finger is past it
    g.raw = raw;
    g.tr.add(raw);
    pend = raw;
    if (!raf) raf = requestAnimationFrame(draw);
  }, { passive: true });
  sc.addEventListener("pointerup", (e) => { finish(e, false); fl = { t: performance.now(), top: -1, at: 0 }; }, { passive: true });
  sc.addEventListener("pointercancel", (e) => finish(e, true), { passive: true });

  // Fling bounce (#190): WebKitGTK stops a fling dead at an end (its velocity goes to 0 there). For FLING_WATCH_MS
  // after a lift, scroll events give the fling's speed; when it reaches an end faster than FLING_MIN px/s the
  // scroller overshoots with that speed and comes back (x = v t e^(-wt), shown through rubber()), as iOS does.
  // Not on a side with a hook (chat's pull to refresh has its own), not with Reduce motion, not under a finger.
  let fl = null, bo = 0;
  sc.addEventListener("scroll", () => {
    if (!fl || g) return;
    const t = performance.now();
    if (t - fl.t > FLING_WATCH_MS) { fl = null; return; }
    const y = sc.scrollTop;
    if (fl.top >= 0 && t > fl.at) fl.v = (y - fl.top) / (t - fl.at) * 1000;    // px/s, + = toward the bottom
    fl.top = y; fl.at = t;
    const v = fl.v || 0, side = v < 0 && atTop() ? 1 : v > 0 && atBottom() ? -1 : 0;
    if (!side || Math.abs(v) < FLING_MIN || hook(side) || motionOff() || sc._mpt) return;
    fl = null;
    bounce(side, Math.min(Math.abs(v), FLING_MAX));
  }, { passive: true });
  function bounce(side, v) {
    cancelAnimationFrame(bo);
    const t0 = performance.now(), d = D();
    const step = () => {
      const s = (performance.now() - t0) / 1000, x = v * s * Math.exp(-BOUNCE_W * s);
      if (g || s > BOUNCE_S) { bo = 0; sc.style.transform = ""; return; }   // a finger landing ends it in place
      sc.style.transform = "translate3d(0," + side * rubber(x, d) + "px,0)";
      bo = requestAnimationFrame(step);
    };
    bo = requestAnimationFrame(step);
  }
}
const FLING_WATCH_MS = 2500, FLING_MIN = 300, FLING_MAX = 8000;
const BOUNCE_W = 12, BOUNCE_S = 0.75;  // peak at 1/w = 83 ms (27 px shown at 2000 px/s); at 0.75 s under 1 px is left
