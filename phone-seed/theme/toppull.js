// The notification shade from the top of an app (ui lane, board #86; docs/SHELL.md "Top edge, pull down"). The owner
// found the shade hard to grab: only the 40 px status bar and the 14 px strip above it took the pull. Android takes it
// from about the top tenth of the screen. Over an in-page app this adds the app's top band (TOP_ZONE css px, so with
// the status bar about a tenth of the screen) without taking anything from the app: a tap there is the app's, only a
// drag down claims it, and not when what is under the finger can still scroll up, or is a text field or a slider.
// The shell's own native strip and status bar stay as they are (a surface over a native window cannot pass taps on).
//   topPull(doc, send) attaches to an app's document; send({phase: "begin"|"move"|"end", dx, dy, cancelled?})
// Used by shell/ui/app.js for apps on the shell's origin, and by theme/app-bridge.js inside apps on their own origin.
export const TOP_ZONE = 60;          // css px of the app's viewport, under the 40 px status bar
const START = 12;                    // px of travel before a drag counts
const KEEP = "input, textarea, select, [contenteditable=true], [role=slider], .pk-noshade";

export function topPull(doc, send) {
  if (!doc || doc.__topPull) return;
  doc.__topPull = true;
  const view = doc.defaultView;
  const scrolled = (t) => {
    for (let n = t; n && n !== doc.documentElement; n = n.parentElement) {
      if (n.scrollTop > 0 && n.scrollHeight > n.clientHeight) return true;
    }
    return (doc.scrollingElement || doc.documentElement).scrollTop > 0;
  };
  let g = null;
  doc.addEventListener("touchstart", (e) => {
    g = null;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientY > TOP_ZONE) return;
    const el = e.target && e.target.nodeType === 1 ? e.target : null;
    if (el && el.closest && el.closest(KEEP)) return;
    if (scrolled(el)) return;                         // the page scrolls up first, as it would anywhere else
    g = { x0: t.clientX, y0: t.clientY, dx: 0, dy: 0, on: false, dead: false, raf: 0 };
  }, { passive: true, capture: true });
  doc.addEventListener("touchmove", (e) => {
    if (!g || g.dead) return;
    const t = e.touches[0];
    g.dx = t.clientX - g.x0; g.dy = t.clientY - g.y0;
    if (!g.on) {
      if (Math.hypot(g.dx, g.dy) < START) return;
      if (g.dy < START || Math.abs(g.dx) * 1.4 > g.dy) { g.dead = true; return; }   // sideways or up: the app's
      g.on = true;
      send({ phase: "begin", dx: g.dx, dy: g.dy });
    }
    e.preventDefault();                               // the shade has this finger now: no scroll or overscroll under it
    if (!g.raf) g.raf = view.requestAnimationFrame(() => { if (!g) return; g.raf = 0; send({ phase: "move", dx: g.dx, dy: g.dy }); });
  }, { passive: false, capture: true });
  const end = (cancelled) => {
    if (!g) return;
    const d = g; g = null;
    if (d.raf) view.cancelAnimationFrame(d.raf);
    if (d.on) { doc.__topPullAte = Date.now(); send({ phase: "end", dx: d.dx, dy: d.dy, cancelled: !!cancelled }); }
  };
  doc.addEventListener("touchend", () => end(false), { passive: true, capture: true });
  doc.addEventListener("touchcancel", () => end(true), { passive: true, capture: true });
  // a claimed drag never ends in a click on what was under the finger
  doc.addEventListener("click", (e) => { if (doc.__topPullAte && Date.now() - doc.__topPullAte < 400) { e.stopPropagation(); e.preventDefault(); } }, true);
}
