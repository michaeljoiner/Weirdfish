// app-bridge.js: the app side of the shell bridge once apps run on their own origin (issue #1017, passcode lane,
// 2026-11-07; design port/tmp/passcode/appgate/design.html). The shell (http://127.0.0.1:7777) can no longer reach into
// #appframe (contentWindow, contentDocument), so it asks over postMessage and the app answers here. Loaded by every app
// page on an app host (the server adds the script tag; apps change nothing). Messages from any other origin are ignored.
//   shell -> app: {phone:"back", id}          -> app replies {phone:"back", id, handled}   (a focused text field lets go
//                                                first; else window.phoneBack())
//                 {phone:"back-pending", id}  -> {phone:"back-pending", id, value}   (Back would stay inside: phoneBack with phoneBackPending() true or no phoneBackPending)
//                 {phone:"dump", id}          -> {phone:"dump", id, items}   (what the page shows, theme/ui-walk.js, for
//                                                /api/ui-text; CSS px of this viewport, 300 items and 80 characters at most)
//                 {phone:"open-thread", thread} (window.phoneOpenThread(thread)), {phone:"reload"}, {phone:"theme"} (a new
//                                                theme.css: theme/app-kit.js __pkRetheme swaps it in place), {phone:"mods", v} (the
//                                                owner's mods changed: __pkMods loads /mods/app/<id>.css again, #267)
//                 {phone:"store-keys", keys}  -> {phone:"store", key, value} for each, and again when the app saves one
//                                                (the values its home screen widgets show, #135)
//   app -> shell: {phone:"ready"}, {phone:"color", color} (the colour at the page's top edge, for the status bar; sent again
//                 whenever it changes), {phone:"focus", text: bool} (a text field has focus: the shell keeps the keyboard right)
// Also loads /theme/textsel.js here, so touch text selection works inside the app (the shell cannot attach it any more).
// The shell side is shell/ui/app.js ("the app frame's bridge", ui lane, board #77). What the isolation rests on: the shell
// origin comes only from this script's data-shell attribute; a message counts only from that origin and the parent
// window; every message names that origin as its target; the dump is capped here and checked again in the shell.
(() => {
  if (window.__phoneBridge || window.parent === window) return;
  window.__phoneBridge = true;
  // The shell's origin comes from the server, on this script's tag (the app is on its own port, so it cannot guess it).
  const me = document.currentScript;
  const given = me && me.dataset && me.dataset.shell;
  if (!given || !/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(given)) return;
  const SHELL = [given, given.replace("127.0.0.1", "localhost")];
  // Messages go to the one of those the parent really has (location.ancestorOrigins only picks among them; posting to the
  // other spelling made WebKit log an error each time). Without ancestorOrigins: data-shell itself.
  const anc = location.ancestorOrigins && location.ancestorOrigins.length ? location.ancestorOrigins[0] : null;
  const TARGET = SHELL.includes(anc) ? anc : given;
  const send = (m) => { try { window.parent.postMessage(m, TARGET); } catch (e) { /* the parent moved on */ } };
  const isText = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  let walker = null;          // theme/ui-walk.js, loaded on the first dump
  // Home screen widgets (#118) show the app's declared values ("<id>.<key>"), which the shell read from the storage it
  // shared with its apps until #135. The shell names those keys ({phone:"store-keys"}); the values go to it now and
  // whenever the app saves one ({phone:"store", key, value}). Only the named keys, 8 at most.
  let mirrored = null;
  const mirror = (keys) => {
    const first = !mirrored;
    mirrored = new Set(keys.filter((k) => typeof k === "string" && k.length <= 80).slice(0, 8));
    for (const k of mirrored) { let v = null; try { v = localStorage.getItem(k); } catch (err) { /* storage off */ } send({ phone: "store", key: k, value: v }); }
    if (!first) return;
    const S = Storage.prototype, set = S.setItem, rm = S.removeItem;
    S.setItem = function (k, v) { set.call(this, k, v); if (mirrored.has(String(k)) && this === window.localStorage) send({ phone: "store", key: String(k), value: String(v) }); };
    S.removeItem = function (k) { rm.call(this, k); if (mirrored.has(String(k)) && this === window.localStorage) send({ phone: "store", key: String(k), value: null }); };
  };
  addEventListener("message", (e) => {
    if (!SHELL.includes(e.origin) || e.source !== window.parent) return;
    const m = e.data || {};
    if (m.phone === "back") {
      let handled = false;
      const ae = document.activeElement;
      if (isText(ae)) { ae.blur(); handled = true; }      // Back with the keyboard up hides it first, like native apps
      else try { handled = !!(typeof window.phoneBack === "function" && window.phoneBack()); } catch (err) { handled = false; }
      e.source.postMessage({ phone: "back", id: m.id, handled }, e.origin);
    } else if (m.phone === "link" && typeof m.link === "string" && m.link.length <= 200) {
      // a link for the open app (navigate {view:"app", app, link}, issue #1045): its hash, as a fresh open gets it
      location.hash = m.link;
    } else if (m.phone === "back-pending") {
      // Would a Back stay inside the app? As the shell decided when apps were same origin: an app with its own phoneBack
      // and no phoneBackPending may go back a step, so it counts as staying (the shell shows the arrow, not the preview).
      let value = false;
      try {
        value = typeof window.phoneBack === "function" && (typeof window.phoneBackPending !== "function" || !!window.phoneBackPending());
      } catch (err) { value = true; }
      e.source.postMessage({ phone: "back-pending", id: m.id, value }, e.origin);
    } else if (m.phone === "dump") {
      const src = e.source, origin = e.origin, id = m.id;
      (walker || (walker = import("/theme/ui-walk.js"))).then((w) => {
        const items = w.walk(document, 300).slice(0, 300).map((it) => ({ ...it, text: String(it.text || "").slice(0, 80) }));
        src.postMessage({ phone: "dump", id, items }, origin);
      }).catch(() => src.postMessage({ phone: "dump", id, items: [] }, origin));
    } else if (m.phone === "open-thread" && typeof m.thread === "string") {
      try { if (typeof window.phoneOpenThread === "function") window.phoneOpenThread(m.thread); } catch (err) { /* the app shows its list */ }
    } else if (m.phone === "store-keys" && Array.isArray(m.keys)) mirror(m.keys);
    else if (m.phone === "reload") location.reload();
    else if (m.phone === "mods") { if (typeof window.__pkMods === "function") window.__pkMods(typeof m.v === "string" ? m.v : null); }   // the owner's mods changed (#267)
    else if (m.phone === "theme") { if (typeof window.__pkRetheme === "function") window.__pkRetheme(); }   // a new theme.css (Text size, theme)
  });
  addEventListener("focusin", (e) => send({ phone: "focus", text: isText(e.target) }));
  // the shade from this app's top band: a drag down there (board #86, theme/toppull.js), relayed by the shell
  import("/theme/toppull.js").then((m) => m.topPull(document, (p) => send({ phone: "pull", ...p }))).catch(() => {});
  addEventListener("focusout", () => setTimeout(() => send({ phone: "focus", text: isText(document.activeElement) }), 0));

  // The status bar's colour: the theme-color meta, else what the page draws at its top edge (the first element up from
  // there with a colour, or the first stop of its gradient: Weather paints its sky on an inner element, and the body's own
  // colour showed as a dark band above it). As the shell measured it when apps were same origin.
  const color = () => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && meta.content && meta.content.trim()) return meta.content.trim();
    try {
      const top = document.elementFromPoint((document.documentElement.clientWidth || 1) / 2, 1);
      for (let n = top || document.body; n; n = n.parentElement) {
        const cs = getComputedStyle(n), b = cs.backgroundColor;
        if (b && b !== "transparent" && !/,\s*0\)$/.test(b)) return b;
        if (/gradient/.test(cs.backgroundImage)) { const g = cs.backgroundImage.match(/rgba?\([^)]*\)/); if (g) return g[0]; }
      }
    } catch (err) { /* not laid out yet */ }
    return "";
  };
  let lastColor = null;
  const sendColor = () => { const c = color(); if (c !== lastColor) { lastColor = c; send({ phone: "color", color: c }); } };
  const ready = () => {
    send({ phone: "ready" });
    sendColor();
    // the meta changes at runtime (theme/app-kit.js syncBar, a pushed screen): send the new colour
    try { new MutationObserver(sendColor).observe(document.head, { subtree: true, childList: true, attributes: true, attributeFilter: ["content"] }); } catch (err) { /* no head */ }
    import("/theme/textsel.js").catch(() => { /* no selection UI, the page still works */ });
  };
  if (document.readyState === "complete") ready(); else addEventListener("load", ready, { once: true });
})();
