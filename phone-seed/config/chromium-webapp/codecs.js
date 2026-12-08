// Hardware codecs first (docs/BROWSER.md "Video"). Runs in the page's own world in every frame, from
// document start (a static content script in manifest.json).
//
// The phone decodes H.264 and VP9 on the iris codec (6 to 11% of a core) but has no AV1 hardware:
// Chromium's built-in dav1d decodes AV1 on the CPU (a 480p YouTube video took 75% of a core in the
// renderer, 1080p more than the phone can hold). A site chooses its codec from what the browser says
// it can play, and YouTube picks AV1 whenever it is offered, so AV1 is reported as not playable and
// the site falls back to VP9 or H.264, which are decoded in hardware. Only AV1 is hidden; everything
// else is passed through unchanged. This is the same thing the "h264ify" family of extensions does;
// it does not touch ads, accounts, requests or the user agent.
(() => {
  if (window.__phoneCodecs) return;
  window.__phoneCodecs = true;
  const av1 = (t) => /\b(av01|av1)\b/i.test(String(t == null ? "" : t));
  const fix = (obj, name, wrap) => {
    try { const f = obj && obj[name]; if (typeof f === "function") Object.defineProperty(obj, name, { value: wrap(f), writable: true, configurable: true }); } catch {}
  };
  for (const cls of ["MediaSource", "ManagedMediaSource"])
    if (window[cls]) fix(window[cls], "isTypeSupported", (f) => function (t) { return av1(t) ? false : f.call(this, t); });
  fix(HTMLMediaElement.prototype, "canPlayType", (f) => function (t) { return av1(t) ? "" : f.call(this, t); });
  if (window.MediaCapabilities)
    fix(MediaCapabilities.prototype, "decodingInfo", (f) => function (cfg) {
      const t = cfg && cfg.video && cfg.video.contentType;
      if (av1(t)) return Promise.resolve({ supported: false, smooth: false, powerEfficient: false });
      return f.call(this, cfg);
    });
  if (window.VideoDecoder)
    fix(VideoDecoder, "isConfigSupported", (f) => function (cfg) {
      if (cfg && av1(cfg.codec)) return Promise.resolve({ supported: false, config: cfg });
      return f.call(this, cfg);
    });
})();
