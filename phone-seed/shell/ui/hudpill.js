// The volume and brightness pill (ui lane; moved out of overlay.js for sweep #129). The server sends
// {type:"hud", kind, value, muted?} when a volume or brightness key is pressed (POST /api/hud, bin/vol and bin/bright);
// the page that is on top shows this pill: the overlay over apps and Home, lock.js on the lock screen (the session
// lock surface covers the overlay, so a key press there showed nothing before). The pill slides in from the left
// edge, follows key presses with a tick at every tenth, takes a drag (1:1 with the finger, one update on the wire at
// a time) and slides out 3 s after the last change (#191; 1.5 s before). #hud is the fixed layout box (its rectangle is the overlay's
// input region), #hud-pill the moving child: transform and opacity only, will-change only while it moves.
//
//   const hud = createHud(host); hud.show(kind, value, muted); hud.hide(); hud.relayout(); hud.active
// host (all optional): hap(pattern), api(path, body) -> promise, ok() -> may it show now, surface(fn) runs fn once the
// page can draw (the overlay maps its surface first), region() after the pill's input rectangle changed, state(h|null)
// mirrors the live state (the overlay's S.hud), preHz(ms) a full-rate hint before a timed exit, motion: springmotion.js
// options ({reduced, onStart}).
// #191: under the volume pill a route button opens the audio output picker (outputs.js) beside it; while the picker is
// open the pill stays up (until a pick, a second tap on the button, or 8 s without one). #hud-mv moves the pill and the
// button together; the picker sits in #hud too, so the box (and the overlay's input region) grows to take it.
// #199: under the route button a second button opens three small sliders beside the pill (Android's expanded volume
// panel): Ringtone (ringVolume), Notifications (notifyVolume) and Alarms (the alarm volume, 10 to 80 on the server).
// Each one ticks at every tenth like the pill, sends one update at a time and plays a short sample at its level when
// the finger lifts (ringtone and notification only in Ring mode; alarms ring in every mode). The button shows only
// when GET /api/sounds answered, so a page that may not read it never offers the rows. The panel and the output
// picker take turns.

import { springMotion } from "./springmotion.js";
import { outCss, rows as outRows, routeIcon } from "./outputs.js";

const HUD_MS = 3000;
const MENU_MS = 8000;
const ICON = {
  sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5"/></svg>',
  more: '<svg viewBox="0 0 24 24"><path d="M6 4v16M12 4v16M18 4v16"/><circle cx="6" cy="14" r="2"/><circle cx="12" cy="8" r="2"/><circle cx="18" cy="16" r="2"/></svg>',
  ring: '<svg viewBox="0 0 24 24"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>',
  ringOff: '<svg viewBox="0 0 24 24"><path d="M6 16.5V11a6 6 0 0 1 9.5-4.9M18 11v5.5l1.5 1.5H8"/><path d="M10 20.5a2 2 0 0 0 4 0M4 4l16 16"/></svg>',
  notify: '<svg viewBox="0 0 24 24"><path d="M5 5.5h14v10H10l-4 3.5v-3.5H5z"/><circle cx="18.5" cy="5.5" r="2.5"/></svg>',
  alarm: '<svg viewBox="0 0 24 24"><circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 2M4.5 5.5l3-2.5M19.5 5.5l-3-2.5"/></svg>',
};
// #199: the stream rows. get(snd, alm) -> 0..100 on the slider; body(v) is what the save sends.
const STREAMS = [
  { id: "ring", label: "Ringtone", icon: "ring", path: "/api/sounds", get: (s) => s && s.ringVolume, body: (v) => ({ ringVolume: v }) },
  { id: "notify", label: "Notifications", icon: "notify", path: "/api/sounds", get: (s) => s && (s.notifyVolume ?? s.ringVolume), body: (v) => ({ notifyVolume: v }) },
  { id: "alarm", label: "Alarms", icon: "alarm", path: "/api/alarms/settings", get: (s, a) => a && a.settings && Number.isFinite(a.settings.volume) ? (a.settings.volume - 10) / 70 * 100 : undefined,
    body: (v) => ({ volume: Math.round(10 + v * 0.7) }) },
];
const CSS = `
#hud { position: fixed; left: calc(18px * var(--u)); top: calc(150px * var(--u)); width: calc(56px * var(--u)); height: calc(200px * var(--u)); pointer-events: none; touch-action: none; }
#hud.in { pointer-events: auto; }
#hud.vol { height: calc(260px * var(--u)); }
#hud.vol.more { height: calc(320px * var(--u)); }
#hud.menu, #hud.streams { width: calc(310px * var(--u)); }
#hud-mv { position: absolute; left: 0; top: 0; width: calc(56px * var(--u)); height: calc(320px * var(--u)); transform: translate3d(calc(-90px * var(--u)), 0, 0); opacity: 0; }
#hud-pill { position: absolute; left: 0; top: 0; width: 100%; height: calc(200px * var(--u)); border-radius: calc(28px * var(--u)); background: var(--surface-2); border: 1px solid var(--border-2); overflow: hidden; touch-action: none;
  box-shadow: 0 calc(8px * var(--u)) calc(28px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 70%, transparent); }
#hud-route { position: absolute; left: calc(3px * var(--u)); top: calc(210px * var(--u)); width: calc(50px * var(--u)); height: calc(50px * var(--u)); padding: calc(13px * var(--u)); border-radius: 50%;
  background: var(--surface-2); border: 1px solid var(--border-2); color: var(--text); display: none; touch-action: manipulation;
  box-shadow: 0 calc(6px * var(--u)) calc(20px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 60%, transparent); }
#hud.vol #hud-route { display: block; }
#hud.menu #hud-route, #hud.streams #hud-more { background: var(--accent); color: var(--accent-text); border-color: transparent; }
#hud-more { position: absolute; left: calc(3px * var(--u)); top: calc(270px * var(--u)); width: calc(50px * var(--u)); height: calc(50px * var(--u)); padding: calc(13px * var(--u)); border-radius: 50%;
  background: var(--surface-2); border: 1px solid var(--border-2); color: var(--text); display: none; touch-action: manipulation;
  box-shadow: 0 calc(6px * var(--u)) calc(20px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 60%, transparent); }
#hud.vol.more #hud-more { display: block; }
#hud-more svg, .hs-ic svg { display: block; width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
#hud-streams { position: absolute; left: calc(66px * var(--u)); top: 0; padding: calc(10px * var(--u)) calc(8px * var(--u)); border-radius: calc(22px * var(--u)); box-sizing: border-box;
  background: var(--surface-2); border: 1px solid var(--border-2); display: none; gap: calc(6px * var(--u));
  box-shadow: 0 calc(8px * var(--u)) calc(28px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 70%, transparent); }
#hud.streams #hud-streams { display: flex; }
.hs-row { display: flex; flex-direction: column; align-items: center; gap: calc(6px * var(--u)); width: calc(52px * var(--u)); }
.hs-sl { position: relative; width: calc(44px * var(--u)); height: calc(176px * var(--u)); border-radius: calc(22px * var(--u)); overflow: hidden; touch-action: none;
  background: color-mix(in srgb, var(--text) 10%, transparent); }
.hs-fill { position: absolute; inset: 0; background: var(--accent); transform: translate3d(0, 100%, 0); transition: transform 90ms linear; }
.hs-row.drag .hs-fill { transition: none; }
.hs-row.off .hs-fill { opacity: 0.35; }
.hs-ic { width: calc(22px * var(--u)); height: calc(22px * var(--u)); color: var(--text-dim-2); pointer-events: none; }
.hs-row.off .hs-ic { opacity: 0.6; }
#hud-menu { position: absolute; left: calc(66px * var(--u)); top: 0; width: calc(244px * var(--u)); padding: calc(6px * var(--u)); border-radius: calc(22px * var(--u)); box-sizing: border-box;
  background: var(--surface-2); border: 1px solid var(--border-2); display: none;
  box-shadow: 0 calc(8px * var(--u)) calc(28px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 70%, transparent); }
#hud.menu #hud-menu { display: block; }
#hud-fill { position: absolute; inset: 0; background: var(--accent); overflow: hidden; transform: translate3d(0, 100%, 0); transition: transform 90ms linear; }
#hud-fill .cnt { position: absolute; inset: 0; transform: translate3d(0, -100%, 0); transition: transform 90ms linear; }
#hud.muted #hud-fill { opacity: 0.35; }
#hud.drag #hud-fill, #hud.drag #hud-fill .cnt { transition: none; }
#hud-ic, #hud-ic2 { position: absolute; left: 50%; bottom: calc(14px * var(--u)); width: calc(24px * var(--u)); height: calc(24px * var(--u)); margin-left: calc(-12px * var(--u)); pointer-events: none; }
#hud-ic { color: var(--text-dim-2); }
#hud-ic2 { color: var(--accent-text); }
#hud-ic svg, #hud-ic2 svg { display: block; width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
#hud-mv.anim, #hud.anim #hud-fill, #hud.anim #hud-fill .cnt { will-change: transform, opacity; }
`;

function build() {
  if (!document.getElementById("hud-css")) {
    const st = document.createElement("style");
    st.id = "hud-css";
    st.textContent = CSS;
    document.head.append(st);
  }
  let box = document.getElementById("hud");
  if (!box) {
    box = document.createElement("div");
    box.id = "hud";
    box.setAttribute("aria-hidden", "true");
    box.innerHTML = '<div id="hud-mv"><div id="hud-pill" role="slider" aria-valuemin="0" aria-valuemax="100"><span id="hud-ic"></span><i id="hud-fill"><span class="cnt"><span id="hud-ic2"></span></span></i></div>'
      + '<button id="hud-route" class="out-route" type="button" aria-label="Audio output" aria-haspopup="menu" aria-expanded="false"></button>'
      + '<button id="hud-more" type="button" aria-label="Ringtone, notification and alarm volume" aria-expanded="false">' + ICON.more + '</button></div>'
      + '<div id="hud-menu" role="menu" aria-label="Audio output"></div>'
      + '<div id="hud-streams" role="group" aria-label="Volume by sound">' + STREAMS.map((s) => '<div class="hs-row" data-s="' + s.id + '"><div class="hs-sl" role="slider" aria-label="' + s.label
        + '" aria-valuemin="0" aria-valuemax="100"><i class="hs-fill"></i></div><span class="hs-ic"></span></div>').join("") + '</div>';
    document.body.append(box);
  }
  outCss();
  return box;
}

export function createHud(host = {}) {
  const box = build();
  const mv = box.querySelector("#hud-mv"), route = box.querySelector("#hud-route"), menu = box.querySelector("#hud-menu");
  const more = box.querySelector("#hud-more"), panel = box.querySelector("#hud-streams");
  const pill = box.querySelector("#hud-pill"), fill = box.querySelector("#hud-fill"), ic = box.querySelector("#hud-ic"), ic2 = box.querySelector("#hud-ic2");
  const hap = (p) => { try { if (host.hap) host.hap(p); } catch (e) { /* no haptics */ } };
  const api = host.api || ((path, body) => fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false })));
  const region = () => { if (host.region) host.region(); };
  const setState = (h) => { if (host.state) host.state(h); };
  const uPx = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--u")) || 1;
  let H = null, M = null;
  const motion = () => M || (M = springMotion(mv, "hud", (m) => { m.w = 1; m.off = 90 * uPx(); }, (m) => Math.max(0, Math.min(1, 1 + m.x / m.off)), host.motion || {}));
  const animate = (ms) => { box.classList.add("anim"); clearTimeout(box._anim); box._anim = setTimeout(() => box.classList.remove("anim"), ms); };

  function paint() {
    const h = H;
    if (!h) return;
    const icon = h.kind === "brightness" ? "sun" : h.muted || h.value <= 0 ? "mute" : "vol";
    if (ic.dataset.k !== icon) { ic.dataset.k = icon; ic.innerHTML = ICON[icon]; ic2.innerHTML = ICON[icon]; }
    box.classList.toggle("muted", !!h.muted && h.kind === "volume");
    if (box.classList.toggle("vol", h.kind === "volume") !== h.vol) { h.vol = h.kind === "volume"; region(); }
    const hv = Math.max(0, Math.min(100, h.value));
    fill.style.transform = "translate3d(0," + (100 - hv).toFixed(2) + "%,0)";
    fill.firstChild.style.transform = "translate3d(0," + (hv - 100).toFixed(2) + "%,0)";
    pill.setAttribute("aria-valuenow", String(Math.round(h.value)));
    pill.setAttribute("aria-label", h.kind === "brightness" ? "Brightness" : "Volume");
  }

  function arm() {
    const h = H;
    if (!h) return;
    clearTimeout(h.timer);
    clearTimeout(h.pre);
    const ms = h.menu || h.streams ? MENU_MS : HUD_MS;
    if (!h.drag && sid === null) { h.timer = setTimeout(hide, ms); if (host.preHz) h.pre = host.preHz(ms); }
  }

  // ---- #191: the output picker ----
  let outs;                                   // the last list read (undefined before the first read)
  const paintRoute = () => { route.innerHTML = routeIcon(outs); };
  const paintMenu = () => { menu.textContent = ""; menu.append(outRows(outs, pick)); };
  async function readOuts() {
    const r = await Promise.resolve(api("/api/controls/output")).catch(() => null);
    outs = r && r.ok && Array.isArray(r.outputs) ? r.outputs : outs === undefined ? null : outs;
    paintRoute();
    if (H && H.menu) { paintMenu(); region(); }
  }
  function openMenu(on) {
    const h = H;
    if (!h || !!h.menu === on) return;
    if (on && h.streams) openStreams(false);
    h.menu = on;
    box.classList.toggle("menu", on);
    route.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) { paintMenu(); readOuts(); }
    region();
    arm();
  }
  async function pick(id) {
    if (id === null) { openMenu(false); return; }
    hap("tap");
    outs = (outs || []).map((o) => ({ ...o, active: o.id === id }));      // show it at once; the answer corrects it
    paintRoute(); paintMenu();
    const r = await Promise.resolve(api("/api/controls/output", { id })).catch(() => null);
    if (r && Array.isArray(r.outputs)) outs = r.outputs;
    else { hap("error"); await readOuts(); }
    paintRoute();
    setTimeout(() => openMenu(false), 250);
  }
  route.addEventListener("click", (e) => { e.stopPropagation(); hap("tap"); openMenu(!(H && H.menu)); });
  // ---- #199: ringtone, notification and alarm rows ----
  let snd = null, alm = null;                  // GET /api/sounds and GET /api/alarms, as last read
  const rowsOn = () => H && H.kind === "volume" && !!snd;
  const quiet = () => !snd || (snd.mode && snd.mode !== "ring");
  function paintStreams() {
    for (const s of STREAMS) {
      const row = panel.querySelector('[data-s="' + s.id + '"]');
      const st = SS[s.id];
      const raw = st.drag || st.busy ? st.v : s.get(snd, alm);
      if (Number.isFinite(raw)) st.v = Math.max(0, Math.min(100, raw));
      const off = s.id !== "alarm" && quiet();
      row.classList.toggle("off", off);
      const icon = s.id === "ring" && off ? "ringOff" : s.icon;
      const ic = row.querySelector(".hs-ic");
      if (ic.dataset.k !== icon) { ic.dataset.k = icon; ic.innerHTML = ICON[icon]; }
      row.querySelector(".hs-fill").style.transform = "translate3d(0," + (100 - st.v).toFixed(2) + "%,0)";
      const sl = row.querySelector(".hs-sl");
      sl.setAttribute("aria-valuenow", String(Math.round(st.v)));
      if (off) sl.setAttribute("aria-valuetext", Math.round(st.v) + "%, " + (snd && snd.mode === "vibrate" ? "vibrate" : "silent") + " mode");
      else sl.removeAttribute("aria-valuetext");
    }
  }
  const SS = Object.fromEntries(STREAMS.map((s) => [s.id, { v: 0, step: 0, drag: false, busy: false, dirty: false }]));
  async function readStreams() {
    const [a, b] = await Promise.all([Promise.resolve(api("/api/sounds")).catch(() => null), Promise.resolve(api("/api/alarms")).catch(() => null)]);
    snd = a && a.ok !== false && Number.isFinite(a.ringVolume) ? a : null;
    alm = b && b.settings ? b : alm;
    const on = rowsOn();
    if (box.classList.contains("more") !== on) { box.classList.toggle("more", on); region(); }
    if (!on && H && H.streams) openStreams(false);
    paintStreams();
  }
  function openStreams(on) {
    const h = H;
    if (!h || !!h.streams === on) return;
    if (on && h.menu) openMenu(false);
    h.streams = on;
    box.classList.toggle("streams", on);
    more.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) { paintStreams(); readStreams(); }
    region();
    arm();
  }
  more.addEventListener("click", (e) => { e.stopPropagation(); hap("tap"); openStreams(!(H && H.streams)); });
  function save(s) {
    const st = SS[s.id];
    if (st.busy) { st.dirty = true; return Promise.resolve(); }
    st.busy = true;
    return Promise.resolve(api(s.path, s.body(Math.round(st.v)))).catch(() => null).then((r) => {
      if (r && s.id === "alarm" && r.settings) alm = r;
      else if (r && s.id !== "alarm" && Number.isFinite(r.ringVolume)) snd = r;
      st.busy = false;
      if (st.dirty) { st.dirty = false; return save(s); }
      if (!st.drag) paintStreams();
    });
  }
  function sample(s) {
    if (s.id === "alarm") { const f = alm && alm.settings && alm.settings.sound; if (f) api("/api/alarms/preview", { sound: f }); return; }
    if (quiet()) { hap("tick"); return; }                // vibrate or silent: no sound to play
    api("/api/sounds/preview", s.id === "ring" ? { ringtone: snd.ringtone || "classic" } : { sound: !snd.sound || snd.sound === "none" ? "chime" : snd.sound });
  }
  let sid = null, sdrag = null;
  const streamFrom = (y) => {
    const s = sdrag, st = s && SS[s.id];
    if (!st) return;
    const r = panel.querySelector('[data-s="' + s.id + '"] .hs-sl').getBoundingClientRect();
    const v = Math.max(0, Math.min(100, ((r.bottom - y) / (r.height || 1)) * 100));
    if (Math.floor(v / 10) !== st.step) { st.step = Math.floor(v / 10); hap("tick"); }
    st.v = v;
    paintStreams();
    save(s);
  };
  function streamDown(e) {
    const row = e.target.closest && e.target.closest(".hs-row");
    const s = row && STREAMS.find((x) => x.id === row.dataset.s);
    if (!s) { arm(); return; }
    sid = e.pointerId; sdrag = s;
    const st = SS[s.id];
    st.drag = true; st.step = Math.floor(st.v / 10);
    row.classList.add("drag");
    clearTimeout(H.timer);
    clearTimeout(H.pre);
    try { box.setPointerCapture(sid); } catch (err) { /* ignore */ }
    streamFrom(e.clientY);
  }
  function streamUp(e) {
    if (e.pointerId !== sid) return false;
    const s = sdrag;
    sid = null; sdrag = null;
    const st = SS[s.id];
    st.drag = false;
    panel.querySelector('[data-s="' + s.id + '"]').classList.remove("drag");
    save(s).then(() => { if (!e.cancel) sample(s); });     // the sample plays at the level just saved
    arm();
    return true;
  }

  // the server's word after any switch (this pill's, the media card's, another page's)
  const outputsChanged = (list) => { if (!Array.isArray(list)) return; outs = list; paintRoute(); if (H && H.menu) paintMenu(); };

  function show(kind, value, muted) {
    if ((host.ok && !host.ok()) || (kind !== "volume" && kind !== "brightness")) return;
    value = Math.max(0, Math.min(100, Number(value)));
    if (!Number.isFinite(value)) return;
    let h = H;
    if (!h) {
      h = H = { kind, value, muted: !!muted, timer: 0, drag: false, shown: false, pending: false, out: false, step: Math.floor(value / 10), busy: false, dirty: false, menu: false, streams: false, vol: false };
      setState(h);
      if (kind === "volume") { paintRoute(); readOuts(); readStreams(); }
    }
    else if (h.drag) return;                            // the finger owns the value
    else {
      if (h.kind === kind && Math.floor(value / 10) !== h.step) hap("tick");
      if (h.kind !== kind && h.menu) openMenu(false);
      if (h.kind !== kind && h.streams) openStreams(false);
      if (h.kind !== kind && kind === "volume") { readOuts(); readStreams(); }
      Object.assign(h, { kind, value, muted: !!muted, step: Math.floor(value / 10) });
    }
    paint();
    arm();
    if (h.shown) {
      animate(260);
      if (h.out) { h.out = false; box.classList.add("in"); region(); motion().to(0, 0, motion().vx, 0, "in"); }   // caught on its way out
      return;
    }
    if (h.pending) return;
    h.pending = true;
    const go = () => {
      if (H !== h) return;
      h.pending = false;
      h.shown = true;
      region();
      const m = motion();
      m.measure();
      m.set(-m.off, 0);
      requestAnimationFrame(() => { if (H === h && !h.out) { box.classList.add("in"); m.to(0, 0, 0, 0, "in"); } });
      arm();
    };
    if (host.surface) host.surface(go); else go();
  }

  function hide(now) {
    const h = H;
    if (!h || (h.drag && !now)) return;
    clearTimeout(h.timer);
    clearTimeout(h.pre);
    if (h.menu) { h.menu = false; box.classList.remove("menu"); route.setAttribute("aria-expanded", "false"); }   // no arm(): it is going
    if (h.streams) { h.streams = false; box.classList.remove("streams"); more.setAttribute("aria-expanded", "false"); }
    h.out = true;
    box.classList.remove("in");
    const done = () => {
      if (H !== h || !h.out) return;
      H = null;
      setState(null);
      box.classList.remove("vol", "more");
      region();
      if (host.gone) host.gone();
    };
    const m = motion();
    if (now || !h.shown) { m.set(-m.off, 0); done(); return; }
    m.to(-m.off, 0, m.vx, 0, "out", done, true);
    setTimeout(done, 900);            // failsafe
  }

  // Drag the pill to set the value: 1:1 with the finger, one update on the wire at a time.
  function push(h) {
    if (h.busy) { h.dirty = true; return; }
    h.busy = true;
    const path = h.kind === "brightness" ? "/api/brightness" : "/api/controls/volume";
    const v = Math.round(h.kind === "brightness" ? Math.max(1, h.value) : h.value);
    Promise.resolve(api(path, { value: v })).catch(() => {}).then(() => {
      h.busy = false;
      if (h.dirty) { h.dirty = false; push(h); }
    });
  }
  let id = null;
  const setFrom = (y) => {
    const h = H;
    if (!h) return;
    const r = pill.getBoundingClientRect();
    const v = Math.max(0, Math.min(100, ((r.bottom - y) / (r.height || 1)) * 100));
    if (Math.floor(v / 10) !== h.step) { h.step = Math.floor(v / 10); hap("tick"); }
    h.value = v;
    if (v > 0) h.muted = false;
    paint();
    animate(250);
    push(h);
  };
  box.addEventListener("pointerdown", (e) => {
    // A drag whose lift never came kept id set and h.drag on (its hide timer cleared): the pill stayed up for
    // good and took no touch (2026-10-21). A new first finger means that finger is gone.
    if (id !== null && e.isPrimary) up({ pointerId: id });
    if (sid !== null && e.isPrimary) streamUp({ pointerId: sid, cancel: true });
    const h = H;
    if (!h || h.out || id !== null || sid !== null) return;
    if (e.target.closest && e.target.closest("#hud-route, #hud-menu, #hud-more")) { arm(); return; }   // a button: its click
    if (e.target.closest && e.target.closest("#hud-streams")) { streamDown(e); return; }
    if (!(e.target.closest && e.target.closest("#hud-pill"))) { if (h.menu) openMenu(false); if (h.streams) openStreams(false); return; }   // the box's empty part
    id = e.pointerId;
    h.drag = true;
    box.classList.add("drag");       // the fill follows the finger 1:1 (no key-press transition)
    clearTimeout(h.timer);
    try { box.setPointerCapture(id); } catch (err) { /* ignore */ }
    setFrom(e.clientY);
  });
  box.addEventListener("pointermove", (e) => { if (e.pointerId === id) setFrom(e.clientY); else if (e.pointerId === sid) streamFrom(e.clientY); });
  const up = (e) => {
    if (streamUp(e)) return;
    if (e.pointerId !== id) return;
    id = null;
    box.classList.remove("drag");
    const h = H;
    if (h) { h.drag = false; arm(); }
  };
  box.addEventListener("pointerup", up);
  box.addEventListener("pointercancel", (e) => up({ pointerId: e.pointerId, cancel: true }));

  return {
    show, hide, box, outputsChanged,
    get active() { return !!H; },
    // gone at once with no motion and no callbacks (the overlay: a tray opening takes the surface as it is)
    drop() {
      const h = H;
      if (!h) return;
      clearTimeout(h.timer);
      clearTimeout(h.pre);
      H = null;
      id = null;
      if (sdrag) { SS[sdrag.id].drag = false; panel.querySelector('[data-s="' + sdrag.id + '"]').classList.remove("drag"); }
      sid = null; sdrag = null;
      setState(null);
      box.classList.remove("in", "anim", "drag", "menu", "streams", "vol", "more");
      route.setAttribute("aria-expanded", "false");
      more.setAttribute("aria-expanded", "false");
      if (M) { M.measure(); M.set(-M.off, 0); }
    },
    // the page's size changed: put a hidden pill back off screen at the new size
    relayout() { if (M) { M.measure(); if (!H) M.set(-M.off, 0); } },
  };
}
