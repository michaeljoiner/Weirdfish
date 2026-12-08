// Fingerprint unlock on the lock screen (fingerprint lane, 2026-11-04). lock.js calls initFp(ctx) once, fpStart() when
// the lock is shown or woken, fpStop() when it goes dark or unlocks, and onFpEvent(ev) for the server's
// "fingerprint-verify" and "fingerprint-captured" events. Docs: docs/SECURITY.md (Fingerprints, threat model).
//
// With a passcode set, a reader and at least one print, and no passcode demanded by the policy (after a restart, 72 h,
// 4 h, 5 misses), a glowing ring sits over the sensor and fprintd's verify runs. A press in the ring blacks out the
// screen but a white spot (fp-ui.js), the server lights HBM for the capture only, and the TA answers. A match plays
// the ring's burst and the lock slides away (the server has already unlocked through phone-pin's ticket: nothing on
// this page can unlock by itself). A miss shakes the ring. The fifth miss hides it and asks for the passcode.
//
// Visuals (fp-ui2.js, through fp-ui.js ring()): the print breathes at the sensor, a press blooms and clears it for the
// capture, the scan sweep runs when `fingerprint-captured` arrives (never during the capture), a match morphs the print
// into a check, a miss shakes it with a red ring, the always-on view gets the dim AOD print (the #aod element's class and
// ctx.aod()), and the look goes calm while Night Light is on (GET /api/nightlight, read each time the ring is shown, so
// on every wake: fpStart runs again after fpStop).

import { ring, bindRing, endCapture, holdBlack, retryCapture, setDimLevel, captureSpent, holdUntilUnlocked, unlockHeld } from "./fp-ui.js";

let ctx = null, r = null, unbind = null, on = false, starting = false, aodWatch = null;
// fpStop() while fpStart() waits on the server: gen moves on, so the start ends without showing the ring (and cancels
// a verify the server began); want says a newer fpStart() came meanwhile and runs it once the old one is out.
let gen = 0, want = false;
// A finger that landed on the sensor while the always-on view (or the dark screen) was up: phone-shell.py wakes the screen
// for it (TapWake.sensor_hold), and once the lock face is lit its capture starts here, the finger still down (owner
// 2026-11-14: fingerprint from AOD). {id, clientX, clientY, t}; null once used, lifted or stale.
let pending = null, pendTimer = 0;
const PEND_MAX_MS = 2500;        // the wake takes about 0.3 to 0.6 s; a press older than this is not waiting any more
// bin/power-key wake: the page swaps the AOD view for the lock face first, then bin/aod off puts the brightness back. The
// server's spot() waits for that (phone-screen on) before it lights HBM, so the capture only waits for the lock face's
// layout here (#162; it was a fixed 260 ms, which with fpStart's two calls made about 1.1 s from wake to capture).
const AFTER_WAKE_MS = 30;
const REASON = {
  boot: "Enter your passcode after a restart",
  "72h": "Enter your passcode: it has been 72 hours",
  "4h": "Enter your passcode to unlock",
  biometric: "Too many tries. Enter your passcode",
};
const post = (path, body) => ctx.call(path, body || {});
// #87: the capture layer dims by what HBM adds to the owner's level (fp-ui.js, fp-dim.js). Read on the lit lock face
// only (under the always-on view the panel is at its AOD level), at the start, after each wake and each capture, so
// the next press uses a current level. Every lock is a fresh page and a finger from the dark screen captures about
// 0.3 s after the wake, before a read can land: the last level read is kept in localStorage for that first press.
// With no level at all the layer is the old full blackout.
const LEVEL_KEY = "fpDimLevel";
let levelT = 0;
function keepLevel(v) {
  const n = Number(v);
  if (!(n > 0 && n <= 100)) return;
  setDimLevel(n);
  try { localStorage.setItem(LEVEL_KEY, String(n)); } catch {}
}
function readLevel(delay = 0) {
  clearTimeout(levelT);
  levelT = setTimeout(() => {
    if (!ctx || ctx.aod() || (ctx.dark && ctx.dark())) return;
    ctx.api("/api/brightness").then((b) => { if (ctx && !ctx.aod()) keepLevel(b && b.value); }).catch(() => {});
  }, delay);
}

// ctx: {lock, status() (the /api/status answer), unlocking(), aod(), hint(text), haptic(p), call(path, body), api(path),
// finishUnlock()}
export function initFp(c) {
  ctx = c;
  try { const v = Number(localStorage.getItem(LEVEL_KEY)); if (v > 0 && v <= 100) setDimLevel(v); } catch {}
  readLevel(0);
  window.addEventListener("pointerdown", notePress, { capture: true, passive: true });
  window.addEventListener("pointerup", dropPress, { capture: true, passive: true });
  window.addEventListener("pointercancel", dropPress, { capture: true, passive: true });
}

export async function fpStart() {
  if (!ctx) return;
  want = true;
  if (on || starting || ctx.unlocking()) return;
  const s = ctx.status();
  if (!s || !s.pin || !s.pin.set) return;
  starting = true;
  const g = gen;
  try {
    let l;
    try { l = await ctx.api("/api/fingerprints"); } catch (e) { return; }
    if (g !== gen || !l.available || !l.fingers.length || ctx.unlocking()) return;
    const x = await post("/api/fingerprints/unlock");
    if (g !== gen) { if (x.ok) post("/api/fingerprints/cancel"); return; }     // stopped meanwhile: no ring, no verify
    if (!x.ok) { ctx.hint(x.data && x.data.reason ? REASON[x.data.reason] || "Enter your passcode" : ""); return; }
    on = true;
    if (!r) r = ring({ parent: document.body, cls: "lock", api: ctx.api });
    r.show();                                  // idle look, and reads Night Light
    watchAod();
    readLevel(1000);                           // bin/aod off puts the owner's level back 0.5 to 0.9 s after a wake
    // presses count only on the lock face: not under the always-on view, and not while the passcode entry is open
    // (its keyboard covers the sensor; fp-ui.css hides the ring then)
    if (!unbind) unbind = bindRing(ctx.lock, r, post, () => on && !ctx.aod() && !ctx.unlocking() && !document.querySelector("#lock-pin.in"));
  } finally {
    starting = false;
    if (g !== gen && want) setTimeout(fpStart, 0);     // woken again while the stopped start was out
  }
  firePending(AFTER_WAKE_MS);
}

// Presses under the always-on view OR the dark (black) screen: remember one that lands on the sensor; its lift
// forgets it. When the screen wakes (lock face lit), firePending() captures immediately without requiring a re-press.
function notePress(e) {
  if (!ctx || e.isPrimary === false || ctx.unlocking()) return;
  const isAod = !!ctx.aod();
  const isDark = !!(ctx.dark && ctx.dark());
  if (!isAod && !isDark && on) return;         // normal lit lock screen with ring armed: bindRing handles it directly
  if (document.querySelector("#lock-pin.in")) return;
  const k = r && !r.el.hidden ? r.contains(e.clientX, e.clientY) : nearSensor(e.clientX, e.clientY);
  if (!k) return;
  pending = { id: e.pointerId, clientX: e.clientX, clientY: e.clientY, t: Date.now() };
  // #162: black with the sensor's spot from the touch on, at the AOD level, so the wake goes AOD -> black -> unlocked and
  // the lock face (wallpaper, notifications) never shows in between. Only while the ring is up (a fingerprint unlock is
  // allowed); the lift, a stale press or the capture's end clear it (holdBlack's own cap is PEND_MAX_MS).
  if (isAod && on && r && !r.el.hidden) holdBlack(PEND_MAX_MS);
}
function dropPress(e) {
  if (!pending || e.pointerId !== pending.id) return;
  pending = null; clearTimeout(pendTimer);
  endCapture();                // a lift before the capture began; touch()'s own lift ends a running one the same way
}
// Before the ring exists (a lock page that started in the always-on view): the sensor's place on the panel, as the
// ring is drawn there (fp-ui.js FP_KEEPOUT, panel x 420..660, y 2062..2302 of 1080x2412).
function nearSensor(x, y) {
  const fx = (x / innerWidth) * 1080, fy = (y / innerHeight) * 2412;
  return fx >= 390 && fx <= 690 && fy >= 2020 && fy <= 2340;
}
function firePending(delay) {
  clearTimeout(pendTimer);
  if (!pending) return;
  pendTimer = setTimeout(() => {
    const p = pending;
    if (!p || Date.now() - p.t > PEND_MAX_MS) { pending = null; endCapture(); return; }
    if (!ctx || ctx.aod() || ctx.unlocking() || document.querySelector("#lock-pin.in")) return;
    if (!on || !unbind) return;                // fpStart is still on its way: it calls firePending when done
    pending = null;
    if (!unbind.press || !unbind.press(p)) endCapture();
  }, delay);
}

// The always-on view: fx.setAod follows ctx.aod() (and the #aod element's `show` class, which lock.js toggles).
function syncAod() {
  const a = document.getElementById("aod");
  if (r) r.fx.setAod(!!(ctx && ctx.aod()) || !!(a && a.classList.contains("show")));
  if (pending && !(a && a.classList.contains("show"))) firePending(AFTER_WAKE_MS);     // the lock face is back
}
function watchAod() {
  syncAod();
  const a = document.getElementById("aod");
  if (a && !aodWatch && typeof MutationObserver === "function") {
    aodWatch = new MutationObserver(syncAod);
    aodWatch.observe(a, { attributes: true, attributeFilter: ["class"] });
  }
}

export function fpWake() {
  if (!ctx || ctx.unlocking()) return;
  // Waking from AOD: the ring may already be up (`on === true`), but fprint-helper's 60 s verify timer may have
  // ended while the phone sat in AOD. Re-kick /api/fingerprints/unlock so the reader is warm and ready immediately.
  if (on) {
    post("/api/fingerprints/unlock");
    readLevel(1000);
    firePending(AFTER_WAKE_MS);
  } else {
    fpStart();
  }
}

export function fpStop() {
  if (!unlockHeld()) endCapture();     // a match from the always-on wake keeps the black until home shows (#87)
  want = false;
  gen++;
  if (!on) return;
  on = false;
  if (unbind) { unbind(); unbind = null; }
  if (r) r.hide();
  post("/api/fingerprints/cancel");
}

export function onFpEvent(ev) {
  if (!ctx) return;
  // #87: a capture from the always-on wake stays black (the spot gone) until the verify answers, and over a match until
  // the session lock lets go, so that wake goes always-on -> black -> home with no lock face between. A lit capture's
  // dim layer ends here as before.
  if (ev.type === "fingerprint-captured") { if (!captureSpent()) endCapture(); if (r && on) r.captured(); readLevel(400); return; }
  if (ev.type !== "fingerprint-verify") return;
  if (!(ev.result === "verify-match" && holdUntilUnlocked())) endCapture();
  if (!r) return;
  switch (ev.result) {
    case "verify-match":            // the server buzzes (fprint.mjs)
      r.pulse("match");
      on = false;
      if (unbind) { unbind(); unbind = null; }
      setTimeout(() => { if (r) r.hide(); }, 1600);      // the check plays for 1.5 s
      ctx.finishUnlock();
      break;
    case "verify-no-match":
      // If a cold-start or wake capture (>500 ms) missed while the finger is still held down (often still settling
      // during the wake), automatically take one fresh capture once the backend restarts verify (~90 ms).
      if (on && ev.capturedMs > 500 && retryCapture(post, r, { maxRetries: 1, delayMs: 90 })) break;
      r.pulse("miss");
      ctx.hint("Not recognized");
      break;
    case "verify-retry-scan": case "verify-remove-and-retry": case "verify-swipe-too-short":
      if (on && retryCapture(post, r, { maxRetries: 2, delayMs: 60 })) break;
      ctx.hint("Touch again and hold still");
      r.release();                // the print comes back (the finger may still be down)
      break;
    case "pin-required":
      fpStop();
      ctx.hint(REASON[ev.reason] || "Enter your passcode");
      break;
    default:
      if (ev.done) {          // a backend error or a timeout: the next press on the ring starts a verify again
        ctx.hint("");
        r.release();
      }
  }
}
