// app-kit.js: shared behaviour of the built-in apps (docs/APP-DESIGN.md). Load it before the app's own script:
//   <script src="/theme/app-kit.js"></script>
// Gives window.PK: back stack (the left-edge swipe), bottom sheets, action sheets, confirm, toast, haptics,
// tab bars, collapsing large titles, pushed screens and a fetch helper with a timeout. Plain DOM, no build step.
(() => {
  const html = document.documentElement;
  html.classList.add("pk");

  // ---------- accessibility: Bold text, Increase contrast and Reduce motion reach the apps too (theme.css, board #74) ----------
  // One read when the app opens; the shell pages follow the appearance event themselves. Reduce motion: the shell keeps
  // it in its localStorage (same origin, so read first, no flash) and mirrors it to the server (app-kit.css, #146).
  try { if (localStorage.getItem("reduceMotion") === "1") html.dataset.rm = "1"; } catch (e) { /* no storage */ }
  // 24-hour time (#150, Settings > Date & time): kept here from the last read so the first paint is right; a change
  // fires "pk-clock24" on document for pages that drew times already. PK.time and PK.clock below read it.
  try { if (localStorage.getItem("pk.clock24") === "1") html.dataset.clock24 = "1"; } catch (e) { /* no storage */ }
  const readAppearance = () => fetch("/api/appearance").then((r) => r.json()).then((a) => {
    if (a && a.boldText) html.dataset.bold = "1"; else delete html.dataset.bold;
    if (a && a.contrast) html.dataset.contrast = "1"; else delete html.dataset.contrast;
    if (a && typeof a.reduceMotion === "boolean") html.dataset.rm = a.reduceMotion ? "1" : "";
    const c24 = !!(a && a.clock24);
    if (c24 !== (html.dataset.clock24 === "1")) {
      if (c24) html.dataset.clock24 = "1"; else delete html.dataset.clock24;
      try { localStorage.setItem("pk.clock24", c24 ? "1" : "0"); } catch (e) { /* no storage */ }
      document.dispatchEvent(new Event("pk-clock24"));
    }
  }).catch(() => { /* not on the phone */ });
  readAppearance();
  // A new theme.css while the app is open (Text size, theme, accent, Bold text: the shell sends {phone:"theme"} through
  // theme/app-bridge.js, or calls this itself for a same-origin frame; scale2 2026-11-18): the new sheet is loaded
  // beside the old one and the old one goes once it has loaded, so the app reflows at the new size without a reload
  // and without a frame of unstyled page. "pk-theme" on document for apps that measure text in script.
  window.__pkRetheme = () => {
    for (const old of document.querySelectorAll('link[rel="stylesheet"][href*="/theme/theme.css"]')) {
      const fresh = old.cloneNode();
      fresh.href = "/theme/theme.css?t=" + Date.now();
      fresh.addEventListener("load", () => { old.remove(); document.dispatchEvent(new Event("pk-theme")); }, { once: true });
      fresh.addEventListener("error", () => fresh.remove(), { once: true });
      old.after(fresh);
    }
    readAppearance();
  };

  // ---------- status bar colour: the page background, so the app reads as full screen ----------
  function syncBar(color) {
    let m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement("meta"); m.name = "theme-color"; document.head.append(m); }
    m.content = color || getComputedStyle(document.body || html).backgroundColor;
  }

  // ---------- back stack: the home page calls window.phoneBack() on a left-edge swipe ----------
  // Handlers run newest first; one returning anything but false counts as handled. The app's own
  // window.phoneBack (set before or after this file) runs when the stack is empty.
  const backs = [];
  let appBack = null;
  function onBack(fn) {
    backs.push(fn);
    return () => { const i = backs.lastIndexOf(fn); if (i >= 0) backs.splice(i, 1); };
  }
  // what script mods hear (#284, shell/ui/mods.js in an app): {type: "screen", screen, how} and {type: "back", handled}
  const tell = (detail) => { try { window.dispatchEvent(new CustomEvent("pk-app", { detail })); } catch { /* old engine */ } };
  function back() {
    const handled = backStep();
    tell({ type: "back", handled });
    return handled;
  }
  function backStep() {
    while (backs.length) {
      const fn = backs.pop();
      try { if (fn() !== false) return true; } catch (e) { console.error(e); return true; }
    }
    return appBack ? !!appBack() : false;
  }
  Object.defineProperty(window, "phoneBack", {
    configurable: true,
    get: () => back,
    set: (fn) => { appBack = fn === back ? appBack : fn; },
  });
  // Would a Back stay inside the app? true while handlers wait on the stack or the app has its own phoneBack (it may
  // go back a step); false: a Back closes the app, and the home page shows Android's predictive back to home for it
  // (shell/ui/app.js backPreviewView).
  window.phoneBackPending = () => backs.length > 0 || !!appBack;

  // ---------- haptics ----------
  function haptic(pattern = "click") {
    try { fetch("/api/haptic", { method: "POST", body: JSON.stringify({ pattern }) }).catch(() => {}); } catch { /* offline */ }
  }

  // ---------- fetch with a timeout; JSON in, JSON out; throws Error(message) ----------
  async function api(path, opts = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), opts.timeout || 15000);
    try {
      const init = { method: opts.method || (opts.body !== undefined ? "POST" : "GET"), signal: ctl.signal };
      if (opts.body !== undefined) init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
      const r = await fetch(path, init);
      const ct = r.headers.get("content-type") || "";
      const data = ct.includes("json") ? await r.json() : await r.text();
      if (!r.ok || (data && data.ok === false)) throw new Error((data && data.error) || `HTTP ${r.status}`);
      return data;
    } catch (e) {
      throw e.name === "AbortError" ? new Error("The phone did not answer in time.") : e;
    } finally { clearTimeout(t); }
  }

  // ---------- small DOM helper ----------
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c != null) n.append(c);
    return n;
  }

  // ---------- toast ----------
  // PK.toast(text) or PK.toast(text, {ms, action: {label, run}}); a toast with an action stays 5 s.
  let toastEl = null, toastT = 0;
  function toast(text, opts = 2400) {
    const o = typeof opts === "number" ? { ms: opts } : opts || {};
    const ms = o.ms || (o.action ? 5000 : 2400);
    if (!toastEl) { toastEl = el("div", { class: "pk-toast", role: "status" }); document.body.append(toastEl); }
    toastEl.replaceChildren(el("span", { text }));
    toastEl.classList.toggle("pk-has-action", !!o.action);
    if (o.action) {
      toastEl.append(el("button", { class: "pk-toast-act", text: o.action.label,
        onclick: () => { toastEl.classList.remove("pk-open"); clearTimeout(toastT); try { o.action.run(); } catch (e) { console.error(e); } } }));
    }
    requestAnimationFrame(() => toastEl.classList.add("pk-open"));
    clearTimeout(toastT);
    toastT = setTimeout(() => toastEl.classList.remove("pk-open"), ms);
  }

  // ---------- bottom sheet: PK.sheet({title, body, actions, onClose}) -> {el, body, close} ----------
  // body: a node (or html string). Swipe the grabber or header down, tap the backdrop, or swipe Back to close.
  // zIndex: for apps with their own high layers (Leaflet); the backdrop sits one below.
  function sheet({ title = "", body = null, left = null, right = null, onClose = null, cls = "", zIndex = null } = {}) {
    const bg = el("div", { class: "pk-sheet-bg" });
    const box = el("div", { class: `pk-sheet ${cls}`, role: "dialog", "aria-modal": "true" });
    if (zIndex != null) { box.style.zIndex = zIndex; bg.style.zIndex = zIndex - 1; }
    const head = el("div", { class: "pk-sheet-h" }, left || el("span", { style: "width:44px" }),
      el("h2", { text: title }), right || el("span", { style: "width:44px" }));
    const inner = el("div", { class: "pk-sheet-body" });
    if (typeof body === "string") inner.innerHTML = body; else if (body) inner.append(body);
    box.append(el("div", { class: "pk-grabber" }), head, inner);
    document.body.append(bg, box);
    requestAnimationFrame(() => requestAnimationFrame(() => { bg.classList.add("pk-open"); box.classList.add("pk-open"); }));
    let closed = false;
    const unBack = onBack(() => { close(); });
    function close() {
      if (closed) return;
      closed = true; unBack();
      bg.classList.remove("pk-open"); box.style.transform = ""; box.classList.remove("pk-open");
      setTimeout(() => { bg.remove(); box.remove(); }, 320);
      if (onClose) try { onClose(); } catch (e) { console.error(e); }
    }
    bg.addEventListener("click", close);
    // drag down to close (only from the grabber and header, so the body still scrolls)
    let y0 = null, dy = 0;
    const startDrag = (e) => { y0 = e.touches[0].clientY; dy = 0; box.style.transition = "none"; };
    const moveDrag = (e) => { if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0); box.style.transform = `translateY(${dy}px)`; };
    const endDrag = () => {
      if (y0 == null) return;
      y0 = null; box.style.transition = "";
      if (dy > Math.min(140, box.offsetHeight * 0.25)) close(); else box.style.transform = "";
    };
    for (const h of [box.firstChild, head]) {
      h.addEventListener("touchstart", startDrag, { passive: true });
      h.addEventListener("touchmove", moveDrag, { passive: true });
      h.addEventListener("touchend", endDrag);
      h.addEventListener("touchcancel", endDrag);
    }
    return { el: box, body: inner, close };
  }

  // ---------- action sheet: PK.actions(title, [{label, danger, run, icon, value, detail}]) ----------
  // icon: an SVG string or node (24 px line icon); value: text on the right. Rows with an icon or value are
  // left aligned like a menu, plain rows centered like an iOS action sheet.
  function actions(title, items) {
    const group = el("div", { class: "pk-group pk-actions" });
    const s = sheet({ title, body: group, cls: "pk-actions-sheet" });
    for (const it of items) {
      const rich = it.icon || it.value || it.detail;
      const row = el("button", { class: `pk-row${it.danger ? " pk-danger" : ""}${rich ? " pk-menu" : ""}`,
        onclick: () => { s.close(); if (it.run) it.run(); } });
      if (!rich) row.textContent = it.label;
      else {
        if (it.icon) {
          const ic = el("span", { class: "pk-i" });
          if (typeof it.icon === "string") ic.innerHTML = it.icon; else ic.append(it.icon);
          row.append(ic);
        }
        row.append(el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: it.label }),
          it.detail ? el("div", { class: "pk-detail", text: it.detail }) : null));
        if (it.value) row.append(el("span", { class: "pk-value", text: it.value }));
      }
      group.append(row);
    }
    s.body.append(el("div", { style: "height:10px" }),
      el("div", { class: "pk-group pk-actions" }, el("button", { class: "pk-row", text: "Cancel", style: "font-weight:600", onclick: () => s.close() })));
    return s;
  }

  // ---------- confirm without window.confirm (browser dialogs freeze the shell's view) ----------
  function confirm(text, { ok = "OK", danger = false, detail = "" } = {}) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const body = el("div", { style: "padding:4px 4px 0" },
        detail ? el("p", { text: detail, style: "margin:0 0 14px;color:var(--text-dim);text-align:center;font-size:15px;line-height:1.4" }) : null,
        el("button", { class: `pk-btn pk-block ${danger ? "pk-danger" : "pk-primary"}`, text: ok, onclick: () => { finish(true); s.close(); } }),
        el("div", { style: "height:8px" }),
        el("button", { class: "pk-btn pk-block", text: "Cancel", onclick: () => s.close() }));
      const s = sheet({ title: text, body, onClose: () => finish(false) });
    });
  }

  // ---------- text prompt in a sheet: PK.prompt(title, {value, placeholder, ok, detail}) -> string or null ----------
  // The field is focused after the sheet opens; the tap that opened it counts as the touch the keyboard needs.
  function prompt(title, { value = "", placeholder = "", ok = "Save", detail = "", type = "text" } = {}) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const input = el("input", { type, value, placeholder, autocomplete: "off", spellcheck: "false" });
      const save = () => { const v = input.value.trim(); if (!v) return; finish(v); s.close(); };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
      const body = el("div", { style: "padding:4px 0 0" },
        detail ? el("p", { text: detail, style: "margin:0 4px 10px;color:var(--text-dim);font-size:15px;line-height:1.4" }) : null,
        el("label", { class: "pk-search pk-field-only" }, input),
        el("div", { style: "height:10px" }),
        el("button", { class: "pk-btn pk-primary pk-block", text: ok, onclick: save }));
      const s = sheet({ title, body, onClose: () => finish(null) });
      setTimeout(() => { input.focus(); input.select(); }, 320);
    });
  }

  // ---------- tab bar: PK.tabs(nav, onChange, {key}) ----------
  // nav holds <button data-tab="id">; the tab is remembered per app (localStorage key) unless key:false.
  function tabs(nav, onChange, { key = null, initial = null } = {}) {
    const k = key === false ? null : `pk.tab.${key || location.pathname}`;
    const btns = [...nav.querySelectorAll("button[data-tab]")];
    function select(id, quiet) {
      for (const b of btns) { const on = b.dataset.tab === id; b.classList.toggle("pk-on", on); b.setAttribute("aria-selected", on); }
      if (k) try { localStorage.setItem(k, id); } catch { /* storage off */ }
      if (!quiet) haptic("click");
      onChange(id);
      tell({ type: "screen", screen: id, how: "tab" });
    }
    nav.setAttribute("role", "tablist");
    for (const b of btns) b.addEventListener("click", () => select(b.dataset.tab));
    let first = initial;
    if (!first && k) try { first = localStorage.getItem(k); } catch { /* storage off */ }
    if (!btns.some((b) => b.dataset.tab === first)) first = btns[0]?.dataset.tab;
    if (first) select(first, true);
    return { select: (id) => select(id, true) };
  }

  // ---------- large title collapses into the nav row while scrolled (iOS) ----------
  // scroller may be one element or a list (one header over several tab scrollers); the returned sync() re-reads
  // the visible one after a tab switch: PK.collapse(header, [a, b]).sync().
  function collapse(header, scroller) {
    const title = header.querySelector(".pk-title");
    const navTitle = header.querySelector(".pk-nav-title");
    if (title && navTitle && !navTitle.textContent) navTitle.textContent = title.textContent;
    const list = Array.isArray(scroller) ? scroller : [scroller];
    let on = false;
    const apply = (sc) => {
      const next = sc.scrollTop > (title ? title.offsetHeight : 30);
      if (next !== on) { on = next; header.classList.toggle("pk-collapsed", on); }
    };
    for (const sc of list) sc.addEventListener("scroll", () => apply(sc), { passive: true });
    return { sync: () => { const sc = list.find((x) => x.offsetParent !== null) || list[0]; if (sc) apply(sc); } };
  }

  // ---------- pushed screen: PK.push(node) slides it in; Back (or the returned pop) slides it out ----------
  // onBack: called first on Back; return true when it handled Back itself (ended a selection, cleared a search),
  // and the screen stays.
  function push(node, { onPop = null, onBack: own = null } = {}) {
    node.classList.add("pk-screen");
    if (!node.isConnected) document.body.append(node);
    requestAnimationFrame(() => requestAnimationFrame(() => node.classList.add("pk-open")));
    let popped = false;
    let unBack = () => {};
    const handler = () => {
      if (own) { let r = false; try { r = own(); } catch (e) { console.error(e); } if (r === true) { unBack = onBack(handler); return; } }
      pop();
    };
    unBack = onBack(handler);
    const named = node.dataset.screen || (node.querySelector(".pk-title, .pk-nav-title") || {}).textContent || "";
    tell({ type: "screen", screen: named.trim().slice(0, 40) || null, how: "push" });
    function pop() {
      if (popped) return;
      popped = true; unBack();
      tell({ type: "screen", screen: null, how: "pop" });
      node.classList.remove("pk-open");
      setTimeout(() => { if (node.dataset.pkKeep == null) node.remove(); }, 320);
      if (onPop) try { onPop(); } catch (e) { console.error(e); }
    }
    return pop;
  }

  // ---------- long press: PK.longPress(el, onHold, {ms, slop, haptic, filter}) ----------
  // Design rule: 480 ms. Fires onHold(e) once the finger has stayed put (under 10 px) for ms; moving further, a
  // pointercancel or lifting early cancels it. opts.haptic: a PK.haptic pattern played when it fires. opts.filter(e):
  // return false to ignore a pointerdown (stray mouse events after a touch). After a hold the click that follows the
  // lift is swallowed, so a menu opened by the hold does not also open the row. Returns {cancel, get held}.
  const LONG_PRESS_MS = 480;
  function longPress(node, onHold, { ms = LONG_PRESS_MS, slop = 10, haptic: hp = null, filter = null } = {}) {
    let timer = 0, held = false, sx = 0, sy = 0, id = -1;
    const cancel = () => { clearTimeout(timer); timer = 0; };
    node.addEventListener("pointerdown", (e) => {
      held = false; cancel();
      if (filter && filter(e) === false) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      sx = e.clientX; sy = e.clientY; id = e.pointerId;
      timer = setTimeout(() => {
        timer = 0; held = true;
        if (hp) haptic(hp);
        try { onHold(e); } catch (x) { console.error(x); }
      }, ms);
    });
    node.addEventListener("pointermove", (e) => {
      if (timer && e.pointerId === id && Math.hypot(e.clientX - sx, e.clientY - sy) > slop) cancel();
    });
    for (const t of ["pointerup", "pointercancel", "pointerleave"]) node.addEventListener(t, () => {
      cancel();
      if (held && t === "pointerup") setTimeout(() => { held = false; }, 400);   // no click came: do not swallow a later one
    });
    node.addEventListener("click", (e) => { if (held) { held = false; e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    return { cancel, get held() { return held; } };
  }

  // ---------- hard rule: no blocking browser dialogs inside the shell's view ----------
  window.alert = (msg) => toast(String(msg));

  // ---------- time of day, one format for every app (#150; the shell's twin is shell/ui/timefmt.js) ----------
  // clock(d): "9:41" (no AM/PM, for big clocks) or "09:41"; time(t): "9:41 AM" or "09:41"; hhmm("07:30") the same
  // from a stored "HH:MM"; is24() for apps that lay out their own (the Clock app's wheels).
  const pad2 = (n) => String(n).padStart(2, "0");
  const is24 = () => html.dataset.clock24 === "1";
  const clock = (d) => (is24() ? pad2(d.getHours()) : String(d.getHours() % 12 || 12)) + ":" + pad2(d.getMinutes());
  const time = (t) => { const d = t instanceof Date ? t : new Date(t); return is24() ? clock(d) : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }); };
  const hhmm = (v) => { const [h, m] = String(v).split(":").map(Number); return time(new Date(2000, 0, 1, h || 0, m || 0)); };

  // ---------- mods for apps (docs/MODS.md "Mods for apps", #267) ----------
  // The kit's pieces get data-part names, the hooks a css mod styles (shell/mods-hooks.json, page "apps"): app-header,
  // app-title, tab-bar, tab, sheet, list-row, button, toast. An app's manifest can name more ("parts"), set by the app
  // itself as data-part. The owner's mods for this app are one sheet, /mods/app/<id>.css (targets "apps" or "app:<id>"),
  // last in <head> so it wins; the shell's "mods" event swaps it live (theme/app-bridge.js, or __pkMods directly).
  // Ready check: after each sheet, the body, the header and the tab bar must still show; a part shown without the sheet
  // and gone with it is reported to /api/mods/health, which switches this app's mods off.
  const appId = (() => {
    const h = /^([a-z0-9][a-z0-9._-]{0,40})\.localhost$/.exec(location.hostname);
    if (h) return h[1];
    const m = /^\/apps\/([a-z0-9][a-z0-9._-]{0,40})\//.exec(location.pathname);
    return m ? m[1] : null;
  })();
  const PARTS = [[".pk-header", "app-header"], [".pk-title, .pk-nav-title", "app-title"], [".pk-tabbar", "tab-bar"],
    [".pk-tabbar > button", "tab"], [".pk-sheet", "sheet"], [".pk-row", "list-row"], [".pk-btn", "button"], [".pk-toast", "toast"]];
  const SEL = PARTS.map(([q]) => q).join(", ");
  function nameParts(root) {
    if (!root || root.nodeType !== 1) return;
    const one = (n) => { if (n.dataset.part) return; for (const [q, name] of PARTS) if (n.matches(q)) { n.dataset.part = name; return; } };
    if (root.matches(SEL)) one(root);
    for (const n of root.querySelectorAll(SEL)) one(n);
  }
  let modsLink = null, modsV = null, modsCheckT = 0;
  const shown = (n) => { if (!n || !n.isConnected) return null; const r = n.getBoundingClientRect(), cs = getComputedStyle(n);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05; };
  function modsCheck() {
    if (!modsLink || !appId) return;
    // every header and tab bar: an app can keep hidden screens (Notes' Folders), and only what the sheet hides counts
    const all = (q, name) => [...document.querySelectorAll(q)].map((n) => [name, n]);
    const parts = [["body", document.body], ...all(".pk-header", "app-header"), ...all(".pk-tabbar", "tab-bar")];
    const gone = parts.filter(([, n]) => shown(n) === false);
    if (!gone.length) return;
    modsLink.disabled = true;
    const real = [...new Set(gone.filter(([, n]) => shown(n) === true).map(([name]) => name))];
    modsLink.disabled = false;
    if (!real.length) return;
    fetch("/api/mods/health", { method: "POST", body: JSON.stringify({ page: "app:" + appId, v: modsV, ok: false, problems: real.map((x) => x + " hidden") }) }).catch(() => {});
  }
  function loadMods(v) {
    if (!appId) return;
    if (v != null) modsV = String(v).slice(0, 40);
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.dataset.pkMods = "1";
    link.href = `/mods/app/${appId}.css` + (modsV ? `?v=${encodeURIComponent(modsV)}` : "");
    const old = modsLink;
    link.addEventListener("load", () => {
      if (old) old.remove();
      clearTimeout(modsCheckT);
      modsCheckT = setTimeout(modsCheck, 400);   // after the app has laid itself out with the new sheet
    }, { once: true });
    link.addEventListener("error", () => { link.remove(); if (modsLink === link) modsLink = old; }, { once: true });
    modsLink = link;
    document.head.append(link);   // last: after theme.css, app-kit.css and the app's own sheets
  }
  // script mods for this app (#284): the shell pages' runtime, which loads /mods/app/<id>.js; the mods event reloads both
  window.__pkMods = (v) => { loadMods(v); if (typeof window.__phoneModsReload === "function") window.__phoneModsReload(); };
  function startMods() {
    nameParts(document.body);
    new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) nameParts(n); })
      .observe(document.body, { childList: true, subtree: true });
    loadMods(null);
    if (appId && !document.querySelector("script[data-pk-mods-run]")) {
      const s = document.createElement("script");
      s.src = "/mods.js";
      s.dataset.page = "app:" + appId;
      s.dataset.pkModsRun = "1";
      document.head.append(s);
    }
  }
  if (document.body) startMods(); else document.addEventListener("DOMContentLoaded", startMods, { once: true });

  window.PK = { onBack, back, haptic, api, el, toast, sheet, actions, confirm, prompt, tabs, collapse, push, syncBar, longPress, LONG_PRESS_MS, is24, clock, time, hhmm };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => syncBar(), { once: true });
  else syncBar();
})();
