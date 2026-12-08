// Muted autoplay stays paused until tapped (docs/BROWSER.md "Autoplay"). Runs in the page's own
// world in every frame, from document start; bg.js registers it while the setting is on (default)
// and unregisters it when the owner turns it off in the browser menu.
//
// Feeds (X, Instagram, YouTube's home), previews and background loops start muted videos by
// themselves. Chromium decodes video in software here (about a core for a feed), so a muted video
// plays only when the person asked for it: play() right after a tap on that video, or on a player
// the tap opened (a video that did not exist before the tap). Otherwise play() is refused with the
// same NotAllowedError Chromium's own autoplay policy uses, which sites already handle (they show
// their play button). Videos with sound are left to Chromium's policy. A tap on a held video that
// has no player of its own starts it. A video once started by the person keeps playing on its own.
(() => {
  if (window.__phoneAutoplay) return;
  window.__phoneAutoplay = true;
  const play = HTMLMediaElement.prototype.play;
  const held = new WeakSet();      // refused or paused by this script
  const chosen = new WeakSet();    // started by the person
  let tap = null;                  // last tap: time, point, the videos that existed then

  const quiet = (v) => v instanceof HTMLVideoElement && (v.muted || v.volume === 0);
  const under = (v, x, y) => {
    const r = v.getBoundingClientRect();
    return r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };
  const meant = (v) => {
    if (chosen.has(v)) return true;
    if (!tap || performance.now() - tap.t > 5000 || (navigator.userActivation && !navigator.userActivation.isActive)) return false;
    return !tap.before.has(v) || under(v, tap.x, tap.y);
  };
  const allow = (v) => !quiet(v) || meant(v);

  addEventListener("pointerdown", (e) => {
    if (!e.isTrusted) return;
    tap = { t: performance.now(), x: e.clientX, y: e.clientY, before: new WeakSet(document.querySelectorAll("video")) };
  }, true);

  HTMLMediaElement.prototype.play = function () {
    if (!allow(this)) {
      held.add(this);
      return Promise.reject(new DOMException("Muted autoplay is paused until the video is tapped", "NotAllowedError"));
    }
    if (quiet(this)) chosen.add(this);
    held.delete(this);
    return play.apply(this, arguments);
  };

  // The autoplay attribute starts a video without play(): pause it as it starts.
  addEventListener("play", (e) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !e.isTrusted) return;
    if (allow(v)) { if (quiet(v)) chosen.add(v); return; }
    held.add(v);
    v.pause();
  }, true);

  // A tap on a held video starts it (background loops have no play button of their own). The page
  // gets the click too: a player that handles it itself is allowed the same way (meant).
  addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    for (const v of document.querySelectorAll("video")) {
      if (held.has(v) && v.paused && under(v, e.clientX, e.clientY)) {
        chosen.add(v);
        held.delete(v);
        play.call(v).catch(() => {});
      }
    }
  }, true);
})();
