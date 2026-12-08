// Touch text selection for the shell's WebKit pages (home, chat, settings, search, the overlay and the
// apps/ pages in #appframe), the way iOS and Android do it. WebKitGTK has no touch selection UI of its own.
// Lives in theme/ since 2026-11-07 (board #77): an app on its own origin (per-app origins, issue #1017) can load
// only /theme/ and its own folder, so theme/app-bridge.js imports this file inside the app; the shell's pages import it
// through shell/ui/textsel.js. Loaded twice into one document it attaches once (__textsel).
//   Long press in a text field: selects the word under the finger; on an empty spot it puts the caret there
//   and shows Paste / Select all. Handles at both ends drag the selection; a menu floats above it:
//   Cut, Copy, Paste, Select all.
//   Tap the caret of a focused field: Paste / Select all (tap again hides it).
//   Long press on page text (chat transcript, markdown replies, code, anything with data-textsel): selects
//   a word with handles and Copy / Select all. data-notextsel on an element opts it out.
// Clipboard: document.execCommand (the home view runs with javascript-can-access-clipboard), then the
// async Clipboard API. Copies go to the Wayland clipboard, so they paste in every app (phone-osk keeps
// the last copy after the source app closes, docs/KEYBOARD.md).
// Idle cost: event listeners only. Timers run only while a finger is down or right after a scroll.
// Styles: textsel.css. Doc: docs/SHELL.md "Text selection".

const HOLD_MS = 450, SLOP = 10, GUARD_MS = 450;
const SCOPES = "#tr-list, .md, pre, [data-textsel]";
const NO_PAGE = "button, a, input, textarea, select, [role=button], [role=switch], .app, [data-notextsel]";
const FIELD_TYPES = /^(text|search|url|tel|password)$/;
const CSS_URL = new URL("textsel.css", import.meta.url).href;
const PROPS = ["boxSizing", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontStyle", "fontVariant", "fontWeight", "fontStretch",
  "fontSize", "lineHeight", "fontFamily", "fontFeatureSettings", "fontVariationSettings", "textAlign", "textTransform",
  "textIndent", "letterSpacing", "wordSpacing", "tabSize", "wordBreak", "direction"];

let seg = null;
try { seg = new Intl.Segmenter(undefined, { granularity: "word" }); } catch (e) { /* regex fallback below */ }
const WCH = /[\p{L}\p{N}_'’-]/u;

// [start, end] of the word at or just before index i, or null on space and punctuation.
function wordAt(text, i) {
  if (!text) return null;
  for (const k of [i, i - 1]) {
    if (k < 0 || k >= text.length) continue;
    if (seg) {
      const s = seg.segment(text).containing(k);
      if (s && s.isWordLike) return [s.index, s.index + s.segment.length];
    } else if (WCH.test(text[k])) {
      let a = k, b = k + 1;
      while (a > 0 && WCH.test(text[a - 1])) a--;
      while (b < text.length && WCH.test(text[b])) b++;
      return [a, b];
    }
  }
  return null;
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const px = (v) => parseFloat(v) || 0;

function haptic(pattern) {
  try { fetch("/api/haptic", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pattern }) }).catch(() => {}); }
  catch (e) { /* no haptics */ }
}

export function attach(doc) {
  if (!doc || !doc.body || doc.__textsel) return;
  doc.__textsel = true;
  const win = doc.defaultView;
  if (!doc.querySelector('link[data-textsel-css]')) {
    const l = doc.createElement("link");
    l.rel = "stylesheet"; l.href = CSS_URL; l.dataset.textselCss = "";
    doc.head.append(l);
  }
  const mk = (cls) => { const d = doc.createElement("div"); d.className = cls; d.hidden = true; d.dataset.notextsel = ""; return d; };
  const menu = mk("ts-menu"), hs = mk("ts-h ts-s"), he = mk("ts-h ts-e");
  menu.setAttribute("role", "menu");
  doc.body.append(menu, hs, he);
  const ours = (t) => t && t.closest && t.closest(".ts-menu, .ts-h");

  let cur = null;          // {kind: "field"|"page", el, scope, caret: bool (caret menu, no selection)}
  let press = null;        // the finger that may become a long press
  let drag = null;         // a handle being dragged
  let guard = null;        // {until, s, e}: keep the long-press selection through WebKit's tap emulation
  let suppressClick = 0;
  let mirror = null;
  let scrollTimer = 0, rafId = 0, menuWanted = false;

  // ---------- fields: a hidden copy of the field (same box, font, wrapping, scroll) to map points and offsets ----------
  function isField(el) {
    if (!el || el.disabled) return false;
    if (el.tagName === "TEXTAREA") return true;
    return el.tagName === "INPUT" && FIELD_TYPES.test(el.type || "text");
  }
  function mirrorOf(el) {
    const r = el.getBoundingClientRect();
    if (mirror && mirror.el === el && mirror.v === el.value && mirror.r.top === r.top && mirror.r.left === r.left &&
        mirror.r.width === r.width && mirror.r.height === r.height) {
      mirror.m.scrollTop = el.scrollTop; mirror.m.scrollLeft = el.scrollLeft;
      return mirror;
    }
    dropMirror();
    const cs = win.getComputedStyle(el), m = doc.createElement("div"), single = el.tagName === "INPUT";
    for (const p of PROPS) m.style[p] = cs[p];
    Object.assign(m.style, { position: "fixed", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px",
      boxSizing: "border-box", overflow: "hidden", opacity: "0", pointerEvents: "none", zIndex: "2147483647", margin: "0",
      whiteSpace: single ? "pre" : "pre-wrap", overflowWrap: single ? "normal" : "break-word", userSelect: "text", webkitUserSelect: "text" });
    if (single) m.style.lineHeight = Math.max(1, r.height - px(cs.paddingTop) - px(cs.paddingBottom) - px(cs.borderTopWidth) - px(cs.borderBottomWidth)) + "px";
    const shown = el.type === "password" ? "•".repeat(el.value.length) : el.value;
    const tn = doc.createTextNode(shown + "​");   // the zero-width tail gives an empty last line a box
    m.append(tn);
    doc.body.append(m);
    m.scrollTop = el.scrollTop; m.scrollLeft = el.scrollLeft;
    mirror = { el, v: el.value, r, m, tn, cs };
    return mirror;
  }
  function dropMirror() { if (mirror) { mirror.m.remove(); mirror = null; } }

  function fieldOffsetAt(el, x, y) {
    const M = mirrorOf(el), rr = M.m.getBoundingClientRect(), n = el.value.length;
    x = clamp(x, rr.left + 1, rr.right - 2); y = clamp(y, rr.top + 1, rr.bottom - 2);
    M.m.style.pointerEvents = "auto";
    let rng = null;
    try { rng = doc.caretRangeFromPoint(x, y); } catch (e) { /* none */ }
    M.m.style.pointerEvents = "none";
    if (!rng) return n;
    if (rng.startContainer === M.tn) return Math.min(rng.startOffset, n);
    if (M.m.contains(rng.startContainer)) return rng.startOffset ? n : 0;
    return n;
  }
  // Caret at offset off: {x, top, bottom} in viewport px.
  function fieldCaret(el, off) {
    const M = mirrorOf(el), v = el.value, n = v.length, r = doc.createRange();
    const rect = (a, b, last) => { r.setStart(M.tn, a); r.setEnd(M.tn, b); const rs = r.getClientRects(); return rs.length ? rs[last ? rs.length - 1 : 0] : null; };
    let q;
    if (off < n && v[off] !== "\n" && (q = rect(off, off + 1))) return { x: q.left, top: q.top, bottom: q.bottom };
    if (off > 0 && v[off - 1] !== "\n" && (q = rect(off - 1, off, true))) return { x: q.right, top: q.top, bottom: q.bottom };
    if ((q = rect(off, off + 1))) return { x: q.left, top: q.top, bottom: q.bottom };
    const rr = M.m.getBoundingClientRect(), cs = M.cs;
    return { x: rr.left + px(cs.borderLeftWidth) + px(cs.paddingLeft), top: rr.top + px(cs.paddingTop), bottom: rr.bottom - px(cs.paddingBottom) };
  }

  // ---------- selection state ----------
  function fieldSel() { const el = cur.el; return [el.selectionStart, el.selectionEnd]; }
  function pageRange() { const s = win.getSelection(); return s && s.rangeCount ? s.getRangeAt(0) : null; }
  function hasSel() {
    if (!cur) return false;
    if (cur.kind === "field") { const [s, e] = fieldSel(); return e > s; }
    const r = pageRange(); return !!r && !r.collapsed;
  }
  function ends() {          // {a, b} caret points of the selection's start and end, or null
    if (cur.kind === "field") {
      const [s, e] = fieldSel();
      return { a: fieldCaret(cur.el, s), b: fieldCaret(cur.el, e) };
    }
    const r = pageRange();
    if (!r) return null;
    const rs = [...r.getClientRects()].filter((q) => q.width > 0 || q.height > 0);
    if (!rs.length) return null;
    const f = rs[0], l = rs[rs.length - 1];
    return { a: { x: f.left, top: f.top, bottom: f.bottom }, b: { x: l.right, top: l.top, bottom: l.bottom } };
  }
  function visibleBox() {
    if (cur && cur.kind === "field") return cur.el.getBoundingClientRect();
    if (cur && cur.scope) {
      // the nearest scrolling ancestor clips the text
      let n = cur.scope;
      while (n && n !== doc.body) { const o = win.getComputedStyle(n).overflowY; if (o === "auto" || o === "scroll") return n.getBoundingClientRect(); n = n.parentElement; }
    }
    return { top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight };
  }

  // ---------- drawing ----------
  function place() {
    rafId = 0;
    if (!cur) return;
    if (cur.kind === "field" && cur.el !== doc.activeElement) { hideAll(); return; }
    const sel = hasSel();
    if (!sel && !cur.caret) { hideAll(); return; }
    const E = ends();
    if (!drag) dropMirror();
    if (!E) { hideAll(); return; }
    const box = visibleBox(), inside = (p) => p.bottom > box.top - 1 && p.top < box.bottom + 1 && p.x >= box.left - 2 && p.x <= box.right + 2;
    for (const [h, p] of [[hs, E.a], [he, E.b]]) {
      const on = sel && inside(p);
      h.hidden = !on;
      if (on) { h.style.left = p.x + "px"; h.style.top = p.bottom + "px"; h._p = p; }
    }
    if (menuWanted && !drag) showMenu(E, box); else menu.hidden = true;
  }
  function schedule() { if (!rafId) rafId = win.requestAnimationFrame(place); }

  function item(label, fn) {
    const b = doc.createElement("button");
    b.type = "button"; b.textContent = label; b.setAttribute("role", "menuitem");
    // pointerdown is cancelled so the field keeps focus (and the keyboard stays up); WebKitGTK then sends no
    // click for a touch, so the item acts on pointerup (click covers a mouse or a keyboard).
    let down = null, ran = 0;
    const run = () => { if (performance.now() - ran < 400) return; ran = performance.now(); guard = null; haptic("tick"); fn(); };
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); down = { id: e.pointerId, x: e.clientX, y: e.clientY }; }, { passive: false });
    b.addEventListener("pointerup", (e) => {
      if (!down || e.pointerId !== down.id) return;
      const d = down; down = null;
      e.preventDefault(); e.stopPropagation();
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 24) run();
    });
    b.addEventListener("pointercancel", () => { down = null; });
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); run(); });
    return b;
  }
  function showMenu(E, box) {
    const sel = hasSel(), items = [];
    if (cur.kind === "page") {
      items.push(item("Copy", copy), item("Select all", selectAll));
    } else {
      const el = cur.el, ro = el.readOnly, pw = el.type === "password" || el.getAttribute("data-phone-secret") === "1",   // a shown password too (#66)
            [s, e] = fieldSel();
      if (sel) {
        if (!ro && !pw) items.push(item("Cut", cut));
        if (!pw) items.push(item("Copy", copy));
        if (!ro) items.push(item("Paste", paste));
        if (s > 0 || e < el.value.length) items.push(item("Select all", selectAll));
      } else {
        if (el.value) items.push(item("Select", selectWord), item("Select all", selectAll));
        if (!ro) items.push(item("Paste", paste));
      }
    }
    if (!items.length) { menu.hidden = true; return; }
    menu.replaceChildren(...items);
    menu.hidden = false;
    const top = Math.min(E.a.top, E.b.top), bottom = Math.max(E.a.bottom, E.b.bottom);
    const visTop = Math.max(top, box.top), visBot = Math.min(bottom, box.bottom);
    if (visBot < visTop - 1 && !(cur.caret && !sel)) { menu.hidden = true; return; }
    const cx = E.a.top === E.b.top ? (E.a.x + E.b.x) / 2 : (box.left + box.right) / 2;
    const w = menu.offsetWidth, h = menu.offsetHeight, vw = win.innerWidth, vh = win.innerHeight, gap = 10;
    let y = visTop - h - gap;
    if (y < 8) y = visBot + (sel ? h * 0.9 + gap : gap + 6);   // below the handles
    menu.style.left = clamp(cx - w / 2, 8, Math.max(8, vw - w - 8)) + "px";
    menu.style.top = clamp(y, 8, Math.max(8, vh - h - 8)) + "px";
  }
  function hideAll() {
    cur = null; menuWanted = false; drag = null; guard = null;
    menu.hidden = true; hs.hidden = true; he.hidden = true;
    dropMirror();
  }
  function show(c, wantMenu) {
    cur = c; menuWanted = wantMenu;
    schedule();
  }

  // ---------- actions ----------
  function selectedText() {
    if (!cur) return "";
    if (cur.kind === "field") { const [s, e] = fieldSel(); return cur.el.value.slice(s, e); }
    const s = win.getSelection(); return s ? s.toString() : "";
  }
  async function writeClip(text) {
    let ok = false;
    try { ok = doc.execCommand("copy"); } catch (e) { /* fall back */ }
    if (!ok && text) { try { await win.navigator.clipboard.writeText(text); ok = true; } catch (e) { /* none */ } }
    return ok;
  }
  async function copy() {
    const c = cur, text = selectedText();
    await writeClip(text);
    if (c.kind === "field") { const e = c.el.selectionEnd; c.el.setSelectionRange(e, e); }
    else { const s = win.getSelection(); if (s) s.removeAllRanges(); }
    hideAll();
  }
  async function cut() {
    const c = cur, text = selectedText();
    let ok = false;
    try { ok = doc.execCommand("cut"); } catch (e) { /* fall back */ }
    if (!ok && text) {
      try { await win.navigator.clipboard.writeText(text); ok = doc.execCommand("delete"); } catch (e) { /* none */ }
    }
    hideAll();
    if (c.el) c.el.focus();
  }
  async function paste() {
    const el = cur && cur.el;
    hideAll();
    let ok = false;
    try { ok = doc.execCommand("paste"); } catch (e) { /* fall back */ }
    if (!ok) {
      try { const t = await win.navigator.clipboard.readText(); if (t) ok = doc.execCommand("insertText", false, t); } catch (e) { /* none */ }
    }
    if (el && el.focus) el.focus();
  }
  function selectAll() {
    if (cur.kind === "field") { cur.el.setSelectionRange(0, cur.el.value.length); cur.caret = false; }
    else {
      const r = pageRange(), node = r ? r.startContainer : null;
      const start = node && (node.nodeType === 1 ? node : node.parentElement);
      let unit = start && start.closest(".md, pre, [data-textsel]");
      if (!unit || !cur.scope.contains(unit)) {
        unit = start;
        while (unit && unit.parentElement && unit.parentElement !== cur.scope) unit = unit.parentElement;
        if (!unit || !cur.scope.contains(unit)) unit = cur.scope;
      }
      const nr = doc.createRange(); nr.selectNodeContents(unit);
      const s = win.getSelection(); s.removeAllRanges(); s.addRange(nr);
    }
    menuWanted = true; schedule();
  }
  function selectWord() {
    const el = cur.el, s = el.selectionStart, w = wordAt(el.value, s);
    if (w) el.setSelectionRange(w[0], w[1]);
    else if (el.value) el.setSelectionRange(Math.max(0, s - 1), Math.min(el.value.length, Math.max(s, 1)));
    cur.caret = false; menuWanted = true; schedule();
  }

  // ---------- long press ----------
  function holdAt(x, y, target) {
    const t = doc.elementFromPoint(x, y) || target;
    if (!t || ours(t)) return false;
    let el = t.closest && t.closest("input, textarea");
    if (el && isField(el)) {
      if (doc.activeElement !== el) el.focus({ preventScroll: true });
      const off = fieldOffsetAt(el, x, y), v = el.value;
      let w = v ? wordAt(v, off) : null;
      if (w) {            // an empty spot past the end of a line or the text gets the caret, not the last word
        const c = fieldCaret(el, w[1]);
        if (x > c.x + 16 || y > c.bottom + 4) w = null;
      }
      if (w) el.setSelectionRange(w[0], w[1]);
      else el.setSelectionRange(off, off);
      guard = { until: performance.now() + GUARD_MS, s: el.selectionStart, e: el.selectionEnd, el };
      show({ kind: "field", el, caret: !w }, true);
      return true;
    }
    const scope = t.closest && t.closest(SCOPES);
    if (!scope || t.closest(NO_PAGE) || win.getComputedStyle(t).webkitUserSelect === "none") return false;
    let rng = null;
    try { rng = doc.caretRangeFromPoint(x, y); } catch (e) { /* none */ }
    if (!rng || rng.startContainer.nodeType !== 3 || !scope.contains(rng.startContainer)) return false;
    const node = rng.startContainer, w = wordAt(node.data, rng.startOffset);
    if (!w) return false;
    const r = doc.createRange(); r.setStart(node, w[0]); r.setEnd(node, w[1]);
    const box = r.getBoundingClientRect();
    if (x < box.left - 12 || x > box.right + 12 || y < box.top - 12 || y > box.bottom + 12) return false;
    const s = win.getSelection(); s.removeAllRanges(); s.addRange(r);
    guard = { until: performance.now() + GUARD_MS, range: r.cloneRange() };
    show({ kind: "page", scope }, true);
    return true;
  }
  function restoreGuard() {
    if (!guard || performance.now() > guard.until) { guard = null; return false; }
    if (guard.el) {
      if (doc.activeElement === guard.el && (guard.el.selectionStart !== guard.s || guard.el.selectionEnd !== guard.e)) guard.el.setSelectionRange(guard.s, guard.e);
    } else {
      const s = win.getSelection(), r = s && s.rangeCount ? s.getRangeAt(0) : null;
      if (!r || r.compareBoundaryPoints(Range.START_TO_START, guard.range) || r.compareBoundaryPoints(Range.END_TO_END, guard.range)) { s.removeAllRanges(); s.addRange(guard.range); }
    }
    return true;
  }

  function onDown(e) {
    if (!e.isPrimary) { cancelPress(); return; }
    if (ours(e.target)) return;
    const hadMenu = !menu.hidden;
    if (cur) {
      if (cur.kind === "page") { const s = win.getSelection(); if (s) s.removeAllRanges(); hideAll(); }
      else { menuWanted = false; menu.hidden = true; if (cur.caret) hideAll(); }
    }
    const ae = doc.activeElement, f = e.target.closest && e.target.closest("input, textarea");
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), target: e.target, fired: false, moved: false,
      caretBefore: f && f === ae && isField(f) && f.selectionStart === f.selectionEnd ? f.selectionStart : null, field: f, hadMenu };
    press.timer = win.setTimeout(() => {
      if (!press || press.moved) return;
      press.fired = holdAt(press.x, press.y, press.target);
      if (press.fired) haptic("press");
    }, HOLD_MS);
  }
  function onMove(e) {
    if (!press || e.pointerId !== press.id || press.moved) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > SLOP) { press.moved = true; win.clearTimeout(press.timer); }
  }
  function onUp(e) {
    if (!press || e.pointerId !== press.id) return;
    const p = press;
    press = null;
    win.clearTimeout(p.timer);
    if (p.fired) {
      suppressClick = performance.now();
      if (guard) guard.until = performance.now() + GUARD_MS;
      win.setTimeout(() => { restoreGuard(); schedule(); }, 0);
      win.setTimeout(() => { restoreGuard(); schedule(); }, 120);
      return;
    }
    // A tap on the caret of a focused field shows Paste / Select all (a second tap hides it).
    if (!p.moved && p.caretBefore != null && performance.now() - p.t < 350 && !p.hadMenu) {
      win.setTimeout(() => {
        const el = p.field;
        if (doc.activeElement !== el || el.selectionStart !== el.selectionEnd || el.selectionStart !== p.caretBefore) return;
        show({ kind: "field", el, caret: true }, true);
      }, 60);
    }
  }
  function cancelPress() { if (press) { win.clearTimeout(press.timer); press = null; } }
  function onClick(e) {
    if (ours(e.target)) return;
    if (performance.now() - suppressClick < 600) { e.preventDefault(); e.stopPropagation(); restoreGuard(); }
  }
  function onSelChange() {
    if (!cur) return;
    if (restoreGuard()) { schedule(); return; }
    if (drag) { schedule(); return; }
    if (cur.kind === "field") {
      const el = cur.el;
      if (doc.activeElement !== el) { hideAll(); return; }
      if (el.selectionStart === el.selectionEnd && !cur.caret) { hideAll(); return; }
    } else if (!hasSel()) { hideAll(); return; }
    schedule();
  }
  function onScroll() {
    if (!cur) return;
    menu.hidden = true; hs.hidden = true; he.hidden = true;
    win.clearTimeout(scrollTimer);
    scrollTimer = win.setTimeout(schedule, 180);
  }

  // ---------- handles ----------
  function moveEnd(which, x, y) {
    if (cur.kind === "field") {
      const el = cur.el, off = fieldOffsetAt(el, x, y);
      let [s, e] = fieldSel();
      if (which === "a") s = Math.min(off, e - 1); else e = Math.max(off, s + 1);
      if (s !== el.selectionStart || e !== el.selectionEnd) { el.setSelectionRange(s, e); haptic("tick"); }
      return;
    }
    let rng = null;
    try { rng = doc.caretRangeFromPoint(x, y); } catch (err) { /* none */ }
    const r0 = pageRange();
    if (!rng || !r0 || !cur.scope.contains(rng.startContainer)) return;
    const nr = doc.createRange();
    try {
      if (which === "a") { nr.setStart(rng.startContainer, rng.startOffset); nr.setEnd(r0.endContainer, r0.endOffset); }
      else { nr.setStart(r0.startContainer, r0.startOffset); nr.setEnd(rng.startContainer, rng.startOffset); }
    } catch (err) { return; }
    if (nr.collapsed) return;
    if (!nr.compareBoundaryPoints(Range.START_TO_START, r0) && !nr.compareBoundaryPoints(Range.END_TO_END, r0)) return;
    const s = win.getSelection(); s.removeAllRanges(); s.addRange(nr);
    haptic("tick");
  }
  for (const [h, which] of [[hs, "a"], [he, "b"]]) {
    h.addEventListener("pointerdown", (e) => {
      if (!cur || !h._p) return;
      e.preventDefault(); e.stopPropagation();
      try { h.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      const p = h._p;
      drag = { id: e.pointerId, which, dx: p.x - e.clientX, dy: (p.top + p.bottom) / 2 - e.clientY };
      guard = null;
      menu.hidden = true;
    }, { passive: false });
    h.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id || !cur) return;
      e.preventDefault();
      moveEnd(drag.which, e.clientX + drag.dx, e.clientY + drag.dy);
      schedule();
    }, { passive: false });
    const up = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      dropMirror();
      menuWanted = true;
      schedule();
    };
    h.addEventListener("pointerup", up);
    h.addEventListener("pointercancel", up);
    h.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });   // no scroll, no mouse emulation
  }

  doc.addEventListener("pointerdown", onDown, { capture: true, passive: true });
  doc.addEventListener("pointermove", onMove, { capture: true, passive: true });
  doc.addEventListener("pointerup", onUp, { capture: true, passive: true });
  doc.addEventListener("pointercancel", cancelPress, { capture: true, passive: true });
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("selectionchange", onSelChange);
  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  win.addEventListener("resize", onScroll);
  doc.addEventListener("input", () => { if (cur) hideAll(); }, true);
  doc.addEventListener("focusout", (e) => { if (cur && cur.kind === "field" && e.target === cur.el) win.setTimeout(() => { if (cur && doc.activeElement !== cur.el) hideAll(); }, 0); }, true);
  doc.addEventListener("visibilitychange", () => { if (doc.hidden && cur) hideAll(); });
  win.textsel = { hide: hideAll, get active() { return !!cur; } };
}

attach(document);
// The apps/ pages run in #appframe (same origin): each page load gets its own copy.
const frame = document.getElementById("appframe");
if (frame) frame.addEventListener("load", () => {
  // An app on its own origin (board #77) loads this file itself (theme/app-bridge.js); touching its document from here
  // would only log a security error.
  let same = true;
  try { const src = frame.getAttribute("src") || ""; same = !/^https?:/i.test(src) || new URL(src, location.href).origin === location.origin; } catch (e) { same = false; }
  if (!same) return;
  try { const d = frame.contentDocument; if (d && d.location.href !== "about:blank") attach(d); } catch (e) { /* cross-origin */ }
});
