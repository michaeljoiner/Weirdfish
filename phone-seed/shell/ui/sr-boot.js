// Screen reader boot (#200). The first script of index.html, overlay.html and lock.html, loaded before every other
// script so its listeners come first: with the reader on they hold every real touch at the window, before the page's
// own gestures (window capture listeners in app.js, overlay.js, settings.js and others run in the order they were
// added, so a reader loaded later could not get in front of them). Off (the default) it adds no listener, loads
// nothing and only defines window.srSync.
//   localStorage "sr" = "1" is the switch as this page last saw it. Each page passes /api/appearance screenReader to
//   window.srSync when it loads and on every appearance event; a change writes the key and reloads the page, which
//   comes up with the reader on or off from its first script. A reload is skipped when storage does not keep the key
//   and at most one runs per 4 s, so a page can never loop.
// Synthetic events (isTrusted false) pass: that is how reader.js presses what has the focus.
(() => {
  let on = false;
  try { on = localStorage.getItem("sr") === "1"; } catch (e) { /* no storage: off */ }
  window.srSync = (want) => {
    want = want === true;
    if (want === on) return;
    try {
      localStorage.setItem("sr", want ? "1" : "0");
      if ((localStorage.getItem("sr") === "1") !== want) return;
      const last = Number(sessionStorage.getItem("sr-reload")) || 0;
      if (Date.now() - last < 4000) return;
      sessionStorage.setItem("sr-reload", String(Date.now()));
    } catch (e) { return; }
    location.reload();
  };
  if (!on) return;
  document.documentElement.classList.add("sr");
  const q = [];
  const TYPES = ["pointerdown", "pointermove", "pointerup", "pointercancel", "touchstart", "touchmove", "touchend", "touchcancel",
    "mousedown", "mousemove", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "wheel"];
  const hold = (e) => {
    if (!e.isTrusted) return;
    if (e.type === "wheel" && !e.ctrlKey) return;     // a mouse wheel still scrolls (tests on a desktop)
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();             // no native scroll, text selection or compatibility click
    if (window.srTouch) window.srTouch(e); else if (q.length < 64 && e.type.startsWith("pointer")) q.push(e);
  };
  for (const t of TYPES) window.addEventListener(t, hold, { capture: true, passive: false });
  window.srQueue = q;
  window.srOff = () => { for (const t of TYPES) window.removeEventListener(t, hold, { capture: true, passive: false }); };
  const s = document.createElement("script");
  s.src = "reader.js";
  (document.head || document.documentElement).appendChild(s);
})();
