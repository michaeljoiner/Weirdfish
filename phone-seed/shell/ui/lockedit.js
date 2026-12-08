// The lock screen editor (board #43; iOS's "Customize" and Android's lock screen editor): touch and hold anywhere on the
// lock (lock.js) and the lock shrinks into a card over a dark backdrop, the live lock with its real clock, date, widgets
// and corner shortcuts. Swipe the card sideways for the next clock style; tap the clock for its style, colour, weight
// and position, the widget row for its widgets, a corner for its shortcut (or None); Wallpaper goes to Settings >
// Wallpaper after the unlock. Cancel puts everything back; Done asks for the passcode (the phone stays locked: the
// server checks it without unlocking, server.mjs lockKeysIn) and saves it all in one POST /api/appearance, which keeps
// it in settings.json across reboots (shell/lockstyle.mjs, lockcorners.mjs).
//
// Motion: transform only on the moving layers (the lock, its veil, the card's wallpaper), never a full-screen layer that
// fades while it moves (#169: WebKitGTK drew those through a new offscreen texture every frame). The cards and the
// footer fade out before the lock starts to shrink. Reduce motion: no zoom, the edit view just appears.
//
// createLockEditor(ctx) -> {open(focus?), close(), isOpen(), draft()}; ctx comes from lock.js (see there).

import { bindPicker } from "./lockpicker.js";   // the clock style row: momentum, snap, the centred one chosen (#46)

const STYLE_SWIPE = 0.16;           // of the screen width: a slower swipe that goes this far pages the style too
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const ZOOM_MS = 420, SHEET_MS = 360, SLIDE_MS = 300, SWAP_MS = 200;
const WEIGHTED = ["stacked", "classic", "thin", "bold", "mono", "outline"];   // Geist styles: the weight slider works
const WIDGET_NAMES = { date: "Date", weather: "Weather", battery: "Battery", alarm: "Next alarm" };
const LOOK_KEYS = ["lockClock", "lockLayout", "lockClockPos", "lockCorners", "lockTint", "lockWeight", "lockWidgets"];

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, label) => { const b = mk("button", cls, text); b.type = "button"; if (label) b.setAttribute("aria-label", label); return b; };
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const rm = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createLockEditor(ctx) {
  const root = document.documentElement, lock = ctx.lock;
  let ui = null, bg = null, card = null, sheet = null, sheetKind = "", sheetSide = "", saved = null, draft = null, open = false, busy = false;
  let frame = { s: 1, t: 0 }, pane = null, entry = null, frameT = 0, picker = null;

  const clockIds = () => ctx.clocks.map((c) => c.id);
  const styleIdx = () => Math.max(0, clockIds().indexOf(draft.lockClock));
  const layers = () => [lock, ctx.veil(), card].filter(Boolean);

  // ---- the card's size: under the top bar, over the pager and tools (or over the open sheet) ----
  // The top bar sits under the status bar's safe area (lockedit.css --le-safe, #46), so the card starts under its bottom
  // edge: one layout read per open or sheet change, never per frame.
  function topEdge() {
    const b = ui && !ui.hidden ? ui.querySelector(".le-top").getBoundingClientRect().bottom : 0;
    return b > 0 ? Math.round(b + 4) : Math.round(54 + 52 + 4);
  }
  function fit(withSheet) {
    const H = innerHeight, W = innerWidth, top = topEdge();
    const bottom = withSheet ? sheetHeight() + 14 : Math.round(Math.max(120, H * 0.155));
    const s = Math.min(0.86, (H - top - bottom) / H);
    return { s, t: top, x: 0, W };
  }
  const sheetHeight = () => Math.round(Math.min(innerHeight * 0.46, 430));
  const tf = (f) => "translate3d(0," + f.t + "px,0) scale(" + f.s + ")";
  function zoom(to, ms) {
    const from = tf(frame), dest = tf(to);
    frame = to;
    const run = [];
    for (const e of layers()) {
      e.style.transformOrigin = "50% 0";
      e.style.willChange = "transform";
      if (ms > 0 && from !== dest) {
        const a = e.animate([{ transform: from }, { transform: dest }], { duration: ms, easing: EASE, fill: "forwards" });
        run.push(a.finished.catch(() => {}).then(() => { e.style.transform = dest; a.cancel(); }));
      } else e.style.transform = dest;
    }
    return Promise.all(run).then(() => { for (const e of layers()) e.style.willChange = ""; });
  }

  // ---- build the view once ----
  function build() {
    bg = mk("div", "le-bg");
    bg.id = "lock-edit-bg";
    card = mk("div", "le-card");
    bg.append(card);
    document.body.prepend(bg);                 // under the veil and the lock (equal z-index, earlier in the page)
    ui = mk("div", "le");
    ui.id = "lock-edit";
    ui.setAttribute("role", "dialog");
    ui.setAttribute("aria-label", "Customize the lock screen");
    const top = mk("header", "le-top");
    const cancel = btn("le-btn le-cancel", "Cancel");
    const done = btn("le-btn le-done", "Done");
    cancel.onclick = () => { ctx.haptic("tick"); close(false); };
    done.onclick = () => { ctx.haptic("tick"); save(); };
    top.append(cancel, mk("div", "le-title", "Lock screen"), done);   // sentence case, as Settings names it
    const catcher = mk("div", "le-catch");
    const frames = mk("div", "le-frames");
    const pager = mk("div", "le-pager");
    pager.append(mk("div", "le-name"), mk("div", "le-dots"));
    pager.setAttribute("aria-live", "polite");
    const tools = mk("div", "le-tools");
    const tool = (id, label, fn) => { const b = btn("le-tool le-tool-" + id, ""); b.append(mk("i"), mk("span", "", label)); b.onclick = () => { ctx.haptic("tick"); fn(); }; tools.append(b); };
    tool("clock", "Clock", () => openSheet("clock"));
    tool("widgets", "Widgets", () => openSheet("widgets"));
    tool("wallpaper", "Wallpaper", wallpaper);
    sheet = mk("section", "le-sheet");
    sheet.hidden = true;
    sheet.setAttribute("role", "region");
    ui.append(catcher, frames, top, pager, tools, sheet);
    document.body.append(ui);
    swipes(catcher);
    ui.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); if (sheetKind) closeSheet(); else close(false); } });
  }

  // ---- open and close ----
  async function openEditor(focus) {
    if (open || busy) return;
    if (!ui) build();
    open = true; busy = true;
    saved = ctx.current();
    draft = JSON.parse(JSON.stringify(saved));
    root.classList.add("lock-editing");
    if (rm()) ctx.onOpen();
    ui.hidden = false;
    renderPager();
    ctx.haptic("press");
    const f = fit(false);
    frame = { s: 1, t: 0 };
    zoom(frame, 0);
    if (rm()) { zoom(f, 0); }
    else {
      await new Promise((ok) => setTimeout(ok, 110));     // the cards fade out first (lockedit.css), then the lock shrinks
      if (!open) return;
      // Only now the editor's empty widget slot goes in under the clock: added while the notifications were still
      // fading out, it pushed them down mid-fade (a jump). It fades in itself (lockedit.css .lw-add).
      ctx.onOpen();
      await zoom(f, ZOOM_MS);
    }
    busy = false;
    if (!open) return;
    ui.classList.add("in");
    placeFrames();
    if (focus === "left" || focus === "right") openSheet("corner", focus);
    else if (focus) openSheet(focus);
    else ui.querySelector(".le-done").focus({ preventScroll: true });
  }
  async function close(keep, instant) {
    if (!open) return;
    open = false;
    closePane();
    if (!keep) { draft = saved; ctx.preview(saved); }
    if (sheetKind) closeSheet(instant || rm());   // slides down while the card grows back (open is false: no re-fit)
    ui.classList.remove("in");
    clearFrames();
    busy = true;
    await zoom({ s: 1, t: 0 }, instant || rm() ? 0 : ZOOM_MS);
    for (const e of layers()) { e.style.transform = ""; e.style.transformOrigin = ""; }
    root.classList.remove("lock-editing");
    ui.hidden = true;
    busy = false;
    ctx.onClose(keep);
  }

  // ---- the pager: style name and dots ----
  function renderPager() {
    const c = ctx.clocks[styleIdx()];
    ui.querySelector(".le-name").textContent = c ? c.name : "";
    const dots = ui.querySelector(".le-dots");
    if (dots.children.length !== ctx.clocks.length) { dots.textContent = ""; for (let i = 0; i < ctx.clocks.length; i++) dots.append(mk("i")); }
    [...dots.children].forEach((d, i) => d.classList.toggle("on", i === styleIdx()));
    if (sheetKind === "clock") syncClockSheet();
  }

  // ---- frames: what can be tapped on the card ----
  function clearFrames() { clearTimeout(frameT); if (ui) ui.querySelector(".le-frames").textContent = ""; }
  // delay: ms to wait first, past any motion of the clock (a style's slide in is SLIDE_MS), so the frames are measured
  // where the clock comes to rest and do not land beside it.
  function placeFrames(delay = 30) {
    clearTimeout(frameT);
    frameT = setTimeout(() => {
      if (!open || busy) return;
      const box = ui.querySelector(".le-frames");
      box.textContent = "";
      const add = (cls, r, pad) => {
        if (!r || !r.width) return;
        const f = mk("div", "le-frame " + cls);
        f.style.left = r.left - pad + "px"; f.style.top = r.top - pad + "px";
        f.style.width = r.width + pad * 2 + "px"; f.style.height = r.height + pad * 2 + "px";
        box.append(f);
      };
      const act = (k) => (!sheetKind ? "" : sheetKind === k ? " act" : " dim");
      add("le-f-clock" + act("clock"), clockRect(), 8);
      add("le-f-widgets" + act("widgets"), ctx.$("lock-widgets").getBoundingClientRect(), 5);
      if (sheetKind === "corner" && sheetSide) add("le-f-corner act", ctx.$("lock-qa-" + sheetSide).getBoundingClientRect(), 4);
    }, delay);
  }
  function clockRect() {
    const a = ctx.$("lock-clock").getBoundingClientRect(), d = ctx.$("lock-date").getBoundingClientRect();
    if (!d.width) return a;
    const l = Math.min(a.left, d.left), t = Math.min(a.top, d.top), r = Math.max(a.right, d.right), b = Math.max(a.bottom, d.bottom);
    return { left: l, top: t, width: r - l, height: b - t };
  }
  const inRect = (r, x, y, pad = 0) => r && r.width > 0 && x >= r.left - pad && x <= r.left + r.width + pad && y >= r.top - pad && y <= r.top + r.height + pad;
  function tapAt(x, y) {
    for (const side of ["left", "right"]) if (inRect(ctx.$("lock-qa-" + side).getBoundingClientRect(), x, y, 10)) { ctx.haptic("tick"); openSheet("corner", side); return; }
    if (inRect(ctx.$("lock-widgets").getBoundingClientRect(), x, y, 8)) { ctx.haptic("tick"); openSheet("widgets"); return; }
    if (inRect(clockRect(), x, y, 14)) { ctx.haptic("tick"); openSheet("clock"); return; }
    if (sheetKind) closeSheet();
  }

  // ---- change and preview ----
  // A slider sends input events faster than frames; the lock (a re-fit of the clock) is drawn at most once a frame.
  let pvRaf = 0, pvThen = null;
  function previewSoon(then) {
    pvThen = then || null;
    if (pvRaf) return;
    pvRaf = requestAnimationFrame(() => { pvRaf = 0; if (!open) return; ctx.preview(draft); if (pvThen) pvThen(); });
  }
  function set(patch) {
    Object.assign(draft, patch);
    ctx.preview(draft);
    renderPager();
    placeFrames();
  }
  function setStyle(i, dir) {
    const ids = clockIds();
    i = Math.max(0, Math.min(ids.length - 1, i));
    if (ids[i] === draft.lockClock) return false;
    ctx.haptic("tick");
    if (dir && !rm()) clearFrames();             // the clock slides: its frame comes back where it stops
    set({ lockClock: ids[i] });
    if (dir && !rm()) { slideIn(dir); placeFrames(SLIDE_MS + 20); }
    return true;
  }

  // ---- swipes on the card: sideways pages the clock style; a tap picks what is under it ----
  function swipes(area) {
    let g = null;
    area.addEventListener("pointerdown", (e) => {
      if (!open || busy || g || !e.isPrimary) return;
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), dx: 0, axis: "", samples: [[performance.now(), 0]] };
    });
    area.addEventListener("pointermove", (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
      if (!g.axis && Math.hypot(dx, dy) > 10) {
        g.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        try { area.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      }
      if (g.axis !== "x") return;
      g.dx = dx;
      const now = performance.now();
      g.samples.push([now, dx]);
      while (g.samples.length > 2 && now - g.samples[0][0] > 80) g.samples.shift();
      const ids = clockIds(), i = styleIdx();
      const edge = (dx > 0 && i === 0) || (dx < 0 && i === ids.length - 1);
      dragClock(edge ? dx * 0.3 : dx);
    });
    const end = (e, cancelled) => {
      if (!g || e.pointerId !== g.id) return;
      const d = g;
      g = null;
      if (!d.axis) { if (!cancelled && performance.now() - d.t0 < 600) tapAt(e.clientX, e.clientY); return; }
      if (d.axis !== "x") return;
      const a = d.samples[0], b = d.samples[d.samples.length - 1];
      const v = b[0] > a[0] && performance.now() - b[0] < 80 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
      const go = !cancelled && (Math.abs(d.dx) > innerWidth * STYLE_SWIPE || (Math.abs(v) > 0.45 && Math.abs(d.dx) > 24));
      const dir = d.dx < 0 ? 1 : -1;
      if (go && styleIdx() + dir >= 0 && styleIdx() + dir < clockIds().length) slideOut(dir, () => setStyle(styleIdx() + dir, dir));
      else settleClock();
    };
    area.addEventListener("pointerup", (e) => end(e, false));
    area.addEventListener("pointercancel", (e) => end(e, true));
    area.addEventListener("contextmenu", (e) => e.preventDefault());
  }
  // The clock follows the finger inside the scaled lock (its own px, so divided by the scale), fading a little.
  const clockEl = () => ctx.$("lock-clock");
  function dragClock(dx) {
    const c = clockEl();
    for (const a of c.getAnimations()) a.cancel();
    c.style.transform = "translate3d(" + dx / frame.s + "px,0,0)";
    c.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / innerWidth));
  }
  function settleClock() {
    const c = clockEl(), from = c.style.transform || "none", op = c.style.opacity || "1";
    c.style.transform = ""; c.style.opacity = "";
    if (from === "none" || rm()) return;
    c.animate([{ transform: from, opacity: op }, { transform: "none", opacity: 1 }], { duration: 280, easing: EASE });
  }
  function slideOut(dir, then) {
    const c = clockEl(), from = c.style.transform || "none", op = c.style.opacity || "1";
    if (rm()) { c.style.transform = ""; c.style.opacity = ""; then(); return; }
    const a = c.animate([{ transform: from, opacity: op }, { transform: "translate3d(" + (-dir * innerWidth * 0.7) / frame.s + "px,0,0)", opacity: 0 }],
      { duration: 150, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" });
    a.finished.catch(() => {}).then(() => { c.style.transform = ""; c.style.opacity = ""; then(); a.cancel(); });
  }
  function slideIn(dir) {
    const c = clockEl();
    if (rm()) return;
    c.animate([{ transform: "translate3d(" + (dir * innerWidth * 0.5) / frame.s + "px,0,0)", opacity: 0 }, { transform: "none", opacity: 1 }],
      { duration: SLIDE_MS, easing: EASE });
  }

  // ---- sheets ----
  function openSheet(kind, arg) {
    if (!open || busy) return;
    const was = sheetKind;
    sheetKind = kind;
    sheetSide = kind === "corner" ? arg : "";
    if (picker) { picker.destroy(); picker = null; }
    sheet.textContent = "";
    sheet.dataset.kind = kind;
    const head = mk("div", "le-sh-head");
    const title = mk("h2", "le-sh-title", kind === "clock" ? "Clock" : kind === "widgets" ? "Widgets" : (arg === "left" ? "Left" : "Right") + " shortcut");
    const x = btn("le-sh-close", "", "Close");
    x.onclick = () => { ctx.haptic("tick"); closeSheet(); };
    head.append(mk("i", "le-grab"), title, x);
    sheet.append(head);
    const body = mk("div", "le-sh-body");
    sheet.append(body);
    if (kind === "clock") clockSheet(body);
    else if (kind === "widgets") widgetSheet(body);
    else cornerSheet(body, arg);
    sheet.setAttribute("aria-label", title.textContent);
    sheet.style.height = sheetHeight() + "px";
    sheet.hidden = false;
    if (kind === "clock") bindStrip();             // measured now that the sheet is laid out
    ui.classList.add("sheet-open");
    if (!was) {
      if (!rm()) sheet.animate([{ transform: "translate3d(0,100%,0)" }, { transform: "none" }], { duration: SHEET_MS, easing: EASE });
      clearFrames();
      zoom(fit(true), rm() ? 0 : SHEET_MS).then(placeFrames);
    } else {
      if (!rm()) body.animate([{ opacity: 0, transform: "translate3d(0,8px,0)" }, { opacity: 1, transform: "none" }], { duration: SWAP_MS, easing: EASE });
      placeFrames();
    }
    const first = sheet.querySelector(".on, button:not(.le-sh-close)");
    if (first) first.focus({ preventScroll: true });
  }
  function closeSheet(instant) {
    if (!sheetKind) return;
    sheetKind = "";
    if (picker) { picker.destroy(); picker = null; }
    ui.classList.remove("sheet-open");
    const s = sheet;
    if (instant || rm()) { s.hidden = true; s.textContent = ""; }
    else {
      const a = s.animate([{ transform: "none" }, { transform: "translate3d(0,100%,0)" }], { duration: 260, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" });
      a.finished.catch(() => {}).then(() => { if (!sheetKind) { s.hidden = true; s.textContent = ""; } a.cancel(); });
    }
    if (open && !instant) { clearFrames(); zoom(fit(false), rm() ? 0 : SHEET_MS).then(placeFrames); }
  }
  const section = (body, label) => { const s = mk("div", "le-sec"); s.append(mk("div", "le-sec-t", label)); body.append(s); return s; };

  function clockSheet(body) {
    // Style: every clock, drawn small with the real renderer
    const st = section(body, "Style");
    // The row moves by transform under a fixed selection ring (lockpicker.js); it opens on the draft's style, once.
    const strip = mk("div", "le-strip"), track = mk("div", "le-track");
    strip.setAttribute("role", "radiogroup");
    strip.setAttribute("aria-label", "Clock style");
    strip.append(track, mk("i", "le-lens"));
    const now = new Date();
    ctx.clocks.forEach((c, i) => {
      const b = btn("le-st", "");
      b.dataset.id = c.id;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", c.name + ", " + c.note);
      const v = mk("div", "le-st-v");
      const p = mk("div", "clk-preview");
      ctx.renderClock(p, now, c.id);
      v.append(p);
      b.append(v, mk("span", "", c.name));
      track.append(b);
    });
    st.append(strip);
    // Colour: stock white, the wallpaper's own (follows it), the wallpaper's tints, the theme's accent
    const co = section(body, "Colour");
    const sw = mk("div", "le-swatches");
    sw.setAttribute("role", "radiogroup");
    sw.setAttribute("aria-label", "Clock colour");
    const t = ctx.tints();
    const opts = [{ v: null, label: "Auto", cls: "auto" }, { v: "wall", label: "From wallpaper", cls: "wall", c: t.tints[0] || t.accent }];
    for (const h of t.tints) opts.push({ v: h, label: h, c: h });
    if (!t.tints.length && /^#[0-9a-f]{6}$/i.test(t.accent || "")) opts.push({ v: t.accent.toLowerCase(), label: "Accent", c: t.accent });
    if (draft.lockTint && draft.lockTint !== "wall" && !opts.some((o) => o.v === draft.lockTint)) opts.push({ v: draft.lockTint, label: draft.lockTint, c: draft.lockTint });
    for (const o of opts) {
      const b = btn("le-sw" + (o.cls ? " le-sw-" + o.cls : ""), "", o.label);
      b.setAttribute("role", "radio");
      b.dataset.v = o.v == null ? "" : o.v;
      if (o.c) b.style.setProperty("--sw", o.c);
      if (o.cls === "wall" && t.tints.length > 1) b.style.setProperty("--sw2", t.tints[1]);
      b.onclick = () => { ctx.haptic("tick"); set({ lockTint: o.v }); };
      sw.append(b);
    }
    co.append(sw);
    // Weight: Geist styles only (the others are fixed-weight fonts)
    const we = section(body, "Weight");
    we.classList.add("le-weight");
    const row = mk("div", "le-wrow");
    const thin = mk("span", "le-w-a", "Aa"), heavy = mk("span", "le-w-b", "Aa");
    const range = mk("input", "le-range");
    range.type = "range"; range.min = "100"; range.max = "900"; range.step = "10";
    range.setAttribute("aria-label", "Clock weight");
    let wT = 0;
    range.addEventListener("input", () => {
      draft.lockWeight = Number(range.value);
      if (Math.round(range.value) % 100 === 0) ctx.haptic("tick");
      previewSoon(syncClockSheet);
      clearTimeout(wT); wT = setTimeout(placeFrames, 120);
    });
    const auto = btn("le-chip le-w-auto", "Auto");
    auto.onclick = () => { ctx.haptic("tick"); set({ lockWeight: null }); };
    row.append(thin, range, heavy, auto);
    we.append(row);
    // Position: where the clock block sits (locklayouts.css)
    const po = section(body, "Position");
    const chips = mk("div", "le-chips");
    chips.setAttribute("role", "radiogroup");
    chips.setAttribute("aria-label", "Clock position");
    for (const l of ctx.layouts) {
      if (l.id === "free" && draft.lockLayout !== "free") continue;     // Free is a drag, in Settings
      const b = btn("le-chip le-lay", l.name);
      b.setAttribute("role", "radio");
      b.dataset.id = l.id;
      b.onclick = () => { ctx.haptic("tick"); set({ lockLayout: l.id }); };
      chips.append(b);
    }
    po.append(chips);
    syncClockSheet();
  }
  function bindStrip() {
    if (picker) picker.destroy();
    const strip = sheet.querySelector(".le-strip"), track = strip.querySelector(".le-track");
    picker = bindPicker(strip, track, {
      items: () => [...track.children],
      index: styleIdx(),
      reduced: rm,
      onDetent: () => ctx.haptic("tick"),
      onSelect: (i) => { setStyle(i, i > styleIdx() ? 1 : -1); },
    });
  }
  function syncClockSheet() {
    if (sheetKind !== "clock") return;
    for (const b of sheet.querySelectorAll(".le-st")) { const on = b.dataset.id === draft.lockClock; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); }
    // A style changed elsewhere (a swipe on the card): the row follows, unless a finger has it.
    if (picker && !picker.busy() && picker.index() !== styleIdx()) picker.to(styleIdx(), true);
    for (const b of sheet.querySelectorAll(".le-sw")) { const v = b.dataset.v || null; const isOn = v === (draft.lockTint || null); b.classList.toggle("on", isOn); b.setAttribute("aria-checked", String(isOn)); }
    for (const b of sheet.querySelectorAll(".le-lay")) { const isOn = b.dataset.id === draft.lockLayout; b.classList.toggle("on", isOn); b.setAttribute("aria-checked", String(isOn)); }
    const we = sheet.querySelector(".le-weight"), range = sheet.querySelector(".le-range");
    const ok = WEIGHTED.includes(draft.lockClock);
    we.classList.toggle("off", !ok);
    range.disabled = !ok;
    const w = draft.lockWeight || ctx.styleWeight(draft.lockClock) || 400;
    if (document.activeElement !== range) range.value = String(w);
    range.style.setProperty("--p", ((w - 100) / 8) + "%");
    sheet.querySelector(".le-w-auto").classList.toggle("on", !draft.lockWeight);
    we.querySelector(".le-sec-t").textContent = ok ? "Weight" : "Weight (this style has one)";
  }

  function widgetSheet(body) {
    const sec = section(body, "Under the clock");
    const list = mk("div", "le-list");
    for (const id of Object.keys(WIDGET_NAMES)) {
      const row = btn("le-row le-wg le-wg-" + id, "");
      row.setAttribute("role", "switch");
      row.dataset.id = id;
      const ic = mk("span", "le-row-ic");
      ic.append(mk("i"));
      const tx = mk("span", "le-row-t");
      tx.append(mk("b", "", WIDGET_NAMES[id]), mk("small", "", ctx.widgetText(id)));
      row.append(ic, tx, mk("span", "le-switch"));
      row.onclick = () => {
        const cur = draft.lockWidgets.slice(), at = cur.indexOf(id);
        if (at >= 0) cur.splice(at, 1); else cur.push(id);
        ctx.haptic("tick");
        set({ lockWidgets: cur });
        syncWidgetSheet();
      };
      list.append(row);
    }
    sec.append(list);
    body.append(mk("p", "le-note", "Widgets show in the order you turn them on."));
    syncWidgetSheet();
  }
  function syncWidgetSheet() {
    for (const r of sheet.querySelectorAll(".le-wg")) {
      const at = draft.lockWidgets.indexOf(r.dataset.id), on = at >= 0;
      r.classList.toggle("on", on);
      r.setAttribute("aria-checked", String(on));
      r.querySelector(".le-row-ic").dataset.n = on && draft.lockWidgets.length > 1 ? String(at + 1) : "";   // the order they show in
    }
  }

  function cornerSheet(body, side) {
    const sec = section(body, "Touch and hold the " + side + " corner for");
    const list = mk("div", "le-list");
    list.setAttribute("role", "radiogroup");
    const cur = draft.lockCorners[side] || null;
    for (const a of [{ id: null, label: "None" }, ...ctx.cornerActions(cur)]) {
      const row = btn("le-row le-qa le-qa-" + (a.id || "none"), "");
      row.setAttribute("role", "radio");
      const on = a.id === cur;
      row.classList.toggle("on", on);
      row.setAttribute("aria-checked", String(on));
      const ic = mk("span", "le-row-ic");
      ic.append(mk("i"));
      row.append(ic, mk("span", "le-row-t", a.label), mk("span", "le-tick"));
      row.onclick = () => {
        ctx.haptic("tick");
        set({ lockCorners: { ...draft.lockCorners, [side]: a.id } });
        for (const r of list.children) { const isOn = r === row; r.classList.toggle("on", isOn); r.setAttribute("aria-checked", String(isOn)); }
        setTimeout(() => { if (sheetKind === "corner") closeSheet(); }, 220);
      };
      list.append(row);
    }
    sec.append(list);
  }

  // ---- save: the passcode first on a locked phone that has one ----
  function changes() {
    const out = {};
    for (const k of LOOK_KEYS) if (!same(saved[k], draft[k])) out[k] = draft[k];
    if (out.lockTint === null) out.lockTint = "auto";
    if (out.lockClockPos === null) delete out.lockClockPos;
    return out;
  }
  async function post(body) {
    let r = null;
    try { r = await ctx.call("/api/appearance", body); } catch (e) { /* r stays null */ }
    return r;
  }
  async function save(after) {
    if (!open || busy) return;
    const body = changes();
    if (!Object.keys(body).length) { await close(true); if (after) after(null); return; }
    const pin = ctx.pin();
    if (pin && pin.set && ctx.locked()) { askPin(body, after); return; }
    const r = await post(body);
    if (r && r.ok && r.data && r.data.ok !== false) { done(r.data, after, null); return; }
    if (r && r.status === 403 && r.data && r.data.code === "pin") { askPin(body, after); return; }
    ctx.toast("Could not save the lock screen");
  }
  async function done(ap, after, pin) {
    ctx.haptic("success");
    ctx.saved({ ...draft, ...(ap && typeof ap === "object" ? ap : {}) });   // the server's answer wins; an older one without a key keeps the draft's
    saved = draft;
    await close(true);
    if (after) after(pin);
  }
  function askPin(body, after) {
    const p = ctx.pin() || {};
    const kind = p.kind === "text" ? "text" : "digits";
    pane = ctx.$("lock-pin");
    ui.classList.add("auth");
    entry = ctx.passcodeEntry({
      kind, len: p.len || 6, look: "lock", title: "Enter Passcode", sub: "to save your lock screen", haptic: ctx.haptic,
      cancelLabel: "Cancel", onCancel: () => { closePane(); }, submitLabel: "Save",
      onSubmit: async (code) => {
        const r = await post({ ...body, pin: code });
        if (r && r.ok && r.data && r.data.ok !== false) { closePane(); done(r.data, after, code); return true; }
        if (!r) return "Could not save, try again";
        if (r.status === 503) return "Passcode check unavailable";
        const wait = Math.ceil(((r.data && r.data.retryMs) || 0) / 1000);
        const note = r.status === 429 ? "Too many tries" : r.status === 403 ? "Wrong passcode" : (r.data && r.data.error) || "Could not save";
        return wait > 0 ? { error: note, wait } : note;
      },
    });
    pane.className = "pc-pane " + kind;
    pane.textContent = "";
    pane.append(entry.el);
    pane.hidden = false;
    requestAnimationFrame(() => requestAnimationFrame(() => pane && pane.classList.add("in")));
  }
  function closePane() {
    if (!entry) return;
    entry.destroy();
    entry = null;
    if (ui) ui.classList.remove("auth");
    const p = pane;
    pane = null;
    p.classList.remove("in");
    setTimeout(() => { if (!entry && !p.classList.contains("in")) { p.hidden = true; p.textContent = ""; } }, 200);
  }

  // ---- wallpaper: to Settings > Wallpaper once unlocked (the edits saved first, with the same passcode) ----
  function wallpaper() {
    if (!Object.keys(changes()).length) { close(false).then(() => ctx.openWallpaper(null)); return; }
    save((pin) => ctx.openWallpaper(pin));
  }

  return {
    open: openEditor,
    close: (instant) => close(false, instant),
    isOpen: () => open,
    draft: () => (open ? draft : null),
    refresh: () => { if (open) { placeFrames(); if (sheetKind === "widgets") for (const r of sheet.querySelectorAll(".le-wg small")) r.textContent = ctx.widgetText(r.closest(".le-wg").dataset.id); } },
  };
}
