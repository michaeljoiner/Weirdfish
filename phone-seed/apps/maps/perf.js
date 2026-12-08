"use strict";
// Frame timing for the Maps app (board #319). Open the app with the hash perf=KIND:SECONDS, for example
//   POST /api/navigate {"view":"app","app":"maps","link":"perf=watch:6"}
// watch: times every requestAnimationFrame for SECONDS while a finger (or phone-touch) moves the map;
// zoom, pinch, rotate, pitch, pan, fly: app.js (window.__mapsPerf) moves the camera every frame and this times it.
// One line per run, "mapsperf {...}": frames, fps, p50, p95 and longest frame gap in ms, frames over 12.5 ms (a missed
// 120 Hz vblank) and over 25 ms, and MapLibre's own render time per frame (r50, r95, rmax). It goes to the console and
// shows for 15 s at the top of the map, where the screen reader API (ui-text) reads it (an app frame's console does not reach the
// phone-shell journal). Nothing runs without the hash.
(() => {
  function watch(sec) {
    return new Promise((done) => {
      const gaps = [];
      let last = 0, t0 = 0;
      const f = (t) => {
        if (!t0) t0 = t; else gaps.push(t - last);
        last = t;
        if (t - t0 < sec * 1000) requestAnimationFrame(f); else done(gaps);
      };
      requestAnimationFrame(f);
    });
  }
  function stats(kind, gaps, rt) {
    const s = [...gaps].sort((a, b) => a - b), q = (p) => +(s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0).toFixed(1);
    const sum = gaps.reduce((a, b) => a + b, 0);
    return { kind, frames: gaps.length, fps: +(gaps.length / (sum / 1000)).toFixed(1), p50: q(0.5), p95: q(0.95), max: q(1),
      over12: gaps.filter((g) => g > 12.5).length, over25: gaps.filter((g) => g > 25).length, dpr: devicePixelRatio, w: innerWidth, h: innerHeight,
      ...(rt && rt.length ? rq([...rt].sort((a, b) => a - b), rt.length) : {}) };
  }
  function rq(s, n) {
    const q = (p) => +(s[Math.min(n - 1, Math.floor(p * n))] || 0).toFixed(1);
    return { renders: n, r50: q(0.5), r95: q(0.95), rmax: q(1) };
  }
  async function run(spec) {
    // a third field sets MapLibre's pixel ratio for the run (perf=pan:4:1.5), to compare GPU cost by canvas size
    const [kind, a, pr] = spec.split(":"), sec = Math.min(30, +a || 6);
    const pr0 = window.__mapsPixelRatio ? window.__mapsPixelRatio(+pr || 0) : 0;
    if (kind === "dbg") { show("mapsperf " + JSON.stringify(window.__mapsDebug ? window.__mapsDebug() : { app: "no hook" })); return; }
    let gaps;
    const stop = window.__mapsRenderTimer ? window.__mapsRenderTimer() : () => [];
    if (kind === "watch") gaps = await watch(sec);
    else if (window.__mapsPerf) { const w = watch(sec); window.__mapsPerf(kind, sec); gaps = await w; }
    else { stop(); return; }
    if (pr0) window.__mapsPixelRatio(pr0);
    show("mapsperf " + JSON.stringify({ ...stats(kind, gaps, stop()), ...(+pr ? { pr: +pr } : {}) }));
  }
  function show(line) {
    console.log(line);
    // rows of at most 70 characters, each starting "mapsperf": ui-text keeps 80 per item and skips what a point
    // test does not reach, so the box takes touches (it is small and gone after 15 s)
    const box = document.createElement("div"), parts = line.slice(9).split(",");
    box.style.cssText = "position:fixed;left:8px;right:8px;top:70px;z-index:9999;padding:6px;font:12px/1.4 monospace;background:#000c;color:#fff";
    for (let row = ""; parts.length || row; ) {
      if (parts.length && (!row || (row + parts[0]).length < 58)) { row += (row ? "," : "") + parts.shift(); continue; }
      const d = document.createElement("div"); d.textContent = "mapsperf " + row; box.append(d); row = "";
      if (!parts.length) break;
    }
    document.body.append(box);
    setTimeout(() => box.remove(), 15000);
  }
  function onHash() {
    const m = /(?:^|&)perf=([\w:.]+)/.exec(location.hash.slice(1));
    if (!m) return;
    history.replaceState(null, "", location.pathname + location.search);
    run(m[1]);
  }
  addEventListener("hashchange", onHash);
  if (document.readyState === "complete") setTimeout(onHash, 1500); else addEventListener("load", () => setTimeout(onHash, 1500));
})();
