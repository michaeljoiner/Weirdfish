// fp-ui2.js: the sensor's visuals, ES module. v3 look (board #52, owner's pick A moved toward the Pixel UDFPS on
// Android 17): a Material-style print on a translucent button, an accent dwell ripple with sparkles around the finger,
// a full-screen unlock ripple on the lock screen after a match, a check elsewhere, a retract and a red print with a
// short shake on a miss, an enrol progress ring around the sensor, a thin dim print on the always-on view, and a dark
// look (Night Light, later the light sensor). Assets: fp/v3/ (make-assets.py there). Used by fp-ui.js ring(); the touch,
// spot and capture logic stays in fp-ui.js. Preview the owner approved: port/tmp/fingerprint/redesign/a-pixel.html.
//
// createFp({parent, cls, haptic, assets, scale, pixelScale, position, reducedMotion, sweepDuringCapture, unlockRipple,
//           size, tint, blur}) -> controller
//   idle()                  back to the resting print (clears a held capture and the one-shots)
//   touchDown()             finger lands: everything goes dark at once (cap-wait) so no light reaches the sensor
//   capturing()             the frame is on glass; the dwell ripple starts here only if sweepDuringCapture
//   captured()              the frame is taken (fingerprint-captured): the dwell ripple grows around the finger
//   release()               the finger lifted: the print comes back after 220 ms unless a result is showing
//   bump()                  an enrol stage passed: the ripple blooms out
//   success() / failure()   lock screen: unlock ripple / elsewhere: check (about 1.4 s); miss: retract, red print, shake
//   progress(f | null)      enrol ring: f in 0..1 lights round(48 f) segments; null hides the ring
//   setAod(bool), setAmbient(bool), setReducedMotion(bool|null), resize(), shiftNow(), destroy()
// Keep-out: every sprite sits in the 240 px box around the sensor (r 120, FP_KEEPOUT in fp-ui.js) and is empty past
// r 119.5 (make-assets.py validates it). The dwell ripple and the enrol ring are empty inside r 88, but they are kept dark
// from the touch until the frame is taken all the same (owner rule, 2026-11-04). The unlock ripple is the one layer that
// leaves the circle: it plays after a match, when the sensor is done and the lock is going away.

export const SENSOR2 = { x: 540, y: 2182, d: 171 };       // panel px, as SENSOR in shell/fprint.mjs
const SHIFTS = [[0, 0], [3, -2], [-3, 2], [2, 3], [-2, -3], [4, 0], [0, 4], [-4, -1]];   // AOD burn-in walk, panel px
const SEGS = 48;

export function createFp(o = {}) {
  const assets = o.assets || "/fp/v3/";
  const scale = o.scale || (() => window.innerWidth / 1080);               // CSS px per panel px
  const haptic = o.haptic || (() => {});                                   // fprint.mjs buzzes; pages pass nothing
  const sweepDuringCapture = !!o.sweepDuringCapture;
  const parent = o.parent || document.body;
  // the lock screen gets the unlock ripple; the confirm sheet (also cls "lock") and Settings get the check
  const unlockRipple = o.unlockRipple !== undefined ? !!o.unlockRipple : /(^|\/)lock\.html$/.test(location.pathname);
  const size = o.size === "s" ? "s" : "l";
  const white = o.tint === "white";
  const blurOk = o.blur !== false && !!(window.CSS && CSS.supports && (CSS.supports("backdrop-filter", "blur(1px)") || CSS.supports("-webkit-backdrop-filter", "blur(1px)")));
  const timers = new Set();
  const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
  const wait = (ms) => new Promise((ok) => later(ok, ms));

  const mk = (tag, cls, src, into) => {
    const e = document.createElement(tag);
    e.className = cls;
    if (src) { e.src = assets + src; e.alt = ""; e.draggable = false; e.decoding = "async"; }
    (into || null) && into.append(e);
    return e;
  };
  const root = mk("div", "fp2 fp3" + (o.cls ? " " + o.cls : "") + (blurOk ? " blur" : ""));
  root.setAttribute("aria-hidden", "true");
  root.style.position = o.position || "fixed";
  const shift = mk("div", "fp2-shift", null, root);
  mk("div", "fp3-l fp3-frost", null, shift);
  mk("img", "fp3-l fp3-disc", "disc.png", shift);
  const track = mk("img", "fp3-l fp3-track", "track.png", shift);
  const segs = [];
  for (let i = 0; i < SEGS; i++) {
    const w = mk("div", "fp3-l fp3-segw", null, shift);
    w.style.transform = `rotate(${i * 360 / SEGS}deg)`;
    mk("img", "fp3-seg", "seg.png", w);
    segs.push(w);
  }
  const dwell = mk("img", "fp3-l fp3-dwell", "dwell.png", shift);
  const shake = mk("div", "fp2-shake", null, shift);
  const glyph = mk("img", "fp3-l fp3-glyph", `glyph-${size}${white ? "-w" : ""}.png`, shake);
  mk("img", "fp3-l fp3-err", `glyph-${size}-err.png`, shake);
  mk("img", "fp3-l fp3-aod", `glyph-${size}-aod.png`, shake);
  mk("img", "fp3-l fp3-check", "check.png", shake);
  parent.append(root);
  // the unlock ripple: its own fixed layer under the sensor, sized in panel px around the sensor centre
  let rip = null;
  if (unlockRipple) {
    rip = mk("div", "fp3-rip" + (o.cls ? " " + o.cls : ""));
    rip.setAttribute("aria-hidden", "true");
    mk("img", "", "unlock-ripple.png", rip);
    parent.append(rip);
  }
  void track; void glyph;

  let aod = false, rmForce = null, shiftIx = 0, shiftTimer = 0, destroyed = false, relTimer = 0;
  const mq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const applyRm = () => root.classList.toggle("rm", rmForce === null ? !!(mq && mq.matches) : rmForce);
  if (mq && mq.addEventListener) mq.addEventListener("change", applyRm);

  function layout() {
    const k = scale();
    for (const e of rip ? [root, rip] : [root]) {
      e.style.setProperty("--fp2-k", String(k));
      e.style.left = SENSOR2.x * k + "px";
      e.style.top = SENSOR2.y * k + "px";
    }
    placeShift(false);
  }
  function placeShift(step) {
    if (step) shiftIx = (shiftIx + 1) % SHIFTS.length;
    const [dx, dy] = aod ? SHIFTS[shiftIx] : [0, 0];
    shift.style.transform = `translate(${dx * scale()}px, ${dy * scale()}px)`;
  }

  const running = {};
  function play(cls, ms, el = root) {
    clearTimeout(running[cls]);
    el.classList.remove(cls);
    void el.offsetWidth;                         // restart the CSS animations
    el.classList.add(cls);
    running[cls] = later(() => el.classList.remove(cls), ms);
    return wait(ms);
  }
  const ONE = ["dwell", "stage", "ok", "fail"];
  const clearShots = () => { for (const c of ONE) { clearTimeout(running[c]); root.classList.remove(c); } };

  const api = {
    el: root,
    idle() { clearTimeout(relTimer); clearShots(); root.classList.remove("held", "cap-wait"); if (rip) rip.classList.remove("go"); },
    touchDown() {
      clearTimeout(relTimer);
      root.classList.remove("ok", "fail", "stage", "dwell");
      root.classList.add("held", "cap-wait");
      return Promise.resolve();
    },
    capturing() { root.classList.add("held"); if (sweepDuringCapture) { root.classList.remove("cap-wait"); root.classList.add("dwell"); } return Promise.resolve(); },
    captured() {
      root.classList.add("held");
      root.classList.remove("cap-wait");
      root.classList.add("dwell");
      return Promise.resolve();
    },
    release() {
      clearTimeout(relTimer);
      root.classList.remove("cap-wait");
      relTimer = later(() => {
        if (!root.classList.contains("ok") && !root.classList.contains("fail")) root.classList.remove("held", "dwell");
      }, 220);
    },
    bump() { root.classList.remove("dwell"); return play("stage", 520); },
    async success() {
      clearTimeout(relTimer);
      root.classList.remove("held", "fail", "cap-wait");
      if (rip) { play("go", 1150, rip); root.classList.add("unlock"); later(() => root.classList.remove("unlock"), 1500); }
      await play("ok", 1400);
      root.classList.remove("dwell");
      return true;
    },
    async failure() {
      clearTimeout(relTimer);
      root.classList.remove("held", "ok", "cap-wait");
      try { haptic("error"); } catch (e) { /* a haptic failure must not stop the visuals */ }
      await play("fail", 1100);
      root.classList.remove("dwell");
      return true;
    },
    progress(f) {
      const on = typeof f === "number" && isFinite(f);
      root.classList.toggle("enroll", on);
      const n = on ? Math.round(Math.max(0, Math.min(1, f)) * SEGS) : 0;
      segs.forEach((w, i) => w.classList.toggle("on", i < n));
    },
    setAod(on) {
      on = !!on;
      if (on === aod) return;
      aod = on;
      root.classList.toggle("aod", aod);
      clearInterval(shiftTimer);
      shiftIx = 0;
      if (aod) shiftTimer = setInterval(() => placeShift(true), 40000);
      layout();
    },
    setAmbient(on) { root.classList.toggle("dim", !!on); },
    setReducedMotion(v) { rmForce = v === null || v === undefined ? null : !!v; applyRm(); },
    resize: layout,
    shiftNow() { placeShift(true); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      timers.forEach(clearTimeout); clearInterval(shiftTimer);
      if (mq && mq.removeEventListener) mq.removeEventListener("change", applyRm);
      root.remove();
      if (rip) rip.remove();
    },
    get shiftStep() { return shiftIx; },
    get ambient() { return root.classList.contains("dim"); },
  };
  if (o.reducedMotion !== undefined) rmForce = o.reducedMotion;
  applyRm();
  layout();
  return api;
}
