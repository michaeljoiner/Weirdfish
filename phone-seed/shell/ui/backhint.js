// The back gesture's shared pieces for the web pages (the home page and the overlay page): thresholds, the
// decision, and the arrow pill that follows the finger. phone-shell.py draws the same pill natively on app
// workspaces (class BackHint); keep the two in step (docs/SHELL.md "Back gesture"). Android 14 style:
//   - from either screen edge; the pill comes in from the edge, follows the finger up and down, and stretches
//     (wider and taller) as the swipe nears BACK.DIST;
//   - arming (past DIST, not too slanted) turns it light with a small pop and a tick; a quick flick commits too;
//   - lift armed: it pushes on and fades; lift short or pull back: it springs out again.
// Sizes are plain CSS px (a system element: it does not follow the display size setting).
// DIST is the pill's stretch (visual). Arming follows Android 14 (#187, from the #180 audit): it arms ARM px in
// (16 dp), once the swipe is ARM_MS_SLOW..ARM_MS_FAST old (a fast finger arms sooner), and a pull back of RETREAT px
// (32 dp) from the deepest point disarms it; coming back in by REARM px arms it again.
export const BACK = { EDGE: 16, DIST: 64, ARM: 18, ARM_MS_SLOW: 100, ARM_MS_FAST: 10, RETREAT: 35, REARM: 16, FLICK_PX: 26, FLICK_V: 0.55, SLOPE: 1.5 };

export const backStraight = (inward, dy) => Math.abs(dy) < Math.max(inward, 1) * BACK.SLOPE;
// Stateless checks (no time or retreat): kept for callers that have no tracker.
export const backArmed = (inward, dy) => inward > BACK.DIST && backStraight(inward, dy);
export const backFires = (inward, dy, v) => backStraight(inward, dy) && (inward > BACK.DIST || (inward > BACK.FLICK_PX && v > BACK.FLICK_V));

// One swipe's arm state. move() returns whether it is armed now; fires() at the lift (v: inward speed, px per ms).
export function backTracker() {
  let t0 = null, peak = 0, trough = 0, out = false, armed = false;
  return {
    move(t, inward, dy, v) {
      if (t0 === null) t0 = t;
      if (out) { trough = Math.min(trough, inward); if (inward - trough > BACK.REARM) { out = false; peak = inward; } }
      else { peak = Math.max(peak, inward); if (peak > BACK.ARM && peak - inward > BACK.RETREAT) { out = true; trough = inward; } }
      const f = Math.min(1, Math.max(0, v || 0));
      const wait = BACK.ARM_MS_SLOW - (BACK.ARM_MS_SLOW - BACK.ARM_MS_FAST) * f;
      armed = !out && inward > BACK.ARM && t - t0 >= wait && backStraight(inward, dy);
      return armed;
    },
    fires(inward, dy, v) { return !out && backStraight(inward, dy) && (armed || (inward > BACK.FLICK_PX && v > BACK.FLICK_V)); },
  };
}

// Finger speed inward over the last ~80 ms of samples (px per ms).
export function backSpeed() {
  const s = [];
  return {
    add(t, v) { s.push([t, v]); while (s.length > 2 && t - s[0][0] > 80) s.shift(); },
    get() { if (s.length < 2) return 0; const a = s[0], b = s[s.length - 1]; return (b[1] - a[1]) / Math.max(8, b[0] - a[0]); },
  };
}

// How far the pill's outer edge has come in for a swipe of `inward` px: 0.62 of the finger up to DIST, then a
// rubber band that tops out 24 px later.
const stretch = (inward) => inward <= BACK.DIST ? Math.max(0, inward * 0.62)
  : BACK.DIST * 0.62 + 24 * (1 - Math.exp(-(inward - BACK.DIST) / 70));

const PW = 40, PH = 58;     // the pill's box at full size; it is drawn scaled from its edge side
const CSS = `
#bh { position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 99999; pointer-events: none; opacity: 0; visibility: hidden; }
#bh.on { visibility: visible; opacity: 1; }
#bh .pill, #bh svg { position: absolute; left: 0; top: 0; transform-origin: 0 0; will-change: transform; }
#bh .pill { width: ${PW}px; height: ${PH}px; }
#bh .pill i { display: block; width: 100%; height: 100%; border-radius: ${PW / 2}px; background: rgba(28, 28, 30, .92); transition: background-color 120ms, scale 220ms cubic-bezier(.3, 1.7, .5, 1); }
#bh.armed .pill i { background: rgba(237, 237, 234, .97); scale: 1.08; }
#bh svg { width: 24px; height: 24px; margin: -12px 0 0 -12px; fill: none; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
#bh path { stroke: rgba(237, 237, 234, .55); transition: stroke 120ms; }
#bh.armed path { stroke: rgb(26, 26, 28); }
#bh.rel .pill, #bh.rel svg { transition: transform 280ms cubic-bezier(.2, .9, .3, 1); }
#bh.rel { transition: opacity 280ms; }
#bh.rel.go { transition: opacity 160ms ease-in; }
#bh.rel.go .pill, #bh.rel.go svg { transition: transform 160ms ease-out; }
`;

export function createBackHint() {
  let el = null, pill = null, svg = null, path = null, hideT = 0;
  let side = 1, W = 0, H = 0, off = 0, y = 0, p = 0;

  function build() {
    const st = document.createElement("style");
    st.textContent = CSS;
    document.head.appendChild(st);
    el = document.createElement("div");
    el.id = "bh";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = '<div class="pill"><i></i></div><svg viewBox="-12 -12 24 24"><path/></svg>';
    pill = el.firstChild;
    svg = el.lastChild;
    path = svg.firstChild;
    document.body.appendChild(el);
  }

  // Put the pill where offset (its outer edge's distance from the screen edge) and progress p say.
  function draw() {
    const ext = Math.max(0, off - BACK.DIST * 0.62);
    const w = 22 + 18 * p + ext * 0.5, h = 44 + 14 * p;
    const cy = Math.min(Math.max(y, h / 2 + 4), H - h / 2 - 4);
    const left = side > 0;
    const edgeX = left ? off : W - off;                      // the pill's inner side
    pill.style.transform = "translate3d(" + (left ? edgeX - w : edgeX) + "px," + (cy - h / 2) + "px,0) scale(" + w / PW + "," + h / PH + ")";
    // the chevron forms from a short line as p grows; it points to the edge the swipe came from
    const half = 4 + 2.5 * p, arm = 1.5 + 4 * p, tip = -side * half;
    path.setAttribute("d", "M" + side * half + " 0L" + tip + " 0M" + (tip + side * arm) + " " + -arm + "L" + tip + " 0L" + (tip + side * arm) + " " + arm);
    svg.style.transform = "translate3d(" + (left ? off - w / 2 : W - off + w / 2) + "px," + cy + "px,0)";
  }

  const rm = () => document.documentElement.dataset.rm === "1";

  return {
    // sd: 1 for the left edge, -1 for the right; inward: finger travel in px; fy: the finger's y
    track(sd, inward, fy, armed) {
      if (!el) build();
      clearTimeout(hideT);
      if (!el.classList.contains("on") || el.classList.contains("rel")) {
        el.classList.remove("rel", "go", "armed");
        W = window.innerWidth; H = window.innerHeight;
        el.classList.add("on");
      }
      side = sd; y = fy;
      off = stretch(inward);
      p = Math.min(1, Math.max(0, inward / BACK.DIST));
      el.classList.toggle("armed", armed);
      draw();
    },
    // commit: pushes on and fades; else springs back out (reduce motion: just gone)
    release(commit) {
      if (!el || !el.classList.contains("on")) return;
      if (rm()) { this.hide(); return; }
      el.classList.add("rel");
      if (commit) {
        el.classList.add("go");
        off = stretch(BACK.DIST * 1.6) + 10;
        el.style.opacity = "0";
        draw();
        hideT = setTimeout(() => this.hide(), 190);
      } else {
        off = 0; p = 0;
        el.classList.remove("armed");
        el.style.opacity = "0";
        draw();
        hideT = setTimeout(() => this.hide(), 300);
      }
    },
    hide() {
      clearTimeout(hideT);
      if (!el) return;
      el.classList.remove("on", "armed", "rel", "go");
      el.style.opacity = "";
    },
  };
}
