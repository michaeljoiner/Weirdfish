// Screen reader, stage 1 (#200, Settings > Accessibility > Screen reader; AOSP TalkBack's touch model, our own code).
// Loaded only by sr-boot.js while the switch is on; off, this file is never fetched. sr-boot.js holds every real touch
// at the window and hands it here (window.srTouch), so the page's own gestures never see one; what the user picks is
// pressed with synthetic events, which sr-boot.js lets through.
//   One finger resting or dragging (or a single tap, once no second tap follows): the element under it gets the focus ring, a haptic tick and its label spoken
//     (name, role, state). PIN and passcode keys are read as "Key", never their digit (the speaker is public).
//   Double-tap anywhere: presses the element with the focus (pointerdown, mousedown, pointerup, mouseup, click at its
//     centre; text fields also get focus()). With nothing focused it taps where the second tap landed.
//   Quick flick right or left: next or previous item in reading order.
//   Two fingers: drag scrolls the nearest scrollable box under them (inside app frames too); where nothing scrolls,
//     or on a slider, the drag is passed to the page as a one-finger drag (home pages, sheets, sliders). A short
//     two-finger tap stops the speech.
// Same-origin app frames (apps/<id> in the home page) get no touches of their own while the reader is on
// (html.sr iframe {pointer-events: none}); the reader looks inside them with elementFromPoint and presses there.
// The system edge swipes (the top strip and the bottom gesture bar) are native surfaces in phone-shell.py and keep
// working with one finger. Speech: POST /api/a11y/say (shell/a11y.mjs).
(() => {
  if (window.srTouch) return;
  const doc = document, root = doc.documentElement;
  const PAGE = /lock\.html$/.test(location.pathname) ? "lock" : /overlay\.html$/.test(location.pathname) ? "overlay" : "home";
  const SLOP = 14, DOUBLE_MS = 300, TAP_MS = 300, SYN = 9001;
  const ACT = "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=switch], "
    + "[role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=option], [role=slider], [contenteditable=''], [contenteditable=true], [tabindex]:not([tabindex='-1'])";
  const SECRET = ".pc-pad .pc-key:not(.pc-txt), .pc-kb .pc-k:not(.pc-mod)";

  const css = doc.createElement("style");
  css.id = "sr-style";
  css.textContent = "html.sr iframe{pointer-events:none!important}html.sr.sr-hit iframe{pointer-events:auto!important}"
    + "#sr-ring{position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;box-sizing:border-box;display:none;"
    + "border:3px solid #4da3ff;border-radius:12px;box-shadow:0 0 0 2px rgba(0,0,0,.55),inset 0 0 0 1px rgba(0,0,0,.4)}";
  (doc.head || root).appendChild(css);
  let ring = null;
  const ringEl = () => {
    if (ring && ring.isConnected) return ring;
    if (!doc.body) return null;
    ring = doc.createElement("div");
    ring.id = "sr-ring";
    ring.setAttribute("aria-hidden", "true");
    doc.body.appendChild(ring);
    return ring;
  };

  // ---- server: speech and haptics (never awaited) ----
  const post = (path, body) => { try { fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).catch(() => {}); } catch (e) { /* offline */ } };
  let lastTick = 0;
  const hap = (pattern) => { const n = performance.now(); if (pattern === "tick" && n - lastTick < 40) return; lastTick = n; post("/api/haptic", { pattern }); };
  const say = (text) => { if (text) post("/api/a11y/say", { text }); };

  // ---- geometry across frames ----
  // offset of a document's viewport in the top page (the frames it sits in)
  const offsetOf = (d) => {
    let x = 0, y = 0;
    for (let w = d.defaultView; w && w !== window; w = w.parent) {
      const f = w.frameElement;
      if (!f) break;
      const r = f.getBoundingClientRect();
      x += r.left + f.clientLeft; y += r.top + f.clientTop;
    }
    return { x, y };
  };
  const rectOf = (e) => { const r = e.getBoundingClientRect(), o = offsetOf(e.ownerDocument); return { left: r.left + o.x, top: r.top + o.y, width: r.width, height: r.height }; };

  function hitAt(x, y) {
    root.classList.add("sr-hit");
    let e = null;
    try { e = doc.elementFromPoint(x, y); } finally { root.classList.remove("sr-hit"); }
    let ox = 0, oy = 0;
    while (e && e.tagName === "IFRAME") {
      let d = null;
      try { d = e.contentDocument; } catch (err) { d = null; }
      if (!d) break;
      const r = e.getBoundingClientRect();
      ox += r.left + e.clientLeft; oy += r.top + e.clientTop;
      const inner = d.elementFromPoint(x - ox, y - oy);
      if (!inner) break;
      e = inner;
    }
    return e && e !== ring ? e : null;
  }

  // ---- what an element is called ----
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const visible = (e) => { const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = e.ownerDocument.defaultView.getComputedStyle(e); return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05; };
  const isBody = (e) => !e || e === e.ownerDocument.body || e === e.ownerDocument.documentElement;

  // the element a touch on e is about: a control, else the nearest box with something to read
  function pick(e) {
    if (!e || e.nodeType !== 1) return null;
    const hidden = e.closest('[aria-hidden="true"]');
    if (hidden) e = hidden.parentElement || e;
    const act = e.closest(ACT);
    if (act && !isBody(act)) return act;
    for (let x = e, i = 0; x && !isBody(x) && i < 6; x = x.parentElement, i++) if (typeof x.onclick === "function") return x;
    for (let x = e; x && !isBody(x); x = x.parentElement) {
      if (x.getAttribute("aria-label") || (x.tagName === "IMG" && x.alt)) return x;
      const t = clean(x.innerText);
      if (t) return t.length <= 200 || x === e ? x : e;
    }
    return null;
  }

  function nameOf(e) {
    if (e.matches(SECRET)) return "Key";
    const d = e.ownerDocument;
    let s = e.getAttribute("aria-label");
    if (!s) { const ids = e.getAttribute("aria-labelledby"); if (ids) s = ids.split(/\s+/).map((i) => (d.getElementById(i) || {}).innerText || "").join(" "); }
    if (!s && e.labels && e.labels.length) s = e.labels[0].innerText;
    if (!s && e.tagName === "IMG") s = e.alt;
    if (!s && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName)) s = e.innerText;
    if (!s) s = e.getAttribute("title") || e.getAttribute("placeholder") || "";
    if (!s) { const im = e.querySelector("img[alt], [aria-label]"); if (im) s = im.getAttribute("alt") || im.getAttribute("aria-label"); }
    // a bare switch or checkbox: its row says what it is (Settings rows put the label beside the switch)
    for (let x = e.parentElement, i = 0; !clean(s) && x && !isBody(x) && i < 3; x = x.parentElement, i++) s = x.innerText;
    return clean(s);
  }

  function roleOf(e) {
    const r = e.getAttribute("role"), t = e.tagName;
    if (r === "switch") return "switch";
    if (t === "INPUT") {
      const ty = (e.type || "text").toLowerCase();
      return ty === "checkbox" ? "checkbox" : ty === "radio" ? "radio button" : ty === "range" ? "slider" : /^(button|submit|reset)$/.test(ty) ? "button" : "edit box";
    }
    if (t === "TEXTAREA" || e.isContentEditable) return "edit box";
    if (t === "SELECT") return "drop-down list";
    if (t === "BUTTON" || r === "button") return e.matches(SECRET) ? "" : "button";
    if (t === "A" || r === "link") return "link";
    if (/^H[1-6]$/.test(t) || r === "heading") return "heading";
    return { checkbox: "checkbox", radio: "radio button", tab: "tab", menuitem: "menu item", option: "option", slider: "slider" }[r] || "";
  }

  function stateOf(e, role) {
    const out = [];
    const ac = e.getAttribute("aria-checked");
    const checked = ac != null ? ac === "true" : (e.tagName === "INPUT" && /checkbox|radio/i.test(e.type)) ? e.checked : null;
    if (checked != null) out.push(role === "switch" ? (checked ? "on" : "off") : (checked ? "checked" : "not checked"));
    const ap = e.getAttribute("aria-pressed");
    if (ap === "true") out.push("on");
    if (e.getAttribute("aria-selected") === "true") out.push("selected");
    const ex = e.getAttribute("aria-expanded");
    if (ex != null) out.push(ex === "true" ? "expanded" : "collapsed");
    if (role === "slider") { const v = e.getAttribute("aria-valuetext") || e.getAttribute("aria-valuenow") || e.value; if (v != null && v !== "") out.push(String(v)); }
    if (e.disabled || e.getAttribute("aria-disabled") === "true") out.push("dimmed");
    return out.join(", ");
  }

  const describe = (e) => { const role = roleOf(e); return [nameOf(e), role, stateOf(e, role)].filter(Boolean).join(", "); };

  // ---- the focus ----
  let focus = null, spoken = "";
  function drawRing() {
    const r0 = ringEl();
    if (!r0) return;
    if (!focus || !focus.isConnected) { r0.style.display = "none"; return; }
    const r = rectOf(focus), pad = 3;                 // kept inside the window: a full-width row is ringed at the edges
    const x0 = Math.max(0, r.left - pad), y0 = Math.max(0, r.top - pad);
    const x1 = Math.min(innerWidth, r.left + r.width + pad), y1 = Math.min(innerHeight, r.top + r.height + pad);
    r0.style.display = x1 - x0 > 4 && y1 - y0 > 4 ? "block" : "none";
    r0.style.transform = `translate(${Math.round(x0)}px, ${Math.round(y0)}px)`;
    r0.style.width = Math.round(x1 - x0) + "px";
    r0.style.height = Math.round(y1 - y0) + "px";
  }
  function setFocus(e, quiet) {
    if (!e || e === focus) return false;
    focus = e;
    drawRing();
    if (!quiet) { hap("tick"); spoken = describe(e); say(spoken); }
    return true;
  }
  const explore = (x, y) => setFocus(pick(hitAt(x, y)));
  setInterval(() => { if (focus) { if (!focus.isConnected || !visible(focus)) { focus = null; } drawRing(); } }, 400);
  addEventListener("scroll", () => { if (focus) drawRing(); }, { capture: true, passive: true });

  // reading order for the flicks: controls and text boxes on screen, frames read in place
  function items() {
    const out = [];
    const walk = (d) => {
      const tw = d.createTreeWalker(d.body || d.documentElement, NodeFilter.SHOW_ELEMENT);
      for (let n = tw.currentNode, i = 0; n && i < 4000; n = tw.nextNode(), i++) {
        if (n.closest('[aria-hidden="true"], #sr-ring')) continue;
        if (n.tagName === "IFRAME") { try { if (n.contentDocument && visible(n)) walk(n.contentDocument); } catch (e) { /* other origin */ } continue; }
        if (!visible(n)) continue;
        const r = n.getBoundingClientRect(), v = n.ownerDocument.defaultView;
        if (r.bottom < 0 || r.top > v.innerHeight || r.right < 0 || r.left > v.innerWidth) continue;
        if (n.matches(ACT)) { if (!n.parentElement.closest(ACT)) out.push(n); continue; }
        if (n.closest(ACT)) continue;
        const own = [...n.childNodes].some((c) => c.nodeType === 3 && c.data.trim());
        if (own || n.getAttribute("aria-label")) out.push(n);
      }
    };
    walk(doc);
    return out;
  }
  function step(dir) {
    const l = items();
    if (!l.length) { hap("error"); return; }
    let i = focus ? l.indexOf(focus) : -1;
    if (i < 0 && focus) i = l.findIndex((x) => x.contains(focus) || focus.contains(x));
    const j = i < 0 ? (dir > 0 ? 0 : l.length - 1) : i + dir;
    if (j < 0 || j >= l.length) { hap("error"); return; }
    l[j].scrollIntoView({ block: "nearest" });
    setFocus(l[j]);
  }

  // ---- pressing ----
  function patch(W) {
    if (W.__srPatched) return;
    W.__srPatched = true;
    const E = W.Element.prototype;
    for (const k of ["setPointerCapture", "releasePointerCapture"]) { const f = E[k]; if (f) E[k] = function (id) { if (id === SYN) return undefined; return f.call(this, id); }; }
    const has = E.hasPointerCapture;
    if (has) E.hasPointerCapture = function (id) { return id === SYN ? false : has.call(this, id); };
  }
  function fire(target, type, x, y) {
    const d = target.ownerDocument, W = d.defaultView, o = offsetOf(d);
    patch(W);
    const lx = x - o.x, ly = y - o.y, down = !/up$|click$|cancel$/.test(type);
    const init = { bubbles: true, cancelable: true, composed: true, view: W, clientX: lx, clientY: ly, screenX: lx, screenY: ly,
      button: 0, buttons: down ? 1 : 0, detail: 1, pointerId: SYN, pointerType: "touch", isPrimary: true, width: 20, height: 20, pressure: down ? 0.5 : 0 };
    const C = type.startsWith("pointer") && W.PointerEvent ? W.PointerEvent : W.MouseEvent;
    try { target.dispatchEvent(new C(type, init)); } catch (e) { /* a handler threw: the page logs it */ }
  }
  function tapAt(target, x, y) {
    fire(target, "pointerdown", x, y); fire(target, "mousedown", x, y);
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable) { try { target.focus(); } catch (e) { /* fine */ } }
    fire(target, "pointerup", x, y); fire(target, "mouseup", x, y); fire(target, "click", x, y);
  }
  function activate(x, y) {
    if (!focus || !focus.isConnected) {
      const t = hitAt(x, y);
      if (t) { hap("click"); tapAt(t, x, y); }
      return;
    }
    const r = rectOf(focus), cx = r.left + r.width / 2, cy = r.top + r.height / 2, e = focus;
    hap("click");
    tapAt(e, cx, cy);
    // a switch or a checkbox says its new state; a page change is read by the next touch
    setTimeout(() => { if (focus === e && e.isConnected) { const d = describe(e); if (d !== spoken) { spoken = d; say(d); } } }, 350);
  }

  // ---- two fingers ----
  function scrollerOf(e) {
    for (let x = e; x;) {
      const d = x.ownerDocument, W = d.defaultView;
      if (x === d.documentElement || x === d.body) {
        const se = d.scrollingElement;
        if (se && (se.scrollHeight > W.innerHeight + 1 || se.scrollWidth > W.innerWidth + 1)) return se;
        const f = W.frameElement;
        x = f || null;
        continue;
      }
      const s = W.getComputedStyle(x);
      if ((x.scrollHeight > x.clientHeight + 1 && /auto|scroll/.test(s.overflowY)) || (x.scrollWidth > x.clientWidth + 1 && /auto|scroll/.test(s.overflowX))) return x;
      x = x.parentElement || (d.defaultView.frameElement || null);
    }
    return null;
  }
  let two = null;
  const centroid = () => { let x = 0, y = 0, n = 0; for (const p of P.values()) { x += p.x; y += p.y; n++; } return { x: x / n, y: y / n }; };
  function startTwo() {
    const c = centroid(), t = hitAt(c.x, c.y);
    const slider = t && t.closest('input[type=range], [role=slider]');
    const sc = !slider && t ? scrollerOf(t) : null;
    two = { c0: c, last: c, t0: performance.now(), sc, synth: sc ? null : (slider || t), moved: false };
    if (two.synth) fire(two.synth, "pointerdown", c.x, c.y);
  }
  function moveTwo() {
    const c = centroid(), dx = c.x - two.last.x, dy = c.y - two.last.y;
    two.last = c;
    if (Math.hypot(c.x - two.c0.x, c.y - two.c0.y) > SLOP) two.moved = true;
    if (two.sc) { two.sc.scrollLeft -= dx; two.sc.scrollTop -= dy; }
    else if (two.synth) fire(two.synth, "pointermove", c.x, c.y);
  }
  function endTwo(cancel) {
    if (!two) return;
    if (two.synth) fire(two.synth, cancel ? "pointercancel" : "pointerup", two.last.x, two.last.y);
    if (!two.moved && performance.now() - two.t0 < 250) post("/api/a11y/stop");
    two = null;
    drawRing();
  }

  // ---- touches, from sr-boot.js ----
  // A touch that stays put waits before it moves the focus (TAP_MS held, or DOUBLE_MS after a quick lift with no
  // second tap): the first tap of a double-tap must not take the focus off what is to be pressed (TalkBack waits too).
  // A finger that moves past SLOP explores at once.
  const P = new Map();
  let mode = null, holdTimer = 0, tapTimer = 0, second = false, downFocus = null;
  function srTouch(e) {
    const t = e.type;
    if (!t.startsWith("pointer")) return;
    if (t === "pointerdown") {
      P.set(e.pointerId, { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), live: false });
      if (P.size === 1) {
        mode = "one"; downFocus = focus;
        second = !!tapTimer;                  // a quick tap just before: this may be the second tap of a double-tap
        clearTimeout(tapTimer); tapTimer = 0;
        clearTimeout(holdTimer);
        const id = e.pointerId;
        holdTimer = setTimeout(() => { const p = P.get(id); if (p && mode === "one") { p.live = true; second = false; explore(p.x, p.y); } }, TAP_MS);
      } else if (P.size === 2 && mode === "one") { clearTimeout(holdTimer); second = false; mode = "two"; startTwo(); }
      return;
    }
    const p = P.get(e.pointerId);
    if (!p) return;
    if (t === "pointermove") {
      p.x = e.clientX; p.y = e.clientY;
      if (mode === "one") {
        if (!p.live && Math.hypot(p.x - p.x0, p.y - p.y0) > SLOP) { p.live = true; second = false; clearTimeout(holdTimer); }
        if (p.live) explore(p.x, p.y);
      } else if (mode === "two") moveTwo();
      return;
    }
    P.delete(e.pointerId);
    if (mode === "one") clearTimeout(holdTimer);
    if (mode === "one" && t === "pointerup") {
      const dt = performance.now() - p.t0, dx = p.x - p.x0, dy = p.y - p.y0;
      if (!p.live && dt < TAP_MS && Math.hypot(dx, dy) < SLOP) {
        if (second) { second = false; activate(p.x, p.y); }
        else { const x = p.x, y = p.y; tapTimer = setTimeout(() => { tapTimer = 0; explore(x, y); }, DOUBLE_MS); }
      } else if (dt < 350 && Math.abs(dx) > 70 && Math.abs(dy) < Math.abs(dx) / 2) {
        if (downFocus && downFocus.isConnected) setFocus(downFocus, true);
        else focus = downFocus;
        step(dx > 0 ? 1 : -1);
      }
      second = false;
    }
    if (mode === "two") { endTwo(t === "pointercancel"); mode = "done"; }
    if (!P.size) mode = null;
  }
  window.srTouch = srTouch;
  if (window.srQueue) window.srQueue.length = 0;

  // ---- start ----
  post("/api/a11y/warm");
  let justOn = false;
  try { justOn = Date.now() - (Number(sessionStorage.getItem("sr-reload")) || 0) < 10000; } catch (e) { /* no storage */ }
  if (justOn && PAGE === "home") say("Screen reader on. Touch to hear, double-tap to open.");
})();
