// Settings view: a list of rows (Agents, Wi-Fi, Bluetooth, Notifications, Haptics,
// Appearance, Display, Battery, Security, History, About). Each row opens a nested page that
// slides in from the right with a back button; the left-edge swipe calls back().
// Created by app.js with createSettings(helpers). Closes with the home pill
// gesture (close) or, from the root list, the left-edge swipe.

import { passcodeEntry, passcodeStrength } from "./passcode.js";
import { secretBox } from "./pwfield.js";
// A namespace, not named imports: the phone's clocks.js can be older than this page (the lock batch waits for the
// owner's clock pick), and a name it lacks must hide one row, not stop Settings from loading (push review B4).
import * as clocks from "./clocks.js";
const CLOCKS = Array.isArray(clocks.CLOCKS) ? clocks.CLOCKS : [];
const CLOCK_DEFAULT = clocks.CLOCK_DEFAULT || "stacked";
const renderClock = typeof clocks.renderClock === "function" ? clocks.renderClock : () => {};
const LAYOUTS = Array.isArray(clocks.LAYOUTS) ? clocks.LAYOUTS : [];
const LAYOUT_DEFAULT = clocks.LAYOUT_DEFAULT || "center";
import { iconControls, wallpaperControls, applyAppearance, suggestWallpaper, glassControls } from "./customize.js";
import { systemPages } from "./settings-system.js";
import { batteryDetails } from "./battery-details.js";
import { explainBattery, renderExplain } from "./battery-explain.js";
import { assistantPage } from "./settings-assistant.js";
import { locationPage } from "./settings-location.js";
import { fingerprintsCard } from "./settings-fingerprints.js";
import { appLockCard } from "./settings-applock.js";
import { bluetoothPage } from "./settings-bluetooth.js";
import { screenTimePage } from "./settings-screentime.js";
import { SETTINGS_INDEX, searchScore, searchNorm } from "./search.js";
import { SETTING_ROWS } from "./settings-index.js";   // #189: every setting row, read off the pages (tools/harness/settings-index.mjs)
import { probe, motionOff, glide, fadeWith, crossfade, now, stop, tracker, edgePull } from "./settings-motion.js";
import { choiceRow } from "./choice.js";
import { pairButton } from "./pairsheet.js";   // #69: send a key from a computer or another phone
import { privacyPage } from "./settings-privacy.js";
import { diagnosticsPage } from "./settings-diagnostics.js";   // Privacy > Diagnostics (passcode, #120)
import { agentTrustCard } from "./settings-agenttrust.js";       // "While an agent works", also on the Agents page (#89)
import { agentsRootCard } from "./settings-agentsroot.js";   // Settings > Agents: the switch of a release image (#242)
import { aiPage } from "./settings-ai.js";           // About > AI features and the data ledger (passcode lane, #42, #43)
import { wifiExtras } from "./settings-wifi.js";
import { accessibilityPage } from "./settings-access.js";
import { soundPage } from "./settings-sound.js";
import { focusPage } from "./settings-focus.js";
import { accountsPage } from "./settings-accounts.js";
import { automationsPage } from "./settings-automations.js";
import { emergencyPage } from "./settings-emergency.js";
import { mobilePage, summaryText as mobileSummary } from "./settings-mobile.js";   // Settings > Mobile network (modem2, shell/cellular.mjs)
import { time as fmtTime, hhmm as fmtHHMM } from "./timefmt.js";   // 12 or 24-hour (#150)

// Settings polish (polish lane, 2026-10-17 evening). Kept here, not in style.css, so it ships with this file.
const POLISH_CSS = `
/* Off switches: light themes (the ones that set --seg-thumb) get a white knob with a soft shadow, as on iOS;
   dark themes keep the --text knob. */
.switch:not(.on)::after { background: var(--seg-thumb, var(--text)); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22), 0 0 0 0.5px rgba(0, 0, 0, 0.06); }
/* Grey explanation lines wrap (up to three lines) instead of ending in an ellipsis after a few words. */
.st-row .grow span.dim { white-space: normal; overflow-wrap: break-word; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
/* Wi-Fi rows: lock and signal glyphs instead of percentages. */
.st-sig { display: flex; align-items: center; gap: calc(8px * var(--u)); color: var(--text-dim-2); flex: none; }
.st-sig .wifi { width: calc(17px * var(--u)); height: calc(14px * var(--u)); stroke: currentColor; stroke-width: 1.7; fill: none; }
.st-sig .wifi circle { stroke: none; fill: currentColor; }
.st-sig .lk { width: calc(13px * var(--u)); height: calc(13px * var(--u)); stroke: currentColor; stroke-width: 2; fill: none; }
/* No scroll bar on the Settings pages (WebKitGTK drew one on every page; touch only, momentum unchanged). */
#st-scroll, .st-page { scrollbar-width: none; }
#st-scroll::-webkit-scrollbar, .st-page::-webkit-scrollbar { display: none; width: 0; }
/* Root row glyph tiles (settings.js ROW_ICON). */
.st-ric { width: calc(30px * var(--u)); height: calc(30px * var(--u)); border-radius: calc(var(--radius-sm) * 0.66); background: var(--c); color: #fff; display: grid; place-items: center; flex: none; margin-left: calc(-4px * var(--u)); }
.st-ric svg { width: calc(19px * var(--u)); height: calc(19px * var(--u)); fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.st-ric i.m { width: calc(19px * var(--u)); height: calc(19px * var(--u)); background: currentColor; -webkit-mask: var(--m) center / contain no-repeat; mask: var(--m) center / contain no-repeat; }
html[data-icon-style="themed"] .st-ric, html[data-icon-style="tinted"] .st-ric { background: color-mix(in srgb, var(--accent) 18%, var(--surface-2)); color: var(--accent); }
/* Agent logos in the notification app list are one-colour glyphs (as on the lock screen). */
.st-appicon.mask::before { content: ""; width: 62%; height: 62%; background: var(--text-dim); -webkit-mask: var(--m) center / contain no-repeat; mask: var(--m) center / contain no-repeat; }
`;

export function createSettings(d) {
  const { api, el, toast, pillGesture, logoInto, openSwitcher, pillDown } = d;
  const polish = document.createElement("style");
  polish.id = "st-polish";
  polish.textContent = POLISH_CSS;
  document.head.append(polish);
  const haptic = d.haptic || (() => {});
  const idle = d.idle || (() => document.hidden);
  const root = document.getElementById("settings");
  const scroll = document.getElementById("st-scroll");
  edgePull(scroll);          // rubber band past the ends (#210)
  const post = (path, body) => api(path, body || {});

  let agents = [];
  const logins = {};     // agent id -> {kind, state, url, code, text, secret, log: []}
  const panelHosts = {}; // agent id -> element that holds the login panel
  const cards = {};      // section name -> card element
  const pages = {};      // page id -> {el, body, title, load}
  const sums = {};       // page id -> summary element on the root list
  const stack = [];      // open nested page ids, last is on top

  // ---------- small builders ----------
  // A titled card inside a page body. An empty title leaves the label out.
  function group(key, title, body) {
    const g = el("div", "st-group");
    g.id = "st-" + key;
    if (title) g.append(el("div", "st-label", title));
    cards[key] = el("div", "st-card");
    g.append(cards[key]);
    body.append(g);
    return cards[key];
  }
  function btn(label, cls, fn) {
    const b = el("button", "st-btn " + (cls || ""), label);
    b.onclick = (e) => { haptic("tap"); fn(e); };
    return b;
  }
  // A destructive button that asks for a second tap (#131): the first tap arms it (armedLabel) for 4 s, the second
  // runs it. The arming lives on the button, so a re-render keeps it with its button and a new button never inherits
  // an old one's (Install's armed time was outside the button: a re-render showed "Install" while one tap installed).
  function armedBtn(label, armedLabel, cls, run, ms = 4000) {
    let until = 0, timer = 0;
    const b = btn(label, cls, () => {
      clearTimeout(timer);
      if (Date.now() > until) {
        until = Date.now() + ms;
        b.textContent = armedLabel;
        b.classList.add("armed");
        timer = setTimeout(() => { until = 0; b.textContent = label; b.classList.remove("armed"); }, ms);
        return;
      }
      until = 0;
      b.textContent = label;
      b.classList.remove("armed");
      run();
    });
    return b;
  }
  // A change failed when its callback threw or answered {ok:false} (#131: a switch stayed where the finger put it, a
  // state the phone never reached). {said:true}: the callback already told the owner.
  const failed = (r) => r === false || !!(r && typeof r === "object" && r.ok === false);
  async function outcome(run, failText) {
    let r;
    try { r = await run(); } catch (e) { return failText || "Couldn't change it"; }
    return failed(r) ? (r && r.said ? "" : (r && r.error) || failText || "Couldn't change it") : null;
  }
  // A switch (role switch, its row's label as its name, row()): on at once, back where it was if the change fails.
  function toggle(on, fn, failText) {
    const t = el("button", "switch" + (on ? " on" : ""));
    t.setAttribute("role", "switch");
    const show = (v) => { t.classList.toggle("on", v); t.setAttribute("aria-checked", String(v)); };
    show(!!on);
    let busy = false;
    t.onclick = async () => {
      if (busy) return;               // one change at a time: a second tap while the first is on its way does nothing
      const next = !t.classList.contains("on");
      show(next);
      haptic("click");
      busy = true;
      const no = await outcome(() => fn(next), failText);
      busy = false;
      if (no != null) { show(!next); haptic("error"); if (no) toast(no); }
    };
    return t;
  }
  function row(label, right, sub) {
    const r = el("div", "st-row");
    const g = el("div", "grow");
    g.append(el("span", "", label));
    if (sub) g.append(el("span", "dim", sub));
    r.append(g);
    if (right != null) r.append(typeof right === "string" ? el("span", "mono-v", right) : right);
    // a switch is named by its row ("Wi-Fi, switch, on" to a screen reader and to an agent's screen_read)
    if (right && right.classList && right.classList.contains("switch") && !right.hasAttribute("aria-label") && typeof label === "string") right.setAttribute("aria-label", label);
    // a tap anywhere on a switch's row flips it, as on iOS and Android (#187); other controls in the row keep their taps
    if (right && right.classList && right.classList.contains("switch")) {
      r.classList.add("st-tog");
      r.addEventListener("click", (e) => { if (!e.target.closest("button, a, input, select, textarea, [role=switch]") && !right.disabled) right.click(); });
    }
    return r;
  }
  function note(card, text) {
    card.textContent = "";
    card.append(row(text));
  }
  const num = (v, unit) => (v == null ? "n/a" : v + unit);
  const gb = (n) => (n / 1073741824).toFixed(1) + " GB";
  const CHEVRON = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';

  // Slider that plays a tick at every 10% step. onStep(value) runs at each step (may be async, the tick waits for it),
  // onDone(value) when the finger lifts. It moves with the finger from where it was, as the control center's does
  // (#131: a native range jumped to the touch point): a sideways move of 8 px starts it, an up or down move scrolls the
  // page. It keeps a range input's interface for its callers: .value, "input" while it moves, arrow keys.
  // stops (#185): N stops instead of 10% steps; the tick plays at each stop and the lift settles on the nearest one.
  function slider(value, onStep, onDone, test, stops) {
    const s = el("div", "st-slider st-rel");
    const track = el("span", "tr"), fill = el("i", "fi"), thumb = el("b", "th");
    track.append(fill);
    s.append(track, thumb);
    s.tabIndex = 0;
    s.setAttribute("role", "slider");
    s.setAttribute("aria-valuemin", "0");
    s.setAttribute("aria-valuemax", "100");
    const clamp = (x) => Math.max(0, Math.min(100, Math.round(Number(x) || 0)));
    let v = clamp(value);
    const paint = () => { s.style.setProperty("--p", String(v / 100)); s.setAttribute("aria-valuenow", String(v)); };
    Object.defineProperty(s, "value", { get: () => String(v), set: (x) => { v = clamp(x); paint(); } });
    paint();
    const bucket = (x) => (stops ? Math.round((x / 100) * (stops - 1)) : Math.floor(x / 10));
    const snap = () => { if (stops) { v = Math.round((bucket(v) * 100) / (stops - 1)); paint(); } };
    let last = bucket(v), busy = false, again = false;
    const step = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try { await onStep(v); } catch (e) { /* ignore */ }
      haptic("tick", !!test);
      busy = false;
      if (again) { again = false; step(); }
    };
    const moved = () => {
      s.dispatchEvent(new Event("input"));
      const b = bucket(v);
      if (b !== last) { last = b; step(); }
    };
    let id = null, x0 = 0, y0 = 0, v0 = 0, width = 1, dragging = false;
    s.addEventListener("pointerdown", (e) => {
      if (id != null && !dragging) id = null;           // a touch whose lift never came
      if (id != null) return;
      id = e.pointerId; x0 = e.clientX; y0 = e.clientY; v0 = v; dragging = false;
      width = track.getBoundingClientRect().width || 1;
    });
    s.addEventListener("pointermove", (e) => {
      if (e.pointerId !== id) return;
      if (!dragging) {
        const dx = Math.abs(e.clientX - x0), dy = Math.abs(e.clientY - y0);
        if (dy >= 8 && dy >= dx) { id = null; return; }   // the page scrolls
        if (dx < 8) return;
        dragging = true;
        x0 = e.clientX; v0 = v;                          // no jump: the slop is not added
        try { s.setPointerCapture(e.pointerId); } catch (err) { /* gone */ }
        s.classList.add("drag");
      }
      const nv = clamp(v0 + ((e.clientX - x0) / width) * 100);
      if (nv !== v) { v = nv; paint(); moved(); }
    });
    const up = (e) => {
      if (e.pointerId !== id) return;
      id = null;
      if (!dragging) return;
      dragging = false;
      s.classList.remove("drag");
      snap();
      onDone(v);
    };
    s.addEventListener("pointerup", up);
    s.addEventListener("pointercancel", up);
    s.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10, Home: -100, End: 100 }[e.key];
      if (!d) return;
      e.preventDefault();
      const nv = clamp(v + (stops && Math.abs(d) === 1 ? (d * 100) / (stops - 1) : d));
      if (nv === v) return;
      v = nv; paint(); moved(); onDone(v);
    });
    return s;
  }

  // ---------- nested pages ----------
  function makePage(id, title, load) {
    const page = el("div", "st-page");
    edgePull(page);
    page.id = "stp-" + id;
    page.setAttribute("aria-hidden", "true");
    const nav = el("div", "st-nav");
    const back = el("button", "st-back");
    back.innerHTML = '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>';
    const backLabel = el("span", "", "Settings");
    back.append(backLabel);
    back.onclick = () => { haptic("tick"); pop(); };
    nav.append(back, el("div", "st-ntitle", title));
    const body = el("div", "st-body");
    const big = el("div", "st-title", title);
    body.append(big);
    page.append(nav, body);
    root.insertBefore(page, document.getElementById("st-pill"));
    smallTitle(page, nav, big);
    pages[id] = { el: page, body, title, load, backLabel };
    return pages[id];
  }

  const topEl = () => (stack.length ? pages[stack[stack.length - 1]].el : scroll);

  // Pages whose data takes seconds (the load functions replace these rows): show the card at once
  // with a quiet static "Loading" row instead of a blank page.
  const LOADING = { wifi: ["wifi"], history: ["history"], haptics: ["haptics"], memory: ["memory", "memApps"], display: ["display"], battery: ["battery"], bluetooth: ["bluetooth"] };
  function showLoading(id) {
    for (const key of LOADING[id] || []) {
      const card = cards[key];
      if (!card || card.children.length) continue;
      const r = row("Loading");
      r.classList.add("loading");
      card.append(r);
      if (key === "memApps") memSig = "\0";     // so renderMemApps rebuilds the card
    }
  }

  // ---------- page motion ----------
  // Rest places come from classes (style.css, settings section): a page is off to the right,
  // .open (on screen) or .open.under (28% to the left, under the next page). A move sets the
  // classes for where it ends and plays a spring from where the page is drawn now, so a push,
  // pop or back swipe can take over from one still running. The shade dims the page underneath.
  const UNDER = 0.28;
  const shade = el("div", "st-shade");
  root.insertBefore(shade, document.getElementById("st-pill"));
  const W = () => root.clientWidth || window.innerWidth;
  let moveSeq = 0;
  // Top page from x to tx (px), the page under it in parallax, the shade between. v in px/s.
  function slide(top, under, depth, x, tx, v, done) {
    const w = W(), ux = (px) => -UNDER * (w - px);
    const seq = ++moveSeq;
    shade.style.zIndex = String(2 * depth - 1);
    shade.classList.add("on");
    const a = glide(top, [x, 0], [tx, 0], v, "page", true);
    glide(under, [ux(x), 0], [ux(tx), 0], v * UNDER, "page", true);
    fadeWith(shade, 1 - x / w, 1 - tx / w, a, true);
    const fin = () => {
      if (seq === moveSeq) { stop(shade, true); shade.classList.remove("on"); }
      if (done) done();
    };
    if (a) { a.onfinish = fin; a.oncancel = () => { if (done) done(); }; } else fin();
  }

  function push(id, opts, instant) {
    if (id === "assistant") id = "agents";      // the old Settings > Assistant lives on the Agents page now (#122)
    const p = pages[id];
    if (!p || stack.includes(id)) return;
    const t0 = performance.now();
    p.backLabel.textContent = stack.length ? pages[stack[stack.length - 1]].title : "Settings";
    const under = topEl();
    const x0 = p.el.classList.contains("leaving") ? now(p.el).x : W();
    stack.push(id);
    root.toggleAttribute("data-sub", true);     // #235: app.js lays the sub-page's picture under the status bar
    p.el.style.zIndex = String(2 * stack.length);
    p.el.classList.remove("leaving");
    if (!p.el.classList.contains("open")) p.el.scrollTop = 0;
    under.classList.add("under");
    p.el.classList.add("open");
    p.el.setAttribute("aria-hidden", "false");
    if (instant) { stop(p.el, true); stop(under, true); }
    else {
      if (motionOff()) { stop(under, true); crossfade(p.el, true); }
      else slide(p.el, under, stack.length, x0, 0, 0);
    }
    showLoading(id);
    const fresh = p.prepAt && performance.now() - p.prepAt < 1500;
    p.prepAt = 0;
    p.el.classList.remove("prep");
    if (p.load && !fresh) p.load(opts || {});
    probe("push " + id, performance.now() - t0);
  }
  // Touch down on a root row: start loading its page and let WebKit paint it off screen while the
  // finger is still down, so the push that follows the tap starts with a ready page.
  // Pages whose loader starts work beyond reading (an update check, a Wi-Fi or Bluetooth scan, a
  // storage walk) are left out: a touch that turns into a scroll must not start that.
  const NO_PREP = new Set(["updates", "wifi", "bluetooth", "storage", "history"]);
  function prep(id) {
    const p = pages[id];
    if (!p || NO_PREP.has(id) || stack.includes(id) || stack.length || motionOff()) return;
    p.prepAt = performance.now();
    p.el.scrollTop = 0;
    p.el.classList.add("prep");
    showLoading(id);
    if (p.load) p.load({});
    clearTimeout(p.prepTimer);
    p.prepTimer = setTimeout(() => { if (!p.el.classList.contains("open")) p.el.classList.remove("prep"); }, 1500);
  }

  // v: finger speed in px/s, x: where the page is (a back swipe hands both over).
  function pop(v, x) {
    const id = stack.pop();
    if (!id) return false;
    root.toggleAttribute("data-sub", stack.length > 0);
    probe("pop " + id, 0);
    const p = pages[id];
    const under = topEl();
    const x0 = x != null ? x : now(p.el).x;
    p.el.classList.remove("open");
    p.el.classList.add("leaving");
    p.el.setAttribute("aria-hidden", "true");
    under.classList.remove("under");
    // The root summaries and the notification list refresh once the page is gone, so new text
    // never lays out a page while it moves.
    const top = stack.length ? stack[stack.length - 1] : null;
    const fin = () => {
      if (!p.el.classList.contains("open")) p.el.classList.remove("leaving");
      if (stack[stack.length - 1] !== top || !root.classList.contains("open")) return;
      if (!top) loadSummaries(id);
      else if (top === "notifications") loadNotifications();
    };
    if (motionOff()) { stop(under, true); stop(p.el, true); crossfade(p.el, false).onfinish = fin; }
    else slide(p.el, under, stack.length + 1, x0, W(), v || 0, fin);
    return true;
  }

  // Interactive back: a drag from the left edge strip (#edge, app.js) moves the top page with the
  // finger, the page under it follows in parallax; let go past 42% of the width or with a flick
  // to go back, else it springs back. Taken in the capture phase, before app.js's edge handler,
  // and only while a nested page is the topmost thing (the root list keeps app.js's back arrow).
  const edge = document.getElementById("edge");
  const ABOVE = "#switcher.open, #csheet.open, #appview.open, #confirm:not([hidden]), #popup:not([hidden]), #transcript.open";
  let drag = null;
  function place(x) {
    const w = drag.w;
    drag.x = x;
    drag.top.style.transform = "translate3d(" + x + "px,0,0)";
    drag.under.style.transform = "translate3d(" + -UNDER * (w - x) + "px,0,0)";
    shade.style.opacity = String(1 - x / w);
    // A haptic where a lift would go back, as the back pill gives when it arms (owner 2026-11-14)
    const past = x > w * 0.42;
    if (past !== drag.past) { drag.past = past; haptic(past ? "tap" : "tick"); }
  }
  function endDrag(cancelled) {
    const d = drag;
    drag = null;
    const v = d.tr.v() * 1000;
    d.top.style.transform = d.under.style.transform = shade.style.opacity = "";
    const go = !cancelled && (v > 350 || (d.x > d.w * 0.42 && v > -200));
    if (go) { if (!d.past) haptic("tap"); pop(v, d.x); }     // a flick that never crossed gets its haptic now
    else slide(d.top, d.under, stack.length, d.x, 0, v);
  }
  window.addEventListener("pointerdown", (e) => {
    // A back drag whose lift never came kept drag set: the page stayed part way out with the shade over it, and
    // the edge took no new back drag (2026-10-21). A new first finger means that finger is gone.
    if (drag && e.isPrimary && e.pointerType !== "mouse") endDrag(true);
    if (e.target !== edge || drag || !stack.length || !root.classList.contains("open") || motionOff()) return;
    if (document.querySelector(ABOVE)) return;
    e.stopImmediatePropagation();
    const top = pages[stack[stack.length - 1]].el;
    const under = stack.length > 1 ? pages[stack[stack.length - 2]].el : scroll;
    const x = Math.max(0, now(top).x);       // catches a page still sliding
    stop(top); stop(under); stop(shade);
    moveSeq++;
    drag = { id: e.pointerId, off: e.clientX - x, top, under, x, w: W(), tr: tracker(), past: false };
    drag.tr.add(x);
    shade.style.zIndex = String(2 * stack.length - 1);
    shade.classList.add("on");
    place(x);
    try { edge.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  }, true);
  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = Math.max(0, e.clientX - drag.off);
    drag.tr.add(x);
    place(x);
  }, true);
  window.addEventListener("pointerup", (e) => { if (drag && e.pointerId === drag.id) endDrag(false); }, true);
  window.addEventListener("pointercancel", (e) => { if (drag && e.pointerId === drag.id) endDrag(true); }, true);
  // The page hidden under the finger (an app opened, the screen went off) sends no pointerup either.
  document.addEventListener("visibilitychange", () => { if (document.hidden && drag) endDrag(true); });
  window.addEventListener("phone-away", () => { if (drag) endDrag(true); });

  // Large title: when it scrolls under the bar, the small title fades in there with a hairline.
  // An IntersectionObserver fires only when the title crosses the bar, nothing runs per frame.
  function smallTitle(scroller, nav, big) {
    if (!window.IntersectionObserver) return;
    const io = new IntersectionObserver((es) => {
      for (const en of es) nav.classList.toggle("small", !en.isIntersecting);
    }, { root: scroller, rootMargin: "-" + Math.round((nav.offsetHeight || 50) + 4) + "px 0px 0px 0px", threshold: 0 });
    io.observe(big);
  }

  // ---------- root list ----------
  const ROWS = [
    [["agents", "Agents"]],   // the Agents app's page (#259: a fixed name; the voice assistant's name is a field inside); the old Assistant row is in it now
    [["wifi", "Wi-Fi"], ["mobile", "Cellular"], ["bluetooth", "Bluetooth"], ["location", "Location"]],
    [["notifications", "Notifications"], ["sound", "Sound"], ["focus", "Focus"], ["alarms", "Alarms"], ["haptics", "Haptics"], ["security", "Security"], ["emergency", "Emergency"], ["privacy", "Privacy"], ["accounts", "Accounts"]],
    [["appearance", "Appearance"], ["display", "Display"], ["accessibility", "Accessibility"], ["battery", "Battery"], ["screentime", "Screen time"], ["automations", "Automations"], ["memory", "Memory"]],
    [["updates", "Software update"], ["storage", "Storage"], ["defaults", "Default apps"], ["datetime", "Date & time"]],
    [["history", "History"], ["about", "About"], ["reset", "Reset"]],
  ];

  // Root rows lead with a small glyph tile, as on iOS and Android: a fixed colour per row with "Color"
  // icons, the accent on a soft tile with "Tinted" icons (data-icon-style on <html>). UI glyphs, not app icons.
  const ROW_ICON = {
    agents: ["#5E5CE6", '<path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>'],
    assistant: ["#BF5AF2", '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'],
    wifi: ["#0A84FF", '<path d="M2.5 9a13.5 13.5 0 0 1 19 0M5.5 12.2a9.2 9.2 0 0 1 13 0M8.6 15.4a4.8 4.8 0 0 1 6.8 0"/><circle cx="12" cy="18.6" r="1" fill="currentColor"/>'],
    bluetooth: ["#0A84FF", '<path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/>'],
    mobile: ["#34C759", '<path d="M5 19.5v-3M9.7 19.5v-6M14.3 19.5v-9M19 19.5v-12"/>'],
    location: ["#30B0C7", '<path d="M20 4L4 11l7 2 2 7z"/>'],
    notifications: ["#FF3B30", '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 20.5a2 2 0 0 0 4 0"/>'],
    alarms: ["#FF9F0A", '<circle cx="12" cy="13" r="7.5"/><path d="M12 9v4l2.5 2.5M4 5.5l3-2.5M20 5.5l-3-2.5"/>'],
    haptics: ["#FF375F", '<rect x="8" y="3.5" width="8" height="17" rx="2"/><path d="M4.5 9v6M19.5 9v6"/>'],
    security: ["#8E8E93", '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>'],
    appearance: ["#32ADE6", '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/>'],
    display: ["#0A84FF", '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5"/>'],
    battery: ["#34C759", '<rect x="2.5" y="7.5" width="17" height="9" rx="2.5"/><path d="M21.5 10.5v3"/><rect x="5" y="10" width="8" height="4" rx="1" fill="currentColor" stroke="none"/>'],
    screentime: ["#5E5CE6", '<path d="M7 3.5h10M7 20.5h10M8 3.5c0 4.5 8 4.5 8 8.5s-8 4-8 8.5M16 3.5c0 4.5-8 4.5-8 8.5s8 4 8 8.5"/>'],
    memory: ["#8E8E93", '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3"/>'],
    updates: ["#8E8E93", '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>'],
    storage: ["#8E8E93", '<ellipse cx="12" cy="6.5" rx="7" ry="3"/><path d="M5 6.5v11c0 1.7 3.1 3 7 3s7-1.3 7-3v-11M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>'],
    defaults: ["#8E8E93", '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'],
    history: ["#FF9F0A", '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4M12 8v4l3 2"/>'],
    about: ["#8E8E93", '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.5v.5"/>'],
    datetime: ["#FF9F0A", '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>'],
    reset: ["#FF3B30", '<path d="M5 12a7 7 0 1 0 2.1-5M5 4v4h4"/>'],
    privacy: ["#0A84FF", null, "pv/hand.png"],     // a generated raster glyph (pv/make-glyph.py), shown as a mask
    automations: ["#5E5CE6", null, "gl/automations.png"],
    accounts: ["#0A84FF", null, "gl/accounts.png"],     // raster glyph (tmp/ui/1106/make-accounts.py, board #82)
    focus: ["#5E5CE6", null, "gl/focus.png"],     // raster glyph (tmp/ui/1106/make-focus.py, board #76)
    sound: ["#FF375F", null, "gl/sound.png"],     // raster glyph (tmp/ui/1106/make-sound.py, board #75)
    accessibility: ["#0A84FF", null, "gl/access.png"],     // raster glyph (tmp/ui/1106/make-access.py, board #74)
    emergency: ["#FF3B30", null, "pm/emergency.png"],     // the power menu's raster star (pm/make-icons.py)   // gl/make-glyphs.py (Automations, passcode lane, board #63)
  };
  function rowIcon(id) {
    const d = ROW_ICON[id];
    const s = el("span", "st-ric");
    if (!d) return s;
    s.style.setProperty("--c", d[0]);
    if (d[2]) { const i = el("i", "m"); i.style.setProperty("--m", "url(" + d[2] + ")"); s.append(i); return s; }
    s.innerHTML = '<svg viewBox="0 0 24 24">' + d[1] + "</svg>";
    return s;
  }

  function buildRoot() {
    const rnav = el("div", "st-nav st-rootnav");
    rnav.append(el("div", "st-ntitle", "Settings"));
    const big = el("div", "st-title", "Settings");
    scroll.append(rnav, big, searchBox());
    smallTitle(scroll, rnav, big);
    for (const set of ROWS) {
      const g = el("div", "st-group");
      const card = el("div", "st-card");
      for (const [id, title] of set) {
        const r = el("button", "st-row st-nav-row");
        r.setAttribute("data-page", id);
        const g2 = el("div", "grow");
        g2.append(el("span", "", title));
        const sum = el("span", "mono-v", "");
        sums[id] = sum;
        const chev = el("span", "st-chev");
        chev.innerHTML = CHEVRON;
        r.append(rowIcon(id), g2, sum, chev);
        r.onclick = () => { haptic("tick"); push(id); };
        r.addEventListener("pointerdown", () => prep(id));
        card.append(r);
      }
      g.append(card);
      scroll.append(g);
    }
  }

  // Search at the top of the list (iOS, 2026-11-01, home lane): typing hides the groups and lists matching pages and
  // settings, ranked like system search (search.js SETTINGS_INDEX and its score, plus every page's title), each with
  // the page it lives on. A tap opens that page; the field empties when Settings closes.
  let sQuery = null, sResults = null, sClear = null;
  const rootTitle = (id) => { for (const set of ROWS) for (const [rid, t] of set) if (rid === id) return t; return null; };
  const PARENT = { wallpaper: "appearance", icons: "appearance", effects: "appearance", textsize: "appearance", themes: "appearance" };
  function searchBox() {
    const wrap = el("div", "st-search");
    wrap.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
    sQuery = el("input", "st-sq");
    Object.assign(sQuery, { type: "search", placeholder: "Search", autocapitalize: "none", autocorrect: "off", spellcheck: false, enterKeyHint: "search" });
    sQuery.setAttribute("aria-label", "Search Settings");
    sClear = el("button", "st-sx");
    sClear.type = "button";
    sClear.setAttribute("aria-label", "Clear");
    sClear.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 8l8 8M16 8l-8 8"/></svg>';
    sClear.hidden = true;
    sClear.onclick = () => { haptic("tick"); sQuery.value = ""; runSearch(); sQuery.focus(); };
    sQuery.addEventListener("input", runSearch);
    sQuery.addEventListener("keydown", (e) => { if (e.key === "Enter") { const f = sResults && sResults.querySelector(".st-row"); if (f) f.click(); } });
    sResults = el("div", "st-group st-sres");
    sResults.hidden = true;
    wrap.append(sQuery, sClear);
    const box = el("div", "st-searchwrap");
    box.append(wrap, sResults);
    return box;
  }
  // A search hit for one setting (#131: it opened the page only): once the page has drawn the row with that label, it
  // scrolls to the middle and flashes. The page may still be loading: looked for over about 3 s. #189: a row's id is
  // page / card / label (settings-index.js); with a card key the row is looked for in that card first, so two rows
  // with one label on a page ("From" under Dark mode and under Night light) each land on their own.
  function reveal(id, title, key) {
    const want = searchNorm(title);
    let tries = 0;
    const look = () => {
      const p = pages[id];
      if (!p || !p.el.classList.contains("open")) return;
      const card = key ? [...p.body.querySelectorAll(".st-group")].find((g) => g.id === "st-" + key) : null;
      const match = (r) => {
        const l = r.querySelector(".grow > span, :scope > span, :scope > .st-pad-head > span");
        return l && searchNorm(l.textContent.trim()) === want;
      };
      const hit = (card && [...card.querySelectorAll(".st-row, .st-pad")].find(match)) || [...p.body.querySelectorAll(".st-row, .st-pad")].find(match);
      if (!hit) { if (++tries < 30) setTimeout(look, 100); return; }
      hit.scrollIntoView({ block: "center", behavior: motionOff() ? "auto" : "smooth" });
      hit.classList.remove("st-flash");
      void hit.offsetWidth;
      hit.classList.add("st-flash");
      setTimeout(() => hit.classList.remove("st-flash"), 3000);    // #189: held 3 s (style.css .st-flash), as Android's search highlight lingers
    };
    setTimeout(look, 350);           // after the page's slide
  }
  function runSearch() {
    const q = searchNorm(sQuery.value.trim());
    sClear.hidden = !q;
    scroll.classList.toggle("st-searching", !!q);
    sResults.hidden = !q;
    sResults.textContent = "";
    if (!q) return;
    const best = new Map();       // "page|title" -> [score, page, title, card key]
    const add = (id, title, kw, key) => {
      if (!pages[id]) return;
      const s = searchScore(q, title, kw);
      const k = id + "|" + title, had = best.get(k);
      if (s >= 20 && (!had || had[0] < s)) best.set(k, [s, id, title, key || (had && had[3])]);
      else if (had && key && !had[3]) had[3] = key;
    };
    for (const [id, title, kw] of SETTINGS_INDEX) add(id, title, kw);
    for (const id of Object.keys(pages)) if (id !== "notif-app") add(id, pages[id].title, "");
    // #189: every setting row by its own label, with its card's heading as keywords. A row that only
    // leads to another page under that page's own title (Appearance > Wallpaper) is that page's hit already.
    const titles = new Set(Object.values(pages).map((p) => p.title));
    for (const [id, label, head, kind, key] of SETTING_ROWS) {
      if (kind === "nav" && titles.has(label)) continue;
      if (pages[id]) add(id, label, head, key);
    }
    const hits = [...best.values()].sort((a, b) => b[0] - a[0] || a[2].localeCompare(b[2])).slice(0, 12);
    const card = el("div", "st-card");
    for (const [, id, title, key] of hits) {
      const r = el("button", "st-row st-nav-row");
      r.dataset.sid = id + "/" + (key || "") + "/" + title;     // the row's id (settings-index.js): what the harness asks for
      const g2 = el("div", "grow");
      g2.append(el("span", "", title));
      const head = key && (SETTING_ROWS.find((x) => x[0] === id && x[4] === key && x[1] === title) || [])[2];
      const where = title === pages[id].title ? rootTitle(PARENT[id]) : pages[id].title + (head && searchNorm(head) !== searchNorm(title) ? ", " + head : "");
      if (where && where !== title) g2.append(el("span", "dim", where));
      const chev = el("span", "st-chev");
      chev.innerHTML = CHEVRON;
      r.append(rowIcon(PARENT[id] || id), g2, chev);
      r.onclick = () => { haptic("tick"); if (document.activeElement === sQuery) sQuery.blur(); push(id); if (title !== pages[id].title) reveal(id, title, key); };
      r.addEventListener("pointerdown", () => prep(id));
      card.append(r);
    }
    if (!hits.length) card.append(row("No results for \u201c" + sQuery.value.trim() + "\u201d"));
    sResults.append(card);
  }
  function clearSearch() { if (sQuery && sQuery.value) { sQuery.value = ""; runSearch(); } }

  function agentSummary() {
    const on = agents.filter((a) => a.loggedIn === true);
    if (!agents.length) return "";
    if (on.length === 1) return on[0].name + " signed in";
    if (!on.length) return agents.some((a) => a.installed && a.free) ? "Not signed in · Free models" : "Not signed in";
    return on.length + " of " + agents.length + " signed in";
  }

  // The root's summaries: one request each, all at once (#131: about twelve in a row on every open). After a page
  // closes, only the summaries that page can change are asked again (only: the page's id; one not listed asks all).
  const SUMMARY_OF = {
    wifi: ["controls"], mobile: ["controls"], bluetooth: ["controls"], notifications: ["controls"], battery: ["controls"], appearance: ["controls"], display: ["controls"],
    focus: ["focus", "controls"], security: ["security"], memory: ["memory"], alarms: ["alarms"], haptics: ["haptics"],
    updates: ["system"], storage: ["system"], datetime: ["system"], accessibility: ["accessibility"], sound: ["sound"], accounts: ["accounts"],
    agents: [], location: [], emergency: [], privacy: [], screentime: [], automations: [], defaults: [], history: [], about: [], reset: [],
  };
  async function loadSummaries(only) {
    sums.agents.textContent = agentSummary();
    const tasks = {
      controls: async () => {
        const c = await api("/api/controls");
        sums.wifi.textContent = c.wifi ? (c.wifi.on ? c.wifi.ssid || "On" : "Off") : "";
        if (sums.mobile) sums.mobile.textContent = mobileSummary(c);
        sums.bluetooth.textContent = c.bluetooth ? (c.bluetooth.on ? c.bluetooth.device || "On" : "Off") : "";
        const n = c.notifications || {};
        sums.notifications.textContent = c.dnd ? "Do not disturb" : n.unread ? n.unread + " unread" : "";
        if (c.battery) sums.battery.textContent = c.battery.capacity == null ? "" : c.battery.capacity + "%" + (c.battery.status === "Charging" ? " charging" : "");   // no battery (an emulator): no "null%"
        const t = c.appearance && c.appearance.theme;
        if (t) sums.appearance.textContent = String(t).replace(/^./, (x) => x.toUpperCase());
      },
      security: async () => { await d.security.refresh(); sums.security.textContent = d.security.has() ? "Passcode on" : "Off"; },
      memory: async () => { const m = await api("/api/memory"); sums.memory.textContent = gb(m.available) + " free"; },
      alarms: async () => { const a = await api("/api/alarms"); const on = (a.alarms || []).filter((x) => x.on).length; sums.alarms.textContent = on ? on + " on" : ""; },
      haptics: async () => { const h = await api("/api/haptics"); sums.haptics.textContent = h.enabled ? h.intensity + "%" : "Off"; },
      system: () => sysPages && sysPages.summaries(sums),
      accessibility: () => accPage && accPage.summary(),
      sound: () => sndPage && sndPage.summary(),
      focus: () => fcPage && fcPage.summary(),
      accounts: () => acPage && acPage.summary(),
    };
    const which = only && SUMMARY_OF[only] ? SUMMARY_OF[only] : Object.keys(tasks);
    // a summary whose route is missing or down keeps its text
    await Promise.all(which.map((k) => Promise.resolve().then(tasks[k]).catch(() => {})));
  }

  // ---------- agents ----------
  async function loadAgents() {
    try {
      agents = await api("/api/agents");
      d.agentsChanged(agents);
    } catch (e) { toast("Could not load agents"); }
    renderAgents();
    sums.agents.textContent = agentSummary();
  }

  function renderAgents() {
    cards.agents.textContent = "";
    for (const a of agents) cards.agents.append(agentCard(a));
  }

  function statusLine(a) {
    if (!a.installed) return "Not installed";
    if (a.loggedIn === true) return "Signed in" + (a.account ? " · " + a.account : "");
    if (a.free) return "Not signed in · Free models available";
    return "Not signed in";
  }

  function agentCard(a) {
    const box = el("div", "st-agent");
    const head = el("div", "st-agent-head");
    const lg = el("span", "logo");
    logoInto(lg, a.id, a.name);
    const info = el("div", "grow");
    const title = el("span", "", a.name);
    if (a.installed && a.loggedIn === true) title.append(el("span", "st-pill signed", "Signed in"));
    else if (a.installed && a.loggedIn !== true && a.free) title.append(el("span", "st-pill free", "Free"));
    info.append(title, el("span", "dim", statusLine(a)));
    head.append(lg, info);
    if (!logins[a.id]) {
      if (!a.installed) head.append(btn("Install", "primary", () => start(a, "install", "/api/agents/install")));
      else if (a.loggedIn === true) head.append(btn("Sign out", "", () => signOut(a)));
      else head.append(btn("Sign in", "primary", () => start(a, "login", "/api/agents/login")));
    }
    const host = el("div");
    panelHosts[a.id] = host;
    box.append(head, host);
    renderPanel(a.id);
    return box;
  }

  async function start(a, kind, path, extra = {}) {
    logins[a.id] = { kind, state: "starting", log: [] };
    renderAgents();
    try { await post(path, { id: a.id, ...extra }); }
    catch (e) { delete logins[a.id]; renderAgents(); toast("Could not start " + kind); }
  }
  async function signOut(a) {
    try { await post("/api/agents/logout", { id: a.id }); } catch (e) { toast("Could not sign out"); }
    loadAgents();
  }
  async function cancel(id) {
    try { await post("/api/agents/login/cancel", { id }); } catch (e) { /* ignore */ }
    delete logins[id];
    loadAgents();
  }

  // Login panel inside an agent card. Rebuilt when the login state changes.
  function renderPanel(id) {
    const host = panelHosts[id];
    const p = logins[id];
    if (!host) return;
    host.textContent = "";
    if (!p) return;
    const panel = el("div", "panel");
    if (p.state === "url") {
      panel.append(btn("Open sign-in page", "primary big", () => post("/api/open", { url: p.url }).catch(() => toast("Could not open page"))));
      if (p.code) {
        const c = el("div", "code");
        c.append(el("b", "", p.code), btn("Copy", "", () => copy(p.code)));
        panel.append(c);
      }
    } else if (p.state === "prompt") {
      panel.append(el("div", "msg", p.text || "Input needed"));
      const line = el("div", "line");
      const input = el("input", "st-input");
      input.type = p.secret ? "password" : "text";
      input.autocomplete = "off";
      const send = () => {
        const text = input.value;
        input.value = "";
        post("/api/agents/login/input", { id, text }).catch(() => toast("Could not send"));
      };
      input.onkeydown = (e) => { if (e.key === "Enter") send(); };
      line.append(p.secret ? secretBox(input).box : input, btn("Submit", "primary", send));   // the eye: #66
      panel.append(line);
      // #69: nothing to paste yet? Send the key from a computer or another phone (shell/pair.mjs).
      if (p.secret) panel.append(pairButton("Send it from another device", { kind: "key", title: "Send the key to this phone", what: "the key",
        haptic, onText: (t) => { input.value = t; input.focus(); } }));
    } else {
      const m = el("div", "msg");
      m.innerHTML = '<svg class="spin" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 1-9 9"/></svg>';
      m.append(el("span", "", p.kind === "install" ? "Installing…" : "Starting sign-in…"));
      panel.append(m);
    }
    if (p.log.length || p.kind === "install") {
      const det = el("details");
      det.open = p.kind === "install";
      det.append(el("summary", "", "Log"));
      p.pre = el("pre", "", p.log.join(""));
      det.append(p.pre);
      panel.append(det);
    }
    panel.append(btn("Cancel", "link", () => cancel(id)));
    host.append(panel);
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); haptic("success"); }     // the system Copied chip says it (#198)
    catch (e) { toast("Copy not available, type the code"); }
  }

  // Login events from the server (state: starting, url, prompt, output, done).
  function onEvent(ev) {
    const id = ev.id;
    const fresh = !logins[id] && ev.state !== "done" && ev.state !== "output";   // started elsewhere (the API, another page)
    const p = (logins[id] = logins[id] || { kind: "login", state: "starting", log: [] });
    if (fresh) renderAgents();      // the card's Sign in / Pair button gives way to the panel
    if (ev.state === "output") {
      p.log.push(ev.text.endsWith("\n") ? ev.text : ev.text + "\n");
      if (p.pre) { p.pre.textContent = p.log.join(""); p.pre.scrollTop = p.pre.scrollHeight; }
      else renderPanel(id);
      return;
    }
    if (ev.state === "done") {
      delete logins[id];
      if (ev.ok !== false) haptic("success");
      if (ev.text !== "Cancelled") toast(ev.ok === false ? "That did not work" : "Done");
      loadAgents();
      return;
    }
    p.state = ev.state;
    if (ev.state === "url") { p.url = ev.url; p.code = ev.code || ""; }
    if (ev.state === "prompt") { p.text = ev.text; p.secret = !!ev.secret; p.token = !!ev.token; }
    renderPanel(id);
  }

  // ---------- history (undo) ----------
  function ago(iso) {
    const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    if (m < 1440) return Math.round(m / 60) + " h ago";
    return Math.round(m / 1440) + " d ago";
  }

  async function loadHistory() {
    const card = cards.history;
    let r;
    try { r = await api("/api/changes"); } catch (e) { note(card, "History unavailable"); return; }
    const turns = (r.turns || []).slice().reverse().slice(0, 30); // newest first
    if (!turns.length) { note(card, "No agent changes yet"); return; }
    card.textContent = "";
    for (const t of turns) {
      const n = t.changes ? (t.changes.root || 0) + (t.changes.home || 0) : 0;
      const s = (t.settings || []).length;   // settings it changed through the API (board #61)
      const a = (t.apps || []).length;       // apps it made or changed (board #75)
      const said = spoken(t.description);
      const what = [n ? n + (n === 1 ? " file" : " files") : "", s ? s + (s === 1 ? " setting" : " settings") : "",
        a ? a + (a === 1 ? " app" : " apps") : ""].filter(Boolean).join(", ");
      const info = (said && !/^Voice /.test(said) ? "Voice · " : "") + (t.created ? ago(t.created) : "") + (what ? " · " + what : " · no file changes");
      const right = t.undone ? el("span", "mono-v", "Undone")
        : n || s || a ? btn("Undo", "accent", () => d.confirmUndo(t.id, n, loadHistory, t.settings, t.apps)) : null;
      card.append(row(said || t.description || "Agent turn", right, info));
    }
  }
  // Voice assistant turns start with the prompt the assistant wraps around what was said
  // ('[Voice assistant] The owner asked out loud: "..." Your answer is read aloud ...'). Show only
  // the spoken words, in quotes; the description is cut at 80 characters, so the quote may be open.
  function spoken(desc) {
    // "[Voice assistant task] The owner asked by voice for this change on the phone: "..." (assistant-intents.mjs) leaves
    // one or two letters of the words inside the 80: a lone "R…" says nothing, so those rows say "Voice change".
    const m = /^\[Voice assistant( task)?\][^"]*"([^"]*)("?)/.exec(desc || "");
    if (!m) return null;
    const words = m[2].trim();
    return words.length >= 4 ? "“" + words + (m[3] ? "”" : "…") : m[1] ? "Voice change" : "Voice question";
  }

  // ---------- Wi-Fi ----------
  // GET /api/wifi rescans when the last scan is over 30 s old (about 5 s). The page draws at once
  // from the last answer, or from /api/controls (the network in use, about 0.1 s), and fills the
  // list when the scan is back.
  let wifiLast = null;
  const WIFI_SVG = (sig) => '<svg class="wifi l' + (sig >= 66 ? 3 : sig >= 40 ? 2 : sig >= 15 ? 1 : 0) + '" viewBox="0 0 16 13"><path class="a3" d="M1 4.6a10 10 0 0 1 14 0"/>' +
    '<path class="a2" d="M3.3 7a6.6 6.6 0 0 1 9.4 0"/><path class="a1" d="M5.6 9.3a3.3 3.3 0 0 1 4.8 0"/><circle cx="8" cy="11.6" r="1.1"/></svg>';
  const LOCK_SVG = '<svg class="lk" viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></svg>';
  function sigEl(n, secure) {
    const s = el("span", "st-sig");
    s.innerHTML = (secure ? LOCK_SVG : "") + WIFI_SVG(n.signal || 0);
    return s;
  }
  // Wi-Fi extras (settings-wifi.js, board #60): the captive portal's Sign in row, Share, Other network.
  let wifiPortal = null, wx = null;
  const wxs = () => wx || (wx = wifiExtras({ el, row, btn, api, raw, toast, haptic, security: d.security, reload: () => { wifiLast = null; loadWifi(); } }));
  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (!ev || ev.type !== "wifi-portal") return;
    wifiPortal = ev.portal || null;
    if (wifiLast && stack.includes("wifi")) renderWifi(wifiLast, false);
  });
  async function loadWifi() {
    const card = cards.wifi;
    api("/api/wifi/portal").then((r) => { const p = (r && r.portal) || null; if (JSON.stringify(p) !== JSON.stringify(wifiPortal)) { wifiPortal = p; if (wifiLast && stack.includes("wifi")) renderWifi(wifiLast, false); } }).catch(() => {});
    if (wifiLast) renderWifi(wifiLast, false);
    else {
      api("/api/controls").then((c) => {
        if (wifiLast || !c.wifi || !stack.includes("wifi")) return;
        renderWifi({ enabled: c.wifi.on, current: c.wifi.ssid ? { ssid: c.wifi.ssid, signal: null } : null, networks: [] }, true);
      }).catch(() => {});
    }
    let w;
    try { w = await api("/api/wifi"); } catch (e) { if (!wifiLast) note(card, "Wi-Fi unavailable"); return; }
    wifiLast = w;
    renderWifi(w, false);
  }
  function renderWifi(w, searching) {
    const card = cards.wifi, list = cards.wifiNets;
    card.textContent = "";
    list.textContent = "";
    card.append(row("Wi-Fi", toggle(w.enabled, async (on) => {
      const r = await post("/api/wifi/power", { on });      // a failure: toggle() turns it back and says so
      wifiLast = null;
      setTimeout(() => { if (stack.includes("wifi")) loadWifi(); }, 1500);
      return r;
    }, "Could not change Wi-Fi")));
    list.parentNode.hidden = !w.enabled;
    if (!w.enabled) return;
    const pr = wifiPortal && w.current && wifiPortal.ssid === w.current.ssid ? wxs().portalRow(wifiPortal) : null;
    if (pr) card.append(pr);
    if (w.current) {
      const right = el("div", "wf-right");
      right.append(btn("Share", "", () => wxs().share()));
      if (w.current.signal != null) right.append(sigEl(w.current, false));
      card.append(row(w.current.ssid, right, pr ? "Connected, sign-in needed" : "Connected"));
    }
    for (const n of w.networks || []) {
      if (w.current && n.ssid === w.current.ssid) continue;
      const r = el("button", "st-row");
      const g = el("div", "grow");
      g.append(el("span", "", n.ssid));
      if (n.known) g.append(el("span", "dim", "Saved"));
      r.append(g, sigEl(n, n.secure));
      r.onclick = () => { haptic("tap"); if (n.secure && !n.known) passwordForm(r, n.ssid); else connectWifi(n.ssid, "", r); };
      list.append(r);
    }
    if (searching) { const r = row("Searching for networks"); r.classList.add("loading"); list.append(r); }
    else if (!list.children.length) list.append(row("No other networks found"));
    list.append(wxs().otherRow());
  }
  function passwordForm(rowEl, ssid) {
    const form = el("div", "st-pad");
    const line = el("div", "line");
    line.style.display = "flex";
    line.style.gap = "8px";
    const input = el("input", "st-input");
    input.type = "password";
    input.placeholder = "Password for " + ssid;
    const go = () => connectWifi(ssid, input.value);
    input.onkeydown = (e) => { if (e.key === "Enter") go(); };
    input.setAttribute("aria-label", "Password for " + ssid);
    line.append(secretBox(input).box, btn("Connect", "primary", go));   // the eye: #66
    form.append(line);
    rowEl.replaceWith(form);
    input.focus();
  }
  async function connectWifi(ssid, password, rowEl) {
    toast("Connecting to " + ssid + "…");
    try {
      const r = await post("/api/wifi/connect", { ssid, password });
      if (r.ok) haptic("success");
      toast(r.ok ? "Connected" : r.error || "Could not connect");
      // a saved network whose password is missing or wrong: ask, keep the row's place
      if (!r.ok && r.needPassword && rowEl && rowEl.isConnected) { passwordForm(rowEl, ssid); return; }
    } catch (e) { toast("Could not connect"); }
    loadWifi();
  }

  // ---------- Bluetooth ----------
  // Settings > Bluetooth lives in settings-bluetooth.js (devices, each device's page, pairing sheets, controllers).
  const loadBt = bluetoothPage({ group, cards, row, btn, armedBtn, el, api, toast, haptic, pages, toggle, stack, makePage, push, pop });

  // ---------- notifications ----------
  const iconUrl = (icon) => {
    if (!icon) return null;
    if (/^(https?:|data:|\/api\/|\/theme\/|\/apps\/)/.test(icon)) return icon;
    if (/^file:\/\/\/tmp\//.test(icon)) return null;          // Chromium's temporary copies are gone by now
    return icon.startsWith("/") ? "/api/notifications/icon?path=" + encodeURIComponent(icon)
      : "/api/notifications/icon?name=" + encodeURIComponent(icon);
  };

  // The phone's own sources send icon names the icon themes here lack (alarm-symbolic, battery) or
  // none at all: use the stock app icon for those ids, then the app's own icon by class, then a letter.
  const STOCK_NOTIF = { clock: "/theme/icons/clock.png", "screen-recording": "/theme/icons/screenrec.png", screenshots: "/apps/photos/icon.png",
    "phone-share": "/apps/share/icon.png", "quick-share": "/apps/share/icon.png", "nearby-share": "/apps/share/icon.png",
    camera: "/theme/icons/camera.png", weather: "/theme/icons/weather.png",
    "phone-battery": "/theme/icons/battery.png", dictation: "/theme/icons/dictation.png", "chromium-browser": "/theme/icons/browser.png",
    "phone-browser": "/theme/icons/browser.png" };
  function appBadge(a) {
    const b = el("span", "st-appicon");
    const letter = () => { b.textContent = (a.name || a.appId || "?")[0].toUpperCase(); };
    const urls = [iconUrl(a.icon), (a.ids || [a.appId]).map((id) => STOCK_NOTIF[id]).find(Boolean), a.appId && !/^(phone-|agent-|test|qa|notify-send)/.test(a.appId)
      ? "/api/appicon?class=" + encodeURIComponent(a.appId) + "&size=96" : null].filter(Boolean);
    if (!urls.length) { letter(); return b; }
    const img = new Image();
    img.alt = "";
    let i = 0;
    img.onerror = () => { if (++i < urls.length) img.src = urls[i]; else { img.remove(); letter(); } };
    img.src = urls[0];
    b.append(img);
    if (/^\/theme\/agents\/.*\.svg$/.test(urls[0])) {            // agent logos are single-colour glyphs
      img.remove();
      b.classList.add("mask");
      b.style.setProperty("--m", "url(" + urls[0] + ")");
    }
    return b;
  }

  function appSummary(a) {
    if (!a.allow) return "Off";
    const on = [];
    if (a.banner) on.push("Banners");
    if (a.haptic) on.push("Vibrate");
    if (a.lockscreen) on.push("Lock screen");
    return on.length ? on.join(", ") : "Quiet";
  }

  async function loadNotifications() {
    const card = cards.notifications;
    const list = cards.notifApps;
    let dnd = false;
    try { dnd = !!(await api("/api/notifications/state")).dnd; } catch (e) { /* notifyd down */ }
    card.textContent = "";
    card.append(row("Do not disturb", toggle(dnd, (on) => post("/api/notifications/dnd", { on }), "Could not change Do not disturb"), "Silences banners"));
    soundRows(card, null);
    // app.js homePull: a swipe down in the middle of an Apps page opens the shade, or search when off.
    if (typeof window.setSwipeShade === "function") {
      let on = true;
      try { on = localStorage.getItem("swipeShade") !== "0"; } catch (e) { /* no storage */ }
      card.append(row("Swipe down for notifications", toggle(on, (v) => window.setSwipeShade(v)),
        "On the Apps pages. Off: swipe down opens search. The status bar always works"));
    }
    loadDndSchedule();
    let apps;
    try {
      apps = await api("/api/notifications/apps");
      if (!Array.isArray(apps)) apps = apps && apps.apps;
    } catch (e) { note(list, "App settings unavailable"); return null; }
    list.textContent = "";
    if (!apps || !apps.length) { note(list, "No apps have sent notifications yet"); return apps; }
    for (const a of groupApps(apps)) {
      const r = el("button", "st-row");
      const g = el("div", "grow");
      g.append(el("span", "", a.name || a.appId), el("span", "dim", appSummary(a)));
      const chev = el("span", "st-chev");
      chev.innerHTML = CHEVRON;
      r.append(appBadge(a), g, chev);
      r.onclick = () => { haptic("tick"); push("notif-app", { app: a }); };
      list.append(r);
    }
    return apps;
  }
  // One row per app name, A to Z: Chromium posts under a new id for every web page and the browser,
  // and some sources come back under a second id. A row's switches go to every id of its name
  // (a.ids); its icon is the first member's icon that is a file or a /theme or /apps path.
  function groupApps(apps) {
    const by = new Map();
    for (const a of apps) {
      const k = String(a.name || a.appId).trim().toLowerCase();
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(a);
    }
    const out = [];
    for (const list of by.values()) {
      list.sort((x, y) => (y.count || 0) - (x.count || 0));
      const a = { ...list[0], ids: list.map((x) => x.appId) };
      const iconed = list.find((x) => x.icon && !/^file:\/\/\/tmp\//.test(x.icon));
      if (iconed) a.icon = iconed.icon;
      for (const key of ["allow", "banner", "haptic", "lockscreen"]) a[key] = list.some((x) => x[key]);
      out.push(a);
    }
    return out.sort((x, y) => String(x.name || x.appId).localeCompare(String(y.name || y.appId), undefined, { sensitivity: "base" }));
  }

  // Do Not Disturb schedule (phone-notifyd switches DND at the two edges; a manual change holds
  // until the next edge). Times in half-hour steps.
  // A time of day as a value row and the choice sheet, every half hour (choice.js, issue #991; was a bare <select>).
  function timeRow(label, value, onPick) {
    const opts = [];
    for (let m = 0; m < 1440; m += 30) opts.push(String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"));
    if (value && !opts.includes(value)) opts.push(value);
    const fmt = (v) => fmtHHMM(v);   // "21:30" as 9:30 PM or 21:30 (timefmt.js, #150)
    return choiceRow({ label, items: opts.sort().map((v) => [v, fmt(v)]), cur: value, haptic, title: label === "From" ? "Starts at" : "Ends at", onPick });
  }
  async function loadDndSchedule() {
    const card = cards.dndSchedule;
    let r;
    try { r = await api("/api/notifications/schedule"); } catch (e) { r = null; }
    card.textContent = "";
    if (!r || !r.schedule) { note(card, "Schedule unavailable"); return; }
    const sch = r.schedule;
    const save = (patch) => post("/api/notifications/schedule", patch)
      .then((x) => { if (x && x.ok === false) { toast(x.error || "Could not save"); return { ok: false, said: true }; } return x; })
      .catch(() => { toast("Could not save the schedule"); return { ok: false, said: true }; });
    const from = timeRow("From", sch.start, (v) => save({ start: v }));
    const to = timeRow("To", sch.end, (v) => save({ end: v }));
    const show = (on) => { from.style.display = to.style.display = on ? "" : "none"; };
    card.append(row("Scheduled", toggle(sch.on, (on) => { show(on); return save({ on }).then((r) => { if (failed(r)) show(!on); return r; }); }), "Do not disturb every night"), from, to);
    show(sch.on);
  }

  // ---------- alarms (Clock app; shell/alarms.mjs, phone-alarmd) ----------
  async function loadAlarms() {
    const card = cards.alarms;
    let a, snd;
    try { [a, snd] = await Promise.all([api("/api/alarms"), api("/api/alarms/sounds")]); } catch (e) { note(card, "Alarms unavailable"); return; }
    card.textContent = "";
    const s = a.settings || {};
    const save = (patch) => post("/api/alarms/settings", patch).then((x) => { if (failed(x)) { toast(x.error || "Could not save"); return { ok: false, said: true }; } return x; })
      .catch(() => { toast("Could not save"); return { ok: false, said: true }; });
    // The sound: a value row and the choice sheet (choice.js, issue #991); it was a bare <select>.
    const sounds = ((snd && snd.sounds) || []).map((x) => [x.file, x.name]);
    const vol = slider(s.volume ?? 60, () => {}, (v) => save({ volume: Math.max(10, Math.min(80, v)) }));
    const pad = (label, ctl) => { const p = el("div", "st-pad"); p.append(el("span", "", label), ctl); card.append(p); };
    // No sound picked plays alarmd's default (glass-bell.oga, alarmd.py sound_file): name it, not "Not set".
    const dflt = sounds.find((x) => /(^|\/)glass-bell\.oga$/.test(String(x[0])));
    card.append(choiceRow({ label: "Sound", items: sounds, cur: s.sound, haptic, title: "Alarm sound", none: dflt ? dflt[1] : "Default", onPick: (f) => save({ sound: f }) }));
    pad("Alarm volume", vol);
    card.append(row("Vibrate", toggle(s.vibrate !== false, (on) => save({ vibrate: on }))));
    pad("Snooze length", segmented([[5, "5 min"], [9, "9 min"], [10, "10 min"], [15, "15 min"]], s.snooze ?? 9, (v) => save({ snooze: v })));
    pad("Stop ringing after", segmented([[5, "5 min"], [10, "10 min"], [15, "15 min"], [30, "30 min"]], s.ring ?? 10, (v) => save({ ring: v })));
    const info = !a.daemon ? "phone-alarmd is not running: alarms will not ring"
      : a.wakes ? "Wakes the phone from sleep" : "Rings only while the phone is awake";
    card.append(row("Status", null, info), row("Keys", null, "Power or volume snoozes an alarm"));
    const open = btn("Open Clock", "", () => { close(); post("/api/navigate", { view: "app", app: "clock" }).catch(() => {}); });
    const op = el("div", "st-pad"); op.append(open); card.append(op);
  }

  function loadNotifApp(opts) {
    const a = opts.app;
    const p = pages["notif-app"];
    // Keep the big title element: smallTitle() observes it to fade the bar title in.
    const big = p.body.querySelector(".st-title") || el("div", "st-title");
    p.body.textContent = "";
    big.textContent = a.name || a.appId;
    p.body.append(big);
    const small = p.el.querySelector(".st-ntitle");
    if (small) small.textContent = a.name || a.appId;
    const card = el("div", "st-card");
    const g = el("div", "st-group");
    g.append(card);
    p.body.append(g);
    const set = (patch) => {
      const was = Object.fromEntries(Object.keys(patch).map((k) => [k, a[k]]));
      Object.assign(a, patch);
      return Promise.all((a.ids || [a.appId]).map((appId) => post("/api/notifications/app", { appId, ...patch })))
        .then((rs) => { const bad = rs.find(failed); if (bad) throw new Error(bad.error || ""); return { ok: true }; })
        .catch((e) => { Object.assign(a, was); toast(e.message || "Could not save"); return { ok: false, said: true }; });
    };
    const sub = [];
    const mk = (label, key, hint) => {
      const t = toggle(!!a[key], async (on) => {
        const dim = (v) => { if (key === "allow") [...sub, ...sr].forEach((r) => r.classList.toggle("disabled", !v)); };
        dim(on);
        const r = await set({ [key]: on });
        if (failed(r)) dim(!on);
        return r;
      });
      const r = row(label, t, hint);
      if (key !== "allow") sub.push(r);
      card.append(r);
    };
    mk("Allow notifications", "allow");
    mk("Pop on screen", "banner", "Show a banner at the top");
    mk("Vibrate", "haptic");
    mk("Show on lock screen", "lockscreen");
    const sr = soundRows(card, a, set);      // filled when /api/sounds answers
    sub.forEach((r) => r.classList.toggle("disabled", !a.allow));
  }

  // Tones and vibrations (shell/sounds.mjs, notifyd, board #56): the defaults on Notifications, an app's own choice
  // (Default follows them) on its page. The sheets play each option before Done, as iOS's sound lists.
  let soundsP = null;
  function soundRows(card, app, setApp) {
    const out = [];
    const holder = el("div");
    card.append(holder);
    (soundsP ||= api("/api/sounds").catch(() => null)).then((sd) => {
      if (!sd || !sd.tones) return;
      const toneName = (id) => (sd.tones.find((t) => t.id === id) || {}).name || "None";
      const vibeName = (id) => (sd.vibes.find((t) => t.id === id) || {}).name || "None";
      const tones = [...sd.tones.map((t) => [t.id, t.name]), ["none", "None"]];
      const vibes = [...sd.vibes.map((t) => [t.id, t.name]), ["none", "None"]];
      const hear = (id) => { if (id !== "default" && id !== "none") post("/api/sounds/preview", { sound: id }).catch(() => {}); };
      const feel = (id) => { if (id === "default") id = sd.vibe; if (id !== "none") post("/api/sounds/preview", { vibe: id }).catch(() => {}); };
      let r1, r2;
      if (!app) {
        r1 = choiceRow({ label: "Sound", items: tones, cur: sd.sound, haptic, title: "Notification sound", preview: hear,
          onPick: (id) => { sd.sound = id; post("/api/sounds", { sound: id }).catch(() => toast("Could not save")); } });
        r2 = choiceRow({ label: "Vibration", items: vibes, cur: sd.vibe, haptic, title: "Vibration", preview: feel,
          onPick: (id) => { sd.vibe = id; post("/api/sounds", { vibe: id }).catch(() => toast("Could not save")); } });
      } else {
        r1 = choiceRow({ label: "Sound", items: [["default", "Default (" + toneName(sd.sound) + ")"], ...tones], cur: app.sound || "default", haptic,
          title: "Sound for " + (app.name || app.appId), preview: (id) => hear(id === "default" ? sd.sound : id), onPick: (id) => setApp({ sound: id }) });
        r2 = choiceRow({ label: "Vibration", items: [["default", "Default (" + vibeName(sd.vibe) + ")"], ...vibes], cur: app.vibe || "default", haptic,
          title: "Vibration for " + (app.name || app.appId), preview: feel, onPick: (id) => setApp({ vibe: id }) });
        for (const r of [r1, r2]) r.classList.toggle("disabled", !app.allow);
      }
      holder.replaceWith(r1, r2);
      out.push(r1, r2);
    });
    return out;
  }

  // ---------- haptics ----------
  async function loadHaptics() {
    const card = cards.haptics;
    let h;
    try { h = await api("/api/haptics"); } catch (e) { note(card, "Haptics unavailable"); return; }
    card.textContent = "";
    const save = (body) => post("/api/haptics", body).then((x) => { if (failed(x)) { toast(x.error || "Could not save haptics"); return { ok: false, said: true }; } return x; })
      .catch(() => { toast("Could not save haptics"); return { ok: false, said: true }; });
    const pad = el("div", "st-pad");
    const head = el("div", "st-pad-head");
    const val = el("span", "mono-v", h.intensity + "%");
    head.append(el("span", "", "Intensity"), val);
    const s = slider(h.intensity, (v) => { val.textContent = v + "%"; return save({ intensity: v }); }, async (v) => {
      val.textContent = v + "%";
      await save({ intensity: v });
      haptic("click", true);
    }, true);
    s.addEventListener("input", () => { val.textContent = s.value + "%"; });
    pad.append(head, s);
    const enable = row("Haptics", toggle(h.enabled, async (on) => {
      pad.classList.toggle("disabled", !on);
      const r = await save({ enabled: on });
      if (failed(r)) pad.classList.toggle("disabled", on);
      return r;
    }), "Vibration when you touch the screen. Calls, alarms and notifications still vibrate");
    pad.classList.toggle("disabled", !h.enabled);
    card.append(enable, pad,
      row("Keyboard vibration", toggle(h.keyboard, (on) => save({ keyboard: on })), "On-screen keyboard keys"));
    // Test buttons play even when haptics are off.
    // One heading: the group's "Try it" (it had a "Test" header with a "Try it" label under it, #50).
    const test = el("div", "st-pad");
    const line = el("div", "st-testrow");
    // "Key" is the tick every keyboard key, dial pad digit and small button plays (#67)
    for (const [name, label] of [["tick", "Key"], ["tap", "Tap"], ["click", "Click"], ["success", "Success"], ["notify", "Notify"]]) {
      const b = el("button", "st-btn", label);
      b.onclick = () => haptic(name, true);
      line.append(b);
    }
    test.append(line);
    cards.hapticTest.textContent = "";
    cards.hapticTest.append(test);
  }

  // ---------- memory ----------
  // System memory and zram from /proc, apps from phone-memd (docs/MEMORY.md). Values refresh
  // every few seconds while the page is on top; rows are updated in place so a tap is never lost.
  const mb = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + " GB" : Math.max(0, Math.round(n / 1048576)) + " MB");
  const STATE_TEXT = { foreground: "In use", background: "Background", frozen: "Frozen", closed: "Not running" };
  const EXEMPT_TEXT = { audio: "playing sound", terminal: "terminal", allowed: "kept running", inhibit: "keeping the phone awake", protected: "system" };
  let memTimer = 0, memRows = {}, memSig = "";

  function memSub(a) {
    let t = STATE_TEXT[a.state] || a.state;
    if (a.mem) t += ", " + mb(a.mem + (a.swap || 0));
    if (a.exempt && !a.allowed && a.state !== "foreground") t += ", " + EXEMPT_TEXT[a.exempt];
    return t;
  }

  function renderMemApps(card, apps) {
    const sig = apps.map((a) => a.id).join("|");
    if (sig !== memSig) {
      memSig = sig; memRows = {};
      card.textContent = "";
      if (!apps.length) { card.append(row("No apps open")); return; }
      for (const a of apps) {
        const sw = toggle(a.allowed, (on) => post("/api/memory/settings", { allowApp: { class: a.class, on } }), "Could not save");
        const r = row(a.name, sw, memSub(a));
        memRows[a.id] = { sub: r.querySelector(".dim"), sw };
        card.append(r);
      }
      return;
    }
    for (const a of apps) {
      const h = memRows[a.id];
      if (!h) continue;
      h.sub.textContent = memSub(a);
      h.sw.classList.toggle("on", !!a.allowed);
    }
  }

  // every 5 s while the page is on top; with the screen dark or the page hidden only a look every 30 s, no request (#131)
  function memTick() {
    if (stack[stack.length - 1] !== "memory") return;
    if (idle()) { memTimer = setTimeout(memTick, 30000); return; }
    loadMemory();
  }
  async function loadMemory() {
    clearTimeout(memTimer);
    const sysCard = cards.memory, setCard = cards.memFreeze, appCard = cards.memApps, freeCard = cards.memFree;
    let m;
    try { m = await api("/api/memory"); } catch (e) { note(sysCard, "Memory unavailable"); return; }
    const used = m.total - m.available;
    sysCard.textContent = "";
    sysCard.append(
      row("In use", mb(used), "of " + mb(m.total)),
      row("Available", mb(m.available)),
      row("Compressed swap", m.zram ? mb(m.zram.orig) : "off", m.zram ? mb(m.zram.used) + " of RAM, " + (m.zram.ratio || 0).toFixed(1) + " to 1" : ""),
    );
    if (m.psi && m.psi.some10 != null) sysCard.append(row("Memory pressure", Math.round(m.psi.some10) + "%", m.low ? "Low on memory, closing apps" : ""));
    if (!setCard.children.length) {
      setCard.append(row("Freeze apps in the background", toggle(m.settings.freeze !== false, (on) =>
        post("/api/memory/settings", { freeze: on }), "Could not save"), "Pause apps you left 15 seconds ago, they wake when you return"));
    }
    if (!m.memd) { note(appCard, "The memory manager is not running"); memSig = ""; }
    else renderMemApps(appCard, m.apps.filter((a) => a.exempt !== "protected"));
    if (!freeCard.children.length) {
      const b = btn("Free up memory", "big", async () => {
        b.disabled = true;
        try {
          const r = await post("/api/memory/free");
          toast(r.ok ? (r.killed ? "Closed " + r.killed + (r.killed === 1 ? " app" : " apps") : "Nothing to close") : "Memory manager is not running");
        } catch (e) { toast("Could not free memory"); }
        b.disabled = false;
        loadMemory();
      });
      freeCard.append(row("Closes every app you are not using", null, "Apps playing sound, terminals and kept-running apps stay"), el("div", "st-pad"));
      freeCard.lastChild.append(b);
    }
    memTimer = setTimeout(memTick, 5000);
  }

  // ---------- display ----------
  const ACCENTS_DARK = ["#EDEDEA", "#C8F169", "#7CC4FF", "#FF9F5A", "#FF7AB6"];
  const ACCENTS_LIGHT = ["#2C64ED", "#1F7A45", "#B4440C", "#A91E73", "#1B1B1A"];

  // Both answers are asked at once and the card is built off screen, then swapped in whole (#131: it was emptied, then
  // filled row by row as each answer came, so the page flashed empty and grew on every open).
  async function loadDisplay() {
    const shown = cards.display;
    const card = el("div");
    const [bri, dispR] = await Promise.all([api("/api/brightness").catch(() => null), api("/api/display").catch(() => null)]);
    // Brightness
    const level = bri ? bri.value : null;
    if (level != null) {
      const pad = el("div", "st-pad");
      pad.append(el("span", "", "Brightness"));
      // While the finger moves (#131: a trailing 120 ms wait meant nothing changed until it stopped): at most one
      // request on its way and one every 60 ms, the latest value wins, the last one always goes (as the control
      // center's pushHud, overlay.js).
      let inFlight = false, want = null, lastAt = 0, timer = 0;
      const pump = () => {
        if (inFlight || want == null) return;
        const wait = 60 - (performance.now() - lastAt);
        if (wait > 0) { clearTimeout(timer); timer = setTimeout(pump, wait); return; }
        const v = want; want = null; inFlight = true; lastAt = performance.now();
        post("/api/brightness", { value: v }).catch(() => toast("Could not set brightness")).finally(() => { inFlight = false; pump(); });
      };
      const s = slider(level, () => {}, (v) => { want = v; pump(); });
      s.addEventListener("input", () => { want = Number(s.value); pump(); });
      pad.append(s);
      card.append(pad);
    }
    // Refresh rate, only when more than one rate exists
    try {
      const disp = dispR;
      if (!disp) throw new Error("no display info");
      const rates = disp.rates || disp.available || [];
      if (rates.length > 1) {
        const seg = segmented(rates.map((r) => [Number(r), r + " Hz"]), Number(disp.refresh), (v) => post("/api/display", { refresh: v }), "Could not change refresh rate");
        const pad = el("div", "st-pad");
        pad.append(el("span", "", "Refresh rate"), seg);
        card.append(pad);
      }
      // Content-driven refresh: the chosen rate is the ceiling, a still screen drops to 60 Hz (phone-idled).
      if (rates.length > 1) card.append(row("Adaptive refresh rate", toggle(disp.adaptiveRefresh !== false, (on) =>
        post("/api/display", { adaptiveRefresh: on }), "Could not change adaptive refresh"),
        "The rate above is the most the panel uses. A still screen drops to 60 Hz and goes back up on touch. Off keeps the chosen rate always."));
      // Apps follow the accelerometer; the home screen stays portrait.
      card.append(row("Auto-rotate apps", toggle(disp.autoRotate !== false, (on) =>
        post("/api/display", { autoRotate: on }), "Could not change auto-rotate")));
      // With rotation locked, turning the phone sideways in an app shows a rotate button for a few seconds (shell/rotate.py).
      card.append(row("Rotate button", toggle(disp.rotateButton !== false, (on) =>
        post("/api/display", { rotateButton: on }), "Could not change the rotate button"),
        "With rotation locked, turning the phone in an app shows a button that rotates the screen once."));
      // Brightness from the ambient light sensor (off by default).
      card.append(row("Auto-brightness", toggle(disp.autoBrightness === true, (on) =>
        post("/api/display", { autoBrightness: on }), "Could not change auto-brightness")));
      // Tap the always-on view or the dark screen to wake it (on by default; phone-shell.py reads the settings).
      // One tap by default since 2026-10-29 (owner: taps on the dark screen did nothing); asleep, the touch chip only
      // knows a double tap.
      card.append(row("Tap to wake", toggle(disp.tapToWake !== false, (on) =>
        post("/api/display", { tapToWake: on }), "Could not change tap to wake"),
        "One tap wakes the dark screen. After a few seconds on battery the phone sleeps, and then it takes a double tap."));
      {
        const seg = segmented([[1, "Single tap"], [2, "Double tap"]], disp.tapToWakeTaps === 2 ? 2 : 1, (n) => post("/api/display", { tapToWakeTaps: n }), "Could not change tap to wake");
        const pad = el("div", "st-pad");
        pad.append(el("span", "", "Wake with"), seg);
        card.append(pad);
      }
      // The power key leaves a dim clock on screen instead of turning it off (off by default).
      // How bright it is (#125): Auto follows the light sensor, from dim in the dark to full in daylight. Shown while
      // the always-on display is on.
      const aodPad = el("div", "st-pad");
      {
        const cur = ["auto", "dim", "normal", "bright"].includes(disp.aodBright) ? disp.aodBright : "auto";
        aodPad.append(el("span", "", "Brightness"), segmented([["auto", "Auto"], ["dim", "Dim"], ["normal", "Normal"], ["bright", "Bright"]], cur, (v) => post("/api/display", { aodBright: v }), "Could not change always-on brightness"));
        aodPad.hidden = disp.aod !== true;
      }
      card.append(row("Always-on display", toggle(disp.aod === true, (on) => post("/api/display", { aod: on }).then((x) => { aodPad.hidden = (x && x.ok !== false) ? !on : on; return x; }, (e) => { aodPad.hidden = on; throw e; }), "Could not change always-on display"),
        "Clock, battery and notifications stay on while locked. Off in a pocket or face down."), aodPad);
      // Suspend a few seconds after the screen goes off (on by default; phone-idled decides).
      card.append(row("Sleep when screen is off", toggle(disp.autoSleep !== false, (on) =>
        post("/api/display", { autoSleep: on }), "Could not change sleep")));
    } catch (e) { /* no display info */ }
    shown.replaceChildren(...card.childNodes);
    loadNightLight();
    loadPanelRefresh();
  }

  // OLED burn-in (phone-shell.py PanelRefresh, through the home page's host link). The status
  // bar, pills and always-on clock already move a pixel or two on their own. The state lives
  // in ~/.local/share/phone/panel-refresh.json (phone-shell writes it); localStorage mirrors it.
  function loadPanelRefresh() {
    const card = cards.panelRefresh;
    card.textContent = "";
    const host = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.host;
    if (!host) { note(card, "Panel refresh needs the phone shell"); return; }
    let st = { on: false, mode: "middle" };
    try { st = Object.assign(st, JSON.parse(localStorage.getItem("panelRefresh") || "{}")); } catch (e) { /* no storage */ }
    const send = (m) => {
      try { host.postMessage(JSON.stringify(Object.assign({ op: "panel-refresh" }, m))); } catch (e) { toast("Could not reach the shell"); }
      const keep = {};
      if ("on" in m) keep.on = m.on;
      if ("mode" in m) keep.mode = m.mode;
      st = Object.assign(st, keep);
      try { localStorage.setItem("panelRefresh", JSON.stringify(st)); } catch (e) { /* no storage */ }
    };
    card.append(row("Panel refresh", toggle(st.on === true, (on) => send({ on })),
      "While charging with the screen off, at most once a day: 30 minutes of a pattern that lights the less worn parts of the screen. " +
      "It makes burn-in less visible by aging the rest of the panel, so it uses up some panel life. It cannot repair worn pixels. Touch the screen to stop it."));
    const pad = el("div", "st-pad");
    pad.append(el("span", "", "On a grey screen the bars look"),
      segmented([["middle", "Darker"], ["bars", "Lighter"]], st.mode === "bars" ? "bars" : "middle", (v) => send({ mode: v })));
    card.append(pad);
    const btns = el("div", "st-pad");
    btns.append(btn("Grey test screen", "", () => send({ run: "check" })),
      btn("Run now", "", () => send({ run: st.mode === "bars" ? "bars" : "middle" })));
    btns.append(el("span", "dim", "Run now works only while plugged in."));
    card.append(btns);
  }

  // Night light (shell/nightlight.mjs, hyprsunset): warmth, a manual switch and a schedule.
  async function loadNightLight() {
    const card = cards.nightLight;
    let n;
    try { n = await api("/api/nightlight"); } catch (e) { n = null; }
    card.textContent = "";
    if (!n || !n.ok) { note(card, "Night light unavailable"); return; }
    if (!n.installed) { card.append(row("Night light", null, "Needs hyprsunset: sudo pacman -S hyprsunset")); return; }
    const save = (patch) => post("/api/nightlight", patch)
      .then((x) => { if (x && x.ok === false) { toast(x.error || "Could not save"); return { ok: false, said: true }; } return x; })
      .catch(() => { toast("Could not change night light"); return { ok: false, said: true }; });
    card.append(row("Night light", toggle(n.on, (on) => save({ on })), "Warmer colors at night"));
    // warmth 0..100 maps 6000 K (barely warm) to 2500 K (very warm)
    const warm = Math.round(((6000 - n.temp) / 3500) * 100);
    const s = slider(warm, () => {}, (v) => save({ temp: 6000 - (v / 100) * 3500 }));
    const p = el("div", "st-pad"); p.append(el("span", "", "Warmth"), s); card.append(p);
    const from = timeRow("From", n.start, (v) => save({ start: v }));
    const to = timeRow("To", n.end, (v) => save({ end: v }));
    const show = (on) => { from.style.display = to.style.display = on ? "" : "none"; };
    card.append(row("Scheduled", toggle(n.schedule, (on) => { show(on); return save({ schedule: on }).then((r) => { if (failed(r)) show(!on); return r; }); })), from, to);
    show(n.schedule);
  }

  // ---------- appearance: themes, sizes, accent ----------
  // Display size: the compositor scale (shell/appearance.mjs SCALES, about 12% a step since 2026-11-18). [value, label, scale]
  const DISPLAY_SIZES = [["small", "Small", 2], ["default", "Default", 2.4], ["large", "Large", 2.7], ["larger", "Larger", 3], ["largest", "Largest", 3.375]];
  const TEXT_SIZES = [[0.9, "90%"], [1, "100%"], [1.15, "115%"], [1.3, "130%"], [1.5, "150%"], [1.8, "180%"], [2, "200%"]];

  // Text size (#185): a slider with a stop per size, 90 to 200%, as iOS Larger Text and Android's Font size, with a
  // small and a large A at its ends and a sample line drawn at the size under the finger. The size is set at the lift
  // (every page and app redraws at a new size), and goes back if the server refuses it.
  function textSizeControl(current) {
    const wrap = el("div", "st-pad st-tsize");
    const head = el("div", "st-pad-head"), val = el("span", "mono-v");
    head.append(el("span", "", "Text size"), val);
    const sample = el("div", "st-tsample", "Messages, mail and Settings use this size.");
    const last = TEXT_SIZES.length - 1;
    const at = (p) => Math.round((p / 100) * last);
    let k = TEXT_SIZES.findIndex(([v]) => v === Number(current));
    if (k < 0) k = 1;
    const show = (i) => { val.textContent = TEXT_SIZES[i][1]; sample.style.fontSize = "calc(16px * " + TEXT_SIZES[i][0] + ")"; s.setAttribute("aria-valuetext", TEXT_SIZES[i][1]); };
    const s = slider((k * 100) / last, () => {}, async (p) => {
      const i = at(p);
      show(i);
      if (i === k) return;
      const before = k;
      k = i;
      const no = await outcome(() => setAppearance({ text: TEXT_SIZES[i][0] }));
      if (no != null && k === i) { k = before; s.value = (before * 100) / last; show(before); haptic("error"); if (no) toast(no); }
    }, false, TEXT_SIZES.length);
    s.setAttribute("aria-label", "Text size");
    s.addEventListener("input", () => show(at(Number(s.value))));
    const line = el("div", "st-tline");
    line.append(el("span", "st-ta sm", "A"), s, el("span", "st-ta lg", "A"));
    wrap.append(head, line, sample,      // the sample under the slider: as it grows, the slider stays under the finger
      el("div", "st-help", "Changes only the text. Icons, buttons and spacing keep their size, and long text wraps."));
    show(k);
    return wrap;
  }

  // Display size (2026-11-18): a slider with a stop per size, as Android's Display size, and a small screen preview drawn
  // at the size under the finger (sample icons and a line of text laid out at that size's logical width, fitted to the
  // frame), so the step is seen before the lift. The size is set at the lift: the whole screen redraws at the new scale.
  function displaySizeControl(current) {
    const wrap = el("div", "st-pad st-dsize");
    const head = el("div", "st-pad-head"), val = el("span", "mono-v");
    head.append(el("span", "", "Display size"), val);
    const last = DISPLAY_SIZES.length - 1;
    const at = (p) => Math.round((p / 100) * last);
    let k = DISPLAY_SIZES.findIndex(([v]) => v === current);
    if (k < 0) k = 1;
    // the preview: a screen of the size's logical width (1080 / scale), scaled into a fixed frame
    const frame = el("div", "st-dprev"), screen = el("div", "st-dscreen");
    const grid = el("div", "st-dgrid");
    for (let i = 0; i < 4; i++) grid.append(el("i", ""));
    screen.append(el("div", "st-dbar", "9:41"), grid, el("div", "st-dline", "Messages and Settings"), el("div", "st-dline dim", "Icons, buttons and text together"));
    frame.append(screen);
    const fit = () => { const w = frame.clientWidth; if (w) screen.style.transform = "scale(" + (w / (1080 / DISPLAY_SIZES[k2][2])) + ")"; };
    let k2 = k;
    const show = (i) => { k2 = i; val.textContent = DISPLAY_SIZES[i][1]; screen.style.width = (1080 / DISPLAY_SIZES[i][2]) + "px"; s.setAttribute("aria-valuetext", DISPLAY_SIZES[i][1]); fit(); };
    const s = slider((k * 100) / last, () => {}, async (p) => {
      const i = at(p);
      show(i);
      if (i === k) return;
      const before = k;
      k = i;
      const no = await outcome(() => setAppearance({ display: DISPLAY_SIZES[i][0] }));
      if (no != null && k === i) { k = before; s.value = (before * 100) / last; show(before); haptic("error"); if (no) toast(no); }
    }, false, DISPLAY_SIZES.length);
    s.setAttribute("aria-label", "Display size");
    s.addEventListener("input", () => show(at(Number(s.value))));
    const line = el("div", "st-tline");
    line.append(el("span", "st-dsq sm"), s, el("span", "st-dsq lg"));
    wrap.append(head, line, frame, el("div", "st-help", "Makes everything on the screen bigger or smaller: icons, buttons, spacing and text. Fewer things fit at the larger sizes."));
    show(k);
    requestAnimationFrame(fit);
    return wrap;
  }

  const setAppearance = (body) => post("/api/appearance", body).then((x) => { if (failed(x)) { toast(x.error || "Could not change appearance"); return { ok: false, said: true }; } return x; })
    .catch(() => { toast("Could not change appearance"); return { ok: false, said: true }; });

  // Segmented control. options: [[value, label]]. onPick receives the value; when it throws or answers {ok:false} the
  // choice goes back to the one before (#131), as a switch does.
  function segmented(options, current, onPick, failText) {
    const seg = el("div", "seg");
    seg.setAttribute("role", "radiogroup");
    const pick = (b) => seg.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); });
    for (const [val, label] of options) {
      const b = el("button", "", label);
      b.setAttribute("role", "radio");
      b.onclick = async () => {
        const before = seg.querySelector("button.on");
        if (before === b) return;
        haptic("tick");
        pick(b);
        const no = await outcome(() => onPick(val), failText);
        if (no != null && seg.querySelector("button.on") === b) { pick(before); haptic("error"); if (no) toast(no); }
      };
      seg.append(b);
      if (String(val) === String(current)) pick(b);
    }
    return seg;
  }

  // Appearance (owner 2026-10-29: "way way cleaner, simplify/minimize"): one short page of rows, each detail on its
  // own page. Theme > Themes (flat colour tiles, Dark and Light), the accent inline, Wallpaper, Home screen (icons and grid),
  // Text and display size, Glass and motion. The wallpaper and icon controls are shared with the customize sheet.
  const H = () => ({ api, el, haptic, toast });
  // Appearance > Mods opens the Mods app (apps/mods, docs/MODS.md); the row shows how many are on, read when drawn.
  function modsRow() {
    const r = navRow("Mods", null, "mods");
    r.onclick = () => { haptic("tick"); post("/api/navigate", { view: "app", app: "mods" }).catch(() => toast("Could not open Mods")); };
    api("/api/mods").then((l) => {
      if (!l || !Array.isArray(l.mods) || !l.mods.length) return;
      const on = l.mods.filter((m) => m.enabled).length;
      const v = el("span", "mono-v", l.stock ? "Stock look" : on + " on");
      r.insertBefore(v, r.querySelector(".st-chev"));
    }).catch(() => {});
    return r;
  }
  async function getAp(card) {
    try { const ap = await api("/api/appearance"); applyAppearance(ap); return ap; }
    catch (e) { if (card) note(card, "Appearance unavailable"); return null; }
  }
  // A row that opens a nested page: leading node (optional), label, value, chevron.
  function navRow(label, value, id, lead) {
    const r = el("button", "st-row st-nav-row");
    if (lead) r.append(lead);
    const g = el("div", "grow");
    g.append(el("span", "", label));
    r.append(g);
    if (value) r.append(el("span", "mono-v", value));
    const chev = el("span", "st-chev");
    chev.innerHTML = CHEVRON;
    r.append(chev);
    r.onclick = () => { haptic("tick"); push(id); };
    return r;
  }
  // A value row that opens its own picker (the clock style and layout, #994): the value and a chevron, as choiceRow
  // draws them, instead of a pill button.
  function actRow(label, value, sub, fn) {
    const r = el("button", "st-row st-nav-row st-choice");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", label));
    if (sub) g.append(el("span", "dim", sub));
    const chev = el("span", "st-chev");
    chev.innerHTML = CHEVRON;
    r.append(g, el("span", "mono-v", value), chev);
    r.onclick = () => { haptic("tick"); fn(); };
    return r;
  }
  // A theme as a flat tile: its background, a card in its surface colour with two text lines, an accent pill.
  function themeChip(t, big) {
    const c = el("div", "thm-chip" + (big ? " big" : ""));
    c.style.background = t.bg;
    const card = el("i", "thm-card");
    card.style.background = t.surface || t.bg;
    const l1 = el("i", "thm-l1"), l2 = el("i", "thm-l2"), acc = el("i", "thm-acc");
    l1.style.background = l2.style.background = t.text;
    acc.style.background = t.accent;
    card.append(l1, l2, acc);
    c.append(card);
    return c;
  }
  const sizeName = (ap) => ((DISPLAY_SIZES.find((x) => x[0] === ap.display) || [0, "Default"])[1]) + ", " + Math.round((ap.text || 1) * 100) + "%";

  async function loadAppearance() {
    const card = cards.appearance;
    const ap = await getAp(card);
    if (!ap) return;
    card.textContent = "";
    const th = (ap.themes || []).find((x) => x.id === ap.theme) || {};
    card.append(navRow("Theme", th.name || "Default", "themes", themeChip(th)));
    // Accent: the theme's own first, then a few that suit its mode; one row, no label row above it.
    const cur = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toLowerCase();
    const set = (th.mode === "light" ? ACCENTS_LIGHT : ACCENTS_DARK).slice();
    if (th.accent && !set.some((c) => c.toLowerCase() === th.accent.toLowerCase())) set.unshift(th.accent);
    const sw = el("div", "swatches");
    for (const c of set.slice(0, 7)) {
      const b = el("button", "swatch" + (c.toLowerCase() === cur ? " on" : ""));
      b.style.background = c;
      b.setAttribute("aria-label", "Accent " + c);
      b.onclick = () => {
        haptic("tick");
        sw.querySelectorAll(".swatch").forEach((x) => x.classList.toggle("on", x === b));
        setAppearance({ accent: c });
      };
      sw.append(b);
    }
    card.append(row("Accent", sw));
    darkScheduleRows(card);
    const more = cards.appearanceMore;
    more.textContent = "";
    const w = ap.wallpaper, lw = ap.livewall;
    const wallName = lw && lw.look ? "Live: " + lw.look.replace(/^./, (x) => x.toUpperCase()) : !w ? "Theme" : w.kind === "color" ? "Colour" : "Photo";
    const ICON_NAMES = { color: "Original", themed: "Tinted", tinted: "Tinted", dark: "Dark", glass: "Glass" };
    const glass = Number.isInteger(ap.glass) ? ap.glass : 0;
    let rm = false;
    try { rm = localStorage.getItem("reduceMotion") === "1"; } catch (e) { /* no storage */ }
    more.append(
      navRow("Wallpaper", wallName, "wallpaper"),
      navRow("Home screen", ICON_NAMES[ap.iconStyle] || "Original", "icons"),     // also Home's edit mode > Home screen
      navRow("Text and display size", sizeName(ap), "textsize"),
      navRow("Glass and motion", (glass ? "Glass " + glass + "%" : "Glass off") + (rm ? ", reduced" : ""), "effects"),
      modsRow(),      // opens the Mods app (apps/mods, docs/MODS.md)
    );
  }

  // Dark mode on a schedule (shell/darkmode.mjs, board #55): Manual, Sunset to sunrise, Custom with From and To. The
  // rows sit under Accent; the server switches at the edges, a manual switch holds until the next one.
  async function darkScheduleRows(card) {
    let d;
    try { d = await api("/api/appearance/dark-schedule"); } catch (e) { return; }
    if (!d || d.ok === false || !card.isConnected) return;
    const box = el("div");
    const t = (ms) => fmtTime(new Date(ms));
    const fill = (d) => {
      box.textContent = "";
      const mode = d.on ? d.kind : "off";
      const sub = d.on && d.next ? (d.next.dark ? "Dark" : "Light") + " at " + t(d.next.at)
        : d.on && d.kind === "sun" && !d.sun ? "No position yet: 7:00 PM to 7:00 AM" : "";
      box.append(choiceRow({ label: "Dark mode", sub, haptic, title: "Dark mode",
        items: [["off", "Manual", "The control center's tile and Theme"], ["sun", "Sunset to sunrise", "From where the phone last was"], ["custom", "Custom", "Your own times"]],
        cur: mode, onPick: (v) => send(v === "off" ? { on: false } : { on: true, kind: v }) }));
      if (d.on && d.kind === "custom") box.append(timeRow("From", d.start, (v) => send({ start: v })), timeRow("To", d.end, (v) => send({ end: v })));
    };
    const send = async (body) => {
      let r;
      try { r = await api("/api/appearance/dark-schedule", body); } catch (e) { r = null; }
      if (!r || r.ok === false) { toast((r && r.error) || "Could not save the schedule"); return; }
      fill(r);
    };
    fill(d);
    card.append(box);
  }

  async function loadThemes() {
    const card = cards.themes;
    const ap = await getAp(card);
    if (!ap) return;
    card.textContent = "";
    const all = ap.themes || [];
    const tile = (t) => {
      const b = el("button", "thm" + (t.id === ap.theme ? " on" : ""));
      b.append(themeChip(t, true), el("span", "", t.name));
      b.onclick = () => {
        haptic("tick");
        root.querySelectorAll(".thm").forEach((x) => x.classList.toggle("on", x === b));
        setAppearance({ theme: t.id });
        suggestWallpaper(H(), t, b);       // offers the theme's own wallpaper when it suits better
        dynRow.hidden = t.id !== "dynamic";
      };
      return b;
    };
    const dyn = all.find((t) => t.dynamic);
    const dynRow = el("div", "st-pad");
    dynRow.append(segmented([["auto", "Auto"], ["dark", "Dark"], ["light", "Light"]], ap.dynamicMode || "dark", (v) => setAppearance({ dynamicMode: v })));
    dynRow.hidden = ap.theme !== "dynamic";
    if (dyn) {
      const top = el("div", "thm-grid one");
      top.append(tile(dyn));
      card.append(top, dynRow);
    }
    for (const [label, mode] of [["Dark", "dark"], ["Light", "light"]]) {
      const list = all.filter((t) => !t.dynamic && (t.mode || "dark") === mode);
      if (!list.length) continue;
      const g = el("div", "thm-grid");
      for (const t of list) g.append(tile(t));
      card.append(el("div", "st-label thm-h", label), g);
    }
  }

  async function loadWallpaperPage() {
    const card = cards.wallpaper;
    if (!(await getAp(card))) return;
    card.textContent = "";
    card.append(wallpaperControls(H()));
  }
  async function loadIconsPage() {
    const card = cards.icons;
    if (!(await getAp(card))) return;
    card.textContent = "";
    card.append(iconControls(H()));
  }
  async function loadTextSize() {
    const card = cards.textsize;
    const ap = await getAp(card);
    if (!ap) return;
    card.textContent = "";
    card.append(displaySizeControl(ap.display));
    card.append(textSizeControl(ap.text));
    // Bold text (board #55): every page of the shell draws its text heavier (html[data-bold], style.css).
    card.append(row("Bold text", toggle(!!ap.boldText, (on) => setAppearance({ boldText: on })), "Heavier text everywhere on the phone's own screens"));
  }
  async function loadEffects() {
    const card = cards.effects;
    const ap = await getAp(card);
    if (!ap) return;
    card.textContent = "";
    applyAppearance({ glass: ap.glass });
    card.append(glassControls(H()));     // Liquid Glass level (glass.js)
    // Reduce motion: app.js owns it (localStorage "reduceMotion", html[data-rm]).
    if (typeof window.setReduceMotion === "function") {
      let rm = false;
      try { rm = localStorage.getItem("reduceMotion") === "1"; } catch (e) { /* no storage */ }
      card.append(row("Reduce motion", toggle(rm, (on) => window.setReduceMotion(on)), "Fewer animations and springs"));
    }
  }

  // ---------- battery ----------
  let bdet = null;
  async function loadBattery() {
    const shown = cards.battery;
    bdet = bdet || batteryDetails({ api, el, row, cards, pages, root, idle });
    // the details, the battery and the power settings at once; the card is built off screen and swapped in (#131)
    const [detailed, b, pwR] = await Promise.all([bdet.load(),      // level, charge rate, charger input, chart (battery-details.js)
      api("/api/battery").catch(() => null), api("/api/power").catch(() => null)]);
    cards.charging.parentElement.hidden = !detailed;
    if (!b) { note(shown, "Battery info unavailable"); return; }
    const card = el("div");
    const temp = b.temp == null ? null : b.temp > 100 ? b.temp / 10 : b.temp; // tenths of a degree if large
    const volts = b.voltage == null ? null : Math.abs(b.voltage) > 1e5 ? b.voltage / 1e6 : Math.abs(b.voltage) > 100 ? b.voltage / 1000 : b.voltage;
    const amps = b.current == null ? null : Math.abs(b.current) > 1e5 ? Math.abs(b.current) / 1000 : Math.abs(b.current);
    if (!detailed) card.append(
      row("Charge", num(b.capacity, "%")),
      row("Status", b.status || "n/a"),
      row("Power source", b.usb && b.usb.online ? "Charger connected" : "Battery"),
      row("Temperature", temp == null ? "n/a" : temp.toFixed(1) + " °C"),
      row("Health", b.health || "n/a"),
      row("Charge rate", amps == null ? "n/a" : Math.round(amps) + " mA" + (volts == null ? "" : " at " + volts.toFixed(2) + " V")),
      row("Cycles", num(b.cycle_count, "")),
    );
    // Power controls (shell/system.mjs /api/power, bin/power-profile, shell/idled.py)
    try {
      const pw = pwR;
      if (!pw) throw new Error("no /api/power");
      const say = (m) => () => toast(m);
      card.append(
        row("Battery saver", toggle(pw.saver, (on) => post("/api/power", { saver: on }), "Could not change battery saver"),
          "Caps the big cores and the GPU and dims the screen"),
        row("Automatic saver", toggle(pw.autoSaver, (on) => post("/api/power", { autoSaver: on }), "Could not change automatic saver"),
          "On at 20%, off when a charger is connected"),
      );
      // Five options: a value row and the choice sheet (docs/APP-DESIGN.md "Picking a value", #991: segmented is for up to four).
      card.append(choiceRow({ label: "Screen timeout", items: [[15, "15 seconds"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"], [300, "5 minutes"]],
        cur: pw.screenTimeout, haptic, none: pw.screenTimeout ? pw.screenTimeout + " s" : "Not set",
        onPick: (v) => post("/api/power", { screenTimeout: Number(v) }).then((x) => { if (failed(x)) toast("Could not change screen timeout"); }, () => toast("Could not change screen timeout")) }));
      if (pw.chargeLimitSupported) {
        card.append(row("Limit charge to 80%", toggle(pw.chargeLimit != null && pw.chargeLimit <= 80,
          (on) => post("/api/power", { chargeLimit: on ? 80 : 100 }), "Could not change charge limit"),
          "Stops at 80% to keep the battery healthy longer"));
      }
    } catch (e) { /* server without /api/power */ }
    shown.replaceChildren(...card.childNodes);
    loadUsage();
  }

  // Battery use by app: CPU time since the charger was removed (shell/usage.mjs).
  function fmtSec(s) {
    if (s < 60) return s + " s";
    const m = Math.round(s / 60);
    return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min";
  }
  async function loadUsage() {
    const card = cards.usage;
    let u, d = null, pw = null;
    // the details and power settings feed the plain-language summary at the top (battery-explain.js, board #41)
    [u, d, pw] = await Promise.all([api("/api/battery/usage").catch(() => null), api("/api/battery/details").catch(() => null),
      api("/api/power").catch(() => null)]);
    card.textContent = "";
    const x = renderExplain(el, explainBattery({ details: d, usage: u, power: pw }));
    if (x) card.append(x);
    if (!u || !u.items) { if (!x) note(card, "Usage unavailable"); return; }
    const since = u.since ? new Date(u.since) : null;
    const when = since ? since.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
    card.append(row(u.sinceKind === "unplugged" ? "Since unplugged" : "Since start", when,
      "Share of CPU time. Apps closed since then are not listed"));
    const top = u.items.slice(0, 12);
    const max = Math.max(1, ...top.map((x) => x.share));
    for (const it of top) {
      const r = row(it.name, it.share.toFixed(it.share < 10 ? 1 : 0) + "%", fmtSec(it.sec) + (it.kind === "system" ? ", system" : ""));
      const bar = el("div");
      bar.style.cssText = "height:3px;border-radius:2px;background:var(--accent);opacity:.7;margin-top:6px;width:" + Math.max(2, (it.share / max) * 100) + "%";
      r.querySelector(".grow").append(bar);
      card.append(r);
    }
    if (!top.length) card.append(row("Nothing yet", null, "Use the phone for a while and look again"));
  }

  // ---------- security: PIN, lock options, fingerprints ----------
  // The PIN is the server's (shell/lockpin.mjs, PAM, docs/SECURITY.md): the page never stores or hashes it. Every
  // change here asks for the current PIN first and sends it along, so the server checks it again.
  async function raw(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let data = {};
    try { data = await r.json(); } catch (e) { /* no body */ }
    return { ok: r.ok, status: r.status, data };
  }
  // Two reloads can overlap (a sheet's Done and a prompt's close both call it): each one clears the cards and then
  // awaits, so without this both appended and the page listed the one thumb twice (owner, 2026-11-04 21:05). Only the
  // newest run may write; an older one stops at its next await.
  let secGen = 0;
  async function loadSecurity() {
    const my = ++secGen, stale = () => my !== secGen;
    const card = cards.security, opt = cards.lockOptions, fp = cards.fingerprints, al = cards.applock;
    let sec = null;
    try { sec = await api("/api/security"); } catch (e) { /* old server */ }
    if (stale()) return;
    card.textContent = ""; opt.textContent = ""; fp.textContent = ""; al.textContent = "";
    if (!sec || sec.ok === false) { note(card, sec && sec.error ? sec.error : "Security is unavailable"); opt.parentElement.hidden = fp.parentElement.hidden = true; return; }
    opt.parentElement.hidden = fp.parentElement.hidden = false;
    // A server answer without a pin block (no passcode ever set, an older lockpin.mjs) blanked the whole page with a
    // TypeError on sec.pin.set (issue #994): no pin block means no passcode.
    if (!sec.pin || typeof sec.pin !== "object") sec.pin = { set: false };
    const hasPin = !!sec.pin.set;
    const done = (msg) => { if (msg) toast(msg); d.security.refresh(); loadSecurity(); loadSummaries(); };
    // A pad on screen belongs to the owner's tap: secGen moves on, so a load still in flight (a second run from the
    // root row's touch-down prep, a slow cold /api/fingerprints) stops at its next await instead of wiping the card that
    // holds the pad, which made a tap on Add look like it did nothing (#73). Cancel and every finish call loadSecurity.
    const show = (pad) => { secGen++; card.textContent = ""; opt.parentElement.hidden = fp.parentElement.hidden = true; card.append(pad.el); };
    const failText = (r) => r.status === 429 ? "Too many tries, wait" : r.status === 503 ? "PIN check unavailable" : "Wrong PIN";
    // Passcode (passcode.js, docs/SECURITY.md "Passcode", 2026-11-04). The page holds a passcode only inside the
    // entry it typed it in and sends it to the server, which hands it to phone-pin (PAM, yescrypt): never stored here.
    const kindOf = (pin) => (pin.kind === "text" ? "text" : "digits");
    const KIND_LABEL = { 6: "6-digit passcode", 4: "4-digit passcode", text: "Letters and numbers" };
    const curLabel = !hasPin ? "Off" : kindOf(sec.pin) === "text" ? KIND_LABEL.text : (KIND_LABEL[sec.pin.len] || sec.pin.len + "-digit passcode");
    const entryIn = (opts) => passcodeEntry({ look: "settings", haptic, cancelLabel: "Cancel", ...opts });
    // Ask for the current passcode; next(code) runs after the server accepted it (the check counts toward the waits).
    const verify = (title, next, cancel) => {
      const pad = entryIn({
        kind: kindOf(sec.pin), len: sec.pin.len, title: title.replace(/PIN/g, "Passcode"), submitLabel: "Continue",
        onCancel: cancel || (() => loadSecurity()),
        onSubmit: async (code) => {
          const r = await raw("/api/security/verify", { pin: code });
          if (!r.ok) {
            const w = Math.ceil((r.data.retryMs || 0) / 1000);
            return w > 0 ? { error: failText(r), wait: w } : failText(r);
          }
          pad.destroy();
          next(code);
          return true;
        },
      });
      show(pad);
      if (sec.pin.retryMs > 0) pad.lockout(Math.ceil(sec.pin.retryMs / 1000), "Too many tries");
    };
    // Choose the kind, then type it twice; a weak one gets a plain warning and the choice to keep it.
    const choose = (title, old) => {
      const box = el("div", "pc-setup");
      const kinds = el("div", "pc-kinds");
      const opt1 = (k, len, name, line, rec) => {
        const b = el("button", "pc-kind" + (rec ? " rec" : ""));
        b.type = "button";
        const txt = el("div");
        txt.append(el("b", "", name), el("span", "", line));
        b.append(txt);
        b.onclick = () => { haptic("tick"); enter(k, len); };
        kinds.append(b);
      };
      opt1("digits", 6, "6-digit passcode", "Recommended. A million combinations", true);
      opt1("digits", 4, "4-digit passcode", "Quicker to type, 100 times easier to guess");
      opt1("text", 0, "Letters and numbers", "The strongest. Typed on the phone's own keys");
      const forgot = el("div", "pc-note");
      forgot.append(el("b", "", "If you forget it: "), document.createTextNode("there is no way past the passcode on the phone itself. " +
        "On this development phone the Mac can clear it over SSH (phone-pin clear); otherwise only a reinstall, which erases everything, gets you back in. " +
        "Your files are not encrypted yet, so the passcode guards the screen and the phone's settings, not the storage chip."));
      const cancel = btn("Cancel", "", () => loadSecurity());
      box.append(el("div", "pin-title", title), kinds, forgot, cancel);
      card.textContent = "";
      opt.parentElement.hidden = fp.parentElement.hidden = true;
      card.append(box);
      const enter = (kind, len) => {
        let first = null;
        const pad = entryIn({
          kind, len, title, sub: kind === "text" ? "4 or more characters" : "",
          submitLabel: "Next", onCancel: () => choose(title, old),
          onSubmit: async (code) => {
            if (first === null) {
              const st = passcodeStrength(code, kind);
              // A weak one is shown once with a plain warning; typing the same one again keeps it (as iOS does).
              if (st.level === "weak" && code !== warnedCode) {
                warnedCode = code;
                strength.className = "pc-strength weak";
                strength.textContent = st.note + " Type the same one again to use it anyway, or type another.";
                strength.hidden = false;
                return true;
              }
              first = code;
              warnedCode = null;
              strength.className = "pc-strength " + st.level;
              strength.textContent = st.note;
              strength.hidden = false;
              pad.set("Confirm passcode", "Type it once more");
              return true;
            }
            if (code !== first) { first = null; strength.hidden = true; pad.set(title, ""); return "They did not match. Start again"; }
            const r = await raw("/api/security/pin", { action: hasPin ? "change" : "set", pin: code, old, kind });
            if (!r.ok) { first = null; pad.set(title, ""); return r.data.error || "Could not save the passcode"; }
            first = null;
            pad.destroy();
            haptic("success");
            done(hasPin ? "Passcode changed" : "Passcode on");
            return true;
          },
        });
        let warnedCode = null;
        const strength = el("div", "pc-strength");
        strength.hidden = true;
        const wrap = el("div", "pc-setup");
        wrap.append(pad.el, strength);
        card.textContent = "";
        card.append(wrap);
      };
    };
    const strongText = { boot: "after a restart", "72h": "after 72 hours", "4h": "after 4 hours", biometric: "after 5 failed fingerprints" };
    if (!hasPin) {
      card.append(row("Passcode", "Off", "Swipe up unlocks. Anyone holding the phone can use it"),
        row("Set up passcode", btn("Set up", "primary", () => choose("New passcode")), "Also the backup for fingerprints"));
    } else {
      card.append(row("Passcode", curLabel, sec.strong ? "Asked now: " + (strongText[sec.strong] || sec.strong) : "Asked after you swipe up"),
        row("Change passcode", btn("Change", "", () => verify("Current passcode", (old) => choose("New passcode", old)))),
        row("Turn passcode off", btn("Turn off", "danger", () => verify("Current passcode", (old) => {
          const box = el("div", "pc-setup");
          box.append(el("div", "pin-title", "Turn the passcode off?"),
            el("div", "pc-note", "Anyone holding the phone could then open it with a swipe, see your messages and photos, and change its settings. Fingerprints are deleted too."));
          const acts = el("div", "pc-actions");
          acts.append(btn("Keep it", "", () => loadSecurity()), btn("Turn off", "danger", async () => {
            const r = await raw("/api/security/pin", { action: "remove", old });
            if (r.ok) { haptic("success"); done("Passcode off"); } else done(r.data.error || "Could not turn the passcode off");
          }));
          box.append(acts);
          card.textContent = "";
          card.append(box);
        })), "Turns security off and deletes fingerprints"));
    }
    // Lock options
    opt.append(row("Hide notification content", toggle(sec.hideContent, async (on) => {
      if (!hasPin) {
        const r = await raw("/api/security/settings", { hideContent: on });
        if (!r.ok) { toast(failText(r)); loadSecurity(); }
        return;
      }
      // The "Confirm it's you" sheet, passcode only; its single-use token is bound to this reason.
      const c = await raw("/api/auth/confirm", { reason: "Change security settings", require: "passcode" });
      if (!c.data.confirmed) {
        const why = { cancel: "Cancelled", timeout: "Timed out, try again", "no-passcode": "Set up a passcode first", rate: "Too many requests, try again in a minute" };
        toast(why[c.data.reason || (c.status === 429 ? "rate" : "")] || "The confirm sheet is not available");
        loadSecurity();
        return;
      }
      const r = await raw("/api/security/settings", { hideContent: on, token: c.data.token });
      if (!r.ok) toast(r.data.error || "Could not save");
      loadSecurity();
    }), "The lock screen shows only the app name"));
    // Confirm mark (docs/SECURITY.md "Confirm it's you", C1): a word only the real confirm sheet and the lock screen's
    // passcode keys show, so a look-alike drawn by an app gives itself away. Set with the passcode (phone-pin op
    // "mark", counted like any try); the page never reads the word back here, it only knows whether one is set.
    if (hasPin) opt.append(row("Confirm mark", btn(sec.pin.markSet ? "Change" : "Set", "", () => markSheet()), sec.pin.markSet
      ? "Shown on the real confirm sheet and passcode keys" : "A word of yours on the real confirm sheet, so a fake one stands out"));
    const markSheet = () => {
      const box = el("div", "pc-setup mark-set");
      box.append(el("div", "pin-title", "Confirm mark"), el("div", "pin-sub", "Pick a word or two you'll recognise. Only the real \u201cConfirm it's you\u201d sheet and the lock screen's passcode keys show it. Never use your passcode."));
      const inp = el("input", "mark-in");
      Object.assign(inp, { type: "text", maxLength: 24, autocomplete: "off", spellcheck: false, placeholder: "for example: blue otter" });
      inp.setAttribute("autocapitalize", "off");
      inp.setAttribute("aria-label", "Confirm mark");
      const go = (word) => {
        const w = word.replace(/\s+/g, " ").trim();
        if (word && !w) return;
        const pad = entryIn({
          kind: kindOf(sec.pin), len: sec.pin.len, title: "Enter your passcode", sub: w ? "To set your mark" : "To remove your mark", submitLabel: "Save",
          onCancel: () => loadSecurity(),
          onSubmit: async (code) => {
            const r = await raw("/api/security/mark", { pin: code, word: w });
            if (!r.ok) {
              if (r.data.code === "format") return "Up to 24 letters, numbers or spaces";
              const wt = Math.ceil((r.data.retryMs || 0) / 1000);
              return wt > 0 ? { error: failText(r), wait: wt } : failText(r);
            }
            pad.destroy();
            done(w ? "Mark saved" : "Mark removed");
            return true;
          },
        });
        show(pad);
      };
      const acts = el("div", "pc-acts");
      acts.append(btn("Continue", "", () => go(inp.value)));
      if (sec.pin.markSet) acts.append(btn("Remove", "danger", () => go("")));
      acts.append(btn("Cancel", "", () => loadSecurity()));
      box.append(inp, acts);
      card.textContent = ""; opt.parentElement.hidden = fp.parentElement.hidden = true; card.append(box);
      inp.focus();
    };
    const pol = sec.policy || {};
    opt.append(row("Passcode required", null, "With fingerprints: after a restart, " + pol.pinEveryHours + " h without the passcode, " + pol.idleHours + " h without unlocking, or " + pol.biometricFails + " failed tries"));
    opt.append(row("Lock", null, "Power key and screen timeout. Nothing is drawn over it"));
    // Clock style (issue #849): the lock screen's clock and the always-on view's, the same drawing at both.
    let ap = {};
    try { ap = await api("/api/appearance"); } catch (e) { /* defaults */ }
    if (stale()) return;
    const cur = CLOCKS.find((c) => c.id === ap.lockClock) || CLOCKS.find((c) => c.id === CLOCK_DEFAULT) || CLOCKS[0];
    if (cur) opt.append(actRow("Clock style", cur.name, "Lock screen and always-on display. More on the lock itself: touch and hold it", () => clockPicker(cur.id)));
    const curL = LAYOUTS.find((l) => l.id === ap.lockLayout) || LAYOUTS.find((l) => l.id === LAYOUT_DEFAULT) || LAYOUTS[0];
    if (curL) opt.append(actRow("Clock layout", curL.name, "Where the clock sits, on the lock screen and always-on", () => layoutPicker(curL.id)));
    // Layout (issue #849): a small phone per layout with the clock where it would be; Free opens a stage where
    // the clock is dragged into place (saved as lockClockPos, 0 to 1 of the screen). Nothing may sit on the
    // fingerprint sensor: the stage shows its spot and stops the clock above it (lock.js lifts it there too).
    const wallUrl = ap.wallpaper && ap.wallpaper.kind === "image" && ap.wallpaper.file ? "/api/wallpaper?file=" + encodeURIComponent(ap.wallpaper.file) : "";
    const phoneBg = (v) => { if (wallUrl) v.style.backgroundImage = 'url("' + wallUrl + '")'; };
    const layoutPicker = (sel) => {
      const box = el("div", "pc-setup clk-pick");
      box.append(el("div", "pin-title", "Clock layout"));
      const grid = el("div", "lay-grid");
      for (const L of LAYOUTS) {
        const b = el("button", "lay-tile" + (L.id === sel ? " on" : ""));
        b.type = "button";
        const ph = el("div", "lay-phone lay-" + L.id);
        phoneBg(ph);
        ph.append(el("i", "lay-date"), el("i", "lay-clock"), el("i", "lay-card"), el("i", "lay-card"));
        b.append(ph, el("b", "", L.name), el("span", "", L.note));
        b.onclick = async () => {
          haptic("tick");
          if (L.id === "free") { freeStage(); return; }
          try { await post("/api/appearance", { lockLayout: L.id }); toast(L.name + " layout"); } catch (e) { toast("Could not change the layout"); }
          loadSecurity();
        };
        grid.append(b);
      }
      box.append(grid, btn("Done", "", () => loadSecurity()));
      opt.textContent = "";
      opt.append(box);
    };
    const freeStage = () => {
      const box = el("div", "pc-setup clk-pick");
      box.append(el("div", "pin-title", "Drag the clock"));
      const stage = el("div", "lay-stage");
      phoneBg(stage);
      const fp = el("i", "lay-fp");                     // the sensor: 540,2182 of 1080x2412, keep-out to y 2062
      const chip = el("div", "lay-chip");
      const c = el("div", "clk-preview");
      renderClock(c, new Date(), (cur || {}).id);
      chip.append(el("i", "lay-chip-date", new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })), c);
      stage.append(fp, chip);
      let pos = ap.lockClockPos && Number.isFinite(ap.lockClockPos.x) ? { ...ap.lockClockPos } : { x: 0.5, y: 0.18 };
      const KEEP_TOP = 2062 / 2412;
      const place = () => { chip.style.left = pos.x * 100 + "%"; chip.style.top = pos.y * 100 + "%"; };
      const clamp = () => {
        const S = stage.getBoundingClientRect(), C = chip.getBoundingClientRect();
        const hw = C.width / 2 / S.width, h = C.height / S.height;
        pos.x = Math.min(1 - hw, Math.max(hw, pos.x));
        pos.y = Math.min(KEEP_TOP - h - 0.01, Math.max(0.05, pos.y));    // under the status bar, above the sensor
      };
      let g = null;
      chip.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        chip.setPointerCapture(e.pointerId);
        g = { id: e.pointerId, x: e.clientX, y: e.clientY, p: { ...pos } };
        chip.classList.add("drag");
      });
      chip.addEventListener("pointermove", (e) => {
        if (!g || e.pointerId !== g.id) return;
        const S = stage.getBoundingClientRect();
        pos = { x: g.p.x + (e.clientX - g.x) / S.width, y: g.p.y + (e.clientY - g.y) / S.height };
        clamp();
        place();
      });
      const end = (e) => { if (g && e.pointerId === g.id) { g = null; chip.classList.remove("drag"); haptic("tick"); } };
      chip.addEventListener("pointerup", end);
      chip.addEventListener("pointercancel", end);
      place();
      requestAnimationFrame(() => { clamp(); place(); });
      const save = btn("Save", "", async () => {
        try { await post("/api/appearance", { lockLayout: "free", lockClockPos: { x: pos.x, y: pos.y } }); toast("Clock placed"); } catch (e) { toast("Could not save the place"); }
        loadSecurity();
      });
      box.append(stage, el("div", "lay-help", "Drag with one finger. The spot near the bottom is the fingerprint sensor; the clock stays above it."), save, btn("Cancel", "", () => layoutPicker("free")));
      opt.textContent = "";
      opt.append(box);
    };
    const clockPicker = (sel) => {
      const box = el("div", "pc-setup clk-pick");
      box.append(el("div", "pin-title", "Clock style"));
      const grid = el("div", "clk-grid");
      const d = new Date();
      for (const c of CLOCKS) {
        const b = el("button", "clk-tile" + (c.id === sel ? " on" : ""));
        b.type = "button";
        const lockV = el("div", "clk-prev"), aodV = el("div", "clk-prev aod-prev");
        const l = el("div", "clk-preview"), a = el("div", "clk-preview");
        renderClock(l, d, c.id);
        renderClock(a, d, c.id, { aod: true });
        lockV.append(l); aodV.append(a);
        const views = el("div", "clk-views");
        views.append(lockV, aodV);
        b.append(views, el("b", "", c.name), el("span", "", c.note));
        b.onclick = async () => {
          haptic("tick");
          try { await post("/api/appearance", { lockClock: c.id }); toast(c.name + " clock"); } catch (e) { toast("Could not change the clock"); }
          loadSecurity();
        };
        grid.append(b);
      }
      box.append(grid, btn("Done", "", () => loadSecurity()));
      opt.textContent = "";
      opt.append(box);
    };
    // Fingerprints (settings-fingerprints.js: the list, Rename and Delete, the Touch ID style Add sheet, Try it)
    await fingerprintsCard({ fp, hasPin, verify, raw, row, btn, el, note, toast, haptic, api, reload: loadSecurity, stale });
    // App lock (settings-applock.js: the app list with a toggle each; every change asks "Confirm it's you")
    await appLockCard({ al, hasPin, raw, row, btn, el, note, toast, haptic, api, reload: loadSecurity, stale });
  }

  // ---------- about ----------
  function fmtUptime(u) {
    if (typeof u !== "number") return u || "n/a";
    const days = Math.floor(u / 86400), hrs = Math.floor((u % 86400) / 3600), mins = Math.floor((u % 3600) / 60);
    return (days ? days + "d " : "") + hrs + "h " + mins + "m";
  }
  async function loadAbout() {
    const card = cards.about;
    let a;
    try { a = await api("/api/about"); } catch (e) { note(card, "About info unavailable"); return; }
    card.textContent = "";
    const used = (x) => (x ? gb(x.used) + " of " + gb(x.total) : "n/a");
    card.append(
      row("Model", a.model || "n/a"),
      row("System", a.os || "n/a"),
      row("Kernel", a.kernel || "n/a"),
      row("Storage", used(a.storage)),
      row("Memory", used(a.memory)),
      row("Uptime", fmtUptime(a.uptime)),
      row("IP address", a.ip || "n/a"),
      row("Welcome tour", btn("Show again", "", () => { close(); window.dispatchEvent(new Event("phone-welcome")); }), "Wi-Fi, your agent, the look, your apps and gestures"),
      navRow("Open source licences", null, "licenses"),
      navRow("Source code", null, "source"),
    );
  }
  // The licence texts the image ships (GET /api/about/licenses), shown as they are written.
  async function loadLegal(key, field, missing) {
    const card = cards[key];
    let a;
    try { a = await api("/api/about/licenses"); } catch (e) { note(card, "Not available"); return; }
    card.textContent = "";
    const t = el("div", "st-row dim");
    t.style.whiteSpace = "pre-wrap";
    t.style.overflowWrap = "anywhere";
    t.textContent = a[field] || missing;
    card.append(t);
  }
  const loadLicenses = () => loadLegal("licenses", "attributions", "The licence list is missing from this phone.");
  const loadSource = () => loadLegal("source", "sourceOffer", "The source code notice is missing from this phone.");

  // ---------- build, open and close ----------
  buildRoot();
  let asstPage = null;   // the Name, Voice and Spoken replies sections (settings-assistant.js), loaded with the page (#122)
  let trustCard = null;  // "While an agent works" (settings-agenttrust.js, #86/#89): the same card as in Privacy
  let rootCard = null;   // the Agents switch of a release image (settings-agentsroot.js, #242); hidden on a development image
  {
    const p = makePage("agents", "Agents", () => { if (rootCard) rootCard.load(); loadAgents(); if (trustCard) trustCard.load(); if (asstPage) asstPage.load(); });
    rootCard = agentsRootCard({ row, btn, el, api, toast, haptic }, group("agentsRoot", "", p.body), () => loadAgents());
    group("agentsTrust", "While an agent works", p.body);
    trustCard = agentTrustCard({ row, toggle, note, el }, cards.agentsTrust);
    group("agents", "", p.body);
  }
  {
    const p = makePage("wifi", "Wi-Fi", loadWifi);
    group("wifi", "", p.body);
    group("wifiNets", "Networks", p.body).parentNode.hidden = true;
  }
  group("bluetooth", "", makePage("bluetooth", "Bluetooth", loadBt).body);
  {
    const p = makePage("notifications", "Notifications", loadNotifications);
    group("notifications", "", p.body);
    group("dndSchedule", "Schedule", p.body);
    group("notifApps", "Apps", p.body);
  }
  group("alarms", "", makePage("alarms", "Alarms", loadAlarms).body);
  makePage("notif-app", "App", loadNotifApp);
  {
    const p = makePage("haptics", "Haptics", loadHaptics);
    group("haptics", "", p.body);
    group("hapticTest", "Try it", p.body);
  }
  {
    const p = makePage("appearance", "Appearance", loadAppearance);
    group("appearance", "", p.body);
    group("appearanceMore", "", p.body);
  }
  group("themes", "", makePage("themes", "Themes", loadThemes).body);
  group("wallpaper", "", makePage("wallpaper", "Wallpaper", loadWallpaperPage).body);
  group("icons", "", makePage("icons", "Home screen", loadIconsPage).body);
  group("textsize", "", makePage("textsize", "Text and display size", loadTextSize).body);
  group("effects", "", makePage("effects", "Glass and motion", loadEffects).body);
  {
    const p = makePage("display", "Display", loadDisplay);
    group("display", "", p.body);
    group("nightLight", "Night light", p.body);
    group("panelRefresh", "Burn-in", p.body);
  }
  {
    const p = makePage("battery", "Battery", loadBattery);
    group("charging", "", p.body);
    group("battery", "", p.body);
    group("usage", "Battery use", p.body);
  }
  {
    const p = makePage("memory", "Memory", loadMemory);
    group("memory", "", p.body);
    group("memFreeze", "", p.body);
    group("memApps", "Allow in background", p.body);
    group("memFree", "", p.body);
  }
  {
    const p = makePage("security", "Security", loadSecurity);
    group("security", "", p.body);
    group("lockOptions", "Lock screen", p.body);
    group("fingerprints", "Fingerprints", p.body);
    group("applock", "App lock", p.body);
  }
  group("history", "", makePage("history", "History", loadHistory).body);
  {
    const p = makePage("about", "About", loadAbout);
    group("about", "", p.body);
    group("aboutAi", "Privacy and AI", p.body);      // filled by settings-ai.js
  }
  group("licenses", "", makePage("licenses", "Open source licences", loadLicenses).body);
  group("source", "", makePage("source", "Source code", loadSource).body);
  // Software update, Storage, Default apps (settings-system.js)
  const sysPages = systemPages({ makePage, group, cards, row, btn, armedBtn, note, el, api, toast, haptic, pages, toggle, security: d.security });
  asstPage = assistantPage({ makePage, group, cards, row, btn, note, el, api, toast, haptic, sums, navRow, toggle, agentsBody: pages.agents.body });   // Name, Voice, Spoken replies (settings-assistant.js, #122)
  // The page is "Agents" whatever the voice assistant is called (#259); the name itself is the Name field on it.
  const locPage = locationPage({ makePage, group, cards, row, btn, note, el, api, toast, haptic, sums, pages });   // Location (settings-location.js)
  screenTimePage({ makePage, group, cards, row, btn, el, api, toast, haptic, sums });   // Screen time (settings-screentime.js)
  const dgPage = diagnosticsPage({ makePage, group, cards, row, btn, armedBtn, note, el, api, toast, haptic, navRow, push: (id) => push(id) });
  privacyPage({ makePage, group, cards, row, btn, toggle, note, el, api, toast, haptic, sums, open: (id) => push(id), diagnostics: dgPage.entry });
  aiPage({ makePage, group, cards, row, btn, toggle, navRow, el, api, toast, haptic });   // AI features and the data ledger (settings-ai.js)
  automationsPage({ makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums, push, pop });
  emergencyPage({ makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums });   // Medical ID and Emergency SOS (settings-emergency.js, passcode lane)   // Automations (settings-automations.js, passcode lane)   // Privacy: camera and microphone use (settings-privacy.js)
  mobilePage({ makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums });   // Settings > Mobile network (settings-mobile.js, modem2)
  const accPage = accessibilityPage({ makePage, group, cards, row, toggle, el, api, toast, haptic, sums, open: (id) => push(id), segmented });   // Accessibility (settings-access.js, ui lane #74)
  const sndPage = soundPage({ makePage, group, cards, row, el, api, toast, haptic, sums, open: (id) => push(id), slider, segmented });   // Sound (settings-sound.js, ui lane #75)
  const fcPage = focusPage({ makePage, group, cards, row, toggle, el, api, toast, haptic, sums, pages, open: (id, o) => push(id, o) });   // Focus (settings-focus.js, ui lane #76)
  const acPage = accountsPage({ makePage, group, cards, row, toggle, el, api, toast, haptic, sums, pages, open: (id, o) => push(id, o), back: () => pop() });   // Accounts (settings-accounts.js, ui lane #82)
  pillGesture(document.getElementById("st-pill"), close, openSwitcher, undefined, undefined, pillDown);

  // section: a page id (agents, wifi, bluetooth, notifications, haptics, appearance,
  // display, battery, memory, security, updates, storage, defaults, history, about). opts.app opens that app's notification page.
  // opts.instant: in place at once, no motion of its own (app.js opens it so under the shell's motion layer, which
  // grows the Settings icon over it as it does for every app).
  async function open(section, opts) {
    const o = opts || {};
    // The old deep link to Settings > Customizations ({"view":"settings","section":"mods"}) opens the Mods app now.
    if (section === "mods" || section === "mod") { post("/api/navigate", { view: "app", app: "mods" }).catch(() => {}); return; }
    closing = false;
    const was = root.classList.contains("open");
    reset();
    root.classList.add("open");
    root.setAttribute("aria-hidden", "false");
    scroll.scrollTop = 0;
    loadAgents();
    loadSummaries();
    if (section === "location" && o.app) locPage.focusApp(o.app);   // that app's row open (settings-location.js)
    if (section && pages[section] && section !== "notif-app") push(section, undefined, true);
    // The sheet rises with the sheet spring, from where it is if it was still going away.
    if (!was && o.instant) { stop(root, true); root.classList.remove("leaving"); }
    else if (!was) {
      probe("open", 0, 900);
      const y0 = root.classList.contains("leaving") ? now(root).y : (root.clientHeight || window.innerHeight);
      root.classList.remove("leaving");
      if (motionOff()) { stop(root, true); crossfade(root, true); }
      else glide(root, [0, y0], [0, 0], 0, "sheet", true);
    }
    if (section === "notifications" && o.app) {
      const apps = await loadNotifications();
      const a = (apps || []).find((x) => x.appId === o.app);
      if (a) push("notif-app", { app: a }, true);
    }
  }
  // Every nested page back to its rest place at once (no motion).
  function reset() {
    moveSeq++;
    if (sQuery && document.activeElement === sQuery) sQuery.blur();
    clearSearch();
    while (stack.length) {
      const id = stack.pop();
      pages[id].el.classList.remove("open", "under");
      pages[id].el.setAttribute("aria-hidden", "true");
    }
    root.toggleAttribute("data-sub", false);
    for (const p of Object.values(pages)) { stop(p.el, true); p.el.classList.remove("leaving", "under"); }
    stop(scroll, true); stop(shade, true);
    shade.classList.remove("on");
    scroll.classList.remove("under");
  }
  // The close every app has (docs/SHELL.md "Motion"): d.closeFx (app.js) has the shell's layer copy the sheet and shrink
  // it into the Settings icon, then calls back and the sheet goes at once under the layer. Without the layer it slides
  // down. opts.quiet: gone at once, no motion (a launch taken back: the layer shrinks into the icon over it).
  let closing = false;
  function hideNow() {
    if (!root.classList.contains("open")) return;
    root.classList.remove("open", "leaving");
    root.setAttribute("aria-hidden", "true");
    stop(root, true);
    reset();
  }
  function close(opts) {
    if (!root.classList.contains("open")) return;
    if (opts && opts.quiet) { closing = false; drag = null; hideNow(); return; }
    if (closing) return;
    if (drag) { drag.top.style.transform = drag.under.style.transform = shade.style.opacity = ""; drag = null; }
    if (d.closeFx && d.closeFx(() => { if (closing) { closing = false; hideNow(); } })) { closing = true; return; }
    const y0 = now(root).y;
    root.classList.remove("open");
    root.classList.add("leaving");
    root.setAttribute("aria-hidden", "true");
    const fin = () => { if (!root.classList.contains("open")) { root.classList.remove("leaving"); reset(); } };
    if (motionOff()) stop(root, true);
    const a = motionOff() ? crossfade(root, false) : glide(root, [0, y0], [0, root.clientHeight || window.innerHeight], 0, "sheet", true);
    if (a) a.onfinish = fin; else fin();
  }
  // Back: pops a nested page, else closes Settings. Returns true if it did something.
  function back() {
    if (!root.classList.contains("open")) return false;
    if (!pop()) close();
    return true;
  }
  return {
    open, close, back,
    isOpen: () => root.classList.contains("open"),
    onEvent,
    refreshHistory: () => { if (root.classList.contains("open") && stack.includes("history")) loadHistory(); },
  };
}
