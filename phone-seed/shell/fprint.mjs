// Fingerprints through the fprintd D-Bus API (system bus) with shell/fprint-helper.py as the bridge. The service on the
// other end is fpjvd (rootfs/overlay/usr/local/sbin/fpjvd), which drives the JIIOV JV0301 through its backend; with no
// backend installed it answers "no reader" and status() reports available:false.
// The touch sequence (docs/FINGERPRINT-BACKEND.md): the page fills the spot, the server writes HBM and then tells fpjvd
// `FingerAt(x, y)` (org.phone.Fpjvd), which makes the backend capture and answers once the frame is taken, so HBM goes
// off after about 200 ms (2026-11-04: the frame passes the TA's pixel check only with HBM; normal brightness is dark).
// Security (docs/SECURITY.md "Fingerprint threat model"): enrolling and deleting need a PIN grant that phone-pin opens
// here and fpjvd checks as root; a match unlocks only with the single-use ticket fpjvd gave phone-pin. Nothing in this
// file can make a match: it can only ask.
// Names are ours (fprintd only knows the ten finger slots); they live in settings.ui.fpNames.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, settings, saveSettings, broadcast, run, RUN_DIR } from "./util.mjs";
import * as lockpin from "./lockpin.mjs";
import { haptic } from "./haptics.mjs";

// Haptics from here, the moment the sensor answers (the pages do not buzz for these). Pixel's feel (board #52): a firm
// click for each accepted enrol touch (a tick was not felt through the finger on the glass, #67), success (tap, click,
// thud) when a print is stored, one firm click when a finger is recognized or unlocks, a double click (warning) for a
// retry or a miss, error when an enrolment fails or the store is full.
function buzz(res) {
  if (res === "enroll-stage-passed") haptic("click");
  else if (res === "enroll-completed") haptic("success");
  else if (res === "verify-match") haptic("click");
  else if (/enroll-failed|data-full/.test(res || "")) haptic("error");
  else if (/retry|no-match/.test(res || "")) haptic("warning");
}

const HELPER = path.join(ROOT, "shell/fprint-helper.py");
export const MAX_PRINTS = 5;          // stock OnePlus; fpjvd reports the backend's own limit (status().max) when it knows it
export const SENSOR = { x: 540, y: 2182, d: 171 };   // panel pixels (stock persist.vendor.fingerprint.optical.*)

// Resident fprint-helper.py --serve child (#293): one system D-Bus connection kept alive so status, verify, enroll,
// cancel, delete and FingerAt run in <2 ms without spawning python3 or busctl on every touch. Unref'd while idle so
// short-lived test scripts exit cleanly.
let svc = null, svcSeq = 0;
const svcPending = new Map();
let activeOp = null;                  // { kind, onEvent, onClose }

function syncRef() {
  if (!svc) return;
  const live = !!activeOp || svcPending.size > 0;
  if (live) { svc.ref?.(); svc.stdout?.ref?.(); svc.stdin?.ref?.(); }
  else { svc.unref?.(); svc.stdout?.unref?.(); svc.stdin?.unref?.(); }
}

function ensureSvc() {
  if (svc) return svc;
  const c = spawn("/usr/bin/python3", [HELPER, "--serve"], { stdio: ["pipe", "pipe", "inherit"] });
  svc = c;
  let buf = "";
  c.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.reply !== undefined) {
        const p = svcPending.get(o.reply);
        if (p) { svcPending.delete(o.reply); clearTimeout(p.t); p.resolve(o); syncRef(); }
      } else if (o.ev === "closed") {
        const op = activeOp;
        activeOp = null;
        syncRef();
        if (op && op.onClose) op.onClose();
      } else if (o.ev && activeOp) {
        activeOp.onEvent(o);
      }
    }
  });
  c.on("close", () => {
    if (svc === c) svc = null;
    for (const [, p] of svcPending) { clearTimeout(p.t); p.resolve({ ok: false, error: "helper exited" }); }
    svcPending.clear();
    const op = activeOp;
    activeOp = null;
    if (op && op.onClose) op.onClose();
  });
  syncRef();
  return c;
}

function rpc(req, timeout = 10000) {
  return new Promise((resolve) => {
    const c = ensureSvc();
    const id = ++svcSeq;
    const t = setTimeout(() => { svcPending.delete(id); syncRef(); resolve({ ok: false, error: "timeout" }); }, timeout);
    t.unref?.();
    svcPending.set(id, { resolve, t });
    syncRef();
    try { c.stdin.write(JSON.stringify({ ...req, id }) + "\n"); }
    catch { svcPending.delete(id); clearTimeout(t); syncRef(); resolve({ ok: false, error: "write failed" }); }
  });
}

async function helper(args) {
  if (args[0] === "status") return rpc({ op: "status" }, 15000);
  if (args[0] === "delete") return rpc({ op: "delete", finger: args[1] || "" }, 15000);
  const r = await run("/usr/bin/python3", [HELPER, ...args], { timeout: 15000 });
  try { return JSON.parse(r.out.split("\n").filter(Boolean).pop() || "{}"); } catch { return { available: false, reason: r.err || "no answer" }; }
}

// The owner's measured session (port/tmp/fingerprint/owner-session.sh) leaves $XDG_RUNTIME_DIR/fp-session.json
// ({"same":20,"other":10}) while it runs: Try it then guides the touches. Nothing else reads it.
function session() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(process.env.XDG_RUNTIME_DIR || "/run/user/1000", "fp-session.json"), "utf8"));
    const n = (v, d) => (Number.isInteger(v) && v > 0 && v <= 50 ? v : d);
    return { same: n(j.same, 20), other: n(j.other, 10) };
  } catch { return null; }
}

let statusCache = null;
export async function list(opts = {}) {
  const st = !opts.fresh && statusCache ? statusCache : await helper(["status"]);
  if (st && st.available) statusCache = st;
  const names = (settings.ui && settings.ui.fpNames) || {};
  const label = (f, i) => names[f] || `Fingerprint ${i + 1}`;
  return { ok: true, available: !!st.available, reason: st.reason || null, device: st.device || null, stages: st.stages || null,
    max: st.max || MAX_PRINTS, sensor: SENSOR, session: session(), fingers: (st.enrolled || []).map((f, i) => ({ finger: f, name: label(f, i) })) };
}

// The PIN opens a grant in phone-pin (counted like any PIN check: wrong ones wait); fpjvd checks it as root before
// EnrollStart (used up there) and deletes. Answers null when granted, else [http status, answer].
export async function grant(pin) {
  const r = await lockpin.ask({ op: "grant", pin: typeof pin === "string" ? pin : "", purpose: "fingerprints" });
  if (r.ok) return null;
  return [lockpin.httpFor(r), { ok: false, code: r.code, retryMs: r.retryMs || 0, fails: r.fails || 0,
    error: r.code === "wait" ? "too many wrong PINs, try again later" : r.code === "down" ? r.error : r.code === "nopin" ? "set a PIN first" : "wrong PIN" }];
}

function stream(kind, args, ev) {
  if (activeOp) return { ok: false, error: "the reader is busy" };
  const op = { kind, onEvent: ev, onClose: null };
  activeOp = op;
  syncRef();
  const cmd = kind === "test" || kind === "confirm" ? "verify" : kind;
  rpc({ op: cmd, ...(cmd === "enroll" ? { finger: args[0] || "" } : {}) }, 10000).then((r) => {
    if (!r || r.ok === false) {
      if (activeOp === op) { activeOp = null; syncRef(); }
      ev({ type: cmd, ok: false, error: r?.error || "failed" });
      if (op.onClose) op.onClose();
    }
  });
  return { ok: true };
}

export function enroll(finger) {
  t.reset();
  return stream("enroll", [finger], (o) => {
    if (o.result === "enroll-completed") statusCache = null;
    t.result(o.result, "enrol"); buzz(o.result); broadcast({ ...o, type: "fingerprint-enroll" });
  });
}
export function verify(onResult, kind = "verify") { return stream(kind, [], onResult); }
export function cancel() {
  unlockWanted = false;
  if (activeOp) { rpc({ op: "cancel" }, 5000); return true; }
  return false;
}

// "Try it" in Settings: a verify that never unlocks (the phone is already unlocked; the route refuses while locked).
// Each touch says recognized or not; misses still count toward the 5 that demand the PIN (fpjvd tells phone-pin).
export function test() {
  t.reset();
  const go = () => verify((o) => {
    t.result(o.result, "test");
    buzz(o.result);
    broadcast({ type: "fingerprint-test", result: o.result, done: o.done, ms: t.last });
    if (o.done && testWanted && (o.result === "verify-match" || o.result === "verify-no-match") && activeOp)
      activeOp.onClose = () => { if (testWanted) setTimeout(() => { if (testWanted && !activeOp) go(); }, 50); };
  }, "test");
  testWanted = true;
  return go();
}
let testWanted = false;
export function testStop() { testWanted = false; if (activeOp && activeOp.kind === "test") rpc({ op: "cancel" }, 5000); return { ok: true }; }

// One verify attempt for the lock screen. A match unlocks only if phone-pin agrees: it holds the single-use ticket fpjvd
// gave it for that match and its policy (boot, 72 h, 4 h, 5 misses) still allows a biometric. A miss is counted by
// fpjvd itself (root); below 5 a new verify starts at once so the next touch captures straight away, at 5 the PIN is
// demanded. A helper timeout or a backend error does not restart by itself: the next touch on the ring does (touchRestart).
// deps: {broadcast, isLocked, doUnlock}.
let unlockWanted = false, deps = null;
export function setDeps(d) { deps = d; }
export function startUnlock(d) {
  deps = d;
  unlockWanted = true;
  if (verifying()) return { ok: true };
  // Locked while Settings' Try it or an enrol was running: stop it (an enrol cannot go on behind the lock), the lock
  // screen's verify starts once that helper is gone (startVerify retries while the reader is busy).
  if (activeOp && activeOp.kind !== "verify") {
    testWanted = false;
    rpc({ op: "cancel" }, 5000).then(() => { if (unlockWanted && !verifying()) startVerify(); });
    return { ok: true };
  }
  return startVerify();
}
export function touchRestart() { if (unlockWanted && deps && deps.isLocked() && !verifying()) startVerify(); }
function startVerify(tries = 0) {
  const { broadcast: say, isLocked, doUnlock } = deps;
  const r = verify(async (o) => {
    t.result(o.result, "lock");
    if (o.result === "verify-match") {
      unlockWanted = false;
      const u = await lockpin.unlockWith("fingerprint");
      if (u.ok) {
        t.unlocked();
        haptic("click");
        say({ type: "fingerprint-verify", result: "verify-match", done: true, ms: t.last });
        doUnlock("fingerprint");
      } else say({ type: "fingerprint-verify", result: "pin-required", reason: u.reason || u.code });
      return;
    }
    say({ type: "fingerprint-verify", result: o.result, done: o.done, capturedMs: t.marks.captured ?? null });
    if (o.result === "verify-no-match" || o.result === "verify-retry-scan") haptic("warning");
    if (o.result === "verify-no-match") {
      const st = await lockpin.status();
      if (st.strong) { unlockWanted = false; say({ type: "fingerprint-verify", result: "pin-required", reason: st.strong }); }
      else if (unlockWanted && isLocked()) setTimeout(() => startVerify(), 15);
    }
  });
  if (!r.ok && tries < 15 && unlockWanted) setTimeout(() => startVerify(tries + 1), 35);
  return r;
}

export async function remove(finger) {
  const r = await helper(["delete", finger]);
  if (r.ok) {
    statusCache = null;
    if (settings.ui && settings.ui.fpNames) {
      if (finger === "all") delete settings.ui.fpNames; else delete settings.ui.fpNames[finger];
      saveSettings();
    }
  }
  return r;
}
// The PIN was removed: no PIN, no fingerprints (fpjvd allows deleting without a grant once no PIN is set, and wipes
// at its next open anyway if this fails).
export async function wipeAll() {
  statusCache = null;
  cancel(); testStop();
  const r = await remove("all");
  if (!r.ok && /NoEnrolledPrints|no enrolled/i.test(r.error || "")) return { ok: true };
  return r;
}
export function rename(finger, name) {
  const nm = String(name).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
  if (!nm) return { ok: false, error: "name" };
  settings.ui = { ...(settings.ui || {}) };
  settings.ui.fpNames = { ...(settings.ui.fpNames || {}), [finger]: nm };
  saveSettings();
  return { ok: true };
}

// Timing of one touch, for the journal and the owner session (numbers only, never images or templates):
// spot = page's touch to the HBM write done, captured = to the frame taken, result = to the TA's answer, unlocked = to the
// unlock. ms on the event is touch to the last of those.
const t = {
  at: 0, marks: {}, last: 0,
  reset() { this.at = 0; this.marks = {}; },
  touch() { this.at = Date.now(); this.marks = {}; },
  mark(k) { if (this.at) this.marks[k] = Date.now() - this.at; },
  result(res, kind = "") {
    if (!this.at || !/match|no-match|stage-passed|completed|retry/.test(res || "")) return;
    this.mark("result"); this.last = this.marks.result;
    console.log(`fingerprint: ${kind} ${res} spot ${this.marks.spot ?? "-"} ms, captured ${this.marks.captured ?? "-"} ms, result ${this.marks.result} ms`);
  },
  unlocked() { this.mark("unlocked"); this.last = this.marks.unlocked; console.log(`fingerprint: unlocked ${this.marks.unlocked} ms after the touch`); },
};

// The optical sensor lights the finger with the panel: full backlight (HBM, 4095) for the capture only. fpjvd's
// FingerAt answers when the frame is taken, then the level before is put back at once (about 200 ms of HBM per touch);
// a 1.5 s cap covers a capture that never answers. With `finger` set the page's spot frame is on glass.
let hbmWas = null, hbmTimer = null;
export async function fingerDown(x, y) {
  const at = Number.isInteger(x) && Number.isInteger(y) && x > 0 && x < 1080 && y > 0 && y < 2412;
  const r = await rpc({ op: "finger", ...(at ? { x, y } : {}) }, 5000);
  return !!r?.sent;
}
export async function spot(on, finger = false, x, y) {
  clearTimeout(hbmTimer);
  let sent = false;
  if (on) {
    if (finger) t.touch();
    // If the screen is currently off (finger pressed on dark screen while DPMS is coming up), wait briefly for the
    // panel to come on so we never write HBM 4095 to an off panel.
    if (screenState() === "off") {
      for (let i = 0; i < 60 && screenState() === "off"; i++) await new Promise((r) => setTimeout(r, 20));
    }
    // A capture for a finger that woke the always-on view (lock-fp.js, #162): bin/aod off is about to write the owner's
    // level back (0.5 to 0.9 s after the wake). $run/phone-fp-hbm tells it not to: the owner's level is taken from its
    // flag ($run/phone-aod) and put back here when the capture ends. The marker goes first, then the flag is read: if
    // aod off removed the flag before that, it has already looked at the marker or will write before HBM goes on, so
    // wait for phone-screen on (written after its level) and read the level then.
    // Never capture in lp1 (sysfs aod 1 or 2, OR level <= 70): the panel ignores HBM 4095 in lp1 even when backlight
    // brightness still reads 2600, which produced dark frames and guaranteed verify-no-match. Wait for aod off to
    // exit lp1 first.
    if (hbmWas == null && (screenState() === "aod" || panelInLp1())) {
      try { fs.writeFileSync(HBM_MARK, String(Date.now())); } catch {}
      let saved = null;
      try { saved = Number(fs.readFileSync(path.join(RUN_DIR, "phone-aod"), "utf8").trim()) || null; } catch {}
      const cur = Number((await run("brightnessctl", ["-c", "backlight", "get"], { timeout: 3000 })).out) || 0;
      if (saved && cur > 70 && !panelInLp1()) hbmWas = saved;
      else for (let i = 0; i < 60 && (screenState() === "aod" || panelInLp1()); i++) await new Promise((r) => setTimeout(r, 20));
    }
    // A level of 0 is a level to put back (bug audit 2026-11-18: `|| null` made it "no level", the capture loop never
    // ran and spot(false) left HBM on). With no level at all (brightnessctl failed) HBM stays off: nothing to restore.
    if (hbmWas == null) {
      const r = await run("brightnessctl", ["-c", "backlight", "get"], { timeout: 3000 });
      const out = String(r.out || "").trim(), n = Number(out);
      hbmWas = /^\d+$/.test(out) && Number.isFinite(n) ? n : null;
      if (hbmWas == null) { try { fs.unlinkSync(HBM_MARK); } catch {} return { ok: false, on: false, finger: false, error: "brightness unreadable" }; }
    }
    await run("brightnessctl", ["-q", "-c", "backlight", "set", "4095"], { timeout: 3000 });
    t.mark("spot");
    hbmTimer = setTimeout(() => spot(false), 3000);
    // Let the command-mode OLED panel settle HBM 4095 on glass (~3 frames at 60 Hz) before CAPTURE_IMG exposes the
    // optical sensor. Then poll every 35 ms (up to ~2.45 s) so cold-start backend opens still capture cleanly.
    if (finger) {
      await new Promise((r) => setTimeout(r, 55));
      for (let i = 0; i < 70 && !sent && hbmWas != null; i++) { sent = await fingerDown(x, y); if (!sent) await new Promise((r) => setTimeout(r, 35)); }
      if (sent) t.mark("captured");
      // #87: the owner's level goes back first, then the page is told. The page lifts its capture layer at
      // `fingerprint-captured`; lifted while HBM was still on, the undimmed screen glared at full HBM for a few frames.
      await spot(false);
      if (sent) broadcast({ type: "fingerprint-captured" });
    }
  } else if (hbmWas != null) {
    const was = hbmWas;
    hbmWas = null;
    await run("brightnessctl", ["-q", "-c", "backlight", "set", String(was)], { timeout: 3000 });
    try { fs.unlinkSync(HBM_MARK); } catch {}
  }
  return { ok: true, on: !!on, finger: sent };
}
const HBM_MARK = path.join(RUN_DIR, "phone-fp-hbm");
function screenState() { try { return fs.readFileSync(path.join(RUN_DIR, "phone-screen"), "utf8").trim(); } catch { return "on"; } }
function panelInLp1() {
  try {
    for (const d of fs.readdirSync("/sys/bus/mipi-dsi/devices")) {
      const v = fs.readFileSync(`/sys/bus/mipi-dsi/devices/${d}/aod`, "utf8").trim();
      if (v === "1" || v === "2") return true;
    }
  } catch { /* non-device host or no aod attr */ }
  return false;
}
export const verifying = () => !!activeOp && activeOp.kind === "verify";
export const busy = () => !!activeOp;

// Pre-warm fpjv-backend on screen wake while locked (#293): cold-starting fpjv-backend takes ~1.24 s, so starting
// verify the instant phone-screen transitions off/aod -> on overlaps backend startup with DPMS/lock-face wake.
// Zero battery cost while screen is off or in AOD (only fires on transition to "on" while locked, and only if
// fingerprints are enrolled and phone-pin policy allows biometrics).
let lastScreen = screenState();
try {
  fs.watch(RUN_DIR, (_ev, name) => {
    if (name && name !== "phone-screen") return;
    const now = screenState();
    const woke = lastScreen !== "on" && now === "on";
    lastScreen = now;
    if (!woke || !deps || !deps.isLocked() || verifying() || busy()) return;
    if (statusCache && (!statusCache.available || !(statusCache.enrolled || []).length)) return;
    lockpin.status().then((st) => {
      if (st && st.ok && !st.strong && deps && deps.isLocked() && screenState() === "on" && !verifying() && !busy()) {
        startUnlock(deps);
      }
    }).catch(() => {});
  }).unref?.();
} catch { /* no runtime dir (tests) */ }
