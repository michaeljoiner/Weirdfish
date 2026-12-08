// Mobile client hints for pages (main world, every frame, document start). --user-agent gives Chromium a phone user
// agent string, but it leaves the client hints describing the real build: navigator.userAgentData says mobile false
// and platform "Linux", and so do the Sec-CH-UA-Mobile and Sec-CH-UA-Platform headers. Sites that trust the hints over
// the string (x.com served its desktop layout to the X web app, owner 2026-11-14) see a desktop computer. This makes
// the script side agree with the string, as Chrome on Android reports itself; bg.js sets the matching headers
// (mobileHints). A tab switched to "Desktop site" gets the desktop headers from bg.js; its script side stays mobile, as
// its navigator.userAgent already does.
(() => {
  const nav = navigator, uad = nav.userAgentData;
  if (window.__phoneUA) return;
  window.__phoneUA = true;
  const def = (o, k, v) => { try { Object.defineProperty(o, k, { get: v, configurable: true, enumerable: true }); } catch { /* sealed */ } };
  if (uad) hints();
  // Chrome on Android's navigator.platform; desktop Linux on ARM says "Linux aarch64"
  def(Navigator.prototype, "platform", () => "Linux armv81");
  pointerLock();       // every frame
  if (window.top === window) {
    screenSize();      // a frame's own width is not the screen's
    webShare();        // Linux Chromium lacks navigator.share(); bridge to the phone's native share sheet
  }

  // Pointer lock (#70): on this phone element.requestPointerLock() after a tap takes the whole browser down (SIGSEGV
  // in the browser process, Chromium 158 on Wayland with a touch-only seat, 2026-12-05: every tab and web app gone,
  // in a plain profile with no extension too). A touch screen has no pointer to lock, so the request fails the way
  // the spec allows: a rejected promise and a pointerlockerror event. With a mouse connected (any-pointer: fine)
  // Chromium's own code runs.
  function pointerLock() {
    try {
      const real = Element.prototype.requestPointerLock;
      if (typeof real !== "function") return;
      Element.prototype.requestPointerLock = function requestPointerLock(...args) {
        if (matchMedia("(any-pointer: fine)").matches) return real.apply(this, args);
        const doc = this.ownerDocument || document;
        queueMicrotask(() => { try { doc.dispatchEvent(new Event("pointerlockerror")); } catch { /* detached */ } });
        return Promise.reject(new DOMException("There is no pointer to lock on a touch screen", "NotSupportedError"));
      };
    } catch { /* sealed */ }
  }

  function hints() {
  const proto = Object.getPrototypeOf(uad);
  const brands = uad.brands;
  const low = { brands, mobile: true, platform: "Android" };
  const high = { architecture: "", bitness: "", model: "OnePlus 10T", platformVersion: "14.0.0", wow64: false, formFactors: ["Mobile"] };
  def(proto, "mobile", () => true);
  def(proto, "platform", () => "Android");
  const orig = proto.getHighEntropyValues;
  try {
    Object.defineProperty(proto, "getHighEntropyValues", { configurable: true, writable: true, value: function (hints) {
      return orig.call(this, hints).then((r) => {
        const out = { ...r, ...low };
        for (const h of hints || []) if (h in high) out[h] = high[h];
        if (out.fullVersionList === undefined && r.fullVersionList) out.fullVersionList = r.fullVersionList;
        return out;
      });
    } });
    Object.defineProperty(proto, "toJSON", { configurable: true, writable: true, value: function () { return { ...low }; } });
  } catch { /* sealed */ }
  }

  // Screen and window size as a phone reports them (browser2, 2026-11-18). bg.js zooms pages to a phone width (412 CSS
  // px), but screen.width stays the Wayland output's logical width (540 at Display size 2.0) and outerWidth the
  // window's (468): neither follows page zoom on desktop Chromium. On Android both match the page: screen.width 412,
  // outerWidth 412. x.com kept its tablet layout (side rail, no bottom tab bar) at a 412 px page while screen.width
  // said 540. So in portrait, when the page is narrower than the screen Chromium reports, they follow the page: screen
  // width and outerWidth = innerWidth (the zoomed page), heights scaled by the same factor. Top frame only; landscape
  // is left alone.
  function screenSize() {
  const sp = Screen.prototype, wp = window;
  const d = (o, k) => Object.getOwnPropertyDescriptor(o, k);
  const sW = d(sp, "width"), sH = d(sp, "height"), aW = d(sp, "availWidth"), aH = d(sp, "availHeight");
  const oW = d(wp, "outerWidth") || d(Window.prototype, "outerWidth"), oH = d(wp, "outerHeight") || d(Window.prototype, "outerHeight");
  const iW = d(wp, "innerWidth") || d(Window.prototype, "innerWidth");
  if (sW && sH && aW && aH && oW && oH && iW) {
    const k = (scr) => {                    // the page's factor against the real screen, or 0 to leave it alone
      try {
        const w = sW.get.call(scr), h = sH.get.call(scr), iw = iW.get.call(window);
        return h > w && iw > 0 && iw < w - 1 ? iw / w : 0;
      } catch { return 0; }
    };
    const wrap = (desc) => function () {
      const v = desc.get.call(this), f = k(this instanceof Screen ? this : screen);
      return f ? Math.round(v * f) : v;
    };
    def(sp, "width", wrap(sW)); def(sp, "height", wrap(sH)); def(sp, "availWidth", wrap(aW)); def(sp, "availHeight", wrap(aH));
    const outer = (desc) => function () {
      const v = desc.get.call(this), iw = iW.get.call(window), ow = oW.get.call(window);
      return iw > 0 && iw < ow - 1 && k(screen) ? Math.round(v * iw / ow) : v;
    };
    try {
      Object.defineProperty(window, "outerWidth", { get: outer(oW), set: oW.set, configurable: true, enumerable: true });
      Object.defineProperty(window, "outerHeight", { get: outer(oH), set: oH.set, configurable: true, enumerable: true });
    } catch { /* sealed */ }
  }
  }

  // Web Share API (navigator.share / navigator.canShare): Chromium on Linux does not implement it, so Share buttons on
  // X, YouTube, Reddit, Instagram and PWAs disappear or fall back to copy. Bridge to cs.js -> bg.js -> /api/share/sheet.
  function webShare() {
    if (typeof nav.share === "function") return;
    let seq = 0, lastAt = 0;
    const pending = new Map();
    addEventListener("message", (e) => {
      const d = e.data;
      if (e.source !== window || !d || d.__phoneShare !== "res" || typeof d.id !== "string") return;
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.ok) p.resolve();
      else p.reject(new DOMException(d.error || "Share cancelled", "AbortError"));
    });
    const clean = (data) => {
      if (!data || typeof data !== "object") return null;
      if (Array.isArray(data.files) && data.files.length > 0) return null;
      const title = typeof data.title === "string" ? data.title.slice(0, 200) : "";
      const text = typeof data.text === "string" ? data.text.slice(0, 2000) : "";
      let url = typeof data.url === "string" ? data.url.trim() : "";
      if (url) {
        try { url = new URL(url, location.href).href; } catch { return null; }
        if (!/^https?:/i.test(url)) return null;
      }
      if (!title && !text && !url) return null;
      return { title, text, url };
    };
    const canShare = (data) => clean(data) !== null;
    const share = (data) => {
      const payload = clean(data);
      if (!payload) return Promise.reject(new TypeError("No shareable data"));
      const now = Date.now();
      if (now - lastAt < 250) return Promise.reject(new DOMException("Share already in progress", "InvalidStateError"));
      lastAt = now;
      return new Promise((resolve, reject) => {
        const id = "s" + (++seq) + "-" + now;
        const timer = setTimeout(() => {
          if (pending.delete(id)) resolve();
        }, 5000);
        pending.set(id, {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        postMessage({ __phoneShare: "req", id, ...payload }, location.origin === "null" ? "*" : location.origin);
      });
    };
    try {
      Object.defineProperty(Navigator.prototype, "canShare", { value: canShare, configurable: true, writable: true, enumerable: true });
      Object.defineProperty(Navigator.prototype, "share", { value: share, configurable: true, writable: true, enumerable: true });
    } catch { /* sealed */ }
  }
})();
