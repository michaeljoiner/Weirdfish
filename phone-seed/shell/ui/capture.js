// Screenshot thumbnail and the system share sheet, both on the overlay page (shell/ui/overlay.html),
// so they show above any app. docs/SHARE.md ("System share sheet"), docs/SHELL.md (Screenshots).
//
// Thumbnail: event {type:"shot", name} (bin/screenshot -> POST /api/shots/taken). A white flash, the
// shot shrinks into the bottom left corner and stays 5 s. Swipe it left: gone (the file is kept, it
// is in the camera roll already). Tap: Photos' editor on Markup (crop, markup, Done, Share).
// Long press: the share sheet. It holds only its own box as input (window.phoneOverlay.float), the
// app below keeps working.
// Share sheet: event {type:"sharesheet", id, files, text, url, title} (POST /api/share/sheet). It takes
// the whole overlay (window.phoneOverlay.claim) while up, renews the claim every 20 s and closes by
// itself after 55 s (the overlay drops any claim held 60 s). Targets come from GET /api/share/targets
// and run through POST /api/share/do.
// Idle cost: none. No timers while nothing is shown, only short animations while something moves.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
const getj = (p) => fetch(p).then((r) => r.json()).catch(() => ({ ok: false }));
const ov = () => window.phoneOverlay;
const hap = (p) => { try { window.phoneCC && window.phoneCC.hap(p); } catch (e) { /* no haptics */ } };
const reduce = () => document.documentElement.classList.contains("reduce-motion") || matchMedia("(prefers-reduced-motion: reduce)").matches;
const SPRING = "cubic-bezier(0.2, 0.9, 0.25, 1)";

const css = document.createElement("link");
css.rel = "stylesheet"; css.href = "capture.css";
document.head.append(css);

const SVG = (d) => '<svg viewBox="0 0 24 24">' + d + "</svg>";
const ICONS = {
  nearby: SVG('<path d="M12 20.5a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM8.3 15.3a5.3 5.3 0 0 1 7.4 0M5.3 12.3a9.5 9.5 0 0 1 13.4 0M2.5 9.3a13.6 13.6 0 0 1 19 0"/>'),
  agent: SVG('<path d="M12 3.5l1.8 4.7 4.7 1.8-4.7 1.8L12 16.5l-1.8-4.7L5.5 10l4.7-1.8z"/><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>'),
  copy: SVG('<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6.7a2.2 2.2 0 0 0-2.2-2.2H6.7a2.2 2.2 0 0 0-2.2 2.2v6.6a2.2 2.2 0 0 0 2.2 2.2h1.8"/>'),
  photos: SVG('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 15.5l-4.5-4.5-8.5 8"/>'),
  files: SVG('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.8 13.8L12 16l2.2-2.2"/>'),
  browser: SVG('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.5 3.4 5.3 3.4 8.5s-1 6-3.4 8.5c-2.4-2.5-3.4-5.3-3.4-8.5s1-6 3.4-8.5z"/>'),
  mail: SVG('<rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M4 7l8 6 8-6"/>'),
  file: SVG('<path d="M7 3.5h6.5l4.5 4.5v10.5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/><path d="M13.5 3.5V8H18"/>'),
  text: SVG('<path d="M5 6.5h14M5 10.5h14M5 14.5h9M5 18.5h6"/>'),
  link: SVG('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  close: SVG('<path d="M6 6l12 12M18 6L6 18"/>'),
};
const WEB_COLORS = { x: "#000", whatsapp: "#25d366", telegram: "#2aabee", reddit: "#ff4500" };
const WEB_LETTER = { x: "X", whatsapp: "W", telegram: "T", reddit: "R" };

// ---------- thumbnail ----------
let th = null;      // {box, name, timer, anim}
function thumbDims() {
  const W = innerWidth, H = innerHeight;
  const tw = Math.round(W * 0.27);
  return { W, H, tw, thh: Math.round(tw * H / W) };
}
function dropThumb(how) {
  const t = th;
  if (!t) return;
  th = null;
  clearTimeout(t.timer);
  const end = () => { t.box.remove(); ov() && ov().float("shot-thumb", null); };
  if (how === "now" || reduce()) { end(); return; }
  t.box.classList.add("anim");
  const r = t.box.getBoundingClientRect();
  const a = t.box.animate([{ transform: `translateX(${t.x || 0}px)`, opacity: 1 }, { transform: `translateX(${-r.right - 20}px)`, opacity: 0.6 }],
    { duration: 240, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" });
  a.onfinish = end;
  console.log("capture: thumb out (" + how + ")");
}
function armThumb(ms) {
  if (!th) return;
  clearTimeout(th.timer);
  const t = th;
  t.timer = setTimeout(() => { if (th === t) dropThumb("timeout"); }, ms);
}
// The overlay view has no size while its surface is unmapped: wait (at most 0.6 s) until it has one.
async function sized() {
  for (let i = 0; i < 40 && (innerWidth < 100 || innerHeight < 100); i++) await new Promise((r) => setTimeout(r, 15));
}
async function showThumb(name) {
  if (ov() && ov().locked && ov().locked()) return;     // no editor behind the lock screen
  dropThumb("now");
  const box = el("div");
  box.id = "shot-thumb";
  box.style.width = box.style.height = "1px";
  box.style.visibility = "hidden";
  const img = el("img");
  img.alt = ""; img.draggable = false;
  img.src = "/api/shots/img?name=" + encodeURIComponent(name);
  box.append(img);
  const t = (th = { box, name, timer: 0, x: 0 });
  document.body.append(box);
  if (ov()) ov().float("shot-thumb", box);      // maps the surface while the picture decodes
  try { await img.decode(); } catch (e) { /* show it anyway */ }
  await sized();
  if (th !== t) return;
  const { W, tw, thh } = thumbDims();
  box.style.width = tw + "px"; box.style.height = thh + "px";
  if (ov()) ov().float("shot-thumb", box);      // the input region again, at the real size
  const r = box.getBoundingClientRect();
  box.style.visibility = "";
  if (!reduce()) {
    // from the whole screen into the corner, and a short white flash like iOS
    const s = W / tw;
    box.classList.add("anim");
    box.animate([{ transform: `translate(${-r.left}px, ${-r.top}px) scale(${s})` }, { transform: "none" }],
      { duration: 420, easing: SPRING }).onfinish = () => box.classList.remove("anim");
    let f = $("shot-flash");
    if (!f) { f = el("div"); f.id = "shot-flash"; document.body.prepend(f); }
    f.animate([{ opacity: 0.75 }, { opacity: 0 }], { duration: 260, easing: "ease-out" });
  }
  console.log("capture: thumb in " + name + " " + Math.round(r.width) + "x" + Math.round(r.height) + " in " + W + "x" + innerHeight);
  armThumb(5000);
  wireThumb(t);
}
function wireThumb(t) {
  const box = t.box;
  let d = null;
  box.addEventListener("pointerdown", (e) => {
    if (th !== t) return;
    box.setPointerCapture(e.pointerId);
    clearTimeout(t.timer);
    d = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY, t0: performance.now(), moved: false, samples: [[performance.now(), e.clientX]] };
    d.long = setTimeout(() => {      // long press: share it right away
      if (!d || d.moved || th !== t) return;
      d = null;
      hap("press");
      const n = t.name;
      dropThumb("share");
      post("/api/share/sheet", { files: [shotPath(n)], from: "screenshot" });
    }, 480);
  });
  box.addEventListener("pointermove", (e) => {
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.hypot(dx, e.clientY - d.y) < 8) return;
    if (!d.moved) { d.moved = true; clearTimeout(d.long); box.classList.add("anim"); }
    t.x = dx < 0 ? dx : dx * 0.25;          // left freely, right only a little
    d.samples.push([performance.now(), e.clientX]);
    if (d.samples.length > 6) d.samples.shift();
    box.style.transform = `translateX(${t.x}px)`;
  });
  const up = (e, cancel) => {
    if (!d || e.pointerId !== d.id) return;
    clearTimeout(d.long);
    const g = d; d = null;
    if (th !== t) return;
    if (!g.moved) {
      if (cancel) { armThumb(3000); return; }
      hap("tap");
      const n = t.name;
      dropThumb("now");
      post("/api/photos/open", { path: shotPath(n), mode: "edit" });   // Photos' editor (the Screenshots app is retired, owner 2026-10-29)
      return;
    }
    const s = g.samples, v = s.length > 1 ? (s[s.length - 1][1] - s[0][1]) / Math.max(1, s[s.length - 1][0] - s[0][0]) : 0;
    if (!cancel && (t.x < -box.offsetWidth * 0.35 || v < -0.4)) { hap("tick"); dropThumb("swipe"); return; }
    const from = t.x;
    t.x = 0;
    box.style.transform = "";
    box.animate([{ transform: `translateX(${from}px)` }, { transform: "none" }], { duration: 260, easing: SPRING }).onfinish = () => box.classList.remove("anim");
    armThumb(3000);
  };
  box.addEventListener("pointerup", (e) => up(e, false));
  box.addEventListener("pointercancel", (e) => up(e, true));
  // A lift that never came (2026-10-21) left d set with the hide timer cleared, so the thumbnail stayed above
  // every app until it was touched again. A new first finger anywhere on this page (window, capture phase, so it
  // runs before the box's own pointerdown), the page going hidden or the shell's phone-away end that drag as
  // cancelled: the thumbnail springs back and hides 3 s later. Emulated mouse events do not end a touch drag.
  // The listeners go when the thumbnail does.
  const lost = (e) => {
    if (th !== t) { off(); return; }
    if (!d || (e && e.type === "pointerdown" && (!e.isPrimary || e.pointerType !== d.type))) return;
    up({ pointerId: d.id }, true);
  };
  const vis = () => { if (document.hidden) lost(null); };
  const off = () => {
    window.removeEventListener("pointerdown", lost, true);
    document.removeEventListener("visibilitychange", vis);
    window.removeEventListener("phone-away", lost);
  };
  window.addEventListener("pointerdown", lost, true);
  document.addEventListener("visibilitychange", vis);
  window.addEventListener("phone-away", lost);
}
let picsDir = null;      // from the "shot" event's path (shots.mjs always sends it before the thumbnail shows)
const shotPath = (n) => (picsDir || "") + "/Screenshots/" + n;

// ---------- share sheet ----------
let sh = null;      // {id, root, renew, auto}
function closeSheet(instant) {
  const s = sh;
  if (!s) return;
  sh = null;
  clearInterval(s.renew); clearTimeout(s.auto);
  const end = () => { s.scrim.remove(); s.root.remove(); ov() && ov().claim("sharesheet", false); };
  if (instant || reduce()) { end(); return; }
  s.root.classList.add("anim"); s.scrim.classList.add("anim");
  const y = s.dragY || 0;
  s.scrim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: "forwards" });
  s.root.animate([{ transform: `translateY(${y}px)` }, { transform: "translateY(105%)" }], { duration: 240, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" }).onfinish = end;
}
function pill(text) {
  let p = $("ss-pill");
  if (!p) { p = el("div"); p.id = "ss-pill"; document.body.append(p); }
  p.textContent = text;
  if (ov()) ov().float("ss-pill", p);
  p.getAnimations().forEach((a) => a.cancel());
  p.animate([{ opacity: 0 }, { opacity: 1, offset: 0.12 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }], { duration: 1600 }).onfinish = () => {
    p.remove(); ov() && ov().float("ss-pill", null);
  };
}
const fmtSize = (n) => n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
function preview(c) {
  const box = el("div", "ss-prev");
  let title = c.title || "", sub = "";
  const f = c.files || [];
  if (f.length) {
    const img = f[0].mime.startsWith("image/") ? previewURL(f[0].path) : null;
    if (img) { const i = el("img"); i.alt = ""; i.src = img; i.onerror = () => { i.remove(); box.innerHTML = ICONS.photos; }; box.append(i); }
    else box.innerHTML = f[0].mime.startsWith("image/") || f[0].mime.startsWith("video/") ? ICONS.photos : ICONS.file;
    title = title || (f.length === 1 ? f[0].name : f.length + " files");
    sub = f.length === 1 ? (f[0].mime.split("/")[1] || "file").toUpperCase() + ", " + fmtSize(f[0].size) : fmtSize(f.reduce((a, x) => a + x.size, 0));
  } else if (c.url) {
    box.innerHTML = ICONS.link;
    let host = c.url; try { host = new URL(c.url).host || c.url; } catch (e) { /* mailto: and such */ }
    title = title || host; sub = c.url;
  } else {
    box.innerHTML = ICONS.text;
    title = title || c.text.split("\n")[0].slice(0, 120); sub = c.text.length > 120 || c.text.includes("\n") ? c.text.length + " characters" : "Text";
  }
  return { box, title, sub };
}
// Pictures the shell already serves: screenshots (shots.mjs) and the camera roll (camera.mjs).
function previewURL(p) {
  let m = /\/Pictures\/Screenshots\/([^/]+)$/.exec(p);
  if (m) return "/api/shots/img?thumb=1&name=" + encodeURIComponent(m[1]);
  m = /\/Pictures\/([^/]+\.jpg)$/i.exec(p);
  if (m) return "/api/camera/thumb?name=" + encodeURIComponent(m[1]);
  return null;
}
// App icons through the shell's icon route (the .desktop Icon= name or a full path), at the tile's size.
const iconURL = (t) => t.iconName ? "/api/appicon?size=96&name=" + encodeURIComponent(t.iconName) : null;

async function openSheet(c) {
  if (ov() && ov().locked && ov().locked()) return;
  closeSheet(true);
  if (ov() && !ov().claim("sharesheet", true)) { ov().claim("sharesheet", false); ov().claim("sharesheet", true); }
  const scrim = el("div"); scrim.id = "ss-scrim";
  const root = el("section"); root.id = "ss"; root.setAttribute("role", "dialog");
  const s = (sh = { id: c.id, root, scrim, renew: 0, auto: 0, dragY: 0 });
  const pv = preview(c);
  const head = el("header"); head.id = "ss-head";
  const meta = el("div", "ss-meta");
  meta.append(el("b", "", pv.title), el("span", "", pv.sub));
  const x = el("button"); x.id = "ss-x"; x.innerHTML = ICONS.close; x.setAttribute("aria-label", "Close");
  x.onclick = () => { hap("tick"); closeSheet(); };
  head.append(pv.box, meta, x);
  const body = el("div"); body.id = "ss-body";
  const row = el("div"); row.id = "ss-row";
  const list = el("div"); list.id = "ss-list";
  const err = el("div"); err.id = "ss-err"; err.hidden = true;
  body.append(row, list, err);
  root.append(el("i", "grab"), head, body);
  document.body.append(scrim, root);
  scrim.onclick = () => closeSheet();
  wireSheetDrag(s, [head, root.querySelector(".grab")]);
  // in from the bottom
  if (reduce()) { root.style.transform = "none"; scrim.style.opacity = 1; }
  else {
    root.classList.add("anim"); scrim.classList.add("anim");
    scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, fill: "forwards" });
    const a = root.animate([{ transform: "translateY(105%)" }, { transform: "none" }], { duration: 360, easing: SPRING, fill: "forwards" });
    a.onfinish = () => { if (sh === s) { root.style.transform = "none"; scrim.style.opacity = 1; a.cancel(); scrim.getAnimations().forEach((q) => q.cancel()); root.classList.remove("anim"); scrim.classList.remove("anim"); } };
  }
  s.renew = setInterval(() => { if (sh === s && ov()) ov().claim("sharesheet", true); }, 20000);
  // It closes itself after 55 s untouched; a touch on it starts the 55 s again (#146: it closed mid-use).
  const autoClose = () => { clearTimeout(s.auto); s.auto = setTimeout(() => { if (sh === s) closeSheet(); }, 55000); };
  autoClose();
  root.addEventListener("pointerdown", autoClose, { passive: true });
  // Placeholder tiles while the targets load, so the sheet does not come up empty (#146).
  for (let n = 0; n < 4; n++) { const b = el("div", "ss-app ss-wait"); b.append(el("span", "ss-ic"), el("span", "", "\u00a0")); row.append(b); }
  console.log("capture: share sheet " + c.id);
  const r = await getj("/api/share/targets?id=" + encodeURIComponent(c.id));
  if (sh !== s) return;
  row.textContent = "";
  if (!r.ok) { err.hidden = false; err.textContent = r.error || "No targets"; return; }
  // One share at a time: a second tap while one is on its way did it twice (#146). The tapped target shows pressed.
  let busy = false;
  const run = async (t, b) => {
    if (busy) return;
    busy = true;
    hap("tap");
    err.hidden = true;
    root.classList.add("ss-busy"); b.classList.add("ss-on");
    const out = await post("/api/share/do", { id: c.id, target: t.id }).catch(() => null);
    busy = false;
    root.classList.remove("ss-busy"); b.classList.remove("ss-on");
    if (sh !== s) return;
    if (!out || out.ok === false) { hap("error"); err.hidden = false; err.textContent = (out && out.error) || "That did not work"; return; }
    closeSheet();
    if (out.message) { hap("success"); pill(out.message); }
  };
  for (const t of r.targets) {
    if (t.kind === "system" && t.id !== "nearby" && t.id !== "agent") {
      const b = el("button", "ss-row");
      b.append(el("span", "", t.label));
      b.insertAdjacentHTML("beforeend", ICONS[t.icon] || "");
      b.onclick = () => run(t, b);
      list.append(b);
      continue;
    }
    const b = el("button", "ss-app");
    const ic = el("span", "ss-ic");
    if (t.id === "nearby" || t.id === "agent") { ic.classList.add("acc"); ic.innerHTML = ICONS[t.icon]; }
    else if (t.kind === "web") {
      if (ICONS[t.icon]) ic.innerHTML = ICONS[t.icon]; else ic.textContent = WEB_LETTER[t.icon] || t.label[0];
      if (WEB_COLORS[t.icon]) { ic.style.background = WEB_COLORS[t.icon]; ic.style.color = "#fff"; }
    } else if (t.id === "browser") ic.innerHTML = ICONS.browser;
    else {
      ic.textContent = t.label[0];
      const u = iconURL(t);
      if (u) { const i = el("img"); i.alt = ""; i.src = u; i.onload = () => { ic.textContent = ""; ic.style.background = "none"; ic.append(i); }; }
    }
    b.append(ic, el("span", "", t.label));
    b.onclick = () => run(t, b);
    row.append(b);
  }
  if (!list.children.length) list.hidden = true;
}
// Drag the sheet down by its head to close it.
function wireSheetDrag(s, handles) {
  let d = null;
  for (const h of handles) {
    h.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      h.setPointerCapture(e.pointerId);
      d = { id: e.pointerId, y: e.clientY, t: performance.now() };
      s.root.classList.add("anim");
    });
    h.addEventListener("pointermove", (e) => {
      if (!d || e.pointerId !== d.id || sh !== s) return;
      s.dragY = Math.max(0, e.clientY - d.y);
      s.root.style.transform = `translateY(${s.dragY}px)`;
    });
    const up = (e) => {
      if (!d || e.pointerId !== d.id || sh !== s) return;
      const v = s.dragY / Math.max(1, performance.now() - d.t);
      d = null;
      if (s.dragY > 90 || (s.dragY > 20 && v > 0.5)) { closeSheet(); return; }
      const from = s.dragY; s.dragY = 0;
      s.root.style.transform = "none";
      s.root.animate([{ transform: `translateY(${from}px)` }, { transform: "none" }], { duration: 240, easing: SPRING }).onfinish = () => s.root.classList.remove("anim");
    };
    h.addEventListener("pointerup", up);
    h.addEventListener("pointercancel", up);
  }
}

function onEvent(ev) {
  if (ev.type === "shot" && ev.name) {
    if (ev.path) picsDir = ev.path.replace(/\/Screenshots\/[^/]+$/, "");
    showThumb(ev.name);
  } else if (ev.type === "shot-hide") dropThumb("now");
  else if (ev.type === "sharesheet" && ev.id) openSheet(ev);
  else if (ev.type === "lock") { dropThumb("now"); closeSheet(true); }
}
if (window.phoneCC) window.phoneCC.onEvent(onEvent);
else window.addEventListener("phonecc", () => window.phoneCC.onEvent(onEvent), { once: true });
