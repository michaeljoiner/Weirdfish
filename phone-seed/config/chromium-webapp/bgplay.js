// Background play for YouTube (#239). Runs in the page's own world from document start, on YouTube's hosts only.
//
// The mobile site pauses the player when the page turns hidden (the window is minimized by the bar after 10 s off
// screen, or the screen locks), so audio stopped the moment the owner left the app. The page asks
// document.visibilityState and listens for visibilitychange; this script answers "visible" and swallows the event, so
// the player never learns it was hidden. Chromium's own "pause the video track of a hidden page" optimization still
// works (it is inside the media pipeline, not a page API), so a hidden page decodes audio only.
// What keeps the audio going once the window is hidden: phone-memd does not freeze a browser whose page plays sound
// (docs/MEMORY.md), and bar.py does not minimize a window that plays sound (docs/BROWSER.md "Hidden windows").
(() => {
  if (window.__phoneBgPlay) return;
  window.__phoneBgPlay = true;
  const def = (obj, key, value) => { try { Object.defineProperty(obj, key, { configurable: true, get: () => value }); } catch {} };
  def(Document.prototype, "visibilityState", "visible");
  def(Document.prototype, "webkitVisibilityState", "visible");
  def(Document.prototype, "hidden", false);
  def(Document.prototype, "webkitHidden", false);
  const stop = (e) => { e.stopImmediatePropagation(); };
  for (const t of ["visibilitychange", "webkitvisibilitychange"]) {
    document.addEventListener(t, stop, true);
    window.addEventListener(t, stop, true);
  }
})();
