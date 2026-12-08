// Camera: live MJPEG preview from /api/camera/stream, shutter -> /api/camera/capture (HDR+ burst
// or still, saved to ~/Pictures), video -> /api/camera/record (~/Videos), tap to expose
// (/api/camera/ev), pinch and lens buttons to zoom, and a photo viewer. Server: shell/camera.mjs.
"use strict";
const $ = (id) => document.getElementById(id);
// WebKitGTK follows every touch tap with an emulated mouse press 20 to 40 ms later: drop mouse pointer events within 500 ms of a touch
let touchAt = -1e9;
for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
  if (e.pointerType === "touch") touchAt = performance.now();
  else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
}, true);
const T_LOAD = performance.now();
const IDLE_MS = 2 * 60 * 1000;        // pause the preview after this long without a touch

const api = async (p, body) => {
  const r = await fetch(p, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  return r.json();
};

let streamId = "", live = false, starting = false, pollTimer = null, idleTimer = null, torchOn = false, torchOurs = false;
let lastName = null, switching = false, spins = 0, tStart = 0;
let night = false, procTimer = null, thumbVer = 0;
let cameras = [], current = null;     // from /api/camera/status: [{id, label, facing, zoom, mm}], the one in use
let mode = "photo", recording = null, recTimer = null, videoOk = false, controls = false;
let zoom = 1;                         // digital zoom on the current lens (1 = none)
let ev = 0;
let afOk = false;                     // the current camera has autofocus (status.af)
try { night = localStorage.getItem("camera.night") === "1"; } catch {}

// --- Settings (server side: ~/.local/share/phone/camera-settings.json, GET/POST /api/camera/settings) ------------
const S = { grid: false, level: true, aspect: "4:3", timer: 0, flash: "off", mirror: false, sound: true, haptic: true, res4k: false, videoFps: 30, geotag: false, mp50: false };
// Scan QR codes (qr.js, board #70): this page's own switch, in localStorage (the server's camera settings are fixed)
try { S.qr = localStorage.getItem("camera.qr") !== "0"; } catch { S.qr = true; }
function saveSet(k, v) {
  S[k] = v;
  if (k === "qr") { window.cameraQr?.set(v); return; }
  if (k === "geotag") api("/api/location", { geotag: v }).catch(() => {});
  else api("/api/camera/settings", { [k]: v }).catch(() => {});
  applySettings();
}
// A little shutter click, synthesised (no audio file): two short noise bursts.
let actx = null;
function unlockAudio() { try { actx ||= new (window.AudioContext || window.webkitAudioContext)(); actx.resume?.(); } catch {} }
function click(kind) {
  if (!S.sound || !actx) return;
  try {
    const t = actx.currentTime, n = Math.floor(actx.sampleRate * 0.05), buf = actx.createBuffer(1, n, actx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3);
    const src = actx.createBufferSource(); src.buffer = buf;
    const f = actx.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = kind === "tick" ? 1800 : 2600; f.Q.value = 0.9;
    const g = actx.createGain(); g.gain.value = kind === "tick" ? 0.25 : 0.7;
    src.connect(f); f.connect(g); g.connect(actx.destination); src.start(t);
    if (kind === "shutter") { const s2 = actx.createBufferSource(); s2.buffer = buf; s2.connect(f); s2.start(t + 0.09); }
  } catch {}
}
document.addEventListener("pointerdown", unlockAudio, { passive: true, once: true });

function showMsg(title, text, { spin = false, retry = false, retryLabel = "Try again" } = {}) {
  $("msg").hidden = false;
  $("msg-title").textContent = title;
  $("msg-text").textContent = text || "";
  $("spin").hidden = !spin;
  $("retry").hidden = !retry;
  $("retry").textContent = retryLabel;
}
const hideMsg = () => { $("msg").hidden = true; };

function setLive(on) {
  live = on;
  $("live").classList.toggle("off", !on);
  $("shutter").disabled = !on;
  if (on) hideMsg();
  if (on) cvSync(); else cvEnd();
}

// --- Zero-copy viewfinder (#1059, while the server runs it: status.view, PHONE_CAMERA_VIEW=1) ---------------
// The shell draws the camera's own buffers under this page (shell/cameraview.py, port camera-view/SHELL-PLAN.md):
// the page asks the home page for it with #live's rect (untransformed, plus the digital zoom), the turn and the
// mirror, and leaves that box transparent (html.cv). The MJPEG <img> stays loaded at 2 fps underneath; if the shell's
// viewer reports failures, or shows nothing within 3 s, the page shows the <img> again and asks the server for the
// full-rate MJPEG preview (POST /api/camera/view {on: false}).
const CV = { on: false, showing: false, rotate: 270, shading: null, timer: 0 };
function cvRect() {
  const r = $("live").getBoundingClientRect(), z = zoom || 1, w = r.width / z, h = r.height / z;
  return [r.left + (r.width - w) / 2, r.top + (r.height - h) / 2, w, h];
}
// The hole the shell may draw in: #live as shown (its CSS scale(zoom) included), cut to #finder (overflow: hidden)
function cvClip() {
  const r = $("live").getBoundingClientRect(), f = $("finder").getBoundingClientRect();
  const x0 = Math.max(r.left, f.left), y0 = Math.max(r.top, f.top), x1 = Math.min(r.right, f.right), y1 = Math.min(r.bottom, f.bottom);
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}
function cvSend(on) {
  if (window.parent === window) return;
  window.parent.postMessage({ type: "camera-view", on, rect: cvRect(), clip: cvClip(), rotate: CV.rotate,
                              mirror: $("live").classList.contains("mirror"), zoom: zoom || 1, shading: CV.shading }, "*");
}
async function cvSync() {
  let s;
  try { s = await api("/api/camera/status"); } catch { return; }
  if (!s.view || window.parent === window || !live) { cvEnd(); return; }
  CV.rotate = s.viewRotate ?? 270;
  CV.shading = s.viewShading || null;          // the IFE has no lens shading: the shell applies the tuning's grid
  if (!CV.on) {
    CV.on = true; CV.showing = false;
    document.documentElement.classList.add("cv");
    clearTimeout(CV.timer);
    CV.timer = setTimeout(() => { if (CV.on && !CV.showing) cvFail(); }, 3000);
  }
  cvSend(true);
}
function cvEnd() {
  if (!CV.on) return;
  CV.on = false; CV.showing = false;
  clearTimeout(CV.timer);
  document.documentElement.classList.remove("cv");
  cvSend(false);
}
function cvFail() {
  cvEnd();
  api("/api/camera/view", { on: false }).catch(() => {});
}
window.addEventListener("message", (e) => {          // the shell's viewer state, relayed by the home page
  const d = e.data;
  if (!d || d.type !== "camera-view-state" || !CV.on) return;
  if (d.showing) CV.showing = true;
  if (d.failed >= 3) cvFail();
});
window.addEventListener("resize", () => { if (CV.on) cvSend(true); });
// #live settles after the first send (the stream's aspect, the mode bar, the open animation): on the first open the
// shell drew the old, smaller box (owner, 2026-11-08 21:58). Send again whenever its box changes.
if (window.ResizeObserver) new ResizeObserver(() => { if (CV.on) cvSend(true); }).observe($("live"));

function start() {
  if (starting || live || switching) return;
  starting = true;
  setLive(false);
  showMsg("Starting camera", "", { spin: true });
  streamId = String(Date.now()) + Math.random().toString(36).slice(2, 6);
  $("live").src = "/api/camera/stream?t=" + streamId;
  const t0 = Date.now();
  tStart = performance.now();
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    let s;
    try { s = await api("/api/camera/status"); } catch { return; }
    if (s.frames > 0 && s.running) { clearInterval(pollTimer); starting = false; setLive(true); $("night").classList.toggle("suggest", !!s.lowLight && !night && mode === "photo"); poke(); layoutCrop(); return; }
    if (s.error || (!s.running && !s.capturing && Date.now() - t0 > 3000) || Date.now() - t0 > 12000) {
      clearInterval(pollTimer); starting = false; stop();
      showMsg("Camera unavailable", s.error || "The camera did not start. Another app may be using it.", { retry: true });
    }
  }, 600);
}

function stop(notify = true) {
  clearInterval(pollTimer); starting = false;
  $("live").removeAttribute("src");          // closes the stream; the server stops the camera
  setLive(false);
  if (recording) setRecording(null);
  if (notify) navigator.sendBeacon?.("/api/camera/stop", JSON.stringify({ id: streamId }));
}

function pause() {
  if (recording) return poke();               // never pause a recording
  stop();
  showMsg("Camera paused", "Tap to continue.", { retry: true, retryLabel: "Continue" });
}

// Any touch keeps the preview running; IDLE_MS without one pauses it to save battery.
function poke() {
  clearTimeout(idleTimer);
  if (live) idleTimer = setTimeout(pause, IDLE_MS);
}

function setThumb(name) {
  lastName = name;
  const img = $("thumb-img");
  if (name) {
    img.src = "/api/camera/thumb?name=" + encodeURIComponent(name) + (thumbVer ? "&v=" + thumbVer : "");
    img.onerror = () => { img.onerror = null; if (/\.jpg$/.test(name)) img.src = "/api/camera/photo?name=" + encodeURIComponent(name); };
    $("thumb").disabled = false;
  } else { img.removeAttribute("src"); $("thumb").disabled = true; }
}

// While a burst is merged in the background the thumbnail shows a ring; poll until it is written.
function watchProcessing() {
  clearTimeout(procTimer);
  procTimer = setTimeout(async () => {
    let s;
    try { s = await api("/api/camera/status"); } catch { return watchProcessing(); }
    const busy = (s.processing || []).includes(lastName);
    $("thumb").classList.toggle("processing", busy);
    if (busy) return watchProcessing();
    thumbVer = Date.now();
    if (!$("viewer").hidden) refreshSlide(lastName);
  }, 1000);
}

function setNight(on) {
  night = on;
  $("night").classList.toggle("on", on);
  if (on) $("night").classList.remove("suggest");
  try { localStorage.setItem("camera.night", on ? "1" : "0"); } catch {}
}

const haptic = () => { if (!S.haptic) return; try { fetch("/api/haptic", { method: "POST", body: JSON.stringify({ pattern: "click" }) }).catch(() => {}); } catch {} };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let timerRun = null, shooting = false, hasTorch = false;
const isFront = () => camById(current)?.facing === "front";
function arm() { if (live && mode !== "video") fetch("/api/camera/arm", { method: "POST", body: "{}" }).catch(() => {}); }
// Auto flash: the preview's mean brightness is low.
function dark() {
  try {
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    ctx.drawImage($("live"), 0, 0, probe.width, probe.height);
    return regionLuma(ctx, 0, 0, probe.width, probe.height) < 0.012;
  } catch { return false; }
}
const flashWanted = () => (S.flash === "on" || (S.flash === "auto" && dark())) && (isFront() || hasTorch);
function countdown(n) {
  return new Promise((resolve) => {
    const el = $("count");
    let left = n, iv = 0;
    const show = () => { el.textContent = left; el.hidden = false; el.classList.remove("tick"); void el.offsetWidth; el.classList.add("tick"); haptic(); click("tick"); };
    const end = (ok) => { clearInterval(iv); el.hidden = true; document.body.classList.remove("counting"); timerRun = null; resolve(ok); };
    document.body.classList.add("counting");
    show();
    iv = setInterval(() => { left--; if (left <= 0) end(true); else { show(); if (left === 1) arm(); } }, 1000);
    timerRun = { cancel: () => end(false) };
  });
}
async function shoot() {
  if (timerRun) return timerRun.cancel();
  if (!live || shooting) return;
  poke();
  if (mode === "video") return toggleRecording();
  if (S.timer) { const ok = await countdown(S.timer); if (!ok || !live) return; }
  await takePhoto();
}
async function takePhoto() {
  shooting = true;
  const btn = $("shutter");
  btn.disabled = true; btn.classList.add("busy");
  let torchSet = false;
  const wantNight = !$("night").hidden && night;
  try {
    if (flashWanted()) {
      if (isFront()) { $("sflash").classList.add("on"); await sleep(350); }
      else { await setTorch(true); torchSet = true; await sleep(650); }   // let the exposure settle under the LED before it is read
    }
    const fl = $("flash"); fl.classList.remove("go"); void fl.offsetWidth; fl.classList.add("go");
    haptic(); click("shutter");
    let r;
    if (wantNight) $("hint").hidden = false;
    try {
      r = await api("/api/camera/capture", { night: wantNight, zoom, aspect: S.aspect, mirror: S.mirror, rotate: shotRotate(),
                                             ...(S.mp50 && mp50Ok && current === "main" ? { mp: 50 } : {}) });
    } catch (e) { r = { ok: false, error: e.message }; }
    $("hint").hidden = true;
    if (r.ok && mode === "scan" && window.cameraScan) {         // Scan (scan.js, board #81): the still opens in the editor
      thumbVer = Date.now(); setThumb(r.name);
      await scanWhenReady(r.name, r.pending);
    } else if (r.ok) {
      thumbVer = Date.now(); setThumb(r.name);
      $("thumb").classList.toggle("processing", !!r.pending);
      if (r.pending) watchProcessing();
    } else PK.toast(r.error ? "Could not take the photo: " + r.error : "Could not take the photo");
  } finally {
    if (torchSet) setTorch(false);
    $("sflash").classList.remove("on");
    btn.classList.remove("busy");
    btn.disabled = !live;
    shooting = false;
  }
}
// The still for Scan: a merged (HDR+) photo is ready a moment later; try for up to 10 s.
async function scanWhenReady(name, pending) {
  for (let i = 0; i < 20; i++) {
    if (await window.cameraScan.open("/api/camera/photo?name=" + encodeURIComponent(name) + "&v=" + Date.now()).catch(() => false)) return;
    if (!pending && i > 1) break;
    await sleep(500);
  }
  PK.toast("Could not open the photo for scanning");
}
// A photo from the recording's preview frame (shell/camera.mjs grabFrame): smaller than a still, taken without stopping the video.
async function snapWhileRecording() {
  if (!recording) return;
  const fl = $("flash"); fl.classList.remove("go"); void fl.offsetWidth; fl.classList.add("go");
  haptic(); click("shutter");
  try { await api("/api/camera/grab", { aspect: "4:3", mirror: S.mirror, rotate: shotRotate() }); } catch {}
}

// --- Video ----------------------------------------------------------------------------------
function setMode(m) {
  if (recording || m === mode) return;
  mode = m;
  for (const b of $("modes").children) b.classList.toggle("on", b.dataset.mode === m);
  document.body.classList.toggle("video", m === "video");
  $("shutter").setAttribute("aria-label", m === "video" ? "Record video" : m === "scan" ? "Scan a page" : "Take photo");
  document.body.classList.toggle("scanmode", m === "scan");
  const tray = document.getElementById("scan-tray"); if (tray && window.cameraScan) tray.hidden = m !== "scan" || !window.cameraScan.pages();
  applySettings();
  layoutCrop();
}
let video4k = false, hdrOk = false;
let mp50Ok = false;                   // the main camera's sensor offers its 50 MP mode (status.modes, kernel #180+)

function setRecording(r) {
  recording = r;
  document.body.classList.toggle("recording", !!r);
  $("rec-time").hidden = !r;
  $("snap").hidden = !r;
  $("flip").disabled = !!r;
  for (const b of $("lenses").children) b.disabled = !!r;
  clearInterval(recTimer);
  if (r) {
    const t0 = Date.now();
    const tick = () => {
      const s = Math.floor((Date.now() - t0) / 1000);
      $("rec-time").lastElementChild.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
    };
    tick(); recTimer = setInterval(tick, 1000);
  }
}

async function toggleRecording() {
  const btn = $("shutter");
  btn.disabled = true;
  haptic();
  let r;
  if (!recording) {
    try { r = await api("/api/camera/record", { action: "start", size: S.res4k && video4k ? "4k" : "hd", fps: S.videoFps, rotate: videoRotate() }); } catch (e) { r = { ok: false, error: e.message }; }
    if (r.ok) setRecording(r);
    else PK.toast(r.error ? "Could not record: " + r.error : "Could not record");
  } else {
    const name = recording.name;
    setRecording(null);
    try { r = await api("/api/camera/record", { action: "stop" }); } catch (e) { r = { ok: false, error: e.message }; }
    if (r.ok) { thumbVer = Date.now(); setThumb(name); }
    else PK.toast(r.error ? "The video was not saved: " + r.error : "The video was not saved");
  }
  btn.disabled = !live;
}

async function setTorch(on) {
  try {
    const r = await api("/api/controls/flashlight", { on });
    torchOn = !!r.on; torchOurs = torchOn || torchOurs;
  } catch {}
  applySettings();
}

// The top row follows the mode, the camera and the settings.
function applySettings() {
  const video = mode === "video", front = isFront();
  const tb = $("torch");
  tb.hidden = video ? !(hasTorch && !front) : !(hasTorch || front);
  const m = video ? (torchOn ? "on" : "off") : S.flash;
  tb.dataset.m = m;
  tb.classList.toggle("on", m === "on");
  $("night").hidden = video || !hdrOk;
  $("timer").hidden = video;
  $("timer").classList.toggle("set", S.timer > 0);
  $("timer-n").textContent = S.timer ? String(S.timer) : "";
  $("aspect").textContent = S.aspect;
  $("aspect").classList.toggle("set", S.aspect !== "4:3");
  $("res").hidden = !video || !video4k;
  $("res").textContent = S.res4k ? "4K" : "HD";
  $("res").classList.toggle("set", S.res4k);
  $("fps").hidden = !video;
  $("fps").textContent = String(S.videoFps);
  $("fps").classList.toggle("set", S.videoFps === 24);
  $("grid").hidden = !S.grid;
  if (!S.level) $("level").hidden = true;
  layoutCrop();
  renderRows();
}

// The capture frame: the preview shows the whole 3:4 sensor frame; the saved photo keeps the chosen aspect.
const RATIO = { "4:3": 3 / 4, "16:9": 9 / 16, "1:1": 1 };
function layoutCrop() {
  const img = $("live"), c = $("crop");
  const W = img.offsetWidth, H = img.offsetHeight;
  if (!W || !H) return;
  const r = mode === "video" ? W / H : RATIO[S.aspect] || 0.75;
  let cw = W, ch = H;
  if (W / H > r) cw = Math.round(H * r); else ch = Math.round(W / r);
  c.style.width = cw + "px"; c.style.height = ch + "px";
  c.style.left = img.offsetLeft + Math.round((W - cw) / 2) + "px";
  c.style.top = img.offsetTop + Math.round((H - ch) / 2) + "px";
}
window.addEventListener("resize", layoutCrop);

// --- Tilt: the controls turn with the phone, the level (GET /api/camera/tilt, shell/camera.mjs) --------------
let rotAcc = 0, snapDeg = 0, rollSm = null, tiltBusy = false;
const wrap = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
// Clockwise turn for a photo taken with the phone at snapDeg (jpegtran -rotate, shell/camera.mjs finishJpeg). Checked
// 2026-11-07 with the phone on its left edge (snapDeg 270): the rear camera needs 270, an unmirrored front shot 90 (the
// front camera faces the other way, so its picture turns the other way); a mirrored selfie turns like the rear camera.
function shotRotate() {
  const front = cameras.find((c) => c.id === current)?.facing === "front";
  return front && !S.mirror ? (360 - snapDeg) % 360 : snapDeg;
}
// Videos are never mirrored: the front camera always turns the other way.
function videoRotate() {
  return cameras.find((c) => c.id === current)?.facing === "front" ? (360 - snapDeg) % 360 : snapDeg;
}
async function pollTilt() {
  if (tiltBusy || document.hidden || !live || !$("viewer").hidden || setSheet) return;
  tiltBusy = true;
  let t;
  try { t = await api("/api/camera/tilt"); } catch { tiltBusy = false; return; }
  tiltBusy = false;
  if (!t.valid) return;
  const g = Math.hypot(t.x, t.y, t.z) || 9.81;
  const flat = Math.abs(t.z) / g > 0.9;
  const lv = $("level");
  if (!flat) {
    const roll = (Math.atan2(-t.x, t.y) * 180) / Math.PI;          // clockwise tilt: 0 upright, 90 turned right side down
    rollSm = rollSm === null ? roll : wrap(rollSm + wrap(roll - rollSm) * 0.45);
    if (Math.abs(wrap(rollSm - snapDeg)) > 55) snapDeg = (Math.round(rollSm / 90) * 90 + 360) % 360;
    const want = -snapDeg, d = wrap(want - rotAcc);
    if (Math.abs(d) > 0.5) { rotAcc += d; document.documentElement.style.setProperty("--r", rotAcc + "deg"); }
    const off = wrap(rollSm - snapDeg);
    lv.classList.remove("flat");
    lv.style.setProperty("--snap", rotAcc + "deg");
    lv.style.setProperty("--lvl", rotAcc - off + "deg");
    lv.classList.toggle("ok", Math.abs(off) < 1);
    lv.hidden = !S.level || mode === "video" || Math.abs(off) > 20;
  } else {
    const ax = t.x / g, ay = t.y / g;
    lv.classList.add("flat");
    lv.style.setProperty("--lx", Math.max(-70, Math.min(70, ax * 300)) + "px");
    lv.style.setProperty("--ly", Math.max(-70, Math.min(70, -ay * 300)) + "px");
    lv.classList.toggle("ok", Math.abs(ax) < 0.012 && Math.abs(ay) < 0.012);
    lv.hidden = !S.level || mode === "video";
  }
}
setInterval(pollTilt, 160);

// --- Tap to expose ------------------------------------------------------------------------------
// The preview's auto exposure meters the middle of the frame; a tap meters the tapped spot by
// comparing its brightness in the current frame with the middle's, and sets that difference as
// exposure compensation. Dragging up or down after a tap adjusts it (one stop per 120 px).
const probe = document.createElement("canvas");
probe.width = 48; probe.height = 64;
const lin = (v) => Math.pow(v / 255, 2.2);
function regionLuma(ctx, x, y, w, h) {
  const d = ctx.getImageData(x, y, w, h).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += lin(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
  return s / (d.length / 4);
}
// Finder coordinates -> 0..1 in the frame, through object-fit: cover and the front mirror.
function framePoint(cx, cy) {
  const img = $("live"), r = img.getBoundingClientRect();
  const iw = img.naturalWidth || 3, ih = img.naturalHeight || 4;
  const s = Math.max(r.width / iw, r.height / ih);   // the rect already includes the zoom scale
  let fx = 0.5 + (cx - (r.left + r.width / 2)) / (iw * s);
  const fy = 0.5 + (cy - (r.top + r.height / 2)) / (ih * s);
  if (img.classList.contains("mirror")) fx = 1 - fx;
  return [Math.min(Math.max(fx, 0), 1), Math.min(Math.max(fy, 0), 1)];
}
let evTimer = null, evSent = 0;
function sendEv(v) {
  ev = Math.max(-2, Math.min(2, Math.round(v * 10) / 10));
  $("ev-label").textContent = ev === 0 ? "" : (ev > 0 ? "+" : "") + ev.toFixed(1);
  $("focus").style.setProperty("--evp", ev / 2);
  clearTimeout(evTimer);
  // at most about five updates a second while dragging
  evTimer = setTimeout(() => { evSent = Date.now(); api("/api/camera/ev", { ev }).catch(() => {}); }, Math.max(0, 200 - (Date.now() - evSent)));
}
function showFocus(cx, cy) {
  const f = $("focus"), fr = $("finder").getBoundingClientRect();
  f.style.left = cx - fr.left + "px"; f.style.top = cy - fr.top + "px";
  f.hidden = false; f.classList.remove("go"); void f.offsetWidth; f.classList.add("go");
  clearTimeout(f.hideTimer);
  f.hideTimer = setTimeout(() => { f.hidden = true; }, 3000);
}
function tapExpose(cx, cy) {
  if (!live || (!controls && !afOk)) return;
  showFocus(cx, cy);
  const img = $("live");
  const [fx, fy] = framePoint(cx, cy);
  // tap to focus (main camera: the server sweeps the lens at that spot, about 1 to 2 s)
  if (afOk) {
    const f = $("focus"); f.classList.add("busy");
    api("/api/camera/focus", { x: fx, y: fy }).catch(() => {}).finally(() => f.classList.remove("busy"));
  }
  if (!controls) return;
  try {
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, probe.width, probe.height);
    const rw = 8, rh = 10;
    const x = Math.min(Math.max(Math.round(fx * probe.width - rw / 2), 0), probe.width - rw);
    const y = Math.min(Math.max(Math.round(fy * probe.height - rh / 2), 0), probe.height - rh);
    const spot = regionLuma(ctx, x, y, rw, rh);
    // the auto exposure's metering area: the middle 35% of the frame (GPU ISP statistics window)
    const mid = regionLuma(ctx, Math.round(probe.width * 0.325), Math.round(probe.height * 0.325),
      Math.round(probe.width * 0.35), Math.round(probe.height * 0.35));
    const delta = Math.log2(Math.max(mid, 1e-4) / Math.max(spot, 1e-4));
    sendEv(ev + Math.max(-1.5, Math.min(1.5, delta)));
  } catch { sendEv(0); }
}

// --- White balance (2026-10-29) ---------------------------------------------------------------------
// Auto is the software ISP's own estimate. The presets and "Tap grey" switch it off and set the red
// and blue gains (POST /api/camera/wb); the server takes the numbers for a colour temperature from the
// lens's tuning file. Tap grey measures the tapped spot in the live frame and corrects the gains until
// the spot is neutral (two or three steps, each waits for the new gains to reach the preview).
let awbCtl = false, wbInfo = { mode: "auto" }, wbPick = false;
const WB_LIST = [["auto", "Auto", "AWB", ""], ["daylight", "Daylight", "DAY", "#ffd54a"], ["cloudy", "Cloudy", "CLD", "#9ec5ff"],
  ["incandescent", "Incandescent", "INC", "#ff9a3c"], ["fluorescent", "Fluorescent", "FLU", "#bfe6d4"], ["custom", "Tap grey", "TAP", "#c8c8c8"]];
function setWb(w) {
  if (w) wbInfo = w;
  const row = WB_LIST.find((x) => x[0] === wbInfo.mode) || WB_LIST[0];
  $("wb").hidden = !awbCtl;
  $("wb").textContent = row[2];
  $("wb").classList.toggle("on", wbInfo.mode !== "auto");
  for (const b of $("wbbar").children) b.classList.toggle("on", b.dataset.m === (wbPick ? "custom" : wbInfo.mode));
}
function buildWbBar() {
  $("wbbar").replaceChildren(...WB_LIST.map(([m, t, , c]) => {
    const b = PK.el("button", { text: t, "data-m": m });
    if (c) { const i = document.createElement("i"); i.style.background = c; b.prepend(i); }
    b.addEventListener("click", () => chooseWb(m));
    return b;
  }));
}
function wbHint(text) { const h = $("hint"); h.textContent = text || "Hold still"; h.hidden = !text; }
async function postWb(body) {
  try { const r = await api("/api/camera/wb", body); if (r.ok) setWb(r.wb); return r; } catch { return { ok: false }; }
}
async function chooseWb(m) {
  haptic();
  if (m === "custom") { wbPick = true; wbHint("Tap something white or grey"); setWb(); return; }
  wbPick = false; wbHint("");
  await postWb({ mode: m });
  setTimeout(() => { $("wbbar").hidden = true; }, 700);
}
// The tapped spot's mean in linear light: [r, g, b]
function patchRgb(fx, fy) {
  const ctx = probe.getContext("2d", { willReadFrequently: true });
  ctx.drawImage($("live"), 0, 0, probe.width, probe.height);
  const rw = 6, rh = 8;
  const x = Math.min(Math.max(Math.round(fx * probe.width - rw / 2), 0), probe.width - rw);
  const y = Math.min(Math.max(Math.round(fy * probe.height - rh / 2), 0), probe.height - rh);
  const d = ctx.getImageData(x, y, rw, rh).data, n = d.length / 4, m = [0, 0, 0];
  for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) m[k] += lin(d[i + k]);
  return m.map((v) => v / n);
}
async function pickGrey(cx, cy) {
  wbPick = false; wbHint("");
  showFocus(cx, cy);
  const [fx, fy] = framePoint(cx, cy);
  let g = wbInfo;
  if (g.mode === "auto" || !g.r) {                  // the auto gains are not known: start from daylight
    const r = await postWb({ mode: "daylight" });
    if (!r.ok) return;
    g = r.wb; await sleep(500);
  }
  for (let step = 0; step < 3; step++) {
    let m;
    try { m = patchRgb(fx, fy); } catch { break; }
    if (m[1] < 0.02 || m[1] > 0.85) { PK.toast(m[1] < 0.02 ? "Too dark to read a grey" : "Too bright to read a grey"); break; }
    const cr = Math.min(Math.max(m[1] / Math.max(m[0], 1e-4), 0.6), 1.7), cb = Math.min(Math.max(m[1] / Math.max(m[2], 1e-4), 0.6), 1.7);
    if (step && Math.abs(Math.log2(cr)) < 0.03 && Math.abs(Math.log2(cb)) < 0.03) break;
    const r = await postWb({ mode: "custom", r: Math.min(Math.max(g.r * cr, 0.5), 6), b: Math.min(Math.max(g.b * cb, 0.5), 6) });
    if (!r.ok) break;
    g = r.wb; await sleep(450);
  }
  setWb();
  $("wbbar").hidden = true;
}
$("wb").addEventListener("click", () => {
  const bar = $("wbbar");
  if (bar.hidden && !bar.children.length) buildWbBar();
  bar.hidden = !bar.hidden;
  if (bar.hidden) { wbPick = false; wbHint(""); }
  setWb();
});

// --- Zoom: pinch on the finder, lens buttons, the dial ------------------------------------------------------
const camById = (id) => cameras.find((c) => c.id === id);
const zoomMax = () => camById(current)?.zoom || 1;
function applyZoom(z) {
  zoom = Math.min(Math.max(z, 1), zoomMax());
  $("live").style.setProperty("--zoom", zoom);
  if (CV.on) cvSend(true);
  const c = camById(current), total = (c?.mm || 1) * zoom;
  const b = $("zoom-badge");
  b.textContent = (Math.round(total * 10) / 10) + "x";
  b.hidden = zoom < 1.05 && $("dial").hidden;
  markLenses();
  placeDial();
}
// Pinch and lens buttons ease towards the target a frame at a time; the dial follows the finger directly.
let zoomTarget = 1, zoomRaf = 0;
function setZoomTarget(z) {
  zoomTarget = Math.min(Math.max(z, 1), zoomMax());
  if (!zoomRaf) zoomRaf = requestAnimationFrame(zoomStep);
}
function zoomStep() {
  zoomRaf = 0;
  const d = zoomTarget - zoom;
  if (Math.abs(d) < 0.003 || matchMedia("(prefers-reduced-motion: reduce)").matches) { applyZoom(zoomTarget); return; }
  applyZoom(zoom + d * 0.3);
  zoomRaf = requestAnimationFrame(zoomStep);
}
const DIAL_PX = 150;                  // dial pixels per doubling of the zoom
let dialTimer = null;
function buildDial() {
  const c = camById(current), base = c?.mm || 1, max = base * (c?.zoom || 1);
  const frag = [];
  for (let v = Math.round(base * 10); v <= Math.round(max * 10) + 0.001; v++) {
    const val = v / 10, big = Math.abs(val - Math.round(val)) < 1e-6, x = Math.log2(val / base) * DIAL_PX;
    const i = document.createElement("i"); i.style.left = x + "px"; if (big) i.className = "big"; frag.push(i);
    if (big || v === Math.round(base * 10)) { const b = document.createElement("b"); b.style.left = x + "px"; b.textContent = val + "x"; frag.push(b); }
  }
  $("dial-track").replaceChildren(...frag);
}
function placeDial() {
  if ($("dial").hidden) return;
  const base = camById(current)?.mm || 1;
  $("dial-track").style.transform = `translateX(${-Math.log2(base * zoom / base) * DIAL_PX}px)`;
}
function showDial() {
  buildDial();
  $("dial").hidden = false;
  $("zoom-badge").hidden = false;
  $("zoom-badge").style.bottom = "134px";
  placeDial();
  holdDial();
}
function holdDial() { clearTimeout(dialTimer); dialTimer = setTimeout(hideDial, 2600); }
function hideDial() {
  $("dial").hidden = true;
  $("zoom-badge").style.bottom = "";
  $("zoom-badge").hidden = zoom < 1.05;
}
let dialDrag = null;
$("dial").addEventListener("pointerdown", (e) => {
  $("dial").setPointerCapture?.(e.pointerId);
  dialDrag = { x0: e.clientX, l0: Math.log2(zoom) };
  zoomTarget = zoom; holdDial();
});
$("dial").addEventListener("pointermove", (e) => {
  if (!dialDrag) return;
  holdDial();
  const l = dialDrag.l0 - (e.clientX - dialDrag.x0) / DIAL_PX;
  zoomTarget = Math.pow(2, l);
  applyZoom(zoomTarget);
});
const dialEnd = () => { dialDrag = null; };
$("dial").addEventListener("pointerup", dialEnd);
$("dial").addEventListener("pointercancel", dialEnd);
$("zoom-badge").addEventListener("click", () => { if ($("dial").hidden) showDial(); else hideDial(); });

let gesture = null;   // { kind: "tap"|"pinch"|"ev", ... }
const finder = $("finder");
finder.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button, .dial, .zoom-badge")) return;
  finder.setPointerCapture?.(e.pointerId);
  const pts = gesture?.pts || new Map();
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
  if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    clearTimeout(gesture?.lp);
    gesture = { kind: "pinch", pts, d0: Math.hypot(a.x - b.x, a.y - b.y), z0: zoom };
    zoomTarget = zoom; showDial();
  } else if (pts.size === 1) {
    const f = $("focus");
    gesture = { kind: !f.hidden ? "maybe-ev" : "tap", pts, ev0: ev, t0: Date.now() };
    // a long press holds exposure and focus (AE/AF lock)
    const g = gesture;
    g.lp = setTimeout(() => {
      if (gesture !== g || (g.kind !== "tap" && g.kind !== "maybe-ev")) return;
      const p = g.pts.get(e.pointerId);
      if (!p || Math.hypot(p.x - p.x0, p.y - p.y0) > 12) return;
      g.kind = "long"; lockAt(p.x, p.y);
    }, 550);
  }
});
finder.addEventListener("pointermove", (e) => {
  const p = gesture?.pts.get(e.pointerId);
  if (!p) return;
  p.x = e.clientX; p.y = e.clientY;
  if (gesture.kind === "pinch" && gesture.pts.size === 2) {
    const [a, b] = [...gesture.pts.values()];
    gesture.ratio = Math.hypot(a.x - b.x, a.y - b.y) / Math.max(gesture.d0, 1);
    setZoomTarget(gesture.z0 * gesture.ratio);
    holdDial();
  } else if ((gesture.kind === "maybe-ev" || gesture.kind === "ev") && Math.abs(p.y - p.y0) > 12) {
    gesture.kind = "ev";
    const f = $("focus");
    clearTimeout(f.hideTimer); f.hidden = false;
    sendEv(gesture.ev0 - (p.y - p.y0) / 120);
  } else if (gesture.kind !== "pinch" && Math.hypot(p.x - p.x0, p.y - p.y0) > 12 && gesture.kind !== "ev") gesture.kind = "none";
});
function endPointer(e) {
  if (!gesture) return;
  const p = gesture.pts.get(e.pointerId);
  gesture.pts.delete(e.pointerId);
  if (gesture.pts.size) return;
  const g = gesture; gesture = null;
  clearTimeout(g.lp);
  if (!p) return;
  if (g.kind === "tap" || g.kind === "maybe-ev") { if (e.type === "pointerup") { if (wbPick) { pickGrey(p.x, p.y); return; } if (aeLocked) unlockAe(); tapExpose(p.x, p.y); } }
  else if (g.kind === "ev") { const f = $("focus"); f.hideTimer = setTimeout(() => { f.hidden = true; }, 2500); }
  else if (g.kind === "pinch") pinchEnd(g);
}
finder.addEventListener("pointerup", endPointer);
finder.addEventListener("pointercancel", endPointer);
// AE/AF lock (long press): focus at the spot, then hold exposure and the lens (POST /api/camera/lock).
let aeLocked = false;
async function lockAt(cx, cy) {
  if (!live) return;
  showFocus(cx, cy);
  const f = $("focus"); clearTimeout(f.hideTimer); f.classList.add("locked");
  haptic();
  if (afOk) { const [fx, fy] = framePoint(cx, cy); try { await api("/api/camera/focus", { x: fx, y: fy }); } catch {} }
  try { const r = await api("/api/camera/lock", { on: true }); aeLocked = !!r.locked; } catch {}
  $("lock-badge").hidden = !aeLocked;
  if (!aeLocked) f.classList.remove("locked");
}
function unlockAe() {
  aeLocked = false;
  $("lock-badge").hidden = true; $("focus").classList.remove("locked");
  api("/api/camera/lock", { on: false }).catch(() => {});
}
// Past the ends of a lens, move to the next one: pinching in at 1x on the main camera goes to
// the ultrawide, zooming the ultrawide to 1x goes to the main camera.
function pinchEnd(g) {
  const c = camById(current);
  if (!c || c.facing !== "back" || !g.ratio) return;
  if (current === "main" && camById("ultrawide") && g.z0 <= 1.05 && g.ratio < 0.8) { hideDial(); switchTo("ultrawide"); }
  else if (current === "ultrawide" && camById("main") && (c.mm || 1) * zoomTarget >= 0.98) { hideDial(); switchTo("main"); }
}

// --- Viewer: every photo and video, newest first, swipe sideways ------------------------------
let items = [], index = 0, unViewerBack = null;
async function openViewer() {
  if (!lastName) return;
  try { items = (await api("/api/camera/photos?limit=300")).items || []; } catch { items = []; }
  if (!items.length) items = [{ name: lastName, video: /\.mp4$/.test(lastName) }];
  index = Math.max(0, items.findIndex((i) => i.name === lastName));
  const strip = $("strip");
  strip.replaceChildren(...items.map((it) => {
    const s = document.createElement("div");
    s.className = "slide"; s.dataset.name = it.name;
    return s;
  }));
  $("viewer").hidden = false;
  if (!unViewerBack) unViewerBack = PK.onBack(() => { unViewerBack = null; closeViewer(); });   // Back closes the viewer
  strip.scrollLeft = index * strip.clientWidth;
  loadAround(index);
  if (live) stop();                               // no camera while the viewer covers it
}
function slideMedia(slide, on) {
  const name = slide.dataset.name;
  if (!on) { if (slide.firstChild) { const m = slide.firstChild; if (m.tagName === "VIDEO") m.pause(); m.removeAttribute("src"); slide.replaceChildren(); } return; }
  if (slide.firstChild) return;
  const src = "/api/camera/photo?name=" + encodeURIComponent(name) + (thumbVer ? "&v=" + thumbVer : "");
  let m;
  if (/\.mp4$/.test(name)) { m = document.createElement("video"); m.controls = true; m.playsInline = true; m.preload = "metadata"; m.poster = "/api/camera/thumb?name=" + encodeURIComponent(name); }
  else { m = document.createElement("img"); m.decoding = "async"; m.alt = ""; m.addEventListener("dblclick", () => slide.classList.toggle("zoomed")); }
  m.src = src;
  slide.append(m);
}
function loadAround(i) {
  const slides = $("strip").children;
  for (let k = 0; k < slides.length; k++) slideMedia(slides[k], Math.abs(k - i) <= 1);
  const it = items[i];
  $("v-name").textContent = it ? prettyName(it.name) : "";
  $("v-count").textContent = items.length > 1 ? `${i + 1} / ${items.length}` : "";
  $("v-photos").hidden = !it;
}
function refreshSlide(name) {
  const s = [...$("strip").children].find((x) => x.dataset.name === name);
  if (s) { slideMedia(s, false); if (Math.abs([...$("strip").children].indexOf(s) - index) <= 1) slideMedia(s, true); }
  setThumb(lastName);
}
function prettyName(n) {
  const m = /^(IMG|VID|Screenshots\/Screenshot)_(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})/.exec(n);
  if (!m) return n;
  const d = new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + PK.time(d);
}
let scrollTimer = null;
$("strip").addEventListener("scroll", () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    const s = $("strip"), i = Math.round(s.scrollLeft / Math.max(1, s.clientWidth));
    if (i !== index) { index = i; loadAround(i); }
  }, 80);
}, { passive: true });
function closeViewer() {
  if (unViewerBack) { const u = unViewerBack; unViewerBack = null; u(); }
  for (const s of $("strip").children) slideMedia(s, false);
  $("strip").replaceChildren();
  $("viewer").hidden = true;
  if (!document.hidden && !lockShown()) start();
}
async function deleteCurrent() {
  const it = items[index];
  if (!it) return;
  const ok = await PK.confirm(it.video ? "Delete this video?" : "Delete this photo?",
    { ok: "Delete", danger: true, detail: "It stays in Photos' Recently deleted for 30 days." });
  if (!ok || items[index] !== it) return;
  haptic();
  let r;
  try { r = await api("/api/camera/delete", { name: it.name }); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r.ok) { PK.toast("Could not delete it"); return; }
  const slides = $("strip").children;
  slideMedia(slides[index], false);
  slides[index].remove();
  items.splice(index, 1);
  if (!items.length) { setThumb(null); return closeViewer(); }
  index = Math.min(index, items.length - 1);
  $("strip").scrollLeft = index * $("strip").clientWidth;
  loadAround(index);
  setThumb(items[0].name);
}

$("shutter").addEventListener("click", shoot);
// Touch down on the shutter: the server starts keeping raw frames (zero shutter lag), so the burst
// includes the frames from before the finger lifts. Photo mode only; a no-op without it.
$("shutter").addEventListener("pointerdown", arm);
// to: a camera id, or nothing for the flip button (front <-> the last back lens); z: the zoom
// to start the new lens at
async function switchTo(to, z = 1) {
  if (switching || recording || (to && to === current)) return;
  switching = true;
  $("flip").disabled = true;
  for (const b of $("lenses").children) b.disabled = true;
  if (!to) { spins++; $("flip").firstElementChild.style.transform = `rotate(${spins * 180}deg)`; }
  stop(false);                       // drops the stream; the server also stops it in switch
  showMsg(to ? "" : "Switching camera", "", { spin: true });
  let r;
  try { r = await api("/api/camera/switch", to ? { camera: to } : {}); } catch (e) { r = { ok: false, error: e.message }; }
  switching = false;
  ev = 0; $("ev-label").textContent = ""; $("focus").hidden = true; aeLocked = false; $("lock-badge").hidden = true; $("focus").classList.remove("locked");
  // The lens buttons were disabled above; setLenses builds them again enabled. Only the failure path used to do that,
  // so after a good switch every lens button stayed disabled until the next failed switch or a recording (owner,
  // 2026-11-18: "if u switch lenses, it sometimes won't let u switch to a different one").
  if (r.ok) { $("live").classList.toggle("mirror", !!r.mirror); current = r.camera; zoomTarget = z; applyZoom(z); applySettings(); api("/api/camera/status").then((st) => { afOk = !!st.af; setWb(st.wb); }).catch(() => {}); }
  else if (r.error === "busy") PK.toast("The camera is busy, try again in a moment");
  setLenses(current);
  start();
  $("flip").disabled = false;
}

// Lens buttons for the back cameras, widest first (macro, 0.6, 1x, 2x); hidden on the front
// camera. "2x" is the main camera with a 2x crop. The buttons are built when the lens changes;
// markLenses only moves the highlight and the zoom shown on the active one (every pinch frame).
const ORDER = { macro: 0, ultrawide: 1, main: 2 };
let lensBtns = [];
function setLenses(id) {
  current = id;
  const back = cameras.filter((c) => c.facing === "back").sort((a, b) => (ORDER[a.id] ?? 9) - (ORDER[b.id] ?? 9));
  const el = $("lenses");
  const isBack = back.some((c) => c.id === id);
  el.hidden = !isBack || back.length < 1;
  const btns = [];
  for (const c of back) {
    btns.push({ cam: c, z: 1 });
    if (c.id === "main" && (c.zoom || 1) >= 2) btns.push({ cam: c, z: 2 });
  }
  lensBtns = btns.map((bt) => {
    const c = bt.cam;
    const b = document.createElement("button");
    b.className = "lens";
    b.setAttribute("aria-label", c.id === "macro" ? "Macro" : (c.mm || 1) * bt.z + "x lens");
    const t = document.createElement("i");
    if (c.id === "macro") { const p = document.createElement("span"); p.className = "petal"; t.append(p); }
    b.append(t);
    b.disabled = !!recording;
    b.addEventListener("click", () => {
      if (c.id !== current) { hideDial(); switchTo(c.id, bt.z); }
      else if (Math.abs(zoom - bt.z) < 0.05 && zoomMax() > 1.05) { if ($("dial").hidden) showDial(); else hideDial(); }   // the active button again: the dial
      else setZoomTarget(bt.z);
    });
    return { bt, b, t };
  });
  el.replaceChildren(...lensBtns.map((x) => x.b));
  $("flip").hidden = !cameras.some((c) => c.facing === "front") || !cameras.some((c) => c.facing === "back");
  markLenses();
}
function markLenses() {
  // the button that shows the current zoom: the highest one at or below it on this lens
  let active = -1;
  lensBtns.forEach((x, i) => { if (x.bt.cam.id === current && zoom >= x.bt.z - 0.01) active = i; });
  lensBtns.forEach((x, i) => {
    x.b.classList.toggle("on", i === active);
    const c = x.bt.cam;
    if (c.id === "macro") return;
    const base = (c.mm || 1) * x.bt.z;
    const shown = i === active ? Math.round((c.mm || 1) * zoom * 10) / 10 : base;
    const txt = i === active ? shown + "x" : (base < 1 ? String(base).replace(/^0/, "") : String(base));
    if (x.t.textContent !== txt) x.t.textContent = txt;
  });
}

$("flip").addEventListener("click", () => switchTo());
$("retry").addEventListener("click", () => start());
$("thumb").addEventListener("click", openViewer);
$("v-close").addEventListener("click", closeViewer);
// All Photos: the Photos app opens on this very photo (POST /api/photos/open, shell/photos.mjs)
$("v-photos").addEventListener("click", () => { const it = items[index]; if (it) api("/api/photos/open", { name: it.name }).catch(() => {}); });
$("v-share").addEventListener("click", () => {
  const it = items[index];
  if (it) api("/api/share/sheet", { files: [it.path || (it.video ? "~/Videos/" : "~/Pictures/") + it.name], from: "camera" }).catch(() => {});
});
$("v-delete").addEventListener("click", deleteCurrent);
$("torch").addEventListener("click", () => {
  if (mode === "video") return setTorch(!torchOn);
  saveSet("flash", { off: "auto", auto: "on", on: "off" }[S.flash] || "off");
});
$("night").addEventListener("click", () => setNight(!night));
$("res").addEventListener("click", () => { if (!recording) saveSet("res4k", !S.res4k); });
$("fps").addEventListener("click", () => { if (!recording) saveSet("videoFps", S.videoFps === 30 ? 24 : 30); });
$("timer").addEventListener("click", () => saveSet("timer", { 0: 3, 3: 10, 10: 0 }[S.timer] ?? 0));
$("aspect").addEventListener("click", () => saveSet("aspect", { "4:3": "16:9", "16:9": "1:1", "1:1": "4:3" }[S.aspect] || "4:3"));
$("gear").addEventListener("click", openSheet);
$("snap").addEventListener("click", snapWhileRecording);
for (const b of $("modes").children) b.addEventListener("click", () => setMode(b.dataset.mode));

// --- Settings sheet ---------------------------------------------------------------------------------
let geoHint = false;
const ROWS = () => [
  { sec: "Photo" },
  { k: "aspect", t: "Aspect ratio", seg: ["4:3", "16:9", "1:1"] },
  ...(mp50Ok ? [{ k: "mp50", t: "50 MP photos", s: "Main camera, full sensor resolution: more detail in good light, slower to save. Zoom and Night take 12 MP" }] : []),
  { k: "timer", t: "Timer", seg: [[0, "Off"], [3, "3s"], [10, "10s"]] },
  { k: "flash", t: "Flash", seg: [["off", "Off"], ["auto", "Auto"], ["on", "On"]], s: isFront() ? "The front camera lights the screen white" : hasTorch ? "The flashlight LED fires with the shot" : "" },
  { k: "grid", t: "Grid", s: "Rule of thirds lines on the viewfinder" },
  { k: "level", t: "Level", s: "A line that turns yellow when the phone is level, a cross when it points up or down" },
  { k: "mirror", t: "Mirror front camera", s: "Save selfies the way the preview shows them" },
  { k: "qr", t: "Scan QR codes", s: "A code in view offers to join its Wi-Fi, open its link or add its contact" },
  { sec: "Video" },
  ...(video4k ? [{ k: "res4k", t: "Size", seg: [[false, "HD"], [true, "4K"]] }] : []),
  { k: "videoFps", t: "Frame rate", seg: [[24, "24 fps"], [30, "30 fps"]] },
  { sec: "Feedback" },
  { k: "sound", t: "Shutter sound" },
  { k: "haptic", t: "Haptics" },
  { sec: "Location" },
  { k: "geotag", t: "Location tags", s: geoHint ? "Turn on Location in Settings first" : "Write where a photo was taken into it" },
];
let setSheet = null;     // the open settings sheet (PK.sheet), or null
function renderRows() {
  if (!setSheet) return;
  const out = [];
  let group = null;
  for (const r of ROWS()) {
    if (r.sec) { out.push(PK.el("div", { class: "pk-section-h", text: r.sec })); group = PK.el("div", { class: "pk-group" }); out.push(group); continue; }
    const main = PK.el("div", { class: "pk-main" }, PK.el("div", { class: "pk-label", text: r.t }), r.s ? PK.el("div", { class: "pk-detail", text: r.s }) : null);
    let row;
    if (r.seg) {
      const seg = PK.el("div", { class: "pk-seg" });
      for (const o of r.seg) {
        const [v, text] = Array.isArray(o) ? o : [o, o];
        seg.append(PK.el("button", { class: S[r.k] === v ? "pk-on" : "", text, onclick: () => { haptic(); saveSet(r.k, v); } }));
      }
      row = PK.el("div", { class: "pk-row" }, main, seg);
    } else {
      const sw = PK.el("input", { type: "checkbox", class: "pk-switch", tabindex: "-1", "aria-hidden": "true" });
      sw.checked = !!S[r.k];
      row = PK.el("button", { class: "pk-row", role: "switch", "aria-checked": String(!!S[r.k]) }, main, sw);
      row.addEventListener("click", async () => {
        const v = !S[r.k];
        haptic();
        saveSet(r.k, v);
        if (r.k === "geotag") {
          await sleep(300);
          try { const st = await api("/api/camera/settings"); S.geotag = !!st.geotag; geoHint = v && !S.geotag; } catch {}
          renderRows();
        }
      });
    }
    group.append(row);
  }
  out.push(PK.el("div", { class: "cam-set-end" }));
  setSheet.body.replaceChildren(...out);
}
function openSheet() {
  if (setSheet) return;
  geoHint = false;
  const done = PK.el("button", { class: "pk-tb", text: "Done", onclick: () => closeSheet() });
  setSheet = PK.sheet({ title: "Camera settings", right: done, cls: "cam-set", onClose: () => { setSheet = null; } });
  renderRows();
  // the sensor's modes are known once the server has looked (at the first preview): ask again for the 50 MP row
  api("/api/camera/status").then((st) => { const ok = !!st.modes?.mp50; if (ok !== mp50Ok) { mp50Ok = ok; renderRows(); } }).catch(() => {});
}
function closeSheet() { if (setSheet) setSheet.close(); }
document.addEventListener("pointerdown", poke, { passive: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && setSheet) closeSheet();
  else if (e.key === "Escape" && !$("viewer").hidden) closeViewer();
  else if ((e.key === " " || e.key === "Enter" || e.key === "AudioVolumeUp" || e.key === "AudioVolumeDown") && $("viewer").hidden && !setSheet) { e.preventDefault(); shoot(); }
});

// Stop the camera when the page is hidden or the screen locks; start again when it comes back.
const shouldRun = () => !document.hidden && !lockShown() && $("viewer").hidden && $("msg-title").textContent !== "Camera paused";
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stop(); else if (shouldRun()) start();
});
window.addEventListener("pagehide", () => {
  stop();
  if (torchOurs) navigator.sendBeacon?.("/api/controls/flashlight", JSON.stringify({ on: false }));
});
// The first decoded frame means the preview is live. No EventSource here: the home page already
// holds long requests to this origin and WebKit allows 6 connections per host, so one more long
// request stalls the status fetches.
// The stream ended under a live page (the server switched the lens or restarted the camera for someone else, an agent's
// /api/camera/switch): start again, so the lens, the mirror and the viewfinder's turn come from the server's new state.
// Without it the shell's viewfinder kept the old lens's turn: main 270 drawn on ultrawide frames (90) is upside down (#56).
$("live").addEventListener("error", () => {
  if (live && !switching && !starting && !recording && $("live").getAttribute("src")) { stop(false); setTimeout(start, 300); }
});
$("live").addEventListener("load", () => {
  if (starting && $("live").getAttribute("src")) {
    clearInterval(pollTimer); starting = false; setLive(true); poke();
    window.camStartMs = Math.round(performance.now() - tStart);    // page: stream request to first decoded frame
    layoutCrop();
  }
});

// The home page's lock screen covers this frame without hiding it (no visibilitychange), and an
// agent can open the app while the phone is locked: stop the camera while the lock screen
// shows, start again when it goes (2026-10-16: the preview ran behind the lock screen).
const lockEl = (() => { try { return window.parent !== window ? window.parent.document.getElementById("lock") : null; } catch { return null; } })();
const lockShown = () => !!lockEl && lockEl.classList.contains("show");
if (lockEl) {
  new MutationObserver(() => {
    if (lockShown()) { if (live || starting) stop(); }
    else if (!live && !starting && shouldRun()) start();
  }).observe(lockEl, { attributes: true, attributeFilter: ["class"] });
}

(async () => {
  // the stream starts at once: the camera takes the longest, the status and settings arrive meanwhile
  if (!lockShown()) start();
  try {
    const [s, c, set] = await Promise.all([api("/api/camera/status"), api("/api/controls").catch(() => ({})), api("/api/camera/settings").catch(() => ({}))]);
    Object.assign(S, set);
    setThumb(s.last);
    hdrOk = !!s.hdr;
    video4k = !!s.video4k;
    mp50Ok = !!s.modes?.mp50;
    if (s.hdr) setNight(night);
    if ((s.processing || []).includes(s.last)) { $("thumb").classList.add("processing"); watchProcessing(); }
    $("live").classList.toggle("mirror", !!s.mirror);
    cameras = (s.cameras || []).filter((x) => typeof x === "object");
    controls = !!s.controls;
    afOk = !!s.af;
    awbCtl = !!s.awbCtl; setWb(s.wb);
    videoOk = !!s.video;
    $("modes").hidden = false;                     // Photo and Scan always; Video when the camera can record
    $("modes").querySelector('[data-mode="video"]').hidden = !videoOk;
    ev = s.ev || 0;
    current = s.camera;
    aeLocked = !!s.afLocked; $("lock-badge").hidden = !aeLocked;
    zoomTarget = 1; applyZoom(1);
    setLenses(current);
    $("flip").disabled = false;
    if (c.flashlight) { hasTorch = true; torchOn = !!c.flashlight.on; }
    applySettings();
  } catch {}
})();
