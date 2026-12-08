// Page colour for the phone's status bar (docs/BROWSER.md "Status bar colour"), top frame of every
// web page. The colour is the page's <meta name="theme-color"> that matches now (its media query,
// e.g. "(prefers-color-scheme: dark)"), as Android Chrome does; without one, the background of
// what sits at the top of the page (the element at y=1 and its ancestors, then html and body), as
// Safari does. It goes to bg.js (then bar.py, then phone-shell.py) only when it changes.
// Checked on load, page show (back/forward cache), same-document navigations (SPA routes), theme-color
// meta changes, class or style changes on html and body (a site's own dark mode switch) and colour
// scheme changes. No timers or polling: every check is one animation frame after an event, so a hidden
// page checks nothing until it shows.
// While the page still loads, the frames it draws are checked too (issue #565): a big page's
// DOMContentLoaded came 1.2 to 2 s after its window mapped (m.youtube.com from cold, 340 KB of HTML and
// scripts), and the shell's launch, which waits for the first colour to hand over to the page, gave up
// first. Those early checks take only a colour the page really paints at the top (or its theme-color);
// the fallbacks (body, html, canvas) wait for DOMContentLoaded, when the page has chosen its colour.
(() => {
  if (window.top !== window) return;
  let last = null, queued = false, lax = false, ctx = null;
  const watched = new Map();                 // media query text -> MediaQueryList with our listener

  // CSS colour text -> [r, g, b, a] (0..255), through a 1x1 canvas: any syntax the page may use.
  function rgba(text) {
    text = String(text || "").trim();
    if (!text || !CSS.supports("color", text)) return null;
    if (!ctx) ctx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = text;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data;
  }
  const hex = (c) => "#" + [c[0], c[1], c[2]].map((v) => v.toString(16).padStart(2, "0")).join("");

  function themeColor() {
    for (const m of document.querySelectorAll('meta[name="theme-color" i]')) {
      const media = (m.getAttribute("media") || "").trim();
      if (media) {
        let q = watched.get(media);
        if (!q) { q = matchMedia(media); q.addEventListener("change", check); watched.set(media, q); }
        if (!q.matches) continue;
      }
      const c = rgba(m.getAttribute("content"));
      if (c && c[3] > 0) return hex(c);
    }
    return null;
  }

  function topColor(strict) {
    const at = document.elementFromPoint(innerWidth / 2, 1);
    for (let el = at || document.body; el; el = el.parentElement) {
      const c = rgba(getComputedStyle(el).backgroundColor);
      if (c && c[3] >= 128) return hex(c);
    }
    if (strict) return null;
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const c = rgba(getComputedStyle(el).backgroundColor);
      if (c && c[3] > 0) return hex(c);
    }
    // Nothing paints: the canvas colour, dark when the page opts into a dark scheme and the phone is dark.
    const cs = getComputedStyle(document.documentElement).colorScheme || "";
    const dark = /dark/.test(cs) && (!/light/.test(cs) || matchMedia("(prefers-color-scheme: dark)").matches);
    return dark ? "#121212" : "#ffffff";
  }

  // check(): any colour, fallbacks included (event listeners pass their event, so it takes no flag); queue() alone:
  // a frame while the page loads, only a colour it paints.
  function check() { lax = true; queue(); }
  function queue() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const strict = !lax;
      lax = false;
      if (!document.documentElement) return;
      const c = themeColor() || topColor(strict);
      if (!c || c === last) return;
      last = c;
      try { chrome.runtime.sendMessage({ color: c }).catch(() => {}); } catch { /* extension reloaded */ }
    });
  }

  function observe() {
    const isMeta = (n) => n.nodeName === "META";
    new MutationObserver((list) => {
      for (const r of list) {
        if (isMeta(r.target) || [...r.addedNodes].some(isMeta) || [...r.removedNodes].some(isMeta)) { check(); return; }
      }
    }).observe(document.head || document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["content", "media", "name"] });
    // The page's own class and style changes: every one until the first colour, then at most one check per 500 ms,
    // run at the end so the last state counts. Some sites write a style variable on <html> on every scroll frame,
    // and each check is a hit test (#151).
    let ownT = 0;
    const own = new MutationObserver(() => {
      if (last === null) { check(); return; }
      if (!ownT) ownT = setTimeout(() => { ownT = 0; check(); }, 500);
    });
    own.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-color-mode", "data-color-scheme"] });
    if (document.body) own.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    check();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", observe, { once: true });
    // until the first colour or DOMContentLoaded: at most one check per frame the page draws
    const mo = new MutationObserver(() => {
      if (last !== null || document.readyState !== "loading") mo.disconnect();
      else queue();
    });
    mo.observe(document, { childList: true, subtree: true });
    queue();
  } else observe();
  addEventListener("load", check);
  addEventListener("pageshow", (e) => { if (e.persisted) { last = null; check(); } });
  addEventListener("popstate", check);
  if (window.navigation) navigation.addEventListener("navigatesuccess", check);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", check);
})();
