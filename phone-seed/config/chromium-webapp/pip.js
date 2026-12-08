// Picture in picture for web video (board task #35, docs/BROWSER.md "Picture in picture"). Runs in every page's own
// world (all frames) from document start; it only defines functions until something asks for them, so it costs
// nothing on a page that is not floating a video.
//
// Two ways in:
// - Leaving an app or tab with the gesture bar while a video plays with sound (Android's auto-enter): the shell gives
//   the page a real key press at the pill's touch-down (phone-shell.py pip_arm, F24: Chromium wants a user gesture for
//   requestPictureInPicture), and at the lift bg.js runs enter() here.
// - A button: on YouTube a PiP button over the player for a few seconds after a tap on it (the site hides Chromium's
//   own); for any page the browser menu's "Picture in picture" row (bar.py, through the shell for the gesture).
// The way back is exit() (a tap on the floating window, or coming back to the app): the video keeps playing inline.
// Nothing here pauses or seeks a video by itself: pausing a hardware H.264 decode mid-stream could wedge the display
// engine until a reboot (KNOWN-ISSUES.md, #175). The one pause is close(), on the owner's tap of the close X.
(function (root) {
  "use strict";

  // The video worth floating, or null. auto (the gesture bar): one that plays with sound and is big on screen, so
  // leaving a feed of muted previews, a background loop or a small mini player floats nothing. manual (a button): the
  // biggest one with a picture, playing or not. videos: [{v, rect}], rect in CSS px of the viewport vw x vh.
  function pick(videos, vw, vh, manual) {
    let best = null, bestArea = 0;
    for (const { v, rect } of videos) {
      if (!v || !rect || !(v.videoWidth > 0) || v.readyState < 2 || v.ended) continue;
      if (!manual && (v.paused || v.muted || !(v.volume > 0) || rect.width < vw * 0.4)) continue;
      const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
      const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
      const area = w * h;
      if (area > bestArea) { best = v; bestArea = area; }
    }
    return best;
  }

  function videosOf(doc) {
    return Array.from(doc.querySelectorAll("video"), (v) => ({ v, rect: v.getBoundingClientRect() }));
  }

  // What happened, for bg.js's log: "already", "none", "asked" (the promise settles later), "unsupported".
  function enter(doc, opts) {
    const manual = !!(opts && opts.manual);
    if (!doc.pictureInPictureEnabled) return "unsupported";
    if (doc.pictureInPictureElement) return "already";
    const win = doc.defaultView || root;
    const v = pick(videosOf(doc), win.innerWidth, win.innerHeight, manual);
    if (!v) return "none";
    // sites that hide Chromium's own button set this; the owner asked for it, so it goes for this one call
    if (v.disablePictureInPicture) v.disablePictureInPicture = false;
    v.removeAttribute("disablepictureinpicture");
    v.requestPictureInPicture().catch((e) => { try { console.info("phone pip:", e && e.name); } catch {} });
    return "asked";
  }

  function exit(doc) {
    if (!doc.pictureInPictureElement) return "none";
    doc.exitPictureInPicture().catch(() => {});
    return "exited";
  }

  // The owner closed the floating video (its X, or thrown off the edge, #60): back into its page, then paused, as
  // Android does. Only ever on that tap: the one pause in this file, and the owner's own, like the site's pause button.
  // The shell used to close the window through the compositor instead; Chromium then paused it itself but left the
  // page stuck "Playing in picture-in-picture" with no window (seen on the phone).
  function close(doc) {
    const v = doc.pictureInPictureElement;
    if (!v) return "none";
    const stop = () => { try { if (!v.paused) v.pause(); } catch {} };
    doc.exitPictureInPicture().then(stop, stop);
    return "closed";
  }

  // ---- YouTube: a PiP button over the player, for a few seconds after a tap on it ----
  const YT = /(^|\.)youtube\.com$/;
  const SHOW_MS = 3000;
  const ICON_D = "M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v10h16V7Zm8 4h7v5h-7z";
  const SVG = "http://www.w3.org/2000/svg";

  // built with DOM calls: YouTube enforces Trusted Types, so an innerHTML string throws in its page
  function icon(doc) {
    const svg = doc.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
    svg.setAttribute("aria-hidden", "true");
    const path = doc.createElementNS(SVG, "path");
    path.setAttribute("fill", "#fff");
    path.setAttribute("d", ICON_D);
    svg.appendChild(path);
    return svg;
  }

  function ytButton(doc, win) {
    let btn = null, hideId = 0;
    const hide = () => { clearTimeout(hideId); if (btn) btn.style.display = "none"; };
    const make = () => {
      btn = doc.createElement("button");
      btn.type = "button";
      btn.setAttribute("aria-label", "Picture in picture");
      btn.appendChild(icon(doc));
      btn.style.cssText = "position:fixed;z-index:2147483647;width:44px;height:44px;margin:0;padding:0;border:0;" +
        "border-radius:22px;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;" +
        "touch-action:manipulation;-webkit-tap-highlight-color:transparent";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        hide();
        if (doc.pictureInPictureElement) exit(doc); else enter(doc, { manual: true });   // a tap: a real gesture
      }, true);
      doc.documentElement.appendChild(btn);     // outside the player: the site rebuilds its own nodes
    };
    doc.addEventListener("touchend", (e) => {
      if (btn && e.composedPath().includes(btn)) return;
      const t = e.changedTouches && e.changedTouches[0];
      const v = doc.querySelector("video.html5-main-video") || doc.querySelector("video");
      if (!t || !v || !(v.videoWidth > 0) || doc.fullscreenElement || !doc.pictureInPictureEnabled) return;
      const r = v.getBoundingClientRect();
      if (t.clientX < r.left || t.clientX > r.right || t.clientY < r.top || t.clientY > r.bottom || r.width < 120) return;
      if (!btn) make();
      // top left, clear of the site's collapse arrow; inside the player
      btn.style.left = Math.round(Math.max(8, r.left + 56)) + "px";
      btn.style.top = Math.round(Math.max(8, r.top + 8)) + "px";
      btn.style.display = "flex";
      clearTimeout(hideId);
      hideId = win.setTimeout(hide, SHOW_MS);
    }, { capture: true, passive: true });
    win.addEventListener("scroll", hide, { capture: true, passive: true });
  }

  const api = { pick, enter, exit, close };
  if (typeof module === "object" && module.exports) {
    module.exports = api;
    return;
  }
  if (root.__phonePip) return;
  root.__phonePip = api;
  try {
    if (root === root.top && YT.test(root.location.hostname)) ytButton(root.document, root);
  } catch {}
})(typeof globalThis === "object" ? globalThis : this);
