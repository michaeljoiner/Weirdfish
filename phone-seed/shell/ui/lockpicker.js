// The lock screen editor's clock style picker (board #46, lockedit.js): a row of styles that scrolls with the finger,
// keeps going with the finger's speed when let go, slows down and comes to rest with one style centred, which is then
// the chosen one. A tap on a style scrolls it to the centre and chooses it.
//
// Why not a native overflow-x strip with scroll-snap (#43's): on the phone's WebKitGTK the strip snapped back to the
// first style after a fling, and every change of the draft ran scrollIntoView on it, so the styles on the right could
// not be reached (#46). Here nothing scrolls natively: the track moves by transform only (one translate3d per frame,
// no layout), stepped from requestAnimationFrame.
//
// pickerModel(opts) is the motion without the DOM (test/lockpicker.test.mjs drives it with a fake clock);
// bindPicker(view, track, opts) puts it on the page.

export const PICK = {
  tap: 8,            // px: a touch that moves less than this is a tap
  rubber: 0.35,      // past either end the track follows the finger this much
  maxOver: 60,       // px: and never further than this past an end
  sampleMs: 90,      // the finger's speed is taken over its last this many ms
  staleMs: 60,       // a finger that stood still this long before the lift has no speed
  decay: 0.995,      // momentum: the speed left after each ms (iOS's normal deceleration is 0.998, its fast 0.99)
  minDur: 180,       // ms: a settle takes between these, so a near target is not a jump
  maxDur: 900,       //     and a far one does not crawl
  restDur: 320,      // ms: the settle with no speed (a slow lift, a tap, a programmatic move)
  done: 0.4,         // px: close enough to rest
};

// count: how many items; pitch: px from one item's centre to the next; index: the item centred at the start.
// The offset is how far the track has moved left, in px; item i is centred at offset i * pitch.
export function pickerModel({ count, pitch, index = 0, onSettle = null } = {}) {
  const m = { count: Math.max(1, count | 0), pitch: Math.max(1, pitch), offset: 0, target: null, from: 0, t0: 0, dur: 0,
    drag: null, moving: false };
  const max = () => (m.count - 1) * m.pitch;
  const clampI = (i) => Math.max(0, Math.min(m.count - 1, i));
  m.indexAt = (off) => clampI(Math.round(off / m.pitch));
  m.centred = () => m.indexAt(m.offset);
  m.max = max;
  m.offset = clampI(index) * m.pitch;

  // Jump with no motion: the sheet opening on the saved style (once, lockedit.js), or a resize.
  m.jump = (i) => { m.drag = null; m.target = null; m.moving = false; m.offset = clampI(i) * m.pitch; return m.offset; };
  m.resize = (pitch) => { const i = m.target != null ? m.target : m.centred(); m.pitch = Math.max(1, pitch); return m.jump(i); };

  // A move to item i over time from where the track is now. v: px/ms at the start (the finger's, or 0).
  m.settleTo = (i, t, v = 0) => {
    i = clampI(i);
    const dest = i * m.pitch, dist = dest - m.offset;
    m.target = i; m.from = m.offset; m.t0 = t; m.moving = true;
    // A cubic ease-out, x(s) = dest - dist * (1 - s)^3 over dur: its speed at the start is 3 * dist / dur, so a dur of
    // 3 * dist / v carries on at the finger's speed with no jolt, and it ends in finite time (the style is chosen at
    // the end, so no long sub-pixel tail); kept within minDur..maxDur.
    const dur = v && Math.sign(v) === Math.sign(dist) ? Math.abs(3 * dist / v) : PICK.restDur;
    m.dur = Math.max(PICK.minDur, Math.min(PICK.maxDur, dur));
    if (Math.abs(dist) < PICK.done) { m.offset = dest; m.moving = false; if (onSettle) onSettle(i); }   // already there
    return m.target;
  };

  // Where a fling would stop on its own, then the nearest item to that.
  m.projected = (v) => m.offset + v * PICK.decay / (1 - PICK.decay);

  m.down = (x, t) => {
    const was = m.moving;
    m.moving = false; m.target = null;
    m.drag = { x0: x, off0: m.offset, samples: [[t, x]], moved: false, caught: was };
  };
  m.move = (x, t) => {
    const d = m.drag;
    if (!d) return m.offset;
    d.samples.push([t, x]);
    if (!d.moved) {
      if (Math.abs(x - d.x0) < PICK.tap) return m.offset;    // a tap's jitter does not move the row
      d.moved = true;
      d.x0 = x;                                              // it follows from here on, with no jump of the slop
    }
    while (d.samples.length > 2 && t - d.samples[0][0] > PICK.sampleMs) d.samples.shift();
    let off = d.off0 - (x - d.x0);
    if (off < 0) off = -Math.min(PICK.maxOver, -off * PICK.rubber);
    else if (off > max()) off = max() + Math.min(PICK.maxOver, (off - max()) * PICK.rubber);
    m.offset = off;
    return off;
  };
  m.velocity = (t) => {
    const d = m.drag;
    if (!d || d.samples.length < 2) return 0;
    const a = d.samples[0], b = d.samples[d.samples.length - 1];
    if (t - b[0] > PICK.staleMs || b[0] <= a[0]) return 0;
    return -(b[1] - a[1]) / (b[0] - a[0]);          // px/ms of offset (a finger moving left moves the offset right)
  };
  // The lift. Returns {tap: true} for a touch that did not move (the caller works out which item was under it), or
  // {target} for a drag or fling, now settling.
  m.up = (t) => {
    const d = m.drag;
    if (!d) return { none: true };
    const v = m.velocity(t);
    m.drag = null;
    if (!d.moved) {
      if (d.caught) { m.settleTo(m.centred(), t); return { target: m.target, caught: true }; }   // a touch that stopped a fling
      return { tap: true };
    }
    if (m.offset < 0 || m.offset > max()) { m.settleTo(m.offset < 0 ? 0 : m.count - 1, t); return { target: m.target }; }
    m.settleTo(m.indexAt(m.projected(v)), t, v);
    return { target: m.target };
  };
  // The touch went to something else (the sheet scrolling, a cancel): back to the nearest item, if the row moved.
  m.cancel = (t) => {
    const d = m.drag;
    if (!d) return;
    m.drag = null;
    if (d.moved || d.caught || m.offset !== m.centred() * m.pitch) m.settleTo(m.centred(), t);
  };

  // One frame: the offset at time t. Calls onSettle(index) once when a settle comes to rest.
  m.step = (t) => {
    if (!m.moving) return { offset: m.offset, done: true };
    const dest = m.target * m.pitch;
    const s = Math.min(1, Math.max(0, t - m.t0) / m.dur);
    m.offset = dest - (dest - m.from) * Math.pow(1 - s, 3);
    if (s >= 1 || Math.abs(dest - m.offset) < PICK.done) {
      m.offset = dest; m.moving = false;
      if (onSettle) onSettle(m.target);
      return { offset: m.offset, done: true };
    }
    return { offset: m.offset, done: false };
  };
  return m;
}

// The page side. view: the clipping box (pointer events land here); track: the row of items inside it, moved by
// transform. opts: items() -> the item elements in order; index: the one to centre at once; onSelect(i, how): a
// settle came to rest on i ("drag") or a tap chose i ("tap"); onDetent(i): under a dragging finger, another item reached
// the middle (lockedit.js gives a haptic tick, as iOS's pickers do); reduced() -> true for no motion (jumps).
// Returns {to(i, animate), index(), busy(), measure(), destroy()}.
export function bindPicker(view, track, opts) {
  const items = opts.items;
  const reduced = opts.reduced || (() => false);
  let raf = 0, pid = null, axis = "", x0 = 0, y0 = 0, painted = NaN, noClick = false, quiet = false, detent = -1;
  const pitchOf = () => { const it = items(); return it.length > 1 ? it[1].offsetLeft - it[0].offsetLeft : (it[0] ? it[0].offsetWidth : 1); };
  const select = (i, how) => { if (opts.onSelect) opts.onSelect(i, how); };
  // A settle that to() started comes to rest quietly: the caller chose that item already.
  const m = pickerModel({ count: items().length, pitch: pitchOf(), index: opts.index || 0,
    onSettle: (i) => { const q = quiet; quiet = false; if (!q) select(i, "drag"); } });
  const paint = () => {
    if (m.offset === painted) return;
    painted = m.offset;
    track.style.transform = "translate3d(" + (-m.offset).toFixed(2) + "px,0,0)";
  };
  const frame = (t) => {
    raf = 0;
    const r = m.step(t);
    paint();
    if (!r.done) raf = requestAnimationFrame(frame);
  };
  const run = () => { if (!raf && m.moving) raf = requestAnimationFrame(frame); };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };
  const now = (e) => (e && e.timeStamp) || performance.now();
  paint();

  const down = (e) => {
    if (pid !== null || !e.isPrimary || (e.button != null && e.button > 0)) return;
    pid = e.pointerId; axis = ""; x0 = e.clientX; y0 = e.clientY; noClick = false; quiet = false;
    stop();
    m.down(e.clientX, now(e));
    detent = m.centred();
    paint();
  };
  const move = (e) => {
    if (e.pointerId !== pid) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (!axis && Math.hypot(dx, dy) >= PICK.tap) {
      axis = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
      if (axis === "x") { try { view.setPointerCapture(pid); } catch (err) { /* ignore */ } view.classList.add("dragging"); }
    }
    if (axis !== "x") return;                  // "y": the sheet scrolls (touch-action: pan-y on the view)
    m.move(e.clientX, now(e));
    paint();
    const c = m.centred();
    if (c !== detent) { detent = c; if (opts.onDetent) opts.onDetent(c); }
  };
  const up = (e, cancelled) => {
    if (e.pointerId !== pid) return;
    pid = null;
    view.classList.remove("dragging");
    if (cancelled || axis === "y") { m.cancel(now(e)); run(); return; }
    const r = m.up(now(e));
    if (axis === "x" || r.caught) noClick = true;     // the click after a drag, or after a touch that stopped a fling
    if (r.tap) return;                                 // the click handler chooses the item under the finger
    if (reduced()) { m.jump(r.target); paint(); select(r.target, "drag"); return; }
    run();
  };
  // A tap (or Enter or Space on a focused item, or a screen reader's activation) arrives as a click on an item.
  const click = (e) => {
    if (noClick) { noClick = false; e.preventDefault(); e.stopPropagation(); return; }
    const el = e.target && e.target.closest ? e.target.closest("button") : null, i = items().indexOf(el);
    if (i < 0) return;
    to(i, true);
    select(i, "tap");
  };
  const index = () => (m.moving && m.target != null ? m.target : m.centred());
  const key = (e) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d || pid !== null) return;
    e.preventDefault();
    const i = Math.max(0, Math.min(items().length - 1, index() + d));
    to(i, true);
    const b = items()[i];
    if (b) b.focus({ preventScroll: true });
    select(i, "key");
  };
  // Move to item i (also for a change made elsewhere: a swipe on the card). Never pulls the row from under a finger.
  function to(i, animate) {
    if (pid !== null) return;
    stop();
    if (!animate || reduced()) { m.jump(i); paint(); return; }
    quiet = true;
    m.settleTo(i, performance.now());
    if (!m.moving) quiet = false;
    run();
  }
  view.addEventListener("pointerdown", down);
  view.addEventListener("pointermove", move);
  view.addEventListener("pointerup", (e) => up(e, false));
  view.addEventListener("pointercancel", (e) => up(e, true));
  view.addEventListener("click", click, true);
  view.addEventListener("keydown", key);
  // Focus moving to an item out of view (Tab) scrolls even an overflow: hidden box; the row moves by transform only.
  view.addEventListener("scroll", () => { if (view.scrollLeft) view.scrollLeft = 0; });
  view.addEventListener("focusin", (e) => { const i = items().indexOf(e.target); if (i >= 0 && i !== index() && pid === null) to(i, true); });
  return {
    to,
    index,
    busy: () => pid !== null || m.moving,
    measure: () => { m.count = items().length; m.resize(pitchOf()); paint(); },
    destroy: stop,
    model: m,
  };
}
