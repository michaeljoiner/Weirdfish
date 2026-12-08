// Mods on a shell page (docs/MODS.md): the page's <link id="mods-link" href="/mods/<page>.css"> holds the enabled
// mods for it as one sheet. This keeps that link last in <head> (so a mod wins over stock rules of the same weight,
// also over the <style> blocks settings.js and friends add later), swaps it live on the server's `mods` event (no
// reload, the old sheet stays until the new one has loaded), and runs the safe-mode ready check: after a sheet loads
// it compares the page's main parts with the sheet off (stock) and on, and reports parts a mod hid to
// POST /api/mods/health, which turns the mod off. ?mods=off (or ?stock=1) in the page URL starts the page in stock.
// Events come as window "phone-event" (app.js, overlay.js and lock.js dispatch every server event). Script mods
// (#273) run from here too: see "script mods" below.
// In an app (#284): theme/app-kit.js adds this script with data-page="app:<id>". The app kit keeps its own css sheet
// and ready check, so only the script mods run: /mods/app/<id>.js, the events app.open, app.close, app.screen and
// app.back (the kit's "pk-app" window event), and a reload when the kit hears the shell's mods event (__phoneModsReload).
(() => {
  const me = document.currentScript;
  const PAGE = (me && me.dataset.page) || "home";
  const APP = /^app:([a-z0-9][a-z0-9._-]{0,40})$/.exec(PAGE);
  // the parts a broken mod could take away; each is checked only if it is there and visible in stock
  const PARTS = {
    home: ["body", "#app", "#statusbar", "#sb-time", "#pager", "#bottom", "#settings"],
    overlay: ["body", "#nc", "#cc", "#banners"],
    lock: ["body", "#lock", "#lock-clock", "#lock-date", "#lock-indicator"],
  }[PAGE] || ["body"];
  let link = APP ? null : document.getElementById("mods-link");
  if (!link && !APP) return;
  const off = /[?&](mods=off|stock=1)\b/.test(location.search);
  if (off) { if (link) link.remove(); return; }
  let v = "";
  const token = () => { const m = /(?:^|;\s*)phone_token=([0-9a-f]{64})/.exec(document.cookie || ""); return m ? m[1] : ""; };
  const report = (body) => {
    try {
      fetch("/api/mods/health", { method: "POST", headers: { "Content-Type": "application/json", ...(token() ? { "X-Phone-Token": token() } : {}) },
        body: JSON.stringify({ page: PAGE, ...body }), credentials: "same-origin" }).catch(() => {});
    } catch (e) { /* no fetch */ }
  };

  // Last in <head>: moved only when a stylesheet lands after it (a few times at start, never per frame).
  const isSheet = (n) => !(n.id || "").startsWith("mods-link") && (n.nodeName === "STYLE" || (n.nodeName === "LINK" && /stylesheet/i.test(n.rel || "")));
  const keepLast = () => {
    let n = link.nextSibling;
    while (n && !isSheet(n)) n = n.nextSibling;
    if (n) document.head.append(link);
  };
  if (link) {
    try { new MutationObserver(keepLast).observe(document.head, { childList: true }); } catch (e) { /* old engine */ }
    document.addEventListener("DOMContentLoaded", keepLast);
  }

  // A part is "shown" when it is displayed, visible, not faded out and has a size (or is body).
  function shown(sel) {
    const e = document.querySelector(sel);
    if (!e) return null;
    const cs = getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) return false;
    if (/rgba\(.*,\s*0\)$|transparent/.test(cs.color) && e.textContent.trim()) return false;
    if (parseFloat(cs.fontSize) < 4 && e.textContent.trim()) return false;
    const r = e.getBoundingClientRect();
    return sel === "body" || (r.width > 1 && r.height > 1);
  }
  function check() {
    if (!link.sheet) return;
    let stock;
    const sh = link.sheet;   // CSSStyleSheet.disabled (the <link> element's own disabled did not take in WebKit)
    try { sh.disabled = true; stock = PARTS.map(shown); } finally { sh.disabled = false; }
    const now = PARTS.map(shown);
    const lost = PARTS.filter((s, i) => stock[i] === true && now[i] === false);
    report({ v, ok: !lost.length, problems: lost.map((s) => s + " hidden") });
  }
  const later = (fn) => setTimeout(() => requestAnimationFrame(() => setTimeout(fn, 0)), 400);

  function swap(nv) {
    if (nv === v) return;
    v = nv;
    const next = document.createElement("link");
    next.rel = "stylesheet";
    next.id = "mods-link";
    next.href = "/mods/" + PAGE + ".css?v=" + encodeURIComponent(nv);
    next.onload = () => {
      next.onload = null;      // moving the link (keepLast) loads it again: check once per sheet
      if (v !== nv) { next.remove(); return; }
      const old = link;
      link = next;
      if (old !== next) old.remove();
      later(check);
    };
    next.onerror = () => next.remove();
    link.id = "mods-link-old";
    document.head.append(next);
  }


  // ---- script mods (#273, docs/MODS-V2.md "Script mods") ------------------------------------------------------
  //
  // GET /mods/<page>.js?level=sandbox|page lists the enabled script mods for this page that have the owner's OK. Each
  // sandboxed one runs in its own <iframe sandbox="allow-scripts"> (mods-frame.html: no shared origin, no network), so
  // one mod can't speak for another: a message counts for the mod whose frame sent it. Page-access ones run here as
  // modules. Both get the same `mod` object, and everything it does goes through serve() below: part handles are kept
  // as rules and put back when the page draws a part again (the status bar is rebuilt with innerHTML), and every rule,
  // listener and timer is undone when the mod goes, live. Reads, actions and the store go to POST /api/mods/bridge,
  // which checks the mod's OK and permissions. Errors go to /api/mods/health {mod, error}: three after a change, or
  // ten in an hour, switch that mod off (shell/mods.mjs modFault).
  const EVENTS = new Set(["tick.minute", "tick.second", "page.show", "page.hide", "battery", "network", "media", "theme",
    "lock", "unlock", "notification", "app.open", "app.close", "app.screen", "app.back", "options", "service"]);
  const DERIVED = { battery: "battery", network: "network", media: "media", theme: "appearance" };   // event -> bridge read
  const BUDGET = { perSecond: 120, burst: 240 };
  const LIMITS = { rules: 100, timers: 30, nodes: 200, text: 200 };
  const SVG_NS = "http://www.w3.org/2000/svg";
  const HTML_TAGS = new Set(["div", "span", "img", "svg"]);
  const SVG_TAGS = new Set(["path", "circle", "rect", "line", "g", "polyline", "polygon", "ellipse"]);
  const SVG_ATTRS = new Set(["d", "cx", "cy", "r", "rx", "ry", "x", "y", "width", "height", "x1", "y1", "x2", "y2", "points", "fill",
    "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "fill-rule", "viewBox", "transform", "opacity"]);
  const runs = new Map();        // id -> rt
  let dark = false;
  try { dark = sessionStorage.getItem("phone-dark") === "1"; } catch (e) { /* no storage */ }
  let wasLit = null;
  const lit = () => !document.hidden && !dark;
  const fail = (code, error) => { const e = new Error(error); e.code = code; return e; };

  const post = (path, body) => fetch(path, { method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(token() ? { "X-Phone-Token": token() } : {}) }, body: JSON.stringify(body) })
    .then((r) => r.json());
  async function bridge(rt, body) {
    const r = await post("/api/mods/bridge", { mod: rt.id, page: PAGE, ...body });
    if (!r || !r.ok) throw fail((r && r.code) || "failed", (r && r.error) || "refused");
    return r.value;
  }
  // a mod's error, at most 20 a minute from this page
  function fault(rt, e) {
    if (!rt || rt.dead) return;
    const msg = String((e && e.message) || e || "an error").slice(0, 300);
    const now = Date.now();
    rt.faults = rt.faults.filter((t) => now - t < 60000);
    if (rt.faults.length >= 20) return;
    rt.faults.push(now);
    try { console.warn("mod " + rt.id + ": " + msg); } catch (err) { /* no console */ }
    post("/api/mods/health", { page: PAGE, mod: rt.id, error: msg }).catch(() => {});
  }
  // the message budget: a token bucket per mod; a mod that keeps flooding is reported once
  function spend(rt) {
    const now = Date.now();
    rt.tokens = Math.min(BUDGET.burst, rt.tokens + ((now - rt.at) / 1000) * BUDGET.perSecond);
    rt.at = now;
    if (rt.tokens >= 1) { rt.tokens -= 1; return true; }
    if (++rt.over === 1000) fault(rt, "it sent more than " + BUDGET.perSecond + " messages a second");
    return false;
  }

  // ---- pieces: data, never markup -------------------------------------------------------------------------
  const badValue = (v) => /url\s*\(|expression\s*\(|image-set|@import|javascript:|\\/i.test(v);
  function safeStyle(o) {
    if (!o || typeof o !== "object") throw fail("args", "style takes {property: value}");
    const out = {};
    for (const [k0, v] of Object.entries(o)) {
      const k = k0.startsWith("--") ? k0 : k0.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
      if (!/^(--mod-[a-z0-9-]{1,40}|-?[a-z][a-z-]{0,40})$/.test(k)) throw fail("args", "not a style property: " + k0);
      if (v == null || v === "") { out[k] = null; continue; }
      const s = String(v);
      if (s.length > 200 || badValue(s)) throw fail("args", "that value isn't allowed for " + k0 + " (no url() or imports)");
      out[k] = s;
    }
    return out;
  }
  const classList = (c) => (c == null ? [] : String(c).split(/\s+/).filter(Boolean).map((n) => {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,40}$/.test(n)) throw fail("args", "not a class name: " + n);
    return n;
  }));
  // checked when the mod adds it (an error goes back to the mod), built for each element the rule lands on
  function checkPiece(rt, p, svg = false, n = { c: 0 }) {
    if (!p || typeof p !== "object") throw fail("args", "a piece is {tag, text, style, class, children, onTap}");
    if (++n.c > LIMITS.nodes) throw fail("args", "a piece has at most " + LIMITS.nodes + " parts");
    const tag = String(p.tag || "span").toLowerCase();
    if (svg ? !SVG_TAGS.has(tag) : !HTML_TAGS.has(tag)) throw fail("args", "tag " + tag + " isn't allowed" + (svg ? " in svg" : " (div, span, img, svg)"));
    const out = { tag };
    if (p.text != null) out.text = String(p.text).slice(0, LIMITS.text);
    if (p.style != null) out.style = safeStyle(p.style);
    if (p.class != null) out.class = classList(p.class);
    if (tag === "img") {
      const src = String(p.src || "");
      if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src) && !src.startsWith("/mods/" + rt.id + "/assets/")) throw fail("args", "img src is a data: picture or the mod's own /mods/<id>/assets/ file");
      out.src = src;
      out.alt = String(p.alt || "").slice(0, 100);
    }
    if (p.attrs != null) {
      if (tag === "img" || !(svg || tag === "svg")) throw fail("args", "attrs are for svg");
      out.attrs = {};
      for (const [k, v] of Object.entries(p.attrs)) {
        if (!SVG_ATTRS.has(k) || badValue(String(v)) || String(v).length > 2000) throw fail("args", "svg attribute " + k + " isn't allowed");
        out.attrs[k] = String(v);
      }
    }
    if (typeof p.onTap === "number") out.onTap = p.onTap;
    if (typeof p.onHold === "number") out.onHold = p.onHold;
    if (Array.isArray(p.children)) out.children = p.children.map((c) => checkPiece(rt, c, svg || tag === "svg", n));
    return out;
  }
  function build(rt, p, svg = false) {
    const isSvg = svg || p.tag === "svg";
    const el = isSvg ? document.createElementNS(SVG_NS, p.tag) : document.createElement(p.tag);
    el.setAttribute("data-mod", rt.id);
    if (p.text != null) el.textContent = p.text;
    if (p.class) for (const c of p.class) el.classList.add(c);
    if (p.style) for (const [k, v] of Object.entries(p.style)) if (v != null) el.style.setProperty(k, v);
    if (p.src) { el.setAttribute("src", p.src); el.setAttribute("alt", p.alt || ""); }
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) el.setAttribute(k, v);
    if (p.aria) { el.setAttribute("aria-label", p.aria); if (p.onTap) el.setAttribute("role", "button"); }   // slot pieces only
    if (p.onTap || p.onHold) listen(rt, el, p.onTap, p.onHold);
    if (p.children) for (const c of p.children) el.append(build(rt, c, isSvg));
    return el;
  }
  // a tap is a click; a hold is a press of 500 ms that didn't move. Returns the undo.
  function listen(rt, el, tap, hold) {
    let t = 0, x = 0, y = 0, held = false;
    const onClick = (e) => { if (held) { held = false; e.stopPropagation(); return; } if (tap) rt.deliver(tap, null); };
    const down = (e) => { held = false; x = e.clientX; y = e.clientY; clearTimeout(t); t = setTimeout(() => { held = true; rt.deliver(hold, null); }, 500); };
    const move = (e) => { if (Math.abs(e.clientX - x) > 10 || Math.abs(e.clientY - y) > 10) clearTimeout(t); };
    const up = () => clearTimeout(t);
    el.addEventListener("click", onClick);
    if (hold) { el.addEventListener("pointerdown", down); el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up); }
    return () => {
      clearTimeout(t);
      el.removeEventListener("click", onClick);
      el.removeEventListener("pointerdown", down); el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up);
    };
  }

  // ---- rules: what a part handle did, put back on every element of that part --------------------------------
  // rule {part, op, args, recs: Map(element -> undo record)}
  function applyRule(rt, r, el) {
    let rec = r.recs.get(el);
    switch (r.op) {
      case "text":
        if (el.textContent !== r.args[0]) { if (!rec) rec = {}; rec.orig = el.textContent; el.textContent = r.args[0]; }
        else if (!rec) rec = { orig: null };
        break;
      case "style":
        if (!rec) rec = { prev: {} };
        for (const [k, v] of Object.entries(r.args[0])) {
          if (v == null) continue;
          if (!(k in rec.prev)) rec.prev[k] = [el.style.getPropertyValue(k), el.style.getPropertyPriority(k)];
          if (el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v);
        }
        break;
      case "class":
        if (!rec) rec = { added: [], removed: [] };
        for (const c of r.args[0]) if (!el.classList.contains(c)) { el.classList.add(c); if (!rec.added.includes(c)) rec.added.push(c); }
        for (const c of r.args[1]) if (el.classList.contains(c)) { el.classList.remove(c); if (!rec.removed.includes(c)) rec.removed.push(c); }
        break;
      case "attr":
        if (!rec) rec = { prev: el.getAttribute(r.args[0]) };
        if (r.args[1] == null) { if (el.hasAttribute(r.args[0])) el.removeAttribute(r.args[0]); }
        else if (el.getAttribute(r.args[0]) !== r.args[1]) el.setAttribute(r.args[0], r.args[1]);
        break;
      case "remove":
        if (!rec) rec = { prev: [el.style.getPropertyValue("display"), el.style.getPropertyPriority("display")] };
        if (el.style.getPropertyValue("display") !== "none") el.style.setProperty("display", "none", "important");
        break;
      case "add": {
        const where = r.args[0], def = r.slot ? SLOTS[r.slot] : null;
        const node = rec && rec.node;
        const host = def && def.host ? hostOf(el, r.slot, def, false) : null;
        const placed = node && node.isConnected && (def && def.host ? !!host && node.parentNode === host
          : where === "before" || where === "after" ? node.parentNode === el.parentNode : node.parentNode === el);
        if (placed) break;
        if (node) dropNode(node);
        const n = pieceNode(rt, r);
        if (def && def.host) (host || hostOf(el, r.slot, def, true)).append(n);
        else if (where === "before") el.before(n); else if (where === "after") el.after(n); else if (where === "start") el.prepend(n); else el.append(n);
        rec = { node: n };
        break;
      }
      case "listen":
        if (!rec) rec = { undo: listen(rt, el, r.args[0], r.args[1]) };
        break;
    }
    if (rec) r.recs.set(el, rec);
  }
  function undoRec(r, el, rec) {
    switch (r.op) {
      case "text": if (rec.orig != null && el.textContent === r.args[0]) el.textContent = rec.orig; break;
      case "style": for (const [k, [v, pr]] of Object.entries(rec.prev)) { if (v) el.style.setProperty(k, v, pr); else el.style.removeProperty(k); } break;
      case "class": for (const c of rec.added) el.classList.remove(c); for (const c of rec.removed) el.classList.add(c); break;
      case "attr": if (rec.prev == null) el.removeAttribute(r.args[0]); else el.setAttribute(r.args[0], rec.prev); break;
      case "remove": if (rec.prev[0]) el.style.setProperty("display", rec.prev[0], rec.prev[1]); else el.style.removeProperty("display"); break;
      case "add": if (rec.node) dropNode(rec.node); break;
      case "listen": rec.undo(); break;
    }
  }
  function undoRule(r) { for (const [el, rec] of r.recs) undoRec(r, el, rec); r.recs.clear(); }
  const partEls = (part) => document.querySelectorAll('[data-part="' + part + '"]');
  function applyAll() {
    pending = false;
    for (const rt of runs.values()) {
      if (rt.dead) continue;
      for (const r of rt.rules) {
        for (const [el, rec] of r.recs) if (!el.isConnected) { if (r.op === "add" && rec.node) dropNode(rec.node); r.recs.delete(el); }
        for (const el of partEls(r.part)) applyRule(rt, r, el);
      }
    }
    watchParts();
  }
  // A page that draws a part again (innerHTML, a new card) gets the rules back on the next microtask. Only changes
  // that can touch a hooked part count, so a swipe that moves the pager's style every frame costs nothing here.
  let pending = false, observer = null;
  const inUse = new Set();
  const ours = (n) => n.nodeType === 1 && n.hasAttribute("data-mod");
  function relevant(recs) {
    for (const m of recs) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) if (n.nodeType === 1 && !ours(n)) return true;
        for (const n of m.removedNodes) if (n.nodeType === 1 && !ours(n)) return true;
        const t = m.target;
        if (t.nodeType === 1 && t.dataset && inUse.has(t.dataset.part)) return true;
      } else {
        const t = m.type === "characterData" ? m.target.parentElement : m.target;
        if (t && t.dataset && inUse.has(t.dataset.part)) return true;
      }
    }
    return false;
  }
  function watchParts() {
    inUse.clear();
    for (const rt of runs.values()) if (!rt.dead) for (const r of rt.rules) inUse.add(r.part);
    if (!inUse.size) { if (observer) { observer.disconnect(); observer = null; } return; }
    if (observer || !document.body) return;
    observer = new MutationObserver((recs) => { if (!pending && relevant(recs)) { pending = true; queueMicrotask(applyAll); } });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["style", "class"] });
  }
  const validPart = (p) => { if (typeof p !== "string" || !/^[a-z0-9-]{1,40}$/.test(p)) throw fail("args", "not a part name: " + p); return p; };
  function addRule(rt, r) {
    if (rt.rules.length >= LIMITS.rules) throw fail("full", "a mod keeps at most " + LIMITS.rules + " part changes on a page");
    r.recs = new Map();
    rt.rules.push(r);
    for (const el of partEls(r.part)) applyRule(rt, r, el);
    watchParts();
    return r;
  }
  function dropRules(rt, keep) {
    const gone = rt.rules.filter((r) => !keep(r));
    for (const r of gone) undoRule(r);
    rt.rules = rt.rules.filter(keep);
    return gone.length;
  }
  function partOp(rt, part, op, a) {
    validPart(part);
    switch (op) {
      case "text": {
        dropRules(rt, (r) => !(r.part === part && r.op === "text"));
        if (a[0] != null) addRule(rt, { part, op, args: [String(a[0]).slice(0, LIMITS.text)] });
        return true;
      }
      case "style": {
        const st = safeStyle(a[0]);
        const old = rt.rules.find((r) => r.part === part && r.op === "style");
        const merged = { ...(old ? old.args[0] : {}), ...st };
        for (const k of Object.keys(merged)) if (merged[k] == null) delete merged[k];
        dropRules(rt, (r) => r !== old);
        if (Object.keys(merged).length) addRule(rt, { part, op, args: [merged] });
        return true;
      }
      case "class": {
        dropRules(rt, (r) => !(r.part === part && r.op === "class"));
        const add = classList(a[0]), rm = classList(a[1]);
        if (add.length || rm.length) addRule(rt, { part, op, args: [add, rm] });
        return true;
      }
      case "attr": {
        const name = String(a[0]);
        if (!/^data-mod-[a-z0-9-]{1,40}$/.test(name)) throw fail("args", "attr names start with data-mod-");
        dropRules(rt, (r) => !(r.part === part && r.op === "attr" && r.args[0] === name));
        addRule(rt, { part, op, args: [name, a[1] == null ? null : String(a[1]).slice(0, 200)] });
        return true;
      }
      case "remove":
        if (!rt.rules.some((r) => r.part === part && r.op === "remove")) addRule(rt, { part, op, args: [] });
        return true;
      case "reset": return dropRules(rt, (r) => r.part !== part), watchParts(), true;
      case "add": {
        const where = String(a[0]);
        if (!["before", "after", "start", "end"].includes(where)) throw fail("args", "add(where, piece): where is before, after, start or end");
        const r = addRule(rt, { part, op, args: [where, checkPiece(rt, a[1])] });
        r.hid = ++rt.seq;
        return r.hid;
      }
      case "onTap": case "onHold":
        if (typeof a[0] !== "number") throw fail("args", op + " needs a function");
        addRule(rt, { part, op: "listen", args: op === "onTap" ? [a[0], 0] : [0, a[0]] });
        return true;
      case "rect": {
        const el = partEls(part)[0];
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      }
      case "count": return partEls(part).length;
      default: throw fail("unknown", "a part handle has no " + op);
    }
  }
  function pieceOp(rt, hid, op, a) {
    const r = rt.rules.find((x) => x.op === "add" && x.hid === hid);
    if (!r) throw fail("gone", "that piece is gone");
    if (op === "remove") { dropRules(rt, (x) => x !== r); watchParts(); return true; }
    let p = { ...r.args[1] };
    if (r.slot) {
      if (op !== "set") throw fail("args", "a slot's piece changes with set(fields)");
      const def = SLOTS[r.slot], f = { ...r.fields, ...slotFields(rt, a[0]) };
      def.need(f);
      r.fields = f;
      p = def.make(f);
    } else if (op === "text") p.text = String(a[0] ?? "").slice(0, LIMITS.text);
    else if (op === "style") { const st = { ...(p.style || {}), ...safeStyle(a[0]) }; for (const k of Object.keys(st)) if (st[k] == null) delete st[k]; p.style = st; }
    else if (op === "set") Object.assign(p, checkPiece(rt, a[0]));
    else throw fail("unknown", "a piece has no " + op);
    // the same nodes, changed in place where it is only text or style; rebuilt for a new piece
    r.args[1] = p;
    for (const [el, rec] of r.recs) {
      // a new piece takes the old one's place (a slot's row keeps its order)
      if (op === "set" && rec.node && rec.node.isConnected) { const n = pieceNode(rt, r); rec.node.replaceWith(n); rec.node = n; continue; }
      if (op === "set" || !rec.node) { if (rec.node) dropNode(rec.node); r.recs.delete(el); applyRule(rt, r, el); continue; }
      if (op === "text") rec.node.textContent = p.text;
      else { rec.node.removeAttribute("style"); for (const [k, v] of Object.entries(p.style)) rec.node.style.setProperty(k, v); }
    }
    return true;
  }

  // ---- slots (#279, docs/MODS-V2.md "Slots"): a mod's own piece in a place the stock code lays out ----------------
  // A mod gives fields, never markup; the piece is built here in the stock look (a control center tile is a stock
  // .tile, so it follows theme, size and dark mode) and kept as an "add" rule on the slot's part, so it comes back when
  // the page draws that part again and goes with the mod. Pieces of one slot share a host (a row) after or in the part.
  // home.widget, shade.section, search.source, settings.row and app.header-action aren't built (mods-hooks.json).
  const SLOT_MAX = 4;   // pieces per slot per mod
  const iconOf = (icon, cls) => (typeof icon === "string" ? { tag: "span", class: [cls, "mod-ic-t"], text: icon } : { tag: "span", class: [cls], children: [icon] });
  const needOne = (...ks) => (f) => { if (!ks.some((k) => f[k] != null && f[k] !== "")) throw fail("args", "this slot needs " + ks.join(" or ")); };
  const SLOTS = {
    "control-center.tile": { page: "overlay", part: "cc-grid", where: "end", need: needOne("label"),
      make: (f) => ({ tag: "div", class: ["tile", f.size === "l" ? "l" : "s", "mod-tile", ...(f.on ? ["on"] : [])], aria: f.label, onTap: f.onTap, onHold: f.onHold,
        children: [iconOf(f.icon == null ? "" : f.icon, "t-ic"), { tag: "span", class: ["t-txt"], children: [{ tag: "span", class: ["t-l"], text: f.label }, { tag: "span", class: ["t-s"], text: f.sub || "" }] }] }) },
    "lock.widgets": { page: "lock", part: "lock-clock", where: "after", host: { tag: "div", class: "mod-lock-row" }, need: needOne("text", "icon"),
      make: (f) => ({ tag: "div", class: ["mod-lw"], aria: f.text || "", onTap: f.onTap, onHold: f.onHold,
        children: [...(f.icon != null ? [iconOf(f.icon, "mod-lw-ic")] : []), ...(f.text ? [{ tag: "span", class: ["mod-lw-t"], text: f.text }] : []), ...(f.sub ? [{ tag: "span", class: ["mod-lw-s"], text: f.sub }] : [])] }) },
    "status.left": { page: "home", part: "status-clock", where: "after", host: { tag: "span", class: "mod-sb-host" }, need: needOne("text", "icon"), make: (f) => statusPiece(f) },
    "status.right": { page: "home", part: "status-icons", where: "start", host: { tag: "span", class: "mod-sb-host" }, need: needOne("text", "icon"), make: (f) => statusPiece(f) },
  };
  function statusPiece(f) {
    return { tag: "span", class: ["mod-sb"], aria: f.text || "", onTap: f.onTap,
      children: [...(f.icon != null ? [iconOf(f.icon, "mod-sb-ic")] : []), ...(f.text ? [{ tag: "span", class: ["mod-sb-t"], text: f.text }] : [])] };
  }
  // the fields a mod sent, checked (a partial set for set())
  function slotFields(rt, f) {
    if (!f || typeof f !== "object") throw fail("args", "a slot takes {label, text, sub, icon, on, size, onTap, onHold}");
    const out = {};
    for (const [k, n] of [["label", 40], ["text", 40], ["sub", 60]]) if (f[k] != null) out[k] = String(f[k]).slice(0, n);
    if (f.on != null) out.on = !!f.on;
    if (f.size != null) { if (f.size !== "s" && f.size !== "l") throw fail("args", "size is s or l"); out.size = f.size; }
    if (f.icon != null) out.icon = typeof f.icon === "object" ? checkPiece(rt, f.icon) : String(f.icon).slice(0, 4);
    if (typeof f.onTap === "number") out.onTap = f.onTap;
    if (typeof f.onHold === "number") out.onHold = f.onHold;
    return out;
  }
  function slotAdd(rt, name, f) {
    const def = Object.prototype.hasOwnProperty.call(SLOTS, name) ? SLOTS[name] : null;
    if (!def) throw fail("unavailable", "no slot " + name + " is built (" + Object.keys(SLOTS).join(", ") + ")");
    if (def.page !== PAGE) throw fail("unavailable", name + " is on the " + def.page + " page");
    if (rt.rules.filter((r) => r.slot === name).length >= SLOT_MAX) throw fail("full", "a mod has at most " + SLOT_MAX + " pieces in " + name);
    const fields = slotFields(rt, f);
    def.need(fields);
    const r = { part: def.part, op: "add", args: [def.where, def.make(fields)], slot: name, fields };
    r.hid = ++rt.seq;
    addRule(rt, r);
    return r.hid;
  }
  // the slot's host beside or in the part, made when the first piece comes; it goes with its last piece
  function hostOf(el, name, def, make) {
    const sel = (h) => h && h.nodeType === 1 && h.getAttribute("data-slot-host") === name;
    const at = def.where === "after" ? el.nextElementSibling : el.firstElementChild;
    if (sel(at)) return at;
    if (!make) return null;
    const h = document.createElement(def.host.tag);
    h.className = def.host.class;
    h.setAttribute("data-mod", "");
    h.setAttribute("data-slot-host", name);
    if (def.where === "after") el.after(h); else el.prepend(h);
    return h;
  }
  function pieceNode(rt, r) { const n = build(rt, r.args[1]); if (r.slot) n.setAttribute("data-slot", r.slot); return n; }
  function dropNode(n) {
    const h = n.parentNode;
    n.remove();
    if (h && h.nodeType === 1 && h.hasAttribute("data-slot-host") && !h.firstElementChild) h.remove();
  }

  // ---- events and timers ---------------------------------------------------------------------------------
  function fire(event, data) {
    for (const rt of runs.values()) {
      if (rt.dead) continue;
      const set = rt.listeners.get(event);
      if (set) for (const cb of set) rt.deliver(cb, data);
    }
  }
  const listening = (event) => [...runs.values()].some((rt) => !rt.dead && rt.listeners.has(event));
  // battery, network, media and theme: read through the bridge (so the mod's permission counts) and sent on change
  function derive(events) {
    for (const rt of runs.values()) {
      if (rt.dead) continue;
      for (const ev of events) {
        if (!rt.listeners.has(ev)) continue;
        bridge(rt, { get: DERIVED[ev] }).then((v) => {
          const s = JSON.stringify(v);
          if (rt.dead || rt.last[ev] === s) return;
          const first = !(ev in rt.last);
          rt.last[ev] = s;
          if (!first) fire1(rt, ev, v);
        }, () => {});
      }
    }
  }
  function fire1(rt, event, data) { const set = rt.listeners.get(event); if (set) for (const cb of set) rt.deliver(cb, data); }
  let minuteT = 0, secondT = 0;
  function ticks() {
    clearTimeout(minuteT); clearInterval(secondT);
    if (!lit()) return;
    if (listening("tick.second")) secondT = setInterval(() => fire("tick.second", { ms: Date.now() }), 1000);
    if (runs.size) {
      const now = Date.now();
      minuteT = setTimeout(function m() {
        fire("tick.minute", { ms: Date.now() });
        derive(["battery", "network", "media"]);
        minuteT = setTimeout(m, 60000 - (Date.now() % 60000) + 20);
      }, 60000 - (now % 60000) + 20);
    }
  }
  function armTimer(rt, t) {
    clearTimeout(t.h);
    if (rt.dead || !lit()) return;
    t.h = setTimeout(() => {
      if (rt.dead) return;
      if (t.kind === "every") { t.due = Date.now() + t.ms; armTimer(rt, t); rt.deliver(t.cb, null); }
      else { rt.timers.delete(t.cb); rt.deliver(t.cb, null, true); }
    }, Math.max(0, t.due - Date.now()));
  }
  // the page came on screen or went: timers wait while it is hidden or the screen is off
  function litChange() {
    const now = lit();
    if (now === wasLit) return;
    wasLit = now;
    for (const rt of runs.values()) for (const t of rt.timers.values()) { if (now) { if (t.due < Date.now()) t.due = Date.now(); armTimer(rt, t); } else clearTimeout(t.h); }
    ticks();
    if (!runs.size) return;
    fire(now ? "page.show" : "page.hide", null);
    if (now) { fire("tick.minute", { ms: Date.now() }); derive(["battery", "network", "media", "theme"]); }
  }
  document.addEventListener("visibilitychange", litChange);
  window.addEventListener("pointerdown", () => { if (dark) { dark = false; litChange(); } }, true);

  // ---- one mod's calls ------------------------------------------------------------------------------------
  async function serve(rt, m) {
    switch (m.t) {
      case "part": return partOp(rt, m.part, String(m.op), Array.isArray(m.args) ? m.args : []);
      case "piece": return pieceOp(rt, m.piece, String(m.op), Array.isArray(m.args) ? m.args : []);
      case "slot": return slotAdd(rt, String(m.slot), m.fields);
      case "on": {
        if (!EVENTS.has(m.event)) throw fail("unknown", "no event " + m.event + " (" + [...EVENTS].join(", ") + ")");
        if (!rt.listeners.has(m.event)) rt.listeners.set(m.event, new Set());
        rt.listeners.get(m.event).add(m.cb);
        if (m.event === "tick.second") ticks();
        if (DERIVED[m.event]) derive([m.event]);
        // in an app, app.open means "this app is open": a listener added while it shows hears it at once
        if (APP && m.event === "app.open" && !document.hidden) rt.deliver(m.cb, { app: APP[1] });
        return true;
      }
      case "get": return bridge(rt, { get: m.what });
      case "do": return bridge(rt, { do: m.action, args: m.args });
      case "store": return bridge(rt, { store: m.op, key: m.key, value: m.value });
      case "timer": {
        const s = Number(m.seconds);
        if (!(s >= 1)) throw fail("args", "timers are at least one second (use CSS for animation)");
        if (rt.timers.size >= LIMITS.timers) throw fail("full", "a mod has at most " + LIMITS.timers + " timers");
        const t = { kind: m.kind === "after" ? "after" : "every", ms: Math.min(s, 86400) * 1000, cb: m.cb, h: 0 };
        t.due = Date.now() + t.ms;
        rt.timers.set(m.cb, t);
        armTimer(rt, t);
        return true;
      }
      case "timer-stop": { const t = rt.timers.get(m.cb); if (t) { clearTimeout(t.h); rt.timers.delete(m.cb); } return true; }
      default: throw fail("unknown", "unknown call " + m.t);
    }
  }
  function newRun(m) {
    return { id: m.id, name: m.name, access: m.access, code: m.code, dead: false, rules: [], listeners: new Map(), timers: new Map(),
      last: {}, faults: [], tokens: BUDGET.burst, at: Date.now(), over: 0, seq: 0, frame: null, deliver: () => {} };
  }
  function stop(rt) {
    if (rt.dead) return;
    rt.dead = true;
    for (const t of rt.timers.values()) clearTimeout(t.h);
    rt.timers.clear();
    rt.listeners.clear();
    for (const r of rt.rules) undoRule(r);
    rt.rules = [];
    if (rt.frame) { rt.frame.remove(); rt.frame = null; }
    runs.delete(rt.id);
    watchParts();
    ticks();
  }

  // sandboxed: its own frame; a message counts only from that frame's window
  function startFrame(m) {
    const rt = newRun(m);
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-scripts");
    f.setAttribute("aria-hidden", "true");
    f.tabIndex = -1;
    f.title = "mod " + m.id;
    f.dataset.mod = m.id;
    f.style.cssText = "position:fixed;left:-20px;top:-20px;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    let loads = 0;
    // a frame that navigated away is no longer the mods-frame page: stop it
    f.addEventListener("load", () => { if (++loads > 1) { fault(rt, "it left its frame"); stop(rt); } });
    f.src = "/mods-frame.html";
    rt.frame = f;
    rt.deliver = (cb, data, once) => { if (!rt.dead && rt.frame && rt.frame.contentWindow) rt.frame.contentWindow.postMessage({ t: "cb", cb, data: data ?? null, once: !!once }, "*"); };
    runs.set(m.id, rt);
    (document.body || document.documentElement).append(f);
  }
  window.addEventListener("message", (e) => {
    let rt = null;
    for (const r of runs.values()) if (r.frame && e.source === r.frame.contentWindow) { rt = r; break; }
    if (!rt || rt.dead) return;
    const m = e.data;
    if (!m || typeof m !== "object") return;
    const w = rt.frame.contentWindow;
    if (m.t === "ready") {
      bridge(rt, { options: true }).catch(() => ({})).then((options) => {
        if (rt.dead) return;
        rt.options = options || {};
        rt.optionsJson = JSON.stringify(rt.options);
        w.postMessage({ t: "load", id: rt.id, code: rt.code, options: rt.options }, "*");
      });
      ticks();
      return;
    }
    if (m.t === "fault") return fault(rt, m.error);
    if (m.t === "started") return;
    if (m.t === "log") { try { console.log("mod " + rt.id + ": " + String(m.text).slice(0, 300)); } catch (err) { /* none */ } return; }
    if (typeof m.id !== "number") return;
    const reply = (r) => { if (!rt.dead && rt.frame) w.postMessage({ t: "reply", id: m.id, ...r }, "*"); };
    if (!spend(rt)) return reply({ ok: false, code: "rate", error: "at most " + BUDGET.perSecond + " messages a second" });
    Promise.resolve().then(() => serve(rt, m)).then((value) => reply({ ok: true, value: value ?? null }), (err) => reply({ ok: false, code: err.code || "error", error: String(err.message || err) }));
  });

  // page access: a module in this page, with the same `mod` object calling serve() directly
  function localMod(rt) {
    const cbs = new Map();
    let cbSeq = 0;
    const fn = (f, what) => { if (typeof f !== "function") throw new TypeError(what + " needs a function"); cbs.set(++cbSeq, f); return cbSeq; };
    rt.deliver = (cb, data, once) => {
      const f = cbs.get(cb);
      if (!f || rt.dead) return;
      if (once) cbs.delete(cb);
      try { const r = f(data ?? null); if (r && typeof r.then === "function") r.then(null, (e) => fault(rt, e)); } catch (e) { fault(rt, e); }
    };
    const call = (t, a) => {
      if (rt.dead) return Promise.reject(fail("off", "the mod is off"));
      if (!spend(rt)) return Promise.reject(fail("rate", "at most " + BUDGET.perSecond + " messages a second"));
      return Promise.resolve().then(() => serve(rt, { t, ...a }));
    };
    const piece = (p, d = 0) => {
      if (!p || typeof p !== "object" || d > 6) throw new TypeError("a piece is {tag, text, style, class, children, onTap}");
      const o = {};
      for (const k of ["tag", "text", "style", "class", "attrs", "src", "alt"]) if (p[k] !== undefined) o[k] = p[k];
      if (p.onTap) o.onTap = fn(p.onTap, "onTap");
      if (p.onHold) o.onHold = fn(p.onHold, "onHold");
      if (Array.isArray(p.children)) o.children = p.children.map((c) => piece(c, d + 1));
      return o;
    };
    const pieceHandle = (h) => ({
      text: (s) => call("piece", { piece: h, op: "text", args: [String(s ?? "")] }),
      style: (o) => call("piece", { piece: h, op: "style", args: [o] }),
      set: (p) => call("piece", { piece: h, op: "set", args: [piece(p)] }),
      remove: () => call("piece", { piece: h, op: "remove", args: [] }),
    });
    // a slot's fields: plain values, an icon (short text or a piece) and the callbacks
    const slotFields = (f) => {
      if (!f || typeof f !== "object") throw new TypeError("a slot takes {label, text, sub, icon, on, size, onTap, onHold}");
      const o = {};
      for (const k of ["label", "text", "sub", "on", "size"]) if (f[k] !== undefined) o[k] = f[k];
      if (f.icon != null) o.icon = typeof f.icon === "object" ? piece(f.icon) : String(f.icon);
      if (f.onTap) o.onTap = fn(f.onTap, "onTap");
      if (f.onHold) o.onHold = fn(f.onHold, "onHold");
      return o;
    };
    const slotHandle = (h) => ({ set: (f) => call("piece", { piece: h, op: "set", args: [slotFields(f)] }), remove: () => call("piece", { piece: h, op: "remove", args: [] }) });
    const part = (name) => {
      name = String(name);
      const op = (o, ...args) => call("part", { part: name, op: o, args });
      return {
        text: (s) => op("text", s == null ? null : String(s)), style: (o) => op("style", o), class: (a, r) => op("class", a ?? null, r ?? null),
        attr: (n, v) => op("attr", String(n), v == null ? null : String(v)), add: async (w, p) => pieceHandle(await op("add", String(w), piece(p))),
        remove: () => op("remove"), reset: () => op("reset"), rect: () => op("rect"), count: () => op("count"),
        onTap: (f) => op("onTap", fn(f, "onTap")), onHold: (f) => op("onHold", fn(f, "onHold")),
      };
    };
    const timer = (kind, s, f) => {
      const cb = fn(f, kind);
      call("timer", { kind, seconds: Number(s), cb }).catch((e) => fault(rt, e));
      return () => { cbs.delete(cb); call("timer-stop", { cb }).catch(() => {}); };
    };
    return Object.freeze({
      id: rt.id, get options() { return Object.freeze({ ...(rt.options || {}) }); }, part,
      slot: (name) => ({ add: async (f) => slotHandle(await call("slot", { slot: String(name), fields: slotFields(f) })) }),
      on: (event, f) => call("on", { event: String(event), cb: fn(f, "on") }),
      get: (what) => call("get", { what: String(what) }),
      do: (action, args) => call("do", { action: String(action), args: args ?? {} }),
      store: Object.freeze({ get: (k) => call("store", { op: "get", key: k == null ? null : String(k) }), set: (k, v) => call("store", { op: "set", key: String(k), value: v === undefined ? null : v }) }),
      every: (s, f) => timer("every", s, f), after: (s, f) => timer("after", s, f),
      log: (...a) => { try { console.log("mod " + rt.id + ":", ...a); } catch (e) { /* none */ } },
    });
  }
  const pageMods = (window.__phoneMods = window.__phoneMods || new Map());
  async function startPage(m) {
    const rt = newRun(m);
    runs.set(m.id, rt);
    rt.options = await bridge(rt, { options: true }).catch(() => ({}));
    rt.optionsJson = JSON.stringify(rt.options);
    if (rt.dead) return;
    const key = m.id + "-" + Math.random().toString(36).slice(2);
    pageMods.set(key, localMod(rt));
    // on the first line, so the line numbers in its errors match mod.js
    rt.url = URL.createObjectURL(new Blob(["const mod = window.__phoneMods.get(" + JSON.stringify(key) + ");" + m.code], { type: "text/javascript" }));
    ticks();
    try { const ns = await import(rt.url); if (typeof ns.default === "function" && !rt.dead) await ns.default(pageMods.get(key)); }
    catch (e) { fault(rt, e); }
    finally { pageMods.delete(key); }
  }
  // a page mod's error outside the mod object's callbacks: its module url is in the error's file or stack
  const pageRunOf = (s) => { if (!s) return null; for (const rt of runs.values()) if (rt.url && String(s).includes(rt.url)) return rt; return null; };
  window.addEventListener("error", (e) => { const rt = pageRunOf(e.filename) || pageRunOf(e.error && e.error.stack); if (rt) fault(rt, e.error || e.message); });
  window.addEventListener("unhandledrejection", (e) => { const rt = pageRunOf(e.reason && e.reason.stack); if (rt) fault(rt, e.reason); });

  // The owner changed a mod's options (#284): a mods event follows (the sheets carry the values), so each run that
  // stays asks for its values again and hears `options` when they changed. mod.options reads the new values.
  function freshOptions(rt) {
    if (!rt || rt.dead || rt.optionsJson == null) return;
    bridge(rt, { options: true }).then((o) => {
      const j = JSON.stringify(o || {});
      if (rt.dead || j === rt.optionsJson) return;
      rt.options = o || {};
      rt.optionsJson = j;
      if (rt.frame && rt.frame.contentWindow) rt.frame.contentWindow.postMessage({ t: "options", options: rt.options }, "*");
      fire1(rt, "options", rt.options);
    }, () => {});
  }

  // ---- the list: on start and on every `mods` event ---------------------------------------------------------
  let loading = false, again = false;
  async function loadScripts() {
    if (loading) { again = true; return; }
    loading = true;
    try {
      const levels = PAGE === "lock" ? ["sandbox"] : ["sandbox", "page"];
      const want = new Map();
      for (const level of levels) {
        const r = await fetch((APP ? "/mods/app/" + APP[1] : "/mods/" + PAGE) + ".js?level=" + level, { cache: "no-cache", credentials: "same-origin" }).then((x) => x.json());
        for (const m of (r && r.mods) || []) if (m && typeof m.id === "string" && typeof m.code === "string") want.set(m.id, m);
      }
      for (const rt of [...runs.values()]) { const m = want.get(rt.id); if (!m || m.code !== rt.code || m.access !== rt.access) stop(rt); }
      for (const m of want.values()) if (!runs.has(m.id)) { if (m.access === "page") startPage(m); else startFrame(m); }
      else freshOptions(runs.get(m.id));
      wasLit = null; litChange();
    } catch (e) { /* no server: the next mods event tries again */ }
    finally { loading = false; if (again) { again = false; loadScripts(); } }
  }

  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (!ev) return;
    if (ev.type === "lock") dark = true;
    else if (ev.type === "unlock" || ev.type === "navigate") dark = false;
    if (!runs.size && ev.type !== "mods") return;
    switch (ev.type) {
      case "mods": loadScripts(); break;
      case "lock": litChange(); fire("lock", null); break;
      case "unlock": litChange(); fire("unlock", null); break;
      case "navigate":
        litChange();
        if (ev.view === "app" && typeof ev.app === "string") fire("app.open", { app: ev.app });
        break;
      case "app-close": if (typeof ev.app === "string") fire("app.close", { app: ev.app }); break;
      case "notification": fire("notification", { app: String((ev.n && (ev.n.app || ev.n.appName)) || "") }); break;
      case "charger": derive(["battery"]); break;
      case "controls": derive(["network", "media"]); break;
      case "appearance": derive(["theme"]); break;
      // a service mod's message to its own script part (#280): only that mod hears it
      case "mod-service": { const rt = typeof ev.id === "string" && runs.get(ev.id); if (rt) fire1(rt, "service", ev.data); break; }
    }
  });
  if (document.body) loadScripts(); else document.addEventListener("DOMContentLoaded", loadScripts);

  if (APP) {
    // the app kit: a tab or a pushed screen (app.screen {app, screen, how}), Back (app.back {app, handled})
    const app = APP[1];
    window.__phoneModsReload = () => loadScripts();
    window.addEventListener("pk-app", (e) => {
      const d = e.detail || {};
      if (d.type === "screen") fire("app.screen", { app, screen: typeof d.screen === "string" ? d.screen.slice(0, 40) : null, how: String(d.how || "") });
      else if (d.type === "back") fire("app.back", { app, handled: !!d.handled });
    });
    let shown = !document.hidden;
    document.addEventListener("visibilitychange", () => {
      if (shown === !document.hidden) return;
      shown = !document.hidden;
      fire(shown ? "app.open" : "app.close", { app });
    });
    window.addEventListener("pagehide", () => { if (shown) { shown = false; fire("app.close", { app }); } });
    return;
  }

  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (ev && ev.type === "mods" && typeof ev.v === "string") swap(ev.v);
  });
  // A crash leaves no pagehide: the flag is still set when the page comes back (sessionStorage outlives the web
  // process in WebKitGTK's network process; if it does not, phone-shell's log still tells the server).
  let unclean = false;
  try { unclean = sessionStorage.getItem("mods-alive") === "1"; sessionStorage.setItem("mods-alive", "1"); } catch (e) { /* no storage */ }
  window.addEventListener("pagehide", () => { try { sessionStorage.removeItem("mods-alive"); } catch (e) { /* no storage */ } });
  report({ boot: true, unclean });
  const first = () => { link.removeEventListener("load", first); later(check); };
  if (link.sheet) first(); else link.addEventListener("load", first);
})();
