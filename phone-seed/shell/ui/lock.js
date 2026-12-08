// The lock screen page (lock.html), shown by phone-locker.py on the Wayland session lock surface.
// It is the lock part of app.js (clock, notifications, alarm card, media, charge line, swipe up, always-on view)
// with one change that matters: the PIN is checked by the server through PAM (POST /api/seen {pin}), not by a
// hash in the page. While this page is up nothing else on the phone is visible or gets input.
// Host link (phone-locker.py): {op:"unlock"} once the server has said yes, {op:"lock", v}, {op:"lock-drawn", v}.
// Keep the look and the gestures in step with app.js "lock screen" and docs/SHELL.md.

import { applyGlass } from "./glass.js";
import { passcodeEntry } from "./passcode.js";
import { renderClock, CLOCKS, LAYOUTS, CLOCK_DEFAULT, LAYOUT_DEFAULT } from "./clocks.js";
import { createLockEditor } from "./lockedit.js";       // touch and hold the lock: the lock screen editor (board #43)
import { paletteOf } from "./lockpalette.js";             // the clock's tints from the wallpaper (board #43)
import { clock as clockHM, setClock24, is24 } from "./timefmt.js";   // 12 or 24-hour, Settings > Date & time (#150)
import { lookCss, lookMean, lookStill } from "./livewall.js";       // a live wallpaper's still on the lock screen (#628)
import { wallGrid, fitCards, solveLock, solveScore, applyFit, veil, veilBands, paintVeil, veilGradient, VEIL_LEVELS, DIM_LEVELS, levelName, lum as lumY } from "./lockglass.js";
import { initFp, fpStart, fpWake, fpStop, onFpEvent } from "./lock-fp.js";
import { openEmergency, closeEmergency } from "./emergency.js";
import { stackModel, visible, shapeOf as stackShape } from "./notif-stacks.js";   // the shade's stacks, here without the thread level (#294)
import { createMediaCards } from "./mediacard.js";   // the media cards, as the shade draws them (board #50)
import { createHud } from "./hudpill.js";       // the volume and brightness pill, as the overlay shows it (sweep #129)
// No pinch zoom on the lock screen (owner 2026-11-14): the viewport meta is not enough in WebKitGTK; phone-locker.py
// also switches the view's own zoom gesture off (block_pinch). Same as the home page (app.js).
for (const type of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
document.addEventListener("touchmove", (e) => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const setText = (node, s) => { if (node.textContent !== s) node.textContent = s; };
const host = (m) => { try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
const root = document.documentElement;

// ---------- helpers (as in app.js) ----------
let lastTick = 0;
function haptic(pattern) {
  if (pattern === "tick") { const n = performance.now(); if (n - lastTick < 40) return; lastTick = n; }
  try { fetch("/api/haptic", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pattern }) }).catch(() => {}); } catch (e) { /* none */ }
}
let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}
// {ok, status, data}: a refusal (403 wrong PIN, 429 wait) is an answer here, not an exception.
async function call(path, body) {
  const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { /* not JSON */ }
  return { ok: r.ok, status: r.status, data };
}
const api = async (path, body) => { const r = await call(path, body); if (!r.ok) throw new Error(path + " returned " + r.status); return r.data; };
const toMs = (t) => (t < 1e12 ? t * 1000 : t);

class Spring {
  constructor(v, eps) { this.v = v; this.t = v; this.vel = 0; this.eps = eps || 0.01; }
  set(v) { this.v = this.t = v; this.vel = 0; }
  to(t, vel) { this.t = t; if (vel !== undefined) this.vel = vel; }
  get rest() { return Math.abs(this.t - this.v) < this.eps && Math.abs(this.vel) < this.eps * 10; }
  step(dt) {
    const n = Math.max(1, Math.ceil(dt / 0.008)), h = dt / n;
    for (let i = 0; i < n; i++) {
      this.vel += (-400 * (this.v - this.t) - 38 * this.vel) * h;
      this.v += this.vel * h;
    }
    if (this.rest) { this.v = this.t; this.vel = 0; }
  }
}
const rubber = (over, w) => (1 - 1 / (Math.abs(over) / w * 0.55 + 1)) * w * Math.sign(over);

function gesture(elem, h) {
  let g = null;
  const end = (e, cancelled) => {
    if (!g || (e && e.pointerId !== g.id)) return;
    const done = g;
    g = null;
    done.dt = performance.now() - done.t0;
    if (h.end) h.end(done, cancelled);
  };
  elem.addEventListener("pointerdown", (e) => {
    if (g && e.isPrimary && e.pointerId !== g.id) end(null, true);
    if (g || (h.filter && !h.filter(e))) return;
    g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), dx: 0, dy: 0, moved: false, e };
    if (h.start) h.start(g);
  });
  elem.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    g.dx = e.clientX - g.x0;
    g.dy = e.clientY - g.y0;
    g.ts = e.timeStamp;
    if (!g.moved && Math.hypot(g.dx, g.dy) > 8) {
      g.moved = true;
      try { elem.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    if (h.move) h.move(g);
  });
  elem.addEventListener("pointerup", (e) => end(e, false));
  elem.addEventListener("pointercancel", (e) => end(e, true));
}

// ---------- state ----------
const state = { status: null, controls: null };
const lock = $("lock");
let dark = false, aodOn = false, aodNotifs = [], aodTicks = 0, unlocking = false;
// The lock screen editor (lockedit.js, board #43), made further down once the page has what it needs; a stub until then.
let editor = { isOpen: () => false, draft: () => null, refresh() {}, open() {}, close() {} };
const hidden = () => dark || aodOn;

// ---------- appearance: the wallpaper and the text colour on it ----------
// The part of customize.js the lock needs: a colour or image wallpaper (with its dim layer) and white or dark text
// from its brightness. A live wallpaper shows the theme background here (its still frame lives in the home page).
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
function setOnWall(L, dim) {
  const names = ["--on-wall", "--on-wall-dim", "--on-wall-shadow"];
  if (L == null) { for (const n of names) root.style.removeProperty(n); return; }
  const light = L * (1 - dim) < 0.179;
  root.style.setProperty("--on-wall", light ? "#ffffff" : "#111111");
  root.style.setProperty("--on-wall-dim", light ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.62)");
  root.style.setProperty("--on-wall-shadow", light ? "0 1px 2px rgba(0,0,0,0.3)" : "0 0 2px rgba(255,255,255,0.3)");
}
function loadImage(url) {
  return new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = url; });
}
// The lock's look (issue #849): the clock style and the glass level, and the wallpaper as a luminance grid for the
// cards' and the clock's contrast (lockglass.js). Refit after the wallpaper, the notifications or the look change.
let clockId = CLOCK_DEFAULT, glassLevel = 40, wall = null;
function themeWall() {
  const v = getComputedStyle(root).getPropertyValue("--bg").trim();
  const m = v.match(/^#([0-9a-f]{6})$/i);
  const y = m ? lumY(parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)) : 0.02;
  return wallGrid({ color: y }, 0, innerWidth, innerHeight);
}
// Fingerprint keep-out (fingerprint lane, 2026-11-04): nothing of the clock block may cover the sensor and its
// bloom, a circle of radius 120 around 540,2182 on the 1080x2412 panel, kept as the rect x 420..660, y 2062..2302.
// (fp-ui.js will export it as FP_KEEPOUT; until then the same numbers here.) 8 px more for the always-on burn-in shift.
const KEEPOUT = { x: 420, y: 2062, w: 240, h: 240 };
function keepOutRect() {
  const k = innerWidth / 1080;
  return { left: KEEPOUT.x * k, top: KEEPOUT.y * k, right: (KEEPOUT.x + KEEPOUT.w) * k, bottom: (KEEPOUT.y + KEEPOUT.h) * k };
}
// How far up el must go so its box clears the keep-out (0 when it does already). The box is the union of the
// children's boxes (the block itself spans the width).
// The same for a block whose text sits in nested elements (the always-on view: the clock's digits, the icon row): every
// visible leaf counts (owner, 2026-11-07: "make sure no text renders under that fingerprint ui").
function keepOutLiftDeep(el, margin) {
  if (!el) return 0;
  const K = keepOutRect();
  let lift = 0;
  // Everything in the sensor's column must end above the keep-out, also what sits below it now: the lift moves the whole
  // block, and a row under the sensor (the always-on view's icon row, free layout placed low) came up into it.
  for (const c of el.querySelectorAll("*")) {
    if (c.childElementCount && c.tagName !== "svg") continue;
    let r = c.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    // the text too: at a large text size (180 to 200%) the glyphs outgrow a fixed box (the icon row's 26 px circles,
    // "+3") and end a few px below it (#207)
    if (c.firstChild) { const rg = document.createRange(); rg.selectNodeContents(c); const t = rg.getBoundingClientRect(); if (t.height) r = { left: Math.min(r.left, t.left), right: Math.max(r.right, t.right), bottom: Math.max(r.bottom, t.bottom) }; }
    if (r.right > K.left - margin && r.left < K.right + margin && r.bottom > K.top - margin) lift = Math.max(lift, r.bottom - (K.top - margin));
  }
  return Math.ceil(lift);
}
function keepOutLift(el, margin) {
  if (!el) return 0;
  const K = keepOutRect();
  let lift = 0;
  for (const c of el.children) {
    const r = c.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.right > K.left - margin && r.left < K.right + margin && r.bottom > K.top - margin && r.top < K.bottom + margin) lift = Math.max(lift, r.bottom - (K.top - margin));
  }
  return Math.ceil(lift);
}
// Top of the footer's visible lines (charging, agents finished, hint), not the home pill zone.
function footTop() {
  let t = innerHeight;
  for (const c of lock.querySelectorAll(".lock-foot > :not(#lock-indicator)")) {
    if (c.hidden || !(c.textContent || "").trim()) continue;
    const r = c.getBoundingClientRect();
    if (r.height) t = Math.min(t, r.top);
  }
  return t;
}
function keepOut(el) {
  if (!el) return;
  el.style.removeProperty("--keep-lift");
  let lift = keepOutLift(el, 6);
  // The free layout puts the block where the owner dragged it; it also stays above the charging line (ui lane harness
  // 2026-11-06: at y 0.62 the clock sat on "Charging" and the weather under it).
  if (root.dataset.lockLayout === "free") {
    let bottom = 0;
    for (const c of el.children) { const r = c.getBoundingClientRect(); if (r.width && r.height) bottom = Math.max(bottom, r.bottom); }
    lift = Math.max(lift, Math.ceil(bottom - (footTop() - 8)));
  }
  if (lift > 0) el.style.setProperty("--keep-lift", -lift + "px");
}
// Cards that would reach the fingerprint keep-out or the footer fold into the "+N more" line, from the last one up
// (iOS collapses the rest the same way). Ui lane harness 2026-11-06: the hero and depth layouts at 360 px put the
// second card over the sensor. The more line, centred over the sensor's column, has to clear it too.
// The list's room is a real bottom inset, not the footer alone (owner 2026-11-07: "notifications sometimes get cut off
// at bottom on lock screen where the charging and fingerprint reader ui is"): whatever sits under the list in the
// column (the music card, the clock block in the low layout) takes its height first, and the list (min-height 0,
// overflow hidden, fp-ui.css) used to shrink and clip its last card mid-card where the old check never looked. The
// list gets that room as its max-height, whole cards fold, and only a single card taller than the room (a long
// body on a short screen) is clipped, with a fade at the edge (.ln-fade) instead of a hard cut.
function notifsBelow(box) {
  // the in-flow blocks the column draws after the list (flex order, then source order), but the spacer and the foot
  const kids = [...lock.children].map((e, i) => ({ e, i, o: Number(getComputedStyle(e).order) || 0 }));
  kids.sort((a, b) => a.o - b.o || a.i - b.i);
  const at = kids.findIndex((k) => k.e === box);
  let h = 0;
  for (const { e } of kids.slice(at + 1)) {
    if (e.hidden || e.classList.contains("spacer") || e.classList.contains("lock-foot")) continue;
    const cs = getComputedStyle(e);
    if (cs.display === "none" || cs.position === "absolute" || cs.position === "fixed") continue;
    // the low layout's clock block uses margin-top:auto as its spacer: that margin is free space, not room it needs
    const autoTop = e.classList.contains("lock-mid") && root.dataset.lockLayout === "low";
    h += e.offsetHeight + (autoTop ? 0 : parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
  }
  return h;
}
function fitNotifs() {
  // The cards scroll inside the room the column leaves them (owner 2026-11-08: "why not just let user scroll and see them
  // all like android"; it used to fold what did not fit into "+N more"). The room ends at the fingerprint keep-out band
  // or the foot, whichever is higher, less what the column puts under the list; the box is capped there and clips, so
  // nothing scrolls under the sensor. Nothing used here moves with the list's own height, so a refit lands where the
  // last one did.
  const box = $("lock-notifs");
  const rows = [...box.querySelectorAll(".ln")];
  for (const r of rows) r.classList.remove("ln-cut");
  box.classList.remove("ln-fade");
  const K = keepOutRect(), m = 6;
  const limit = Math.min(footTop() - 8, K.top - m) - notifsBelow(box);
  const top = box.getBoundingClientRect().top;
  box.style.removeProperty("padding-top");
  // the shell sizes boxes border-box, so the list's max-height already holds its padding
  const cap = () => { box.style.maxHeight = Math.max(0, Math.floor(limit - top)) + "px"; };
  cap();
  // The list's share of the screen (owner 2026-12-03, the hero layout: "the notifications have a tiny area to scroll, can
  // barely see them"): two and a half cards, or all of them when there are fewer, so the third card's top half says
  // there is more to scroll. Whatever is in the way gives up room for it, the list never does: first the low layout's
  // gap here, then the clock (fitClockHeight, through dataset.over below). Measured from the cards themselves, from
  // the list's rest position, so a refit while scrolled lands where the last one did.
  // Against where the list really ends: the column can end it above its cap (not charging, the foot's empty hint line
  // still takes its row over the keep-out, and the list showed 2.36 cards where the cap said two and a half).
  const edge = () => Math.min(limit, box.getBoundingClientRect().bottom);
  const share = () => {
    if (!rows.length) return 0;
    const last = rows[Math.min(rows.length, 3) - 1].getBoundingClientRect();
    return Math.ceil((rows.length > 2 ? last.top + last.height / 2 : last.bottom) + box.scrollTop - edge());
  };
  // The low layout starts the list 70u under the music card. When that gap is what keeps the list from its share, it
  // gives way, down to 20u and only as far as needed.
  const pad = parseFloat(getComputedStyle(box).paddingTop) || 0, minPad = 20 * (parseFloat(getComputedStyle(lock).getPropertyValue("--u")) || 1);
  if (share() > 0 && pad > minPad + 1) {
    box.style.paddingTop = Math.max(minPad, Math.floor(pad - share()) - 1) + "px";
    cap();
  }
  // The free layout's clock block floats where the owner put it (absolute, out of the column), so the list would run
  // under it (issue #1349: at 200% text, and at 100% with the block high or many cards). The list takes the larger
  // of the room above the block and the room below it: capped above, or starting under it.
  let above = false;
  if (root.dataset.lockLayout === "free") {
    let mt = Infinity, mb = -Infinity;
    for (const c of lock.querySelector(".lock-mid").children) { const r = c.getBoundingClientRect(); if (r.width && r.height) { mt = Math.min(mt, r.top); mb = Math.max(mb, r.bottom); } }
    if (mb > mt) {
      const gap = 12, roomUp = mt - gap - (top + pad), roomDown = limit - (mb + gap);
      if (roomUp >= roomDown) { above = true; box.style.maxHeight = Math.max(0, Math.floor(mt - gap - top)) + "px"; }
      else if (mb + gap > top + pad) { box.style.paddingTop = Math.ceil(mb + gap - top) + "px"; cap(); }
    }
  }
  box.scrollTop = Math.min(box.scrollTop, Math.max(0, box.scrollHeight - box.clientHeight));
  listEdges(box);
  // What showing the card the box cuts would take: fitClockHeight gives up to 15% of the clock for it, so the first
  // screen ends on a whole card where it can (issue #1077); the rest is a scroll away.
  delete box.dataset.need;
  delete box.dataset.over;
  // The list is short of its share (the hero layout's big clock left 44 px, half a card): the clock gives way for the
  // rest (it used to for a 40 px peek only). Not with the free layout's block under the list: a smaller clock there
  // frees nothing above it.
  // Nor in the editor: the cards are hidden there, and the card shows the layout's own clock, not one made small for them.
  const editing = root.classList.contains("lock-editing");
  const short = above || editing ? 0 : share();
  if (editing) return;
  if (short > 0) box.dataset.over = String(short);
  else if (box.scrollTop < 1) {
    const end = edge();
    const cutRow = rows.find((r) => { const b = r.getBoundingClientRect(); return b.bottom > end + 0.5 && b.top < end - 0.5; });
    if (cutRow) box.dataset.need = String(Math.ceil(cutRow.getBoundingClientRect().bottom - end) + 1);
  }
}
// The list scrolls (fitNotifs): fades at an edge with more beyond it. Classes, not a running animation.
function listEdges(box) {
  const can = box.scrollHeight > box.clientHeight + 1;
  // the top fade starts where the first card rests (under the list's top padding), so a scrolled card never shows in
  // the gap under the date and weather lines (ui's review of the scrolled shot)
  box.style.setProperty("--ln-pad", (parseFloat(getComputedStyle(box).paddingTop) || 0) + "px");
  box.classList.toggle("ln-scroll", can);
  box.classList.toggle("ln-fade-t", can && box.scrollTop > 1);
  box.classList.toggle("ln-fade-b", can && box.scrollTop + box.clientHeight < box.scrollHeight - 1);
}
// A clock wider than the screen (the hero and side layouts with a wide style) shrinks to fit, 16 px each side.
function fitClockWidth() {
  const c = $("lock-clock");
  if (!c) return;
  c.style.removeProperty("--clk-scale");
  const r = c.getBoundingClientRect(), room = innerWidth - 32;
  // The digits' own extent: the box stops at the screen's width (max-width 100%) while the digits go on past it, so
  // the box alone said 450 px for a 537 px Thin clock in the hero layout and it stayed cut at both edges (board #43).
  let w = r.width, lo = Infinity, hi = -Infinity;
  for (const k of c.children) { const b = k.getBoundingClientRect(); if (b.width) { lo = Math.min(lo, b.left); hi = Math.max(hi, b.right); } }
  if (hi > lo) w = Math.max(w, hi - lo);
  if (w > room) {
    const cur = parseFloat(getComputedStyle(c).getPropertyValue("--clk-scale")) || 1;
    c.style.setProperty("--clk-scale", String(Math.floor((cur * room / w) * 1000) / 1000));
  }
}
// A clock taller than the column allows shrinks too (the hero layout at 360 px with music playing: the clock block is
// 568 px and the foot was pushed off the screen, its hint into the fingerprint keep-out). Over is what the foot sticks
// out past the bottom plus what the notification list is short of its share, two and a half cards (fitNotifs
// dataset.over). The clock stops at its floor (fitFloor): the passes used to take 45% each, so three of them could
// leave a tenth of a clock.
// Runs right after fitClockWidth in the same frame, so the result is the same on every refit.
// With everything fitting but the list cutting a card, the clock shrinks so that card shows whole, but only when that
// costs it 15% or less of its height (three cards under the hero clock end on the third card, not through it);
// otherwise the card is a scroll away. Once per refit (refit stops after a "card" pass), or each next card took its 15%.
// The floor: about half the layout's clock (k0, after fitClockWidth), and for the big layouts no more than about half of the
// plain clock (0.55), so the hero clock gives as much as the centred one does when music and cards both want room. The free
// layout's clock is where and how the owner set it: it keeps 60%.
// A clock that is small already stays as it is (0.4 of the plain clock or less: the big date layout at 320 px went to
// 14 px digits for a few px of list).
function fitFloor(k0) { return root.dataset.lockLayout === "free" ? 0.6 * k0 : Math.max(Math.min(0.45 * k0, 0.55), Math.min(k0, 0.4)); }
function fitClockHeight(k0) {
  const c = $("lock-clock"), foot = lock.querySelector(".lock-foot"), box = $("lock-notifs");
  if (!c || !foot) return false;
  // the free layout's block floats over the column: it never pushes the foot, and only the list's share shrinks it
  const free = root.dataset.lockLayout === "free";
  let over = (free ? 0 : Math.max(0, foot.getBoundingClientRect().bottom - innerHeight)) + Number(box.dataset.over || 0);
  let card = false;
  if (over < 1 && !free) { over = Number(box.dataset.need || 0); card = true; }
  if (over < 1) return false;
  const h = c.getBoundingClientRect().height;
  if (h < 1) return false;
  const cur = parseFloat(getComputedStyle(c).getPropertyValue("--clk-scale")) || 1;
  const floor = fitFloor(k0 || cur);
  if (card && ((over + 4) / h > 0.15 || cur * (h - over - 4) / h < floor)) return false;
  if (cur <= floor + 0.001) return false;
  const k = Math.max(floor / cur, (h - over - 4) / h);
  // the dynamic layout animates the clock's size (locklayouts.css): a shrink applied through that transition was still
  // the old size on the next pass, so the column stayed too tall (the fingerprint keep-out audit, 2026-11-07). The fit
  // applies at once; refit gives the transition back when no shrink is needed any more.
  c.style.transition = "none";
  c.dataset.fitH = "1";
  c.style.setProperty("--clk-scale", String(Math.floor(cur * k * 1000) / 1000));
  return card ? "card" : "room";
}
let refitT = 0, fitW = null;
// The cards' glass from the wallpaper under each (lockglass.js fitCards). Only the cards the list shows are measured;
// the ones scrolled out take the nearest shown card's look (one family for all) until a scroll brings them in.
const CARD_VARS = ["--ln-bg", "--ln-fg", "--ln-fg2", "--ln-blur", "--ln-sat"];
function fitListCards() {
  if (!fitW) return;
  const box = $("lock-notifs"), nb = box.getBoundingClientRect();
  const rows = [...box.querySelectorAll(".ln")];
  const vis = rows.filter((r) => { const b = r.getBoundingClientRect(); return b.height > 0 && b.bottom > nb.top && b.top < nb.bottom && b.top < innerHeight; });
  fitCards([...vis, ...document.querySelectorAll("#lock .lock-alarm, #lock .lock-act")], fitW, glassLevel);
  const more = box.querySelector(".ln-more"), last = vis[vis.length - 1];
  if (more && last) for (const k of CARD_VARS) more.style.setProperty(k, last.style.getPropertyValue(k));
  // an open stack's line takes the glass of the card under it
  for (const f of box.querySelectorAll(".ln-fold")) { const r = f.nextElementSibling; if (r) for (const k of CARD_VARS) f.style.setProperty(k, r.style.getPropertyValue(k)); }
  for (const r of rows) {
    if (vis.includes(r) || !vis.length) continue;
    const src = r.getBoundingClientRect().top < nb.top ? vis[0] : vis[vis.length - 1];
    for (const k of CARD_VARS) r.style.setProperty(k, src.style.getPropertyValue(k));
    r.classList.toggle("ln-dark", src.classList.contains("ln-dark"));
    r.classList.toggle("ln-shadow", src.classList.contains("ln-shadow"));
  }
}
// The veil (lockglass.js veil): a canvas under #lock with the wallpaper blurred and dimmed in a band from the screen
// edge, made only when colour and shadow alone cannot reach the targets. Cached per wallpaper and text layout.
let veilEl = null, veilKey = "", veilW = null;
function veilCanvas() {
  if (!veilEl) { veilEl = document.createElement("canvas"); veilEl.id = "lock-veil"; veilEl.setAttribute("aria-hidden", "true"); veilEl.hidden = true; document.body.insertBefore(veilEl, lock); }
  return veilEl;
}
function refit() {
  cancelAnimationFrame(refitT);
  refitT = requestAnimationFrame(() => {
    // a clock the last refit shrank stays without its size transition while measured again (fitClockHeight)
    const clk = $("lock-clock"), held = !!(clk && clk.dataset.fitH);
    if (held) clk.style.transition = "none";
    // The editor shows the lock as a small card, a transform on #lock (lockedit.js zoom), and every box read here came
    // back scaled while the screen's width, the keep-out and the foot's limit are not: a 537 px Thin hero clock measured
    // 385 px, "fitted", and left the card at both edges, and the list's share took 0.57 of a clock for cards the editor
    // hides (owner 2026-12-03: "the clock can spill OFF the screen on the lock screen editor"). The fit is measured
    // with the transform off (important: over the zoom's running animation too) and it goes back before anything
    // is drawn, so the card looks as the lock will.
    const zoomed = root.classList.contains("lock-editing");
    const tf = lock.style.getPropertyValue("transform"), tfp = lock.style.getPropertyPriority("transform");
    if (zoomed) lock.style.setProperty("transform", "none", "important");
    fitClockWidth();
    const k0 = clk ? parseFloat(getComputedStyle(clk).getPropertyValue("--clk-scale")) || 1 : 1;
    keepOut($("lock").querySelector(".lock-mid"));
    fitNotifs();
    // the list's shortfall is only known once the foot fits, so measure again (three more passes at most, same frame)
    let shrunk = false;
    for (let i = 0; i < 4; i++) {
      const did = fitClockHeight(k0);
      if (!did) break;
      shrunk = true; keepOut($("lock").querySelector(".lock-mid")); fitNotifs();
      if (did === "card") break;
    }
    if (zoomed) { if (tf) lock.style.setProperty("transform", tf, tfp); else lock.style.removeProperty("transform"); }
    if (held && !shrunk) { delete clk.dataset.fitH; clk.style.removeProperty("transition"); }
    const W0 = wall || themeWall();
    // The clock and the lines with it, and the status bar, charge line and hint: colour from the wallpaper and a soft
    // shadow that follows the letters, no box behind them (lockglass.js solveLock); one family per group.
    const has = (id) => $(id) && (($(id).textContent || "").trim() || $(id).children.length);
    const items = [["lock-clock", "clock", "block"], ["lock-date", "text", "block"], ["lock-weather", "text", "block"],
      ["lock-status", "icons", "status"], ["lock-charge", "text", "charge"], ["lock-hint", "text", "hint"]]
      .filter(([id]) => has(id)).map(([id, kind, group]) => ({ el: $(id), min: kind === "clock" ? 3 : 4.5, kind, group }));
    // the cards' box: a veil band that reaches it covers all of it (lockglass.js veilBands)
    // (the visible part only: the list scrolls inside its box)
    const nb = $("lock-notifs").getBoundingClientRect();
    const shown = [...$("lock-notifs").querySelectorAll(".ln, .ln-more, .ln-fold")].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0 && r.bottom > nb.top && r.top < nb.bottom);
    const list = shown.length ? { top: Math.max(nb.top, Math.min(...shown.map((r) => r.top))), bottom: Math.min(nb.bottom, Math.max(...shown.map((r) => r.bottom))) } : null;
    const key = items.map((i) => { const r = i.el.getBoundingClientRect(); return [i.el.id, r.left, r.top, r.width, r.height].map((v) => (typeof v === "number" ? Math.round(v) : v)).join(","); }).join("|")
      + (list ? "|list," + Math.round(list.top) + "," + Math.round(list.bottom) : "");
    let W = W0, sol = solveLock(items, W0);
    if (!sol.ok) {
      if (veilW && veilKey === key && veilW.base === W0) { W = veilW; sol = solveLock(items, W); }
      else {
        const t0 = performance.now(), bands = veilBands(sol.fits, innerHeight, list), ladder = depthEl ? DIM_LEVELS : VEIL_LEVELS;
        // The level this wallpaper and layout took last time (every lock is a new locker page, #169): the ladder is
        // deterministic for the same pixels and boxes, so the one level is the answer.
        const hk = W0.id ? "lockVeil:" + W0.id + "|" + (depthEl ? "d" : "h") + "|" + key : "";
        let hint = -2, tried = 0;
        try { if (hk) hint = +(localStorage.getItem(hk) ?? -2); } catch (e) {}
        let best = { W: W0, sol, score: solveScore(sol), i: -1 };
        if (hint >= 0 && ladder[hint]) { const Wv = veil(W0, bands, ladder[hint]); tried = 1; best = { W: Wv, sol: solveLock(items, Wv), i: hint }; }
        else if (hint !== -1) {
          // gentlest level that passes; if none does, the one that comes closest (never "the last one tried")
          for (const [i, level] of ladder.entries()) {
            const Wv = veil(W0, bands, level), sv = solveLock(items, Wv), sc = solveScore(sv);
            tried++;
            if (sv.ok) { best = { W: Wv, sol: sv, score: sc, i }; break; }
            if (sc > best.score) best = { W: Wv, sol: sv, score: sc, i };
          }
          try {
            if (hk) {
              // one wallpaper's layouts at a time, 64 at most
              const ks = []; for (let j = 0; j < localStorage.length; j++) { const k = localStorage.key(j); if (k && k.startsWith("lockVeil:")) ks.push(k); }
              const mine = ks.filter((k) => k.startsWith("lockVeil:" + W0.id + "|"));
              for (const k of ks) if (mine.length >= 64 || !mine.includes(k)) localStorage.removeItem(k);
              localStorage.setItem(hk, String(best.i));
            }
          } catch (e) {}
        }
        W = best.W; sol = best.sol;
        if (W !== W0) { W.base = W0; veilW = W; veilKey = key; }
        host({ op: "perf", v: "veil " + (performance.now() - t0).toFixed(1) + " ms, " + tried + " level(s)" + (hint >= -1 ? " (remembered)" : "") + ", " + (W.veil ? levelName(W.veil.level) : "none") });
      }
    }
    for (const f of sol.fits) applyFit(f);
    root.dataset.lockVeil = W.veil ? W.veil.bands.map((b) => b.edge).join(" ") : "";
    root.dataset.lockVeilLevel = W.veil ? levelName(W.veil.level) : "";
    if ((W.veil || veilEl) && (!veilEl || veilEl.fitFor !== W)) { paintVeil(veilCanvas(), W); veilEl.fitFor = W; }   // once per change
    setDepthVeil(W);
    // cards see the wallpaper as drawn, veil included
    fitW = W;
    fitListCards();
  });
}
// Depth (iOS's clock behind the subject): the wallpaper's subject cut out on transparency (/api/wallpaper
// &subject=1, made on the Mac for now) drawn over the clock and under the cards, sized and placed as the wallpaper
// is (cover, centred) and dimmed as it is. A wallpaper without one shows the hero layout instead.
let depthEl = null, depthFor = "";
function setDepth(ap) {
  const wp = ap && ap.wallpaper;
  const file = wp && wp.kind === "image" && wp.file && !(ap.livewall && ap.livewall.look) ? wp.file : "";
  if (!file) { if (depthEl) { depthEl.remove(); depthEl = null; } depthFor = ""; if (ap) root.dataset.lockLayout = "hero"; return; }
  const dim = Math.min(0.6, Math.max(0, Number(wp.dim) || 0));
  const key = file + "|" + dim;
  if (key === depthFor && depthEl) return;
  depthFor = key;
  const url = "/api/wallpaper?subject=1&file=" + encodeURIComponent(file);
  loadImage(url).then(() => {
    if (depthFor !== key) return;
    if (!depthEl) { depthEl = el("div", ""); depthEl.id = "lock-depth"; depthEl.setAttribute("aria-hidden", "true"); lock.querySelector(".lock-mid").after(depthEl); }
    depthEl.dataset.url = url;
    depthEl.style.backgroundImage = 'url("' + url + '")';
    veilKey = "";            // the depth layout veils differently (dim only): fit again now the subject is here
    refit();
    depthEl.style.filter = dim ? "brightness(" + (1 - dim) + ")" : "";
  }).catch(() => { if (depthFor === key) { root.dataset.lockLayout = "hero"; if (depthEl) { depthEl.remove(); depthEl = null; } refit(); } });
}
// The depth subject is drawn over the clock, so it takes the veil's dim too (the veil is dim-only in this layout): the
// gradient painted over the subject's own pixels, masked by the subject's shape.
function setDepthVeil(W) {
  if (!depthEl || !depthEl.dataset.url) return;
  const u = 'url("' + depthEl.dataset.url + '")', g = W && W.veil ? veilGradient(W) : "";
  depthEl.style.backgroundImage = g ? g + ", " + u : u;
  depthEl.style.backgroundSize = g ? W.veil.bands.map(() => "100% 100%").join(", ") + ", cover" : "cover";
  depthEl.style.webkitMaskImage = depthEl.style.maskImage = g ? u : "";
  depthEl.style.webkitMaskSize = depthEl.style.maskSize = g ? "cover" : "";
  depthEl.style.webkitMaskPosition = depthEl.style.maskPosition = g ? "center" : "";
  depthEl.style.webkitMaskRepeat = depthEl.style.maskRepeat = g ? "no-repeat" : "";
}
// Refit when the lock's blocks change size after the fit (the clock's font arriving, the depth cut-out, a
// notification's text wrapping): the fit is for where things are, not where they were (a card in the depth layout
// was fitted before the clock settled and came out at 1.64:1 on the strict measure).
if (typeof ResizeObserver === "function") {
  const ro = new ResizeObserver(() => refit());
  for (const e of [lock.querySelector(".lock-mid"), $("lock-notifs"), lock.querySelector(".lock-foot")]) if (e) ro.observe(e);   // the foot: a two-line hint or the charging line (owner's keep-out audit, 2026-11-07)
}
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => refit());
let liveStill = { key: "", url: null };     // the live look's frame (lookStill) and what it was drawn for
// ---------- the lock's own look: clock style, layout, corners, and board #43's tint, weight and widget row ----------
// savedLook is what /api/appearance has; applyLook draws any look, the saved one or the editor's draft (lockedit.js).
const LOOK_KEYS = ["lockClock", "lockLayout", "lockClockPos", "lockCorners", "lockTint", "lockWeight", "lockWidgets"];
const savedLook = { lockClock: CLOCK_DEFAULT, lockLayout: LAYOUT_DEFAULT, lockClockPos: null, lockCorners: { left: null, right: null }, lockTint: null, lockWeight: null, lockWidgets: [] };
let look = { tint: null, weight: null, widgets: [] }, wallTints = [];
function applyLook(l) {
  const was = clockId;
  if (typeof l.lockClock === "string") clockId = l.lockClock;
  if (l.lockCorners) setCorners(l.lockCorners);   // the corner shortcuts (board #42)
  // Layout (locklayouts.css): where the clock block sits, on the lock and in the always-on view alike.
  // Depth is no longer offered (owner, gallery 4, 2026-11-07: no reliable subject cut-out on the phone yet, tracker item):
  // a phone that still has it stored shows the default layout, as Settings does.
  let layout = (typeof l.lockLayout === "string" && l.lockLayout) || LAYOUT_DEFAULT;
  if (layout === "depth") layout = LAYOUT_DEFAULT;
  root.dataset.lockLayout = layout;
  $("aod").dataset.layout = layout;
  setDepth(null);
  const pos = l.lockClockPos;
  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) { root.style.setProperty("--lock-x", String(pos.x)); root.style.setProperty("--lock-y", String(pos.y)); }
  look = { tint: l.lockTint || null, weight: Number.isFinite(l.lockWeight) ? l.lockWeight : null, widgets: Array.isArray(l.lockWidgets) ? l.lockWidgets : [] };
  applyTint();
  applyWeight();
  renderWidgets();
  if (was !== clockId) tickClock();
}
// The clock's tint (lockedit.css html[data-lock-tint]): a colour, or "wall", the wallpaper's strongest (lockpalette.js).
function applyTint() {
  const accent = getComputedStyle(root).getPropertyValue("--accent").trim();
  const t = look.tint === "wall" ? wallTints[0] || accent : look.tint;
  if (t) { root.dataset.lockTint = look.tint === "wall" ? "wall" : "1"; root.style.setProperty("--lock-tint", t); }
  else { delete root.dataset.lockTint; root.style.removeProperty("--lock-tint"); }
}
// The clock's weight (lockedit.css html[data-lock-weight]): the Geist styles only; the others are fixed-weight fonts.
const WEIGHTED = ["stacked", "classic", "thin", "bold", "mono", "outline"];
const STYLE_WEIGHT = { stacked: 400, classic: 600, thin: 200, bold: 800, mono: 300, outline: 800 };
function applyWeight() {
  if (look.weight && WEIGHTED.includes(clockId)) { root.dataset.lockWeight = "1"; root.style.setProperty("--clk-w", String(look.weight)); }
  else { delete root.dataset.lockWeight; root.style.removeProperty("--clk-w"); }
}
// The wallpaper's tints, from a few pixels of it (any size of RGBA bytes); "wall" follows them.
function setWallTints(px, width) {
  try { wallTints = px ? paletteOf(px, 5, { width }).tints : []; } catch (e) { wallTints = []; }
  applyTint();
}
const hexPx = (h) => new Uint8ClampedArray([parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 255]);
// The widget row under the clock (appearance lockWidgets; lockedit.css .lw): date, weather, battery, next alarm, in the
// owner's order. The editor shows a "+ Add widgets" slot while the row is empty.
let nextAlarm = null, widgetSig = "";
const WEEKDAY = (d) => d.toLocaleDateString([], { weekday: "short" });
function widgetText(id) {
  const s = state.status || {}, d = new Date();
  if (id === "date") return WEEKDAY(d) + " " + d.getDate();
  if (id === "weather") return s.weather ? s.weather.temp + "° " + (s.weather.text || "") : "No weather yet";
  if (id === "battery") return s.battery ? s.battery.capacity + "%" + (s.battery.status === "Charging" ? " charging" : "") : "Battery";
  if (id === "alarm") { const a = alarmWhen(); return a ? a.time + " " + a.day : "No alarm set"; }
  return "";
}
function alarmWhen() {
  const at = nextAlarm && Number(nextAlarm.at);
  if (!at) return null;
  const d = new Date(toMs(at)), now = new Date();
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
  return { time: clockHM(d), day: days === 0 ? "Today" : days === 1 ? "Tomorrow" : WEEKDAY(d), wd: WEEKDAY(d) };
}
function renderWidgets() {
  const box = $("lock-widgets");
  if (!box) return;
  const list = look.widgets, editing = root.classList.contains("lock-editing");
  root.classList.toggle("lw-weather", list.includes("weather"));
  const s = state.status || {}, d = new Date();
  const items = list.map((id) => {
    if (id === "date") return { id, cls: "lw-date", b: String(d.getDate()), small: WEEKDAY(d), label: d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) };
    if (id === "weather") {
      const w = s.weather, txt = (w && w.text) || "";
      const kind = /rain|shower|drizzle|storm|thunder/i.test(txt) ? " rain" : /snow|sleet|ice/i.test(txt) ? " snow" : /cloud|overcast|fog|mist/i.test(txt) ? " cloud" : "";
      return { id, cls: "lw-weather" + kind, ic: true, b: w ? w.temp + "°" : "--", small: txt || "Weather", label: w ? w.temp + " degrees, " + txt : "No weather" };
    }
    if (id === "battery") {
      const b = s.battery, p = b ? b.capacity : 0, chg = !!b && b.status === "Charging";
      return { id, cls: "lw-batt" + (chg ? " chg" : "") + (b && p <= 15 && !chg ? " low" : ""), b: b ? String(p) : "--", small: "%", p, label: b ? "Battery " + p + " percent" + (chg ? ", charging" : "") : "Battery" };
    }
    const a = alarmWhen();
    return { id, cls: "lw-alarm" + (a ? "" : " none"), ic: true, b: a ? a.time : "None", small: a ? (a.day === "Today" ? a.day : a.wd) : "Alarm", label: a ? "Next alarm " + a.time + " " + a.day : "No alarm set" };
  });
  if (editing && !items.length) items.push({ id: "add", cls: "lw-add", b: "+ Add widgets", label: "Add widgets" });
  const sig = JSON.stringify(items);
  if (sig === widgetSig) return;
  widgetSig = sig;
  box.textContent = "";
  for (const it of items) {
    const w = el("div", "lw " + it.cls);
    w.setAttribute("role", "img");
    w.setAttribute("aria-label", it.label);
    if (it.p != null) w.style.setProperty("--p", String(it.p));
    if (it.ic) w.append(el("i", "lw-ic"));
    w.append(el("b", "", it.b));
    if (it.small) w.append(el("small", "", it.small));
    box.append(w);
  }
  box.hidden = !items.length;
  editor.refresh();
}
async function applyWallpaper(ap) {
  // Reduce motion (Settings > Accessibility, /api/appearance reduceMotion; app.js sets the same attribute on the home
  // page): style.css turns CSS transitions off under html[data-rm], and finishUnlock() fades instead of sliding.
  if (ap && typeof ap.reduceMotion === "boolean") { if (ap.reduceMotion) root.dataset.rm = "1"; else delete root.dataset.rm; }
  // Bold text (Settings > Appearance, /api/appearance boldText; style.css draws html[data-bold] with a thin text stroke).
  if (ap) setClock24(ap.clock24);                          // 24-hour time (timefmt.js, #150)
  if (ap && typeof ap.screenReader === "boolean" && window.srSync) window.srSync(ap.screenReader);   // Screen reader (#200, sr-boot.js)
  if (ap && typeof ap.boldText === "boolean") { if (ap.boldText) root.dataset.bold = "1"; else delete root.dataset.bold; refit(); }
  if (ap) { for (const k of LOOK_KEYS) if (ap[k] !== undefined) savedLook[k] = ap[k]; }
  // The editor's draft wins while it is open (an agent or Settings saving meanwhile does not undo the preview).
  applyLook(editor.draft() || savedLook);
  if (ap && Number.isFinite(ap.glass)) glassLevel = ap.glass;
  root.dataset.lockGlass = glassLevel > 0 ? "on" : "off";
  wall = null;
  tickClock();
  // The owner's Glass level, as the home page has it (customize.js): the cards over the wallpaper were the theme's
  // solid ones here, black slabs on the lock screen while the home screen showed them as glass (#21, 2026-11-01).
  if (ap && ap.glass !== undefined) applyGlass(ap.glass);
  const wp = ap && ap.wallpaper, lw = ap && ap.livewall;
  if (lw && lw.look) {
    // A live wallpaper: one frame of the look drawn by its own shader (livewall.js lookStill, aodfix 2026-11-18; the CSS
    // stand-in below drew Rain as thin vertical stripes), read like an image wallpaper for the contrast fit. Drawn
    // again only when the look or the size changes.
    const dpr = window.devicePixelRatio || 1, sk = lw.look + "|" + innerWidth + "x" + innerHeight + "|" + getComputedStyle(root).getPropertyValue("--accent").trim();
    if (liveStill.key !== sk) liveStill = { key: sk, url: lookStill(lw.look, Math.round(innerWidth * dpr), Math.round(innerHeight * dpr)) };
    if (liveStill.url) {
      try {
        const img = await loadImage(liveStill.url);
        root.style.setProperty("--wallpaper", 'url("' + liveStill.url + '")');
        const c = document.createElement("canvas");
        c.width = c.height = 24;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0, 24, 24);
        const px = g.getImageData(0, 0, 24, 24).data;
        setWallTints(px, 24);
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += lum(px[i], px[i + 1], px[i + 2]);
        setOnWall(sum / (px.length / 4), 0);
        wall = wallGrid(img, 0, innerWidth, innerHeight);
        refit();
        return;
      } catch (e) { liveStill.url = null; }
    }
    // No WebGL (issue #628): the lock shows the look's own still (livewall.js lookCss, what the home page
    // draws without WebGL), not the theme background. The contrast fit takes the look's brightest and darkest named
    // colours as the worst case under every text (a gradient cannot be read back from a canvas).
    root.style.setProperty("--wallpaper", lookCss(lw.look));
    setWallTints(new Uint8ClampedArray((lookCss(lw.look).match(/#[0-9a-f]{6}(?![0-9a-f])/gi) || []).flatMap((x) => [...hexPx(x)])));
    const m = lookMean(lw.look), y = lum(parseInt(m.slice(1, 3), 16), parseInt(m.slice(3, 5), 16), parseInt(m.slice(5, 7), 16));
    setOnWall(y, 0);
    wall = wallGrid({ color: y }, 0, innerWidth, innerHeight);
    const ys = [...lookCss(lw.look).matchAll(/#([0-9a-f]{6})\b/gi)].map((h) => lum(parseInt(h[1].slice(0, 2), 16), parseInt(h[1].slice(2, 4), 16), parseInt(h[1].slice(4, 6), 16)));
    if (ys.length) { wall.gmin.fill(Math.min(y, ...ys)); wall.gmax.fill(Math.max(y, ...ys)); }
    refit();
    return;
  }
  if (!wp) { root.style.removeProperty("--wallpaper"); setOnWall(null); setWallTints(null); refit(); return; }
  if (wp.kind === "color" && /^#[0-9a-f]{6}$/i.test(wp.value || "")) {
    root.style.setProperty("--wallpaper", "linear-gradient(" + wp.value + "," + wp.value + ")");
    const h = wp.value;
    setWallTints(hexPx(h));
    const y = lum(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16));
    setOnWall(y, 0);
    wall = wallGrid({ color: y }, 0, innerWidth, innerHeight);
    refit();
    return;
  }
  if (wp.kind !== "image" || !wp.file) return;
  const url = "/api/wallpaper?file=" + encodeURIComponent(wp.file);
  const dim = Math.min(0.6, Math.max(0, Number(wp.dim) || 0));
  const shade = dim ? "linear-gradient(rgba(0,0,0," + dim + "),rgba(0,0,0," + dim + ")), " : "";
  try {
    const img = await loadImage(url);
    root.style.setProperty("--wallpaper", shade + 'url("' + url + '")');
    const c = document.createElement("canvas");
    c.width = c.height = 24;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, 24, 24);
    const px = g.getImageData(0, 0, 24, 24).data;
    setWallTints(px, 24);                            // the clock's tints from the wallpaper (board #43)
    let sum = 0;
    for (let i = 0; i < px.length; i += 4) sum += lum(px[i], px[i + 1], px[i + 2]);
    setOnWall(sum / (px.length / 4), dim);
    wall = wallGrid(img, dim, innerWidth, innerHeight);
  } catch (e) { setOnWall(null); setWallTints(null); }
  refit();
}

// ---------- status bar icons (as app.js statusIcons) ----------
const SB = {
  bars: '<svg class="bars" viewBox="0 0 17 12"><rect x="0" y="8" width="3" height="4" rx="1"/><rect x="4.6" y="5.5" width="3" height="6.5" rx="1"/><rect x="9.2" y="3" width="3" height="9" rx="1"/><rect x="13.8" y="0" width="3" height="12" rx="1"/></svg>',
  wifi: (lv, cls) => '<svg class="wifi l' + lv + cls + '" viewBox="0 0 16 13"><path class="a3" d="M1 4.6a10 10 0 0 1 14 0"/><path class="a2" d="M3.3 7a6.6 6.6 0 0 1 9.4 0"/><path class="a1" d="M5.6 9.3a3.3 3.3 0 0 1 4.8 0"/><circle cx="8" cy="11.6" r="1.1"/></svg>',
  bt: (cls) => '<svg class="bt' + cls + '" viewBox="0 0 24 24"><path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/></svg>',
  moon: '<svg class="moon" viewBox="0 0 24 24"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg>',
  pin: '<svg class="pin" viewBox="0 0 24 24"><path d="M12 22s7-6.5 7-12a7 7 0 0 0-14 0c0 5.5 7 12 7 12zm0-9.2a2.8 2.8 0 1 1 0-5.6 2.8 2.8 0 0 1 0 5.6z"/></svg>',
  bolt: '<svg class="bolt" viewBox="0 0 24 24"><path d="M13.5 1.5L4.5 14h6l-1 8.5 9-12.5h-6z"/></svg>',
};
const wifiLevel = (sig) => (sig >= 66 ? 3 : sig >= 40 ? 2 : sig >= 15 ? 1 : 0);
function statusIcons(s, c) {
  let h = "";
  if (c && c.dnd) h += SB.moon;
  if (s.location && s.location.active) h += SB.pin;
  // no Bluetooth icon in the status row, as on most phones (owner, board #87); the control center still shows it
  // Mobile network (shell/cellular.mjs, modem2): bars by signal and the network type, only with a SIM in (none: nothing)
  if (c && c.cellular && c.cellular.on) h += (c.cellular.tech && !(c.wifi && c.wifi.ssid) ? '<span class="sb-tech">' + c.cellular.tech + "</span>" : "")
    + SB.bars.replace('class="bars"', 'class="bars l' + (c.cellular.bars | 0) + (c.cellular.sim === false || c.cellular.simState === "pin" || c.cellular.simState === "puk" ? " nosim" : "") + '"');
  const wifiOn = c && c.wifi ? c.wifi.on !== false : true;
  if (wifiOn) h += s.wifi ? SB.wifi(wifiLevel(s.wifi.signal), "") : SB.wifi(0, " off");
  const b = s.battery;
  if (b) {
    const chg = b.status === "Charging";
    const low = b.capacity <= 15 && !chg;
    h += '<span class="pct" data-part="battery-percent">' + b.capacity + '</span><div data-part="battery" class="batt' + (low ? " low" : "") + (chg ? " chg" : "") + '"><div style="width:' + Math.max(4, b.capacity) + '%"></div>' + (chg ? SB.bolt : "") + "</div>";
  }
  return h;
}
let sbHtml = "";
function renderStatus() {
  const s = state.status || {};
  const html = statusIcons(s, state.controls);
  if (html !== sbHtml) { sbHtml = html; $("lock-status").innerHTML = html; }
  const w = s.weather;
  $("lock-weather").textContent = w ? w.temp + "° " + (w.text || "") : "";
  const n = s.unseen || 0;
  $("lock-unseen").hidden = n < 1;
  $("lock-unseen").lastChild.textContent = n + (n === 1 ? " agent" : " agents") + " finished while locked";
  renderCharge();
  renderCorners();
  renderWidgets();
}
let chargeSig = "";
function renderCharge() {
  const b = state.status && state.status.battery;
  const plugged = !!b && (b.status === "Charging" || b.status === "Full");
  const text = plugged ? (b.status === "Full" ? "Fully charged" : "Charging") + " · " + b.capacity + "%" : "";
  if (text === chargeSig) return;
  chargeSig = text;
  const box = $("lock-charge");
  box.hidden = !plugged;
  box.textContent = "";
  if (plugged) { const i = el("span", "ico"); i.innerHTML = SB.bolt; box.append(i, el("span", "", text)); }
}

// ---------- clock ----------
// The compact layout draws every style on one line ("2:45 Tuesday, November 17"), and so does the big date layout
// (status: "2:45" over the date): the stacked style's 12-hour "02" is for two rows, so one line drops the leading 0, as
// the status bar does (lockpolish 2026-11-17). 24-hour keeps it.
function oneLineHour(c) {
  const hEl = c && c.querySelector(".h");
  if (!hEl || is24()) return;
  const t = hEl.textContent, n = String(+t);
  const want = ["compact", "status"].includes(root.dataset.lockLayout) || !c.classList.contains("clk-stacked") ? n : n.padStart(2, "0");
  if (n !== "NaN" && t !== want) hEl.textContent = want;
}
let clockTimer = 0;
function tickClock() {
  clearTimeout(clockTimer);
  // Dark (panel off, no always-on view): nothing may draw (#130 item 4). wake() and showAod() start it again.
  if (dark && !aodOn) { clockTimer = 0; return; }
  const d = new Date();
  const hm = clockHM(d);
  renderClock($("lock-clock"), d, clockId);
  oneLineHour($("lock-clock"));
  setText($("lock-date"), d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }));
  renderWidgets();                                 // the date widget and the next alarm's day
  if (aodOn) {
    renderAod(hm, d);
    if (++aodTicks % 5 === 0) pollStatus().then(() => renderAod(hm, d));
  }
  clockTimer = setTimeout(tickClock, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50);
}
document.addEventListener("clock24", () => tickClock());   // the 24-hour setting changed: redraw now (timefmt.js)

// ---------- status polling ----------
let pollTimer = 0;
async function pollStatus() {
  try { state.status = await api("/api/status"); } catch (e) { return null; }
  renderStatus();
  const s = state.status;
  applyHint();
  // The server unlocked without us (an old client with no PIN, root removing the flag): let the session lock go.
  if (!s.locked && !unlocking) finishUnlock();     // flies off, then {op:"unlock"} (#233: no cut to a stale home frame)
  return s;
}
async function pollControls() {
  try { state.controls = await api("/api/controls"); } catch (e) { return null; }
  renderStatus();
  return state.controls;
}
function schedulePoll() {
  clearTimeout(pollTimer);
  if (hidden()) return;
  pollTimer = setTimeout(async () => { await pollStatus(); await pollControls(); schedulePoll(); }, 30000);
}

// ---------- fingerprint (lock-fp.js: the ring, the touch, the match and miss animations; docs/SECURITY.md) ----------
// Wired below, after the lock's own functions exist: initFp({...}).

// ---------- hint line (what unlocks) ----------
function applyHint() {
  const s = state.status;
  setText($("lock-hint"), s && s.pin && s.pin.set ? "" : "");
}

// ---------- lock screen: swipe up, PIN, unlock ----------
const lockSp = new Spring(0, 0.5);
let lockRaf = 0, lockLast = 0, lockOnRest = null, lockPin = null;
function lockFrame(now) {
  lockRaf = 0;
  const dt = Math.min(0.033, Math.max(0.001, (now - lockLast) / 1000));
  lockLast = now;
  lockSp.step(dt);
  setLockY(lockSp.v);
  if (!lockSp.rest) { lockRaf = requestAnimationFrame(lockFrame); return; }
  lock.classList.remove("drag");
  lock.style.willChange = "";
  if (lockSp.t === 0) { lock.style.transform = ""; if (depthEl) depthEl.style.transform = ""; }
  const f = lockOnRest;
  lockOnRest = null;
  if (f) f();
}
// The lock block moves with the swipe; the wallpaper does not, so the depth layout's subject (#lock-depth, inside
// #lock to sit between the clock and the cards) moves back by the same amount and stays on the wallpaper.
function setLockY(v) {
  lock.style.transform = "translate3d(0," + v + "px,0)";
  if (depthEl) depthEl.style.transform = "translate3d(0," + -v + "px,0)";
}
function lockAnimate(target, vel, onRest) {
  lockSp.to(target, vel);
  lockOnRest = onRest || null;
  lock.classList.add("drag");
  lock.style.willChange = "transform";
  if (!lockRaf) { lockLast = performance.now(); lockRaf = requestAnimationFrame(lockFrame); }
}
function lockReset() {
  cancelAnimationFrame(lockRaf);
  lockRaf = 0;
  lockOnRest = null;
  lockSp.set(0);
  lock.style.transform = "";
  if (depthEl) depthEl.style.transform = "";
  lock.style.willChange = "";
  lock.classList.remove("drag");
}
// Two rAFs after a change the frame is on the panel: bin/aod and bin/power-key raise the brightness then.
function tellDrawn(v) {
  requestAnimationFrame(() => requestAnimationFrame(() => host({ op: "lock-drawn", v })));
}
// What still animates on the lock page. The page must reach 0 frames before the panel goes off: a fresh lock page
// drawing about 40 frames/s on the GPU right up to the display's runtime suspend was in the 23:57 whole-system hang
// (Agent 30's trace, 2026-11-07), and GPU work at a moment of change is common to all four hangs. Anything still
// running where nothing should goes to the journal as "locker: perf anims <when>: ...", so the source has a name.
function runningAnims() {
  return document.getAnimations().filter((a) => a.playState === "running").slice(0, 8).map((a) => {
    const t = a.effect && a.effect.target, pe = (a.effect && a.effect.pseudoElement) || "";
    const who = t ? (t.id ? "#" + t.id : t.tagName.toLowerCase() + (t.classList[0] ? "." + t.classList[0] : "")) : "?";
    return (a.animationName || a.transitionProperty || a.id || "anim") + "@" + who + pe;
  });
}
function reportAnims(when) {
  const r = runningAnims();
  if (r.length || lockRaf || perf.raf) host({ op: "perf", v: "anims " + when + ": " + (r.join(" ") || "none") + (lockRaf ? " raf:spring" : "") + (perf.raf ? " raf:perf" : "") });
}
// The screen is dark: nothing on the page may draw. Every CSS animation and transition is taken off (lock.css
// html.quiet) and the frame probe stops; a touch or the always-on view gives them back.
function quiet(on) {
  root.classList.toggle("quiet", on);
  if (on) editor.close(true);
  if (on) listStop();
  if (on && perf.raf) { cancelAnimationFrame(perf.raf); perf.raf = 0; }
}
let litT = 0;
function litCheck() { clearTimeout(litT); litT = setTimeout(() => { if (!hidden()) reportAnims("lit 5s"); }, 5000); }
function showLock() {
  lockReset();
  closePin();
  editor.close(true);           // the power key (or a relock) ends an edit unsaved
  lock.classList.remove("leaving");
  lock.style.transition = "";
  for (const a of lock.getAnimations()) a.cancel();    // a Reduce motion fade left at opacity 0
  lock.classList.add("show");
  lock.setAttribute("aria-hidden", "false");
  root.classList.add("boot-lock");        // style.css: shown at once, no slide
  host({ op: "lock", v: true });
  tickClock();
  lockRefresh();
  api("/api/alarms").then((r) => { lockAlarm(r && r.ringing); nextAlarm = (r && r.next) || null; renderWidgets(); }).catch(() => {});
  api("/api/calls").then(lockCall).catch(() => {});
  api("/api/activities").then((r) => lockActivities(r && r.items)).catch(() => {});
  litCheck();
}
let lockVh = window.innerHeight || 1005;
window.addEventListener("resize", () => { lockVh = window.innerHeight || lockVh; });
function finishUnlock() {
  unlocking = true;
  editor.close(true);           // a finger matched (or the server unlocked) mid-edit: unsaved, as a Cancel
  lockCamClose("unlock");
  closeEmergency();
  if (openAfter) { const app = openAfter; openAfter = ""; openWhenUnlocked(app); }     // the camera button
  fpStop();
  if (lockPin) { perfReport(); const pane = $("lock-pin"); pane.classList.remove("in"); lockPin.destroy(); lockPin = null; clearInterval(pinClock); }
  // The server said yes: the lock goes on up from where the finger left it (it snapped back to the top first, then
  // faded to a black page for 140 ms, #21 2026-11-01) and slides off the top over the still wallpaper (lock.css), the
  // home screen's own, then the session lock goes. Nothing but this surface is on screen until then.
  cancelAnimationFrame(lockRaf);
  lockRaf = 0;
  lockOnRest = null;
  lock.classList.remove("drag");
  const H = lockVh || window.innerHeight;
  const rm = root.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (rm) {
    // Reduce motion: no slide, a short fade where it stands (WAAPI, since style.css turns CSS transitions off).
    lock.classList.add("leaving");
    lock.animate([{ opacity: 1 }, { opacity: 0 }], { duration: UNLOCK_RM_MS, easing: "ease-out", fill: "forwards" });
    setTimeout(() => {
      lock.style.transform = "translate3d(0," + -H + "px,0)";     // out of the way once invisible
      closeSheet(); host({ op: "unlock" });
    }, UNLOCK_RM_MS);
    return;
  }
  // The fly-off keeps the finger's speed (iOS). T = 2.25 * distance left / speed, clamped to 260..380 ms (a hard flick
  // the quickest; a tap on the indicator or a slow drag, with no speed to keep, the slowest). The curve's first control
  // point sets its starting slope y1/x1 = speed * T / distance, so the first frames move as fast as the finger did
  // even where the clamp made T shorter than the speed asks; the end eases out as before (0, 1).
  // Before (ui lane motion audit 2026-11-06): a fixed 200 ms, 13 px/ms first frames after a 1.9 px/ms lift.
  const y = lockSp.v;
  const left = Math.max(1, H + y);
  const v = Math.max(Math.abs(Math.min(0, unlockVy)), 1.5);       // px/ms, upward only
  const T = Math.round(Math.min(380, Math.max(260, 2.25 * left / v)));
  const y1 = Math.min(1, 0.32 * v * T / left).toFixed(3);
  unlockVy = 0;
  // Transform only, no fade (lock.css #lock.leaving): opacity below 1 on this moving layer, whose glass cards are
  // composited children, makes WebKit paint it through an offscreen surface sized to its on-screen part (#169, 2026-11-21).
  lock.style.willChange = "transform";
  lock.style.transition = "none";
  lock.classList.add("leaving");
  lock.animate([{ transform: "translate3d(0," + y + "px,0)" }, { transform: "translate3d(0," + -H + "px,0)" }],
    { duration: T, easing: "cubic-bezier(0.32, " + y1 + ", 0, 1)", fill: "forwards" });
  setTimeout(() => { lock.style.transform = "translate3d(0," + -H + "px,0)"; closeSheet(); host({ op: "unlock" }); }, T);
}
const UNLOCK_RM_MS = 180;     // Reduce motion fade
// The server unlocked and this page did not ask (the API, a finger matched elsewhere): phone-locker calls this when the
// lock flag goes, so the lock flies off here too and says {op:"unlock"} at the end; phone-locker lets go 450 ms after
// the flag at the latest (#233). A page already flying off ignores it.
window.__serverUnlocked = () => { if (!unlocking) finishUnlock(); };
let openAfter = "";           // what to open once the server has unlocked: an app id (the camera button) or a navigate body (lock taps)
let unlockVy = 0;             // px/ms at the lift of the swipe that asked to unlock (negative = up); 0 for a tap or the PIN
// With no PIN, a swipe unlocks: the server is told and the lock goes. With a PIN the keypad opens and the PIN
// goes to the server, which checks it with PAM and answers 200, 403 (wrong) or 429 (wait).
async function plainUnlock() {
  const r = await call("/api/seen", {});
  if (r.ok) { finishUnlock(); return; }
  if (r.status === 403 || r.status === 429) { openPin(); return; }
  openAfter = "";
  lockAnimate(0, 0);
  toast("Could not unlock, try again");
}
function requestUnlock() {
  editor.close(true);
  const pin = state.status && state.status.pin;
  // The lock stays where the finger left it while the pane fades in over it and its parts fade under it (passcode.css
  // #lock.pin-open), so nothing both moves and fades: that drew new offscreen textures every frame, 15-35 ms frames and
  // ~200 MB at every swipe to the keypad at 120 Hz (#169, 2026-11-21). closePin puts it back while it is unseen.
  if (pin && pin.set) { openPin(); return; }
  plainUnlock();
}
// The passcode pane (passcode.js, docs/SECURITY.md "Passcode"): the keypad for a digit passcode (it submits at the
// last digit, the length comes from the server), the letter keyboard for an alphanumeric one. The passcode goes to
// the server in POST /api/seen and nowhere else; the server asks phone-pin (PAM). Answers: 200 unlocked, 403 wrong
// (retryMs when a wait starts), 429 still waiting, 503 the check is down (fail closed).
let pinClock = 0;
// Frame times of the passcode pane (task #45: keep it 120 Hz smooth): rAF gaps for 700 ms after the pane opens and
// 350 ms after each key, one journal line from phone-locker at close ("perf pane ..."). Costs nothing between.
const perf = { gaps: [], until: 0, raf: 0, last: 0, presses: 0, t0: 0, long: [], lastEv: "" };
let busySent = 0;
function perfWatch(ms) {
  perf.until = Math.max(perf.until, performance.now() + ms);
  // The panel drops to 60 Hz on a still screen; ask phone-idled for the full rate while the pane moves.
  if (performance.now() - busySent > 400) { busySent = performance.now(); host({ op: "refresh-busy", secs: Math.max(0.8, ms / 1000 + 0.3) }); }
  if (perf.raf) return;
  perf.last = 0;
  const f = (now) => {
    if (perf.last) {
      const g = now - perf.last;
      perf.gaps.push(g);
      if (g > 20 && perf.long.length < 6) {
        // which server events landed inside the gap (#169: stalls of 140 to 500 ms under a swipe, cause unknown)
        const inGap = g > 60 ? recentEvs.filter((x) => x[1] > now - g - 20).map((x) => x[0]) : [];
        perf.long.push(Math.round(g) + "@" + Math.round(now - perf.t0) + (perf.lastEv ? "/" + perf.lastEv : "") + (inGap.length ? "[" + inGap.join(",") + "]" : ""));
      }
    }
    perf.last = now;
    perf.raf = now < perf.until ? requestAnimationFrame(f) : 0;
  };
  perf.raf = requestAnimationFrame(f);
}
function perfReport() {
  const g = perf.gaps.slice().sort((a, b) => a - b);
  if (g.length > 5) {
    const q = (x) => g[Math.min(g.length - 1, Math.floor(g.length * x))].toFixed(1);
    host({ op: "perf", v: "pane frames " + g.length + " p50 " + q(0.5) + " p95 " + q(0.95) + " max " + g[g.length - 1].toFixed(1) + " ms over " + (8.4 * 1.5).toFixed(1) + ": " + g.filter((x) => x > 12.6).length + " (presses " + perf.presses + ") long " + (perf.long.join(" ") || "none") });
  }
  perf.gaps = [];
  perf.presses = 0;
  perf.long = [];
}
// Warm-up (2026-11-04): the first pane of a page cost a 59 ms frame at 120 Hz (styles of 12 keys, the key art's
// masks, the blurred layer). Build one, invisible, once the page is idle, let it draw twice, then drop it.
let warmed = false;
function warmPin() {
  const pin = state.status && state.status.pin;
  if (warmed || lockPin || !pin || !pin.set || aodOn) return;
  warmed = true;
  const pane = el("div", "pc-pane in " + (pin.kind === "text" ? "text" : "digits"));
  pane.id = "pc-warm";
  pane.style.cssText = "opacity:0.003;pointer-events:none;z-index:-5";
  pane.setAttribute("aria-hidden", "true");
  const e = passcodeEntry({ kind: pin.kind === "text" ? "text" : "digits", len: pin.len || 6, look: "lock", title: "", onSubmit: async () => true });
  pane.append(e.el);
  document.body.append(pane);
  // the wrong-passcode look too (its first shake cost an 80 ms frame): red dots, the line under the title, a key lit
  const d = e.el.querySelector(".pc-dots");
  if (d) d.classList.add("shake");
  e.set(null, "Wrong passcode");
  const k = e.el.querySelector(".pc-key, .pc-k");
  if (k) k.classList.add("down");
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => { e.destroy(); pane.remove(); })));
}
async function openPin() {
  if (lockPin) return;
  const pane = $("lock-pin");
  const pin = (state.status && state.status.pin) || {};
  const kind = pin.kind === "text" ? "text" : pin.kind === "digits" || pin.len ? "digits" : "text";
  const word = kind === "text" ? "passcode" : "passcode";
  lockPin = passcodeEntry({
    kind, len: pin.len || 6, look: "lock", title: "Enter Passcode", haptic: (p) => { if (p === "tick") { perf.presses++; perfWatch(350); } perf.lastEv = p + perf.presses; haptic(p); },
    left: { label: "Emergency", fn: emergency },
    cancelLabel: "Cancel", onCancel: closePin, submitLabel: "Unlock",
    onSubmit: async (code) => {
      const r = await call("/api/seen", { pin: code });
      if (r.ok) { if (lockPin) lockPin.unlocked(); haptic("success"); finishUnlock(); return true; }   // the pane may have closed meanwhile
      const wait = Math.ceil(((r.data && r.data.retryMs) || 0) / 1000);
      perfWatch(600);                                   // the shake
      setTimeout(perfReport, 650);
      if (r.status === 503) return "Passcode check unavailable";
      const fails = (r.data && r.data.fails) || 0;
      const note = r.status === 429 ? "Too many tries" : "Wrong " + word;
      if (wait > 0) return { error: note, wait };
      const left = 4 - fails;
      return left > 0 && fails >= 2 ? note + " · " + left + (left === 1 ? " try" : " tries") + " before a wait" : note;
    },
  });
  pane.className = "pc-pane " + kind;
  pane.textContent = "";
  const time = el("div", "pc-time");
  const tick = () => setText(time, clockHM(new Date()));
  tick();
  clearInterval(pinClock);
  pinClock = setInterval(tick, 5000);
  pane.append(time, lockPin.el);
  // The confirm mark (passcode.css .pc-mark, docs/SECURITY.md C1): the owner's word, so a look-alike lock screen an
  // app draws gives itself away. GET /api/lock/mark answers only while locked (423 otherwise; a server without the
  // route answers 404: no mark). Never in /api/status, which any token holder can read while the phone is open.
  api("/api/lock/mark").then((r) => {
    const w = r && typeof r.mark === "string" ? r.mark.slice(0, 24) : "";
    if (!w || !lockPin || pane.querySelector(".pc-mark")) return;
    const m = el("div", "pc-mark pc-mark-lock");
    m.append(el("span", "pc-mark-l", "Your mark"), el("b", "", w));
    time.after(m);
  }).catch(() => { /* no mark */ });
  pane.hidden = false;
  lock.classList.add("pin-open");
  requestAnimationFrame(() => requestAnimationFrame(() => pane.classList.add("in")));
  perf.t0 = performance.now();
  perf.lastEv = "open";
  perfWatch(700);
  // A wait from earlier tries (kept across restarts and reboots) shows at once.
  try {
    const sec = await api("/api/security");
    if (lockPin && sec.pin && sec.pin.retryMs > 0) lockPin.lockout(Math.ceil(sec.pin.retryMs / 1000), "Too many tries");
  } catch (e) { /* the keys work without it */ }
}
function closePin() {
  openAfter = "";                                // Cancel (or a relock) drops the camera button's request
  if (!lockPin) return;
  perfReport();
  lockPin.destroy();
  lockPin = null;
  clearInterval(pinClock);
  const pane = $("lock-pin");
  pane.classList.remove("in");
  if (!unlocking) lockReset();                   // back at the top while its parts are still faded out (requestUnlock)
  lock.classList.remove("pin-open");
  closeSheet();
  setTimeout(() => { if (!lockPin) { pane.hidden = true; pane.textContent = ""; } }, 180);
}
// Emergency: this phone has no SIM, so it cannot call emergency services. Say so plainly instead of a dialer that
// would not work. Nothing behind the lock is shown or reachable from here.
let sheet = null;
function closeSheet() { if (!sheet) return; const s = sheet; sheet = null; s.classList.remove("in"); setTimeout(() => s.remove(), 300); }
// Emergency (board #66): the shared Emergency screen (emergency.js): no calls on this phone said first, the Medical ID
// when the owner allows it on the lock screen, emergency contacts' numbers, a fresh position, the flashlight and SOS.
function emergency() { openEmergency({ haptic, toast }); }
// Swipe a notification sideways to dismiss it, as on Android's lock screen (owner 2026-10-29). The lock's own gesture
// has the finger: a first move that is mostly sideways on a card makes it that card's drag instead of the swipe up.
// Past 40% of the card's width (or a flick) it slides out, the gap closes, and notifyd dismisses it.
const LN_FAR = 0.4;
// One style write per frame (pointer events come faster than frames) and the panel held at 120 Hz while the finger
// moves, as the shade's cards do (board #50). A playing media card follows at a third and springs back.
let lnRaf = 0, lnPend = null;
function lnPaint() { lnRaf = 0; if (!lnPend) return; const { row, x, op } = lnPend; lnPend = null; row.style.transform = "translate3d(" + x + "px,0,0)"; row.style.opacity = op; }
const lnStays = (row) => !!(row._m && row._m.playing);
function lnMove(g) {
  const row = g.row, dx = g.dx - g.xslop, w = row.offsetWidth || 1, stay = lnStays(row);
  const x = stay ? Math.sign(dx) * w * 0.35 * (1 - Math.exp(-Math.abs(dx) / w)) : dx;
  const now = performance.now();
  if (g.lt != null && now - g.lt > 4) { const v = (g.dx - g.lx) / (now - g.lt); g.vx = g.vx == null ? v : g.vx * 0.4 + v * 0.6; }
  g.lx = g.dx; g.lt = now;
  perfWatch(600);
  lnPend = { row, x, op: stay ? "1" : String(1 - Math.min(0.75, Math.abs(x) / w)) };
  if (!lnRaf) lnRaf = requestAnimationFrame(lnPaint);
  const far = !stay && Math.abs(x) > w * LN_FAR;
  if (far !== !!g.far) { g.far = far; haptic("tick"); }
}
function lnEnd(g, cancelled) {
  const row = g.row, x = g.dx - g.xslop, w = row.offsetWidth || 1;
  if (lnRaf) { cancelAnimationFrame(lnRaf); lnRaf = 0; }
  lnPaint();
  const vx = g.vx != null ? g.vx : g.dt > 0 ? g.dx / g.dt : 0;
  const flick = Math.abs(vx) > 0.6 && Math.abs(x) > 40 && Math.sign(vx) === Math.sign(x);
  row.classList.remove("drag");
  if (row._m) { lnMediaEnd(row, x, w, flick, cancelled); return; }
  if (cancelled || !row._n || !(Math.abs(x) > w * LN_FAR || flick)) {
    row.style.transform = "";
    row.style.opacity = "";
    return;
  }
  const dir = Math.sign(x) || 1;
  row.classList.add("leaving");
  row.style.transform = "translate3d(" + dir * 110 + "%,0,0)";
  row.style.opacity = "0";
  row.style.maxHeight = row.offsetHeight + "px";
  setTimeout(() => requestAnimationFrame(() => row.classList.add("gone")), 160);
  setTimeout(() => { row.remove(); lastNotifSig = ""; }, 420);
  // a collapsed stack goes whole (its ids: one that arrives meanwhile stays), as in the shade (#294)
  if (row._stack) { lockItems = lockItems.filter((n) => !row._stack.ids.includes(n.id)); api("/api/notifications/clear", { ids: row._stack.ids }).catch(() => {}); }
  else { lockItems = lockItems.filter((n) => n.id !== row._n.id); api("/api/notifications/dismiss", { id: row._n.id }).catch(() => {}); }
}
// A media card's release: a paused card past 40% (or flicked) flies out from where it was let go and the server stops
// its player; a playing one springs back (board #50).
function lnMediaEnd(row, x, w, flick, cancelled) {
  const m = row._m;
  if (cancelled || lnStays(row) || !(Math.abs(x) > w * LN_FAR || flick)) {
    row.style.transform = "";
    row.style.opacity = "";
    if (!cancelled && lnStays(row) && Math.abs(x) > w * 0.2) haptic("tick");
    return;
  }
  haptic("tick");
  lockCards.forget(row);
  const dir = Math.sign(x) || 1;
  row.style.transition = "transform 180ms cubic-bezier(0.22, 0.9, 0.32, 1), opacity 180ms linear";
  row.style.transform = "translate3d(" + dir * w * 1.08 + "px,0,0)";
  row.style.opacity = "0";
  if (state.controls) { state.controls.players = (state.controls.players || []).filter((p) => p.player !== m.player); state.controls.media = state.controls.players[0] || null; }
  call("/api/controls/media", { action: "dismiss", player: m.player }).then((r) => { if (!r || !r.ok) lockMedia(); }).catch(() => lockMedia());
  setTimeout(() => { lockCards.gone(row); refit(); }, 190);
}
// The list's scroll (gesture axis "s"): follows the finger, then a short fling that slows to a stop at about 0.95 a
// frame; nothing runs once it stops or the screen goes dark (quiet), and the cards' glass refits where they landed.
let listRaf = 0, listFitT = 0;
function listStop() { if (listRaf) { cancelAnimationFrame(listRaf); listRaf = 0; } }
function listMove(g) {
  const now = performance.now();
  g.samples.push([now, g.dy]);
  while (g.samples.length > 2 && now - g.samples[0][0] > 80) g.samples.shift();
  g.list.scrollTop = g.st0 - (g.dy - g.sslop);
  listEdges(g.list);
}
function listSettled(box) {
  listEdges(box);
  clearTimeout(listFitT);
  listFitT = setTimeout(() => { if (!hidden()) fitListCards(); }, 120);
}
function listEnd(g, cancelled) {
  const box = g.list, first = g.samples[0], last = g.samples[g.samples.length - 1];
  const fresh = performance.now() - last[0] < 80;
  let v = !cancelled && fresh && last[0] > first[0] ? -(last[1] - first[1]) / (last[0] - first[0]) : 0;    // px/ms, + scrolls down
  if (Math.abs(v) < 0.1) { listSettled(box); return; }
  let t = performance.now();
  const step = (now) => {
    const dt = Math.min(32, now - t); t = now;
    const before = box.scrollTop;
    box.scrollTop = before + v * dt;
    v *= Math.pow(0.95, dt / 16.7);
    listEdges(box);
    if (Math.abs(v) < 0.03 || box.scrollTop === before) { listRaf = 0; listSettled(box); return; }
    listRaf = requestAnimationFrame(step);
  };
  listRaf = requestAnimationFrame(step);
}

// Touch and hold anywhere on the lock, still (8 px), for EDIT_HOLD_MS: the lock screen editor (board #43, lockedit.js),
// as on iOS and Android. Not on what has its own touch: notification cards, the music card, an alarm or live activity,
// buttons (a corner with a shortcut stops the touch itself), and not over the call screen or the locked camera.
const EDIT_HOLD_MS = 550;
const editHoldOk = (t) => !(t && t.closest && t.closest("#lock-notifs .ln, #lock-notifs .ln-fold, #lock-media, .lock-alarm, .lock-act, button:not(.lock-qa.empty), a, input"))
  && !document.querySelector(".lock-callscreen, .lcv") && lockSp.v === 0 && !dark;
gesture(lock, {
  filter: () => !unlocking && !lockPin && !aodOn && !editor.isOpen(),
  start(g) {
    if (g.e.target.closest && g.e.target.closest("#lock-media .mc-bar")) { g.bar = true; return; }   // the seek bar keeps its finger
    if (editHoldOk(g.e.target)) {
      g.holdT = setTimeout(() => {
        if (g.moved || g.done) return;
        g.edit = true;
        // the lift then comes here (end, below) and not to the editor drawn over it: no tap on the weather line under it
        try { lock.setPointerCapture(g.id); } catch (err) { /* ignore */ }
        lock.classList.remove("drag"); lock.style.willChange = "";
        editor.open();
      }, EDIT_HOLD_MS);
    }
    cancelAnimationFrame(lockRaf);
    lockRaf = 0;
    perf.t0 = performance.now(); perf.lastEv = "swipe"; perfWatch(1600);     // frame times of the swipe over the glass cards
    g.base = lockSp.v;
    lockSp.t = lockSp.v;
    lockSp.vel = 0;
    g.samples = [[g.t0, 0]];
    lock.classList.add("drag");
    lock.style.willChange = "transform";
  },
  move(g) {
    if (!g.moved || g.edit || g.bar) return;
    clearTimeout(g.holdT);
    if (g.axis === undefined) {
      const row = g.e.target.closest(".ln, #lock-media .mc"), list = g.e.target.closest("#lock-notifs");
      // sideways on a card: dismiss it; up or down on a list with more than it shows: scroll it (Android, iOS); else the lock
      g.axis = row && Math.abs(g.dx) > Math.abs(g.dy) * 1.2 ? "x" : list && list.classList.contains("ln-scroll") ? "s" : "y";
      if (g.axis === "x") { g.row = row; g.xslop = g.dx; row.classList.add("drag"); lock.classList.remove("drag"); lock.style.willChange = ""; }
      if (g.axis === "s") { listStop(); g.list = list; g.st0 = list.scrollTop; g.sslop = g.dy; lock.classList.remove("drag"); lock.style.willChange = ""; }
    }
    if (g.axis === "x") { lnMove(g); return; }
    if (g.axis === "s") { listMove(g); return; }
    if (!g.probed) { g.probed = true; g.slop = g.dy; }
    const now = performance.now();
    g.samples.push([now, g.dy]);
    while (g.samples.length > 2 && now - g.samples[0][0] > 80) g.samples.shift();
    const y = g.base + g.dy - g.slop;
    lockSp.set(y < 0 ? y : rubber(y, window.innerHeight * 0.25));
    setLockY(lockSp.v);
  },
  end(g, cancelled) {
    clearTimeout(g.holdT);
    g.done = true;
    if (g.edit || g.bar) return;                          // the hold opened the editor: this lift is its, not a tap or a swipe
    setTimeout(() => { if (!lockPin) perfReport(); }, 700);
    if (g.axis === "x") { lnEnd(g, cancelled); return; }
    if (g.axis === "s") { listEnd(g, cancelled); return; }
    const first = g.samples[0], last = g.samples[g.samples.length - 1];
    const fresh = performance.now() - last[0] < 80;
    const vy = fresh && last[0] > first[0] ? (last[1] - first[1]) / (last[0] - first[0]) : 0;
    const y = lockSp.v;
    const tapIndicator = !g.moved && g.e.target.id === "lock-indicator";
    // A tap on a notification (#130 item 1, iOS): the unlock first (keypad, a finger, or straight through with no
    // passcode), then the notification opens as from the shade (POST /api/notifications/open after the unlock).
    const tapRow = !g.moved && !cancelled && g.e.target.closest && g.e.target.closest("#lock-notifs .ln");
    // A tap on a collapsed stack opens it in place, and one on an open stack's line folds it (#294): no unlock for either.
    const tapFold = !g.moved && !cancelled && g.e.target.closest && g.e.target.closest("#lock-notifs .ln-fold");
    const stackKey = tapFold ? tapFold.dataset.k : tapRow && tapRow._stack ? tapRow._stack.key : null;
    if (stackKey != null) {
      lockRestack(stackKey);         // first: it reads where the cards are before anything is written
      lock.classList.remove("drag"); lock.style.willChange = "";
      return;
    }
    if (tapRow && tapRow._n && tapRow._n.id != null) {
      lock.classList.remove("drag"); lock.style.willChange = "";
      haptic("tick");
      openAfter = { notif: tapRow._n.id };
      unlockVy = 0;
      requestUnlock();
      return;
    }
    if (!cancelled && (y < -(lockVh || window.innerHeight) * 0.18 || (vy < -0.5 && y < -40) || tapIndicator)) { unlockVy = vy; requestUnlock(); }
    else if (g.moved || y !== 0) lockAnimate(0, vy * 1000);
    else { lock.classList.remove("drag"); lock.style.willChange = ""; }
  },
});

// ---------- alarm card, notifications, media ----------
let alarmCard = null;
function lockAlarm(r) {
  if (!r || !r.items || !r.items.length) { if (alarmCard) { alarmCard.remove(); alarmCard = null; } return; }
  if (!alarmCard) {
    alarmCard = el("div", "lock-alarm");
    alarmCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    (actCard || $("lock-notifs")).before(alarmCard);                   // a ringing alarm goes on top
  }
  alarmCard.textContent = "";
  const title = r.items.map((i) => (i.kind === "timer" ? (i.label || "Timer") : ((i.time || "") + " " + (i.label || "")).trim())).join(", ");
  alarmCard.append(el("div", "la-title", title));
  const row = el("div", "la-btns");
  const btn = (label, path, cls) => {
    const b = el("button", "la-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.onclick = () => { haptic("click"); api(path, {}).catch(() => toast("Could not " + label.toLowerCase())); };
    row.append(b);
  };
  if (r.items.some((i) => i.kind === "alarm")) btn("Snooze", "/api/alarms/snooze");
  btn("Stop", "/api/alarms/stop", "primary");
  alarmCard.append(row);
  refit();
}

// Live activities (ui lane's shell/activities.mjs, board #61, issue #987): running timers with a countdown and Pause
// or Resume and Cancel (the /api/alarms/timer/* routes work while locked, as Snooze and Stop do), and Quick Share
// transfers with a progress bar. Calls and music have their own lock screen UI (call card, #lock-media), so they are left
// out here. With "Hide notification content" on, labels and peer names are not shown. The countdown ticks once a
// second only while a timer runs and the lock is on screen.
let actCard = null, actItems = [], actTick = 0;
const actLeft = (it) => Math.max(0, it.end ? it.end - Date.now() : it.remaining || 0);
const actFmt = (ms) => { const s = Math.ceil(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0"); };
function lockActivities(items) {
  actItems = (Array.isArray(items) ? items : []).filter((i) => i && (i.kind === "timer" || i.kind === "transfer")).slice(0, 3);
  clearInterval(actTick); actTick = 0;
  if (!actItems.length) { if (actCard) { actCard.remove(); actCard = null; refit(); } return; }
  if (!actCard) {
    actCard = el("div", "lock-act");
    actCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    if (alarmCard) alarmCard.after(actCard); else $("lock-notifs").before(actCard);     // under a ringing alarm
  }
  const hide = !!(state.status && state.status.hideContent);
  actCard.textContent = "";
  for (const it of actItems) {
    const r = el("div", "lact " + it.kind);
    r.dataset.id = it.id;
    const text = el("div", "lact-text");
    text.append(el("div", "lact-title", hide ? (it.kind === "timer" ? "Timer" : "Quick Share") : it.title || ""), el("div", "lact-sub", hide && it.kind === "transfer" ? "Transfer in progress" : it.sub || ""));
    r.append(text);
    if (it.kind === "timer") {
      r.append(el("div", "lact-time" + (it.paused ? " paused" : ""), actFmt(actLeft(it))));
      const btns = el("div", "lact-btns");
      const tid = String(it.id).replace(/^timer-/, "");
      const b = (label, path, cls) => {
        const x = el("button", "la-btn" + (cls ? " " + cls : ""), label);
        x.type = "button";
        x.onclick = () => { haptic("click"); api(path, { id: tid }).catch(() => toast("Could not " + label.toLowerCase() + " the timer")); };
        btns.append(x);
      };
      b(it.paused ? "Resume" : "Pause", it.paused ? "/api/alarms/timer/resume" : "/api/alarms/timer/pause");
      b("Cancel", "/api/alarms/timer/cancel");
      r.append(btns);
    } else {
      const bar = el("div", "lact-bar"), fill = el("i");
      fill.style.transform = "scaleX(" + Math.max(0, Math.min(1, Number(it.progress) || 0)).toFixed(3) + ")";
      bar.append(fill);
      r.append(el("div", "lact-pct", Math.round((Number(it.progress) || 0) * 100) + "%"), bar);
    }
    actCard.append(r);
  }
  if (actItems.some((i) => i.kind === "timer" && i.end && !i.paused)) actTick = setInterval(actRetick, 1000);
  refit();
}
// Lock-screen Session Pill & AOD one-line status (#39 P1 / Decision 3): generic text only when "Hide notification
// content" is on; short title and place when off. Tapping unlocks and opens Agents or Search.
let runCard = null, runItems = [], runFetchT = 0;
function lockRunsPoll() {
  api("/api/runs/lock").then((r) => { if (r && r.ok) lockRuns(r.runs); }).catch(() => {});
}
function lockRunsSoon() { clearTimeout(runFetchT); runFetchT = setTimeout(lockRunsPoll, 120); }
function lockRuns(items) {
  runItems = Array.isArray(items) ? items : [];
  renderAodRun();
  if (!runItems.length) { if (runCard) { runCard.remove(); runCard = null; refit(); } return; }
  const top = runItems[0];
  if (!runCard) {
    runCard = el("button", "lock-run");
    runCard.type = "button";
    runCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    runCard.addEventListener("click", (e) => {
      if (unlocking || lockPin || aodOn) return;
      e.stopPropagation();
      haptic("tick");
      const cur = runItems[0];
      openAfter = cur && cur.thread ? { view: "app", app: "agents", thread: cur.thread }
        : cur && cur.source === "search" ? { view: "ask" }
        : { view: "app", app: "agents" };
      unlockVy = 0;
      requestUnlock();
    });
    if (actCard) actCard.after(runCard);
    else if (alarmCard) alarmCard.after(runCard);
    else $("lock-notifs").before(runCard);
  }
  runCard.className = "lock-run" + (top.state === "needs" ? " needs" : top.state === "paused" ? " paused" : "");
  runCard.textContent = "";
  const dot = el("i", "lr-dot");
  const tx = el("span", "lr-text");
  tx.append(el("span", "lr-place", top.place || ""), el("span", "lr-label", top.label || "Working"));
  runCard.append(dot, tx);
  if (runItems.length > 1) runCard.append(el("span", "lr-more", "+" + (runItems.length - 1)));
  runCard.setAttribute("aria-label", [top.place, top.label].filter(Boolean).join(", "));
  refit();
}
function renderAodRun() {
  const n = $("aod-run");
  if (!n) return;
  const top = runItems[0];
  if (!top || !top.aod) { n.hidden = true; n.textContent = ""; return; }
  n.hidden = false;
  setText(n, top.aod + (runItems.length > 1 ? "  +" + (runItems.length - 1) : ""));
}
function actRetick() {
  if (!actCard || hidden()) return;
  for (const it of actItems) {
    if (it.kind !== "timer") continue;
    const t = actCard.querySelector('.lact[data-id="' + CSS.escape(it.id) + '"] .lact-time');
    if (t) t.textContent = actFmt(actLeft(it));
  }
}

// Calls (shell/calls.mjs, docs/CALLS.md). Ringing: a full screen over the lock with the caller, Decline and Answer.
// In a call: a card over the notifications with the caller, a timer, Mute, Keypad, Speaker and End. Only these act on
// the call (/api/calls/*); everything else of the calling app stays behind the PIN.
let callScreen = null, callCard = null, callTick = 0, callKeys = false;
const fmtNum = (n) => { const m = String(n || "").replace(/[^\d+]/g, "").match(/^(?:\+?1)?(\d{3})(\d{3})(\d{4})$/); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : n || ""; };
const callDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
function lockCall(s) {
  const ring = s && s.ringing, on = s && s.active;
  const hide = !!(state.status && state.status.hideContent);
  const who = (c) => (hide ? "Call" : c.name || fmtNum(c.number) || (c.direction === "out" ? "Calling" : "Unknown caller"));
  const send = (path, body) => { haptic("click"); api(path, body).catch(() => toast("Could not do that")); };
  // ringing: full screen (a second call during a call rings here too)
  if (ring) {
    if (!callScreen) {
      callScreen = el("div", "lock-callscreen");
      callScreen.addEventListener("pointerdown", (e) => e.stopPropagation());
      document.body.append(callScreen);
    }
    callScreen.textContent = "";
    const top = el("div", "lcs-top");
    top.append(el("div", "lcs-prov", (ring.providerLabel || "Call") + " · Incoming call"), el("div", "lcs-name", who(ring)),
      el("div", "lcs-num", !hide && ring.name && ring.number ? fmtNum(ring.number) : ""));
    const row = el("div", "lcs-row");
    const btn = (label, path, cls) => {
      const w = el("div", "lcs-b");
      const b = el("button", "lcs-round " + cls, "");
      b.type = "button";
      b.setAttribute("aria-label", label);
      b.onclick = () => send(path, { id: ring.id });
      w.append(b, el("span", "", label));
      row.append(w);
    };
    btn("Decline", "/api/calls/decline", "decline");
    btn("Answer", "/api/calls/answer", "answer");
    callScreen.append(top, row);
  } else if (callScreen) { callScreen.remove(); callScreen = null; }
  // in a call: the card
  clearInterval(callTick);
  if (!on) { if (callCard) { callCard.remove(); callCard = null; callKeys = false; } return; }
  if (!callCard) {
    callCard = el("div", "lock-alarm lock-call");
    callCard.addEventListener("pointerdown", (e) => e.stopPropagation());
    $("lock-notifs").before(callCard);
  }
  callCard.textContent = "";
  const status = el("div", "lc-app");
  const paintStatus = () => {
    status.textContent = (on.providerLabel || "Call") + " · " + (on.state === "dialing" ? "Calling" : on.state === "held" ? "On hold"
      : on.connectedAt ? callDur(Date.now() - on.connectedAt) : "On a call");
  };
  paintStatus();
  if (on.state === "active") callTick = setInterval(paintStatus, 1000);
  callCard.append(status, el("div", "la-title", who(on)));
  const caps = on.caps || {};
  const row = el("div", "la-btns");
  const btn = (label, fn, cls, ok = true) => {
    const b = el("button", "la-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.disabled = !ok;
    b.onclick = fn;
    row.append(b);
  };
  btn(on.muted ? "Unmute" : "Mute", () => send("/api/calls/mute", { id: on.id, on: !on.muted }), on.muted ? "primary" : "", !!caps.mute);
  btn("Keypad", () => { callKeys = !callKeys; lockCall(s); }, callKeys ? "primary" : "", !!caps.dtmf);
  btn("Speaker", () => send("/api/calls/route", { route: s.route === "speaker" ? "earpiece" : "speaker" }), s.route === "speaker" ? "primary" : "");
  btn("End", () => send("/api/calls/hangup", { id: on.id }), "decline", !!caps.hangup);
  callCard.append(row);
  if (callKeys && caps.dtmf) {
    const pad = el("div", "lc-pad");
    for (const k of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"]) {
      const b = el("button", "la-btn", k);
      b.type = "button";
      b.onclick = () => { haptic("tick"); api("/api/calls/dtmf", { id: on.id, digits: k }).catch(() => {}); };
      pad.append(b);
    }
    callCard.append(pad);
  }
  if (!caps.hangup) callCard.append(el("div", "lc-app", "Unlock to end this call in " + (on.providerLabel || "its app")));
}

let lastNotifSig = "", lockNotifT = 0;
const notifIcon = (icon) => {
  if (!icon) return null;
  // Only from the phone itself (passcode threat model T5): an http(s) icon would be fetched on every lock, a ping
  // to whoever sent the notification. data: images are inline and fetch nothing.
  if (/^https?:/.test(icon)) return null;
  if (/^(data:image\/|\/api\/|\/theme\/|\/apps\/)/.test(icon)) return icon;
  return icon.startsWith("/") ? "/api/notifications/icon?path=" + encodeURIComponent(icon) : "/api/notifications/icon?name=" + encodeURIComponent(icon);
};
function agoShort(ms) {
  const m = Math.max(0, Math.round((Date.now() - toMs(ms)) / 60000));
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d";
}
const LIST_MAX = 50;
// Stacks (#294, docs/NOTIFICATIONS.md): the shade's groups by app (notif-stacks.js, flat: no thread level here). A
// collapsed stack is one card with "+N"; a tap opens it in place, a tap on a card of an open stack unlocks and opens
// that notification, a swipe on a collapsed stack dismisses all of it. Hidden content: "N notifications".
const lockOpen = new Set();        // the stacks opened on this lock screen (app ids)
let lockItems = [], lockFlip = false;
async function lockNotifs() {
  if ($("lock-notifs").querySelector(".ln.leaving")) { clearTimeout(lockNotifT); lockNotifT = setTimeout(lockNotifs, 250); return; }   // a swiped card finishes first
  let items = [];
  try { const r = await api("/api/notifications"); items = (r && r.items) || []; } catch (e) { /* notifyd not running */ }
  lockItems = aodNotifs = items;
  root.classList.toggle("has-notifs", items.length > 0);      // the dynamic layout's clock shrinks (locklayouts.css)
  if (aodOn) renderAod();
  drawLockNotifs();
}
// One line per open or fold for perf (as "tray spring"): frames drawn while the motion runs, the wait from the tap to
// the first frame (the rebuild), the longest gap after it and how many frames came later than 12.5 ms (120 Hz is 8.3).
function stackStat(tag, ms) {
  const t0 = performance.now();
  let prev = t0, n = 0, first = 0, max = 0, late = 0;
  const f = () => {
    const now = performance.now(), g = now - prev;
    prev = now;
    if (!n) first = g; else { if (g > max) max = g; if (g > 12.5) late++; }
    n++;
    if (now - t0 < ms) requestAnimationFrame(f);
    else host({ op: "perf", v: tag + ": " + n + " frames " + Math.round(now - t0) + " ms first " + first.toFixed(1) + " gap max " + max.toFixed(1) + " late " + late });
  };
  requestAnimationFrame(f);
}
function lockRestack(key) {
  haptic("tick");
  if (lockOpen.has(key)) lockOpen.delete(key); else lockOpen.add(key);
  lockFlip = !(root.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches);
  if (lockFlip) host({ op: "refresh-busy", secs: 0.8 });       // the panel's full rate while the cards move
  if (lockFlip) stackStat("lock stack " + (lockOpen.has(key) ? "open" : "fold"), 260);
  drawLockNotifs();
}
function lnRow(n, hide, g) {
  const row = el("div", "ln");
  row._n = n;
  const more = g && g.more ? g.more : 0;
  if (more) { row.classList.add("ln-stack"); row._stack = { key: g.key, ids: g.items.map((x) => x.id) }; }
  const badge = el("span", "ln-icon");
  const url = hide ? null : notifIcon(n.icon);
  // No letter circles (owner 2026-11-18: "totally useless"): the notification's icon, else the app's home screen
  // icon (as the shade does, #167), else no icon at all and the text takes the row.
  const fall = hide ? [] : [...new Set([n.app, n.appId].filter(Boolean))].map((c) => "/api/appicon?class=" + encodeURIComponent(c) + "&size=96");
  const letter = () => {
    const next = fall.shift();
    if (next) { const im = new Image(); im.alt = ""; im.onerror = () => { im.remove(); letter(); }; im.src = next; badge.append(im); return; }
    // the text takes the row and may wrap to fewer lines: the list and the clock are fitted again (a card without an
    // icon kept the room of its taller first layout, and the list its smaller share)
    badge.remove();
    if (row.isConnected) refit();
  };
  if (url && /^\/theme\/[\w\/.-]+\.svg$/.test(url)) {
    badge.classList.add("mask");
    badge.style.setProperty("--m", 'url("' + url + '")');
  } else if (url) {
    const img = new Image();
    img.alt = "";
    img.onerror = () => { img.remove(); letter(); };
    img.src = url;
    badge.append(img);
  } else letter();
  const txt = el("div", "ln-text");
  const top = el("div", "ln-top");
  top.append(el("span", "ln-app", n.app || "Notification"));
  if (more) top.append(el("span", "ln-count", "+" + more));
  top.append(el("span", "ln-time", agoShort(n.time)));
  txt.append(top);
  if (hide) txt.append(el("div", "ln-title", more ? more + 1 + " notifications" : "Notification"));
  else {
    if (n.summary) txt.append(el("div", "ln-title", n.summary));
    if (n.body) txt.append(el("div", "ln-body", n.body));
  }
  row.append(badge, txt);
  return row;
}
function drawLockNotifs() {
  const items = lockItems;
  const hideAll = !!(state.status && state.status.hideContent);   // Settings > Security > Hide notification content
  const gs = stackModel(items, { expanded: lockOpen, flat: true });
  for (const k of [...lockOpen]) if (!gs.some((g) => g.key === k && g.multi)) lockOpen.delete(k);     // a stack that is gone starts collapsed next time
  // the cards on screen, all of them, scrolling in the list's room (fitNotifs), at most LIST_MAX
  const all = gs.flatMap((g) => visible(g).map((n, i) => ({ n, g, first: i === 0 })));
  const shown = all.slice(0, LIST_MAX);
  const sig = hideAll + ":" + items.length + JSON.stringify(shown.map(({ n }) => [n.id, n.updated, n.lockscreen])) + stackShape(gs);
  const flip = lockFlip;
  lockFlip = false;
  if (sig === lastNotifSig) return;
  lastNotifSig = sig;
  const box = $("lock-notifs");
  const keepTop = box.scrollTop;          // a dismissed card or a new one keeps the place in the list (fitNotifs clamps)
  const was = new Map();                  // where each card was, for the rows that move when a stack opens or folds
  if (flip) for (const r of box.querySelectorAll(".ln")) if (r._n) was.set(r._n.id, r.getBoundingClientRect().top);
  // On an open or a fold the cards that stay the same stay in the page (their glass and icon are not built again):
  // only the stack's own cards are new.
  const keep = new Map();
  if (flip) for (const r of box.querySelectorAll(".ln")) if (r._n && r._sig && !r.classList.contains("leaving")) keep.set(r._sig, r);
  const fresh = [], want = [];
  for (const { n, g, first } of shown) {
    if (first && g.open && gs.length > 1) {
      // an open stack: a line with the app and its count that folds it back
      const f = el("div", "ln-fold");
      f.dataset.k = g.key;
      f.setAttribute("role", "button");
      f.setAttribute("aria-label", "Collapse " + (g.app || "notifications"));
      f.append(el("span", "ln-fold-t", (hideAll ? "Notifications" : g.app || "Notifications") + " · " + g.items.length), el("span", "ln-fold-x", "Show less"));
      want.push(f);
    }
    const hide = hideAll || n.lockscreen === false;
    const rsig = [n.id, n.updated, hide ? 1 : 0, g.more || 0].join(":");
    let row = keep.get(rsig);
    if (row) { row._n = n; const t = row.querySelector(".ln-time"); if (t) t.textContent = agoShort(n.time); }
    else { row = lnRow(n, hide, g); row._sig = rsig; }
    want.push(row);
    if (flip && !was.has(n.id)) fresh.push(row);
  }
  // put the list in order without taking a kept card out of the page
  let at = box.firstChild;
  for (const node of want) {
    if (node === at) at = at.nextSibling;
    else box.insertBefore(node, at);
  }
  while (at) { const next = at.nextSibling; at.remove(); at = next; }
  // past LIST_MAX cards, the last line of the list says how many more the shade holds
  const rest = all.slice(LIST_MAX).reduce((a, { g, first }) => a + 1 + (first ? g.more : 0), 0);
  if (rest) box.append(el("div", "ln-more", "+" + rest + " more"));
  box.scrollTop = keepTop;
  refit();
  if (!flip) return;
  // Open or fold: new cards settle in, the cards after them move from where they were (transform and opacity only;
  // the new places are read in a ResizeObserver, after the refit's layout, so nothing here forces one).
  const ease = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  fresh.forEach((row, i) => row.animate([{ opacity: 0, transform: "translate3d(0,-12px,0) scale(0.97)" }, { opacity: 1, transform: "none" }],
    { duration: 220, delay: Math.min(i, 5) * 22, easing: ease, fill: "backwards" }));
  const ro = new ResizeObserver(() => {
    ro.disconnect();
    for (const r of box.querySelectorAll(".ln")) {
      const top = r._n && was.get(r._n.id);
      if (top == null) continue;
      const d = top - r.getBoundingClientRect().top;
      if (Math.abs(d) > 0.5) r.animate([{ transform: "translate3d(0," + d + "px,0)" }, { transform: "none" }], { duration: 220, easing: ease });
    }
  });
  ro.observe(box);
}
function lockNotifsSoon() { clearTimeout(lockNotifT); lockNotifT = setTimeout(lockNotifs, 250); }

let mediaT = 0;
// The media cards (board #50, mediacard.js): the full card, as the control center draws it, one per player (two at
// most here). A tap on a card's body unlocks, then opens its app (POST /api/open); a swipe sideways dismisses a paused
// card (lnMove/lnEnd, the notifications' swipe), a playing one springs back. While the lock is lit it holds the
// server's media watcher (who "lock"), so music that starts or changes shows at once.
const lockCards = createMediaCards($("lock-media"), {
  api, max: 2, hap: (p) => haptic(p === "tap" ? "tick" : p), fast: (ms) => perfWatch(ms), refresh: () => lockMedia(),
  attach(c) {
    let down = null;          // a swipe (sideways, or up to unlock) that ends on the card is not a tap
    c.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
    c.addEventListener("click", (e) => {
      if (e.target.closest("button, .mc-bar") || unlocking || lockPin || aodOn) return;
      if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 10) return;
      const m = c._m;
      if (!m || !m.open) return;
      e.stopPropagation();
      haptic("tick");
      openAfter = { open: m.open };
      unlockVy = 0;
      requestUnlock();
    });
  },
});
let lockWatching = false;
function lockWatch(on) {
  if (!on && !lockWatching) return;
  lockWatching = on;          // an ask while on arms the server's 10 minute failsafe again
  call("/api/controls/media-watch", { on, who: "lock" }).catch(() => {});
}
const lockMediaStop = () => { clearTimeout(mediaT); mediaT = 0; lockWatch(false); };
const playersOf = (c) => (c ? (Array.isArray(c.players) ? c.players : c.media ? [c.media] : []) : null);
async function lockMedia() {
  clearTimeout(mediaT); mediaT = 0;
  if (hidden()) { lockWatch(false); return; }
  lockWatch(true);
  let c = null;
  try { c = await api("/api/controls"); } catch (e) { /* keep what is shown */ }
  if (c) { state.controls = c; renderStatus(); }
  if (renderMedia(c ? playersOf(c) : null)) mediaT = setTimeout(lockMedia, 10000);
}
// The cards from a controls answer or the server's "media" event (controls.mjs, playerctl --follow): music that starts
// while the lock is lit shows at once, not at the next 10 s poll (#169; the harness's lock-sweep caught it). null keeps
// what is shown (a failed read).
function renderMedia(list) {
  const box = $("lock-media");
  if (!list) return !box.hidden;
  lockCards.paint(list);
  refit();
  return list.length > 0;
}
function lockRefresh() { renderCharge(); lockNotifs(); lockMedia(); }

// ---------- corner shortcuts: flashlight, camera, voice (issue #986, boards #59, #42 and #43) ----------
// Touch and hold (380 ms, a haptic when it takes), as on iOS, so a pocket or a stray tap does nothing; a short tap says
// how. The flashlight is POST /api/controls/flashlight, which works while locked (not in LOCK_GUARD). The camera does not
// open on a locked phone (server.mjs refuses /api/camera/* and /api/navigate while locked, #188), so its button asks for
// the passcode or a finger like a swipe up does and opens Camera right after the unlock, while the lock flies off.
// Which action each corner has (or none: nothing drawn, the touch goes to the lock) is chosen in the lock screen editor
// (lockedit.js, board #43: touch and hold the lock, tap a corner), kept in appearance.lockCorners (shell/lockcorners.mjs).
// #42's own hold-to-pick flow on the corners is gone: an empty corner is just lock, so holding it opens the editor. A
// screen reader's click uses the shortcut (or opens the editor at that corner); the context menu key or Shift+F10 too.
const QA_HOLD_MS = 380;
let corners = { left: null, right: null }, agentName = "Agent";
const QA_ACTIONS = {
  flashlight: { label: () => "Flashlight", hint: () => "Touch and hold for the flashlight", fire: () => toggleTorch() },
  camera: { label: () => "Camera", hint: () => "Touch and hold to open Camera", fire: () => cameraButton() },
  voice: { label: () => "Ask " + agentName, hint: () => "Touch and hold to ask " + agentName, fire: () => voiceButton() },
};
const hasTorch = () => !!(state.controls && state.controls.flashlight);
let qaHintT = 0;
function qaHint(text) {
  clearTimeout(qaHintT);
  setText($("lock-hint"), text);
  refit();
  qaHintT = setTimeout(() => { applyHint(); refit(); }, 2200);
}
function qaPop(btn) {
  btn.classList.add("fired");
  setTimeout(() => btn.classList.remove("fired"), 160);
}
function qaHold(btn) {
  const side = btn.dataset.side;
  let t = 0, id = null, x0 = 0, y0 = 0, armed = false;
  const stop = () => { clearTimeout(t); t = 0; id = null; armed = false; btn.classList.remove("holding"); };
  const busy = () => unlocking || lockPin || aodOn || editor.isOpen();
  btn.addEventListener("pointerdown", (e) => {
    const act = corners[side];
    if (!act) return;                            // empty: the lock's own touch (swipe up, or a hold for the editor)
    e.stopPropagation();                         // a shortcut: not the lock's swipe up
    if (busy() || id !== null) return;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY;
    btn.classList.add("holding");
    try { btn.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    t = setTimeout(() => { t = 0; armed = true; haptic("tick"); }, QA_HOLD_MS);
  });
  btn.addEventListener("pointermove", (e) => { if (e.pointerId === id && Math.hypot(e.clientX - x0, e.clientY - y0) > 24) stop(); });
  btn.addEventListener("pointerup", (e) => {
    if (e.pointerId !== id) return;
    const act = corners[side], early = t !== 0, fire = armed;
    stop();
    if (!act) return;
    if (fire) { qaPop(btn); haptic("press"); QA_ACTIONS[act].fire(); }
    else if (early) qaHint(QA_ACTIONS[act].hint());
  });
  btn.addEventListener("pointercancel", (e) => { if (e.pointerId === id) stop(); });
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
  // A screen reader or a keyboard activates with a click and no pointer (detail 0): that is a deliberate press.
  btn.addEventListener("click", (e) => {
    if (e.detail !== 0 || busy()) return;
    const act = corners[side];
    if (act) QA_ACTIONS[act].fire(); else editor.open(side);
  });
  btn.addEventListener("keydown", (e) => {
    if (busy() || !(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) return;
    e.preventDefault();
    editor.open(side);
  });
}
function renderCorners() {
  const f = state.controls && state.controls.flashlight, on = !!(f && f.on);
  for (const side of ["left", "right"]) {
    const b = $("lock-qa-" + side), act = corners[side];
    b.hidden = act === "flashlight" && !f;       // no flash LED (or no answer yet): no flashlight
    b.classList.toggle("empty", !act);
    b.dataset.action = act || "";
    b.setAttribute("aria-label", act ? QA_ACTIONS[act].label() : "No shortcut, customize the lock screen");
    if (act === "flashlight") { b.setAttribute("aria-pressed", String(on)); b.classList.toggle("on", on); }
    else { b.removeAttribute("aria-pressed"); b.classList.remove("on"); }
  }
}
function setCorners(v) {
  const one = (a) => (a && QA_ACTIONS[a] ? a : null);
  const next = { left: one(v && v.left), right: one(v && v.right) };
  if (next.left === corners.left && next.right === corners.right) return;
  corners = next;
  renderCorners();
}
async function toggleTorch() {
  const f = state.controls && state.controls.flashlight;
  const want = !(f && f.on);
  if (f) f.on = want;                            // at once; the answer corrects it
  renderCorners();
  let r = null;
  try { r = await call("/api/controls/flashlight", { on: want }); } catch (e) { /* r stays null */ }
  const d = r && r.data;
  if (r && r.ok && d && d.ok !== false) {
    if (state.controls) state.controls.flashlight = { on: typeof d.on === "boolean" ? d.on : want };
  } else {
    if (f) f.on = !want;
    toast("Could not switch the flashlight");
  }
  renderCorners();
}
// The voice shortcut: the assistant listens as from the power key; it keeps to its locked-phone limits (assistant.mjs).
async function voiceButton() {
  let r = null;
  try { r = await call("/api/assistant/start", { trigger: "lock-corner" }); } catch (e) { /* r stays null */ }
  if (!(r && r.ok && r.data && r.data.ok !== false)) toast("Could not start " + agentName);
}
// The camera button: the locked camera when the server opens a session for it (board #64, shell/lockcam.mjs), else
// (an older server, the camera unwired) the passcode first and Camera after the unlock, as before.
async function cameraButton() {
  let r = null;
  try { r = await call("/api/camera/locked/start", {}); } catch (e) { /* r stays null */ }
  if (r && r.ok && r.data && r.data.ok && r.data.lsid) { lockCamOpen(r.data.lsid); return; }
  cameraAfterUnlock();
}
function cameraAfterUnlock() {
  openAfter = "camera";
  unlockVy = 0;
  requestUnlock();                               // keypad (or a finger), or straight through with no passcode
}

// ---------- locked camera (board #64, issue #995; server side shell/lockcam.mjs, docs/SECURITY.md "Locked camera") ----------
// A full-screen viewfinder on the lock surface: photo and video, the lens flip, tap to focus, and a strip of the shots
// taken in this session only (the server serves nothing older while locked). "Unlock to see all photos" asks for the
// passcode and opens Photos after the unlock. It closes at screen off, at the unlock, after 2 minutes untouched, or with
// Close. The fingerprint sensor's light stays off while it is open (it would show in the middle of the picture).
let lcv = null;          // {el, lsid, sid, mode, rec, recT0, recTick, idleT, shots: [names]}
const LCV_IDLE_MS = 115000;
function lockCamOpen(lsid) {
  if (lcv) return;
  fpStop();
  const sid = "lockcam-" + Date.now().toString(36);
  const box = el("div", "lcv");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Camera");
  box.addEventListener("pointerdown", (e) => { e.stopPropagation(); lockCamPoke(); });
  const img = el("img", "lcv-img");
  img.alt = "";
  img.src = "/api/camera/stream?t=" + encodeURIComponent(sid) + "&lsid=" + encodeURIComponent(lsid);
  img.onclick = (e) => {
    const r = img.getBoundingClientRect();
    camPost("/api/camera/focus", { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
    const f = el("i", "lcv-focus");
    f.style.left = e.clientX + "px"; f.style.top = e.clientY + "px";
    box.append(f);
    setTimeout(() => f.remove(), 900);
  };
  const top = el("div", "lcv-top");
  const close = el("button", "lcv-close", "Close");
  close.type = "button";
  close.onclick = () => lockCamClose("closed");
  const recTime = el("div", "lcv-rec", "");
  recTime.hidden = true;
  top.append(close, recTime);
  const modes = el("div", "lcv-modes");
  for (const [m, label] of [["photo", "Photo"], ["video", "Video"]]) {
    const b = el("button", m === "photo" ? "on" : "", label);
    b.type = "button";
    b.dataset.mode = m;
    b.onclick = () => { if (!lcv || lcv.rec) return; haptic("tick"); lcv.mode = m; for (const x of modes.children) x.classList.toggle("on", x.dataset.mode === m); shutter.classList.toggle("video", m === "video"); };
    modes.append(b);
  }
  const bar = el("div", "lcv-bar");
  const thumb = el("button", "lcv-thumb");
  thumb.type = "button";
  thumb.setAttribute("aria-label", "Photos taken now");
  thumb.disabled = true;
  thumb.onclick = () => lockCamGallery();
  const shutter = el("button", "lcv-shutter");
  shutter.type = "button";
  shutter.setAttribute("aria-label", "Take photo");
  shutter.onclick = () => lockCamShoot();
  const flip = el("button", "lcv-flip");
  flip.type = "button";
  flip.setAttribute("aria-label", "Switch camera");
  flip.append(el("i"));
  flip.onclick = () => { haptic("tick"); camPost("/api/camera/switch", {}); };
  bar.append(thumb, shutter, flip);
  box.append(img, top, modes, bar);
  document.body.append(box);
  lcv = { el: box, img, lsid, sid, mode: "photo", rec: false, recT0: 0, recTick: 0, idleT: 0, shots: [], thumb, shutter, recTime,
    pingT: setInterval(() => camPost("/api/camera/locked/ping", {}), 30000) };     // the page is still open (a long video)
  requestAnimationFrame(() => box.classList.add("in"));
  lockCamPoke();
  host({ op: "refresh-busy", secs: 2 });
}
// The session id goes in the query string (review #68): the server decides on it without reading the body.
const lq = (path, lsid) => path + (path.includes("?") ? "&" : "?") + "lsid=" + encodeURIComponent(lsid);
function camPost(path, body) {
  if (!lcv) return Promise.resolve(null);
  return call(lq(path, lcv.lsid), body || {}).then((r) => r.data).catch(() => null);
}
function lockCamPoke() {
  if (!lcv) return;
  clearTimeout(lcv.idleT);
  lcv.idleT = setTimeout(() => { if (lcv && !lcv.rec) lockCamClose("idle"); }, LCV_IDLE_MS);
}
async function lockCamShoot() {
  if (!lcv) return;
  const c = lcv;
  if (c.mode === "video") {
    if (!c.rec) {
      const r = await camPost("/api/camera/record", { action: "start" });
      // Closed while the start was on its way: lockCamClose saw no recording, so stop the one that just started.
      if (lcv !== c) { if (r && r.ok !== false) call(lq("/api/camera/record", c.lsid), { action: "stop" }).catch(() => {}); return; }
      if (!r || r.ok === false) { toast("Could not start the video"); return; }
      haptic("press");
      c.rec = true; c.recT0 = Date.now();
      c.shutter.classList.add("rec");
      c.recTime.hidden = false; c.recTime.textContent = "0:00";
      c.recTick = setInterval(() => { const s = Math.floor((Date.now() - c.recT0) / 1000); c.recTime.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }, 500);
    } else {
      clearInterval(c.recTick);
      c.rec = false;
      c.shutter.classList.remove("rec");
      c.recTime.hidden = true;
      const r = await camPost("/api/camera/record", { action: "stop" });
      haptic("press");
      if (r && r.name) lockCamGot(r.name, true);
    }
    return;
  }
  if (c.shutter.classList.contains("busy")) return;
  c.shutter.classList.add("busy");
  c.el.classList.add("flash");
  setTimeout(() => c.el.classList.remove("flash"), 160);
  haptic("press");
  const r = await camPost("/api/camera/capture", {});
  c.shutter.classList.remove("busy");
  if (r && r.ok && r.name) lockCamGot(r.name, false);
  else toast("Could not take the photo");
}
function lockCamGot(name, video) {
  if (!lcv) return;
  lcv.shots.unshift({ name, video });
  lcv.thumb.disabled = false;
  lcv.thumb.style.backgroundImage = "url(\"/api/camera/thumb?name=" + encodeURIComponent(name) + "&lsid=" + encodeURIComponent(lcv.lsid) + "&v=" + Date.now() + "\")";
}
// This session's shots, one at a time; nothing older is reachable. Unlocking from here opens Photos afterwards.
async function lockCamGallery() {
  if (!lcv) return;
  const c = lcv;
  haptic("tick");
  let list = c.shots;
  try { const r = await call(lq("/api/camera/locked/photos", c.lsid)); if (r.ok && r.data && Array.isArray(r.data.items)) list = r.data.items; } catch (e) { /* the local list */ }
  if (lcv !== c || !list.length) return;          // closed while the list was on its way
  const g = el("div", "lcv-gallery");
  g.addEventListener("pointerdown", (e) => e.stopPropagation());
  let i = 0;
  const view = el("div", "lcv-gview");
  const count = el("div", "lcv-count");
  const show = () => {
    const it = list[i];
    view.textContent = "";
    const src = "/api/camera/photo?name=" + encodeURIComponent(it.name) + "&lsid=" + encodeURIComponent(c.lsid);
    if (it.video) { const v = el("video"); v.src = src; v.controls = true; v.playsInline = true; v.disablePictureInPicture = true; v.disableRemotePlayback = true; v.setAttribute("controlslist", "nodownload noremoteplayback nofullscreen"); view.append(v); }
    else { const im = el("img"); im.alt = ""; im.src = src; view.append(im); }
    count.textContent = (i + 1) + " of " + list.length;
  };
  const nav = el("div", "lcv-gnav");
  const prev = el("button", "", "Newer"), next = el("button", "", "Older");
  prev.type = next.type = "button";
  prev.onclick = () => { if (i > 0) { i--; show(); } };
  next.onclick = () => { if (i < list.length - 1) { i++; show(); } };
  nav.append(prev, count, next);
  const foot = el("div", "lcv-gfoot");
  const back = el("button", "", "Back to camera");
  back.type = "button";
  back.onclick = () => { haptic("tick"); g.remove(); };
  const all = el("button", "primary", "Unlock for all photos");
  all.type = "button";
  all.onclick = () => { haptic("tick"); lockCamClose("unlock wanted"); openAfter = "photos"; unlockVy = 0; requestUnlock(); };
  foot.append(back, all);
  g.append(view, nav, foot);
  c.el.append(g);
  show();
}
function lockCamClose(why) {
  if (!lcv) return;
  const c = lcv;
  lcv = null;
  clearTimeout(c.idleT);
  clearInterval(c.recTick);
  clearInterval(c.pingT);
  (c.rec ? call(lq("/api/camera/record", c.lsid), { action: "stop" }) : Promise.resolve())
    .catch(() => {}).then(() => call(lq("/api/camera/stop", c.lsid), { id: c.sid })).catch(() => {}).then(() => call(lq("/api/camera/locked/end", c.lsid), {})).catch(() => {});
  c.img.src = "";                                    // drops the stream at once
  c.el.classList.remove("in");
  setTimeout(() => c.el.remove(), 220);
  if (why !== "screen off" && why !== "unlock" && !aodOn && !dark) fpStart();
}
// The server is unlocked by the time finishUnlock runs (POST /api/seen answered 200, or the fingerprint match went
// through phone-pin); a 423 means the unlock has not landed yet, so try again for up to 2 s.
// target: an app id (the camera button) or a whole POST /api/navigate body (the lock taps below: {view:"app", app, link?}
// or {view:"settings", section}).
async function openWhenUnlocked(target) {
  const notif = target && typeof target === "object" && target.notif != null;
  const open = target && typeof target === "object" && target.open ? target.open : null;     // a media card's app (board #50)
  const body = notif ? { id: target.notif } : open || (typeof target === "string" ? { view: "app", app: target } : target);
  for (let i = 0; i < 8; i++) {
    let r = null;
    try { r = await call(notif ? "/api/notifications/open" : open ? "/api/open" : "/api/navigate", body); } catch (e) { /* again */ }
    if (r && r.status !== 423) return;
    await new Promise((ok) => setTimeout(ok, 250));
  }
}
// Lock taps (board #94, the owner: a widget belongs to an app and a tap opens it, as on iOS and Android): the weather line
// opens Weather at the phone's place, the charging line Settings > Battery, the music card's body its player. Each asks
// for the unlock first (keypad, a finger, or straight through with no passcode), then opens (openWhenUnlocked). The clock
// and the date open nothing. The targets are in phone-seed/docs/design/tokens.json widgets.lock.
const playerApp = (p) => {
  const b = String(p || "").replace(/\.instance_?\d+.*$/, "");
  return b === "phone_player" ? "player" : b === "chromium" ? "chromium" : b ? "desktop:" + b : "";
};
function lockTap(el, target, label) {
  if (!el) return;
  el.setAttribute("role", "button");
  el.setAttribute("aria-label", label);
  el.addEventListener("click", (e) => {
    if (unlocking || lockPin || aodOn || !(el.textContent || "").trim()) return;
    const t = typeof target === "function" ? target() : target;
    if (!t) return;
    e.stopPropagation();
    haptic("tick");
    openAfter = t;
    unlockVy = 0;
    requestUnlock();
  });
}
lockTap($("lock-weather"), { view: "app", app: "weather", link: "place=here" }, "Open Weather");
lockTap($("lock-charge"), { view: "settings", section: "battery" }, "Open battery settings");
qaHold($("lock-qa-left"));
qaHold($("lock-qa-right"));

// ---------- the lock screen editor (board #43, lockedit.js) ----------
// What the editor needs from the page. preview draws a draft look on the real lock; saved takes the server's answer
// to the save as the new saved look; openWallpaper unlocks (with the passcode the save just used, if any) and opens
// Settings > Wallpaper.
editor = createLockEditor({
  lock, $, haptic, toast, call, passcodeEntry, renderClock, clocks: CLOCKS, layouts: LAYOUTS,
  veil: () => veilEl,
  current: () => JSON.parse(JSON.stringify(savedLook)),
  preview: (l) => applyLook(l),
  saved: (ap) => { for (const k of LOOK_KEYS) if (ap && ap[k] !== undefined) savedLook[k] = ap[k]; },
  tints: () => ({ tints: wallTints, accent: getComputedStyle(root).getPropertyValue("--accent").trim() }),
  styleWeight: (id) => STYLE_WEIGHT[id] || 0,
  widgetText,
  cornerActions: (cur) => Object.keys(QA_ACTIONS).filter((a) => a !== "flashlight" || hasTorch() || cur === a).map((a) => ({ id: a, label: QA_ACTIONS[a].label() })),
  pin: () => state.status && state.status.pin,
  locked: () => !state.status || state.status.locked !== false,
  onOpen: () => { fpStop(); widgetSig = ""; renderWidgets(); },
  onClose: () => { widgetSig = ""; renderWidgets(); lockReset(); refit(); if (!dark && !aodOn && !unlocking) fpStart(); },
  openWallpaper: async (pin) => {
    openAfter = { view: "settings", section: "wallpaper" };
    unlockVy = 0;
    if (pin) {
      const r = await call("/api/seen", { pin });
      if (r.ok) { finishUnlock(); return; }
    }
    requestUnlock();
  },
});
// A keyboard or a screen reader: the context menu key (or Shift+F10) on the lock opens the editor too.
lock.addEventListener("keydown", (e) => {
  if (!(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) || unlocking || lockPin || aodOn || editor.isOpen()) return;
  e.preventDefault();
  editor.open();
});
lock.addEventListener("contextmenu", (e) => e.preventDefault());   // a long press is the editor's, never a page menu
api("/api/name").then((d) => { if (d && typeof d.name === "string" && d.name.trim()) agentName = d.name.trim(); }).catch(() => {});
// No quick actions until the first-run setup is finished (#31: on the 8.2 first boot the owner saw two empty circles at
// the bottom corners). GET /api/welcome {done}; the answer is kept, so a set-up phone shows them at once on every lock.
(function setupGate() {
  const root = document.documentElement;
  let known = null;
  try { known = localStorage.getItem("lockSetupDone"); } catch (e) { /* none */ }
  root.classList.toggle("in-setup", known !== "1");
  if (known === "1") return;
  api("/api/welcome").then((w) => {
    const done = !!(w && w.done);
    root.classList.toggle("in-setup", !done);
    if (done) try { localStorage.setItem("lockSetupDone", "1"); } catch (e) { /* none */ }
  }).catch(() => root.classList.remove("in-setup"));
})();

// ---------- always-on view (as app.js) ----------
function renderAod(hm, d) {
  if (!aodOn) return;
  d = d || new Date();
  renderClock($("aod-clock"), d, clockId, { aod: true });
  oneLineHour($("aod-clock"));
  setText($("aod-date"), d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }));
  const b = state.status && state.status.battery;
  const chg = !!b && (b.status === "Charging" || b.status === "Full");
  setText($("aod-batt"), b ? b.capacity + "%" + (chg ? (b.status === "Full" ? " full" : " charging") : "") : "");
  // Which apps have notifications: their icons, small and grey (no letter circles, owner 2026-11-18). A private
  // notification (lockscreen false) shows no icon; an app with no icon is left out; "+N" counts the rest.
  const apps = [];
  for (const n of aodNotifs) {
    if (n.lockscreen === false) continue;
    const key = n.appId || n.app;
    if (key && !apps.some((a) => a.key === key)) apps.push({ key, names: [...new Set([n.app, n.appId].filter(Boolean))] });
  }
  const sig = apps.map((a) => a.key).join("|");
  const box = $("aod-icons");
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.textContent = "";
    for (const a of apps.slice(0, 5)) {
      const im = new Image();
      im.alt = "";
      const tries = a.names.map((c) => "/api/appicon?class=" + encodeURIComponent(c) + "&size=64");
      im.onerror = () => { const next = tries.shift(); if (next) im.src = next; else im.remove(); };
      im.src = tries.shift();
      box.append(im);
    }
    if (apps.length > 5) box.append(el("span", "more", "+" + (apps.length - 5)));
  }
  renderAodRun();
  const m = Math.floor(d.getTime() / 60000);
  // Burn-in: a few px every minute; the free layout keeps its own centring under the shift.
  const ai = $("aod-in"), shift = (root.dataset.lockLayout === "free" ? "translate(-50%, 0) " : "") + "translate(" + (((m * 7) % 17) - 8) + "px," + (((m * 11) % 17) - 8) + "px)";
  ai.style.transform = shift;
  const lift = keepOutLiftDeep(ai, 6);          // once a minute: one layout read in the always-on view (6 css px >= 12 panel px)
  if (lift) ai.style.transform = "translateY(" + -lift + "px) " + shift;
}
function showAod() {
  editor.close(true);           // the editor goes with the screen (unsaved, as a Cancel)
  aodOn = true;
  aodTicks = 0;
  clearTimeout(pollTimer);
  lockMediaStop();
  $("aod").classList.add("show");
  $("aod").setAttribute("aria-hidden", "false");
  renderAod();
  if (!clockTimer) tickClock();     // stopped while dark (#130 item 4): the always-on clock needs its minute ticks
  pollStatus().then(() => renderAod());
  lockNotifs();
}
function hideAod() {
  if (!aodOn) return;
  aodOn = false;
  $("aod-in").style.visibility = "";
  $("aod").classList.remove("show");
  $("aod").setAttribute("aria-hidden", "true");
}
// A touch wakes the page's polling (the shell wakes the panel); under the always-on view touches do nothing.
function wake() {
  const fromAod = aodOn;
  hideAod();
  // From the always-on view (not dark): showAod stopped the 30 s status poll and the media card, so start them again
  // (bug audit 2026-11-18: the lock screen after an AOD wake never polled again). The sensor stayed on in AOD.
  if (fromAod && !dark) { litCheck(); tickClock(); pollStatus(); schedulePoll(); lockRefresh(); fpWake(); return; }
  if (!dark) return;
  dark = false;
  quiet(false);
  litCheck();
  setTimeout(warmPin, 900);       // once (warmed): a page that started dark skipped it
  tickClock();
  pollStatus();
  schedulePoll();
  lockRefresh();
  fpStart();
}
document.addEventListener("pointerdown", () => { if (!aodOn) wake(); }, { capture: true, passive: true });

// ---------- live events ----------
// Live reload (#169): only for a file this page actually loaded (the resource list holds every script, module import
// and stylesheet), not every shell/ui file: a push of settings.js reloaded the lock page under the owner's finger.
// Never mid-gesture, with the passcode pane open (the typed digits would go) or while unlocking: try again later.
try { performance.setResourceTimingBufferSize(1000); } catch (e) { /* older WebKit */ }
function usesFile(rel) {
  if (!rel || !rel.startsWith("shell/ui/")) return false;
  const want = "/" + rel.slice("shell/ui/".length);
  const same = (u) => { try { return new URL(u, location.href).pathname === want; } catch (e) { return false; } };
  // the page's own links and scripts (always there), then the resource list for module imports (a load from the
  // memory cache can leave an entry out)
  return want === location.pathname || [...document.querySelectorAll("link[rel=stylesheet][href], script[src]")].some((n) => same(n.href || n.src))
    || performance.getEntriesByType("resource").some((r) => same(r.name));
}
let reloadTimer = 0;
function reloadWhenIdle() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (unlocking) return;                           // the next lock starts a fresh locker and page anyway
    if (aodOn) { reloadWhenIdle(); return; }         // after the always-on display (a lock can last hours)
    if (dark) { location.reload(); return; }         // screen off: nobody sees it, the best moment
    if (lockPin || lock.classList.contains("drag") || lockRaf) { reloadWhenIdle(); return; }
    location.reload();
  }, 1500);
}
const recentEvs = [];      // [type, performance.now()] of the last server events, for the frame-gap lines above
function onEvent(ev) {
  try { window.dispatchEvent(new CustomEvent("phone-event", { detail: ev })); } catch (e) { /* ignore */ }   // mods.js: the mods sheet and script mods' events (docs/MODS.md)
  recentEvs.push([ev.type, performance.now()]);
  if (recentEvs.length > 12) recentEvs.shift();
  switch (ev.type) {
    case "appearance": api("/api/appearance").then(applyWallpaper).catch(() => {}); break;
    case "reload":
      if ((ev.path || "").startsWith("theme/")) $("theme-link").href = "/theme/theme.css?t=" + Date.now();
      else if (usesFile(ev.path)) reloadWhenIdle();   // a file this page loaded changed (lock.js, style.css, a module)
      break;
    case "alarm": lockAlarm(ev.ringing); if (ev.next !== undefined) { nextAlarm = ev.next || null; renderWidgets(); } break;
    case "media": if (!hidden() && !dark && !aodOn) { renderMedia(playersOf(ev) || []); if (ev.media && !mediaT) mediaT = setTimeout(lockMedia, 10000); } break;
    case "activities": lockActivities(ev.items); break;
    case "run": lockRunsSoon(); break;
    case "call": lockCall(ev); break;
    case "lock":              // power key: locked, the screen going dark (or the always-on view)
      if (window.phonePowerMenu) window.phonePowerMenu.event(ev);     // closes an open power menu
      unlocking = false;
      showLock();
      lockCamClose("screen off");
      hud.drop();             // dark or the always-on view: the pill goes at once, with no motion
      if (!ev.aod) { dark = true; hideAod(); clearTimeout(pollTimer); lockMediaStop(); fpStop(); reportAnims("dark"); quiet(true); }   // sensor off while dark
      if (ev.aod) { quiet(false); showAod(); tellDrawn("aod"); setTimeout(() => { if (aodOn) reportAnims("aod 3s"); }, 3000); }
      break;
    case "aod-tick":          // bin/aod tick (aod2): the minute wake of an always-on view that sleeps with the SoC
      if (aodOn) {
        $("aod-in").style.visibility = ev.hide ? "hidden" : "";     // pocket or face down: a black frame (lp1 keeps it)
        tickClock();          // its minute timer ran on the monotonic clock, which stops in suspend
        tellDrawn("aod");
      }
      break;
    case "sos":               // the power key pressed 5 times (bin/power-key, POST /api/emergency/sos)
      if (!aodOn) wake();
      openEmergency({ sos: true, haptic, toast });
      break;
    case "unlock":
      lockCamClose("unlock");
      hud.drop();
      closeEmergency();
      if (!unlocking) finishUnlock();     // flies off, then {op:"unlock"}: home draws its grid under it first (#233)
      break;
    case "power-menu":        // the power key held (powermenu.js, ui lane #53); off and restart work while locked, as on iOS and Android
      if (window.phonePowerMenu) window.phonePowerMenu.event(ev);
      break;
    case "navigate":
      if (ev.view === "lock") { wake(); showLock(); tellDrawn("lock"); }
      break;
    case "notification": case "notification-closed": case "notification-state":
      lockNotifsSoon();
      break;
    case "fingerprint-verify": case "fingerprint-captured":
      onFpEvent(ev);
      break;
    case "security":
      pollStatus().then(() => { lockNotifs(); lockRunsPoll(); });
      break;
    case "controls":
      pollControls();
      break;
    case "hud":               // a volume or brightness key (POST /api/hud)
      hud.show(ev.kind, ev.value, ev.muted);
      break;
    case "audio-output":      // #191: an output switch from any page (the pill's picker repaints)
      hud.outputsChanged(ev.outputs);
      break;
  }
}
function watchEvents(again) {
  const es = new EventSource("/api/events");
  let dropped = !!again;
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* ignore */ } };
  es.onopen = () => { if (dropped) { dropped = false; pollStatus(); } };
  es.onerror = () => { dropped = true; if (es.readyState === EventSource.CLOSED) setTimeout(() => watchEvents(true), 3000); };
}

initFp({ lock, status: () => state.status, unlocking: () => unlocking, aod: () => aodOn, dark: () => dark, hint: (t) => setText($("lock-hint"), t),
  haptic, call, api, finishUnlock: () => { if (!unlocking) finishUnlock(); } });

// The volume and brightness pill (hudpill.js, sweep #129). The overlay's pill is under this surface, so a volume key on
// the lock screen showed nothing; the overlay now leaves it to this page while locked. Only while the lock is lit:
// nothing draws while dark or in the always-on view, and the pill goes at once when the screen does.
const hud = createHud({
  hap: haptic,
  api: (p, b) => call(p, b).then((r) => r.data).catch(() => ({ ok: false })),
  ok: () => !hidden() && !unlocking,
  motion: { reduced: () => root.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches },
});
hud.box.style.zIndex = "70";       // over the call screen (50) and the camera (60), under the always-on view (9000)

// ---------- start ----------
// A lock screen with no content is worse than none: show it at once, fill it as the answers come in.
lock.classList.add("show");
lock.setAttribute("aria-hidden", "false");
tickClock();
api("/api/appearance").then(applyWallpaper).catch(() => {});
pollStatus().then((s) => {
  // Started by a lock that turns the screen off (bin/power-key: POST /api/lock, then dpms off). The page comes up after
  // that lock event went out, so the server's status says so (dark): it starts dark and quiet, with the sensor off, no
  // polling and no keypad warm-up, until the wake (the lock view's navigate event). Before, a fresh locker took the
  // screen for lit and drew for about 12 s at 30 fps as the panel went off (Agent 30's trace, 2026-11-08 00:37).
  if (s && s.dark && !s.aod) { dark = true; quiet(true); tellDrawn("lock"); renderCharge(); lockNotifs(); return; }   // no media polling while dark
  if (s && s.aod) { showAod(); tellDrawn("aod"); } else tellDrawn("lock");
  lockRefresh();
  schedulePoll();
  fpStart();
  setTimeout(warmPin, 900);
});
pollControls();
api("/api/alarms").then((r) => { lockAlarm(r && r.ringing); nextAlarm = (r && r.next) || null; renderWidgets(); }).catch(() => {});
api("/api/calls").then(lockCall).catch(() => {});
api("/api/activities").then((r) => lockActivities(r && r.items)).catch(() => {});
lockRunsPoll();
watchEvents(false);
host({ op: "lock", v: true });
