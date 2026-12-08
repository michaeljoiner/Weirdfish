// One spring per axis for a small floating piece (ui lane; moved out of overlay.js for sweep #129 so the lock page's
// volume pill (hudpill.js) moves the same way as the overlay's banners, HUD and toast).
// opts: reduced() -> true for the stiffer reduce-motion spring; onStart() runs after each move's first frame request
// (the overlay asks the host for the full refresh rate there).

// Banner motion: one spring per axis (y slides it in and out, x is a sideways swipe), stepped from
// rAF; only transform and opacity change, and the opacity follows the position. Enter, the timeout
// exit, a fling at the finger's speed and the spring back all run through it, so a finger can catch
// a banner mid-flight. No CSS transitions: the end of an accelerated one can show a stale frame
// (the pager "icon flash", docs/SHELL.md). Journal: "banner in|out|fling|back" frame lines.
const BSPRING = { k: 600, c: 44 };            // stiffness, damping (ratio 0.9), mass 1
const BSPRING_FAST = { k: 1400, c: 75 };      // reduce motion
// el: the element; name: journal prefix; measure(m) sets m.w and m.off; opacity(m) follows the position.
export function springMotion(el, name, measure, opacity, opts = {}) {
  const reduced = opts.reduced || (() => false);
  const m = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, raf: 0, last: 0, onRest: null, st: null, w: 1, off: 1 };
  m.measure = () => measure(m);
  m.paint = () => {
    el.style.transform = "translate3d(" + m.x.toFixed(1) + "px," + m.y.toFixed(1) + "px,0)";
    el.style.opacity = opacity(m).toFixed(3);
  };
  m.stop = () => { cancelAnimationFrame(m.raf); m.raf = 0; m.onRest = null; m.st = null; el.classList.remove("anim"); };
  m.set = (x, y) => { m.stop(); m.x = x; m.y = y; m.vx = m.vy = 0; m.paint(); };
  m.to = (tx, ty, vx, vy, kind, onRest, leaving) => {
    m.tx = tx; m.ty = ty; m.vx = vx || 0; m.vy = vy || 0; m.onRest = onRest || null; m.leaving = !!leaving;
    m.st = { kind, t0: performance.now(), prev: 0, frames: 0, gap: 0, gaps: [] };
    el.classList.add("anim");
    if (!m.raf) { m.last = performance.now(); m.raf = requestAnimationFrame(step); }
    if (opts.onStart) opts.onStart();        // after the frame request (overlay: the full-rate hint, issue #581)
  };
  const step = (now) => {
    m.raf = 0;
    const s = m.st;
    if (s) {
      if (s.frames) { const g = Math.round(now - s.prev); if (g > s.gap) s.gap = g; if (s.gaps.length < 64) s.gaps.push(g); }
      s.prev = now; s.frames++;
    }
    const dt = Math.min(Math.max((now - m.last) / 1000, 0), 1 / 30);
    m.last = now;
    const sp = reduced() ? BSPRING_FAST : BSPRING;
    const n = Math.max(1, Math.ceil(dt / 0.004)), h = dt / n;
    for (let i = 0; i < n; i++) {
      m.vx += (-sp.k * (m.x - m.tx) - sp.c * m.vx) * h; m.x += m.vx * h;
      m.vy += (-sp.k * (m.y - m.ty) - sp.c * m.vy) * h; m.y += m.vy * h;
    }
    // leaving: done once it is out of sight; otherwise at rest on the target
    const gone = m.leaving && opacity(m) <= 0.002;
    const rest = gone || (Math.abs(m.x - m.tx) < 0.5 && Math.abs(m.y - m.ty) < 0.5 && Math.abs(m.vx) < 10 && Math.abs(m.vy) < 10);
    if (rest && !gone) { m.x = m.tx; m.y = m.ty; m.vx = m.vy = 0; }
    m.paint();
    if (!rest) { m.raf = requestAnimationFrame(step); return; }
    el.classList.remove("anim");
    if (s) console.log(name + " " + s.kind + ": " + s.frames + " frames " + Math.round(now - s.t0) + " ms gap " + s.gap + " gaps " + s.gaps.join(" "));
    m.st = null;
    const f = m.onRest;
    m.onRest = null;
    if (f) f();
  };
  return m;
}
