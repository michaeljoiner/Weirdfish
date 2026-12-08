"use strict";
// Photos extras: the date scrubber (drag at the right edge of the Library to travel through time), On This Day,
// and the video trimmer. They use the globals of app.js (state, viewer, sheets); app.js calls extras.after() whenever
// the Library has been drawn again.
(() => {
  const el = $("lib-scroll"), sc = $("scrub"), knob = $("scrub-knob"), tip = $("scrub-tip");
  let drag = false, hideT = 0, raf = 0, tops = null;

  // ---------------------------------------------------------------- scrubber
  // Cache scroll and rail metrics across scroll/scrub frames and position with translate3d only (#169).
  let maxS = 0, scH = 0, scRect = null, canScrub = false;
  function measureScrub() {
    const ch = el.clientHeight, sh = el.scrollHeight;
    maxS = Math.max(0, sh - ch);
    scH = Math.max(0, sc.clientHeight - 64);
    canScrub = !$("tab-lib").hidden && zmode === "days" && !libGrid.selecting && sh > ch * 2.2;
  }
  if (window.ResizeObserver) { const ro = new ResizeObserver(measureScrub); ro.observe(el); ro.observe(sc); }
  const days = () => (tops = tops || [...el.querySelectorAll(".day")].map((d) => ({ y: d.offsetTop, t: +d.dataset.t })));
  const usable = () => { if (!maxS && !$("tab-lib").hidden) measureScrub(); return canScrub; };
  function labelAt(y) {
    const d = days();
    if (!d.length) return "";
    let lo = 0, hi = d.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (d[m].y <= y + 40) lo = m; else hi = m - 1; }
    return new Date(d[lo].t).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }
  function place() {
    raf = 0;
    const f = maxS > 0 ? el.scrollTop / maxS : 0;
    const y = (32 + f * scH).toFixed(1);
    knob.style.transform = "translate3d(0," + y + "px,0)";
    if (drag) {
      tip.style.transform = "translate3d(0," + y + "px,0) translateY(-50%)";
      const lbl = labelAt(el.scrollTop);
      if (tip.textContent !== lbl) tip.textContent = lbl;
    }
  }
  function poke() {
    if (!usable()) { if (sc.classList.contains("show") || sc.classList.contains("drag")) sc.classList.remove("show", "drag"); return; }
    if (!sc.classList.contains("show")) sc.classList.add("show");
    if (!raf) raf = requestAnimationFrame(place);
    clearTimeout(hideT);
    if (!drag) hideT = setTimeout(() => sc.classList.remove("show"), 1400);
  }
  el.addEventListener("scroll", poke, { passive: true });
  const scrubTo = (e) => {
    const r = scRect || sc.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientY - r.top - 32) / Math.max(1, r.height - 64)));
    el.scrollTop = f * maxS;
    if (tip.hidden) tip.hidden = false;
    place();
  };
  knob.addEventListener("pointerdown", (e) => {
    measureScrub(); scRect = sc.getBoundingClientRect();
    drag = true; sc.classList.add("drag"); knob.setPointerCapture(e.pointerId); clearTimeout(hideT); tops = null; scrubTo(e);
  });
  knob.addEventListener("pointermove", (e) => { if (drag) scrubTo(e); });
  const endDrag = () => { if (!drag) return; drag = false; scRect = null; sc.classList.remove("drag"); tip.hidden = true; poke(); };
  knob.addEventListener("pointerup", endDrag); knob.addEventListener("pointercancel", endDrag);

  // ---------------------------------------------------------------- On This Day
  let memEl = null;
  function memories() {
    const now = new Date(), y0 = now.getFullYear(), m = now.getMonth(), d = now.getDate(), win = 3, groups = new Map();
    for (const it of lib) {
      const t = new Date(it.t), y = t.getFullYear();
      if (y >= y0) continue;
      const diff = Math.abs((new Date(y0, t.getMonth(), t.getDate()) - new Date(y0, m, d)) / 86400000);
      if (diff <= win) { if (!groups.has(y)) groups.set(y, []); groups.get(y).push(it); }
    }
    return [...groups].sort((a, b) => b[0] - a[0]).map(([y, list]) => ({ y, list: list.sort((a, b) => b.t - a.t) }));
  }
  function after() {
    tops = null;
    maxS = 0;
    if (memEl) { memEl.remove(); memEl = null; }
    if (zmode === "days" && !libGrid.selecting && lib.length) {
      const g = memories();
      if (g.length) {
        memEl = document.createElement("section");
        memEl.className = "mem";
        memEl.innerHTML = `<h3>On this day</h3><div class="rail">` + g.map((x, i) => {
          const n = now() - x.y;
          return `<button class="mc" data-i="${i}"><img alt="" src="${thumb(x.list[0])}"><span>${n === 1 ? "1 year ago" : n + " years ago"}<small>${counts(x.list)}</small></span></button>`;
        }).join("") + `</div>`;
        memEl.addEventListener("click", (e) => { const b = e.target.closest(".mc"); if (b) openViewer(g[+b.dataset.i].list, 0, "lib"); });
        el.prepend(memEl);
      }
    }
    poke();
  }
  const now = () => new Date().getFullYear();
  const origSetSelecting = libGrid.setSelecting.bind(libGrid);
  libGrid.setSelecting = (on) => { origSetSelecting(on); after(); };

  // ---------------------------------------------------------------- video trim
  const tr = { it: null, a: 0, b: 0, dur: 0, v: $("tr-v"), drag: -1 };
  const track = $("tr-track");
  const pos = (t) => (tr.dur ? t / tr.dur * 100 : 0) + "%";
  const fmt = (t) => { const m = Math.floor(t / 60), s = t - m * 60; return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1); };
  function paint() {
    $("tr-h0").style.left = pos(tr.a); $("tr-h1").style.left = pos(tr.b);
    $("tr-sel").style.left = pos(tr.a); $("tr-sel").style.right = (100 - (tr.dur ? tr.b / tr.dur * 100 : 0)) + "%";
    $("tr-head").style.left = pos(tr.v.currentTime || 0);
    $("tr-a").textContent = fmt(tr.a); $("tr-b").textContent = fmt(tr.b) + "  (" + fmt(tr.b - tr.a) + ")";
    $("tr-done").disabled = tr.a < 0.05 && tr.b > tr.dur - 0.05;
  }
  window.openTrim = (it) => {
    tr.it = it; tr.dur = it.d || 0; tr.a = 0; tr.b = tr.dur;
    $("trim").hidden = false;
    icon($("tr-play"), "play", "fill");
    const v = tr.v;
    v.onloadedmetadata = () => { tr.dur = v.duration || tr.dur; tr.b = tr.dur; paint(); };
    v.poster = thumb(it); v.src = fileUrl(it); v.load();
    paint();
  };
  const closeTrim = () => { tr.v.pause(); tr.v.removeAttribute("src"); tr.v.load(); $("trim").hidden = true; tr.it = null; };
  window.trimBack = () => { closeTrim(); };
  $("tr-cancel").addEventListener("click", closeTrim);
  tr.v.addEventListener("timeupdate", () => {
    if (tr.drag < 0 && !tr.v.paused && tr.v.currentTime >= tr.b - 0.02) { tr.v.pause(); tr.v.currentTime = tr.a; icon($("tr-play"), "play", "fill"); }
    paint();
  });
  $("tr-play").addEventListener("click", () => {
    const v = tr.v;
    if (v.paused) { if (v.currentTime < tr.a || v.currentTime >= tr.b - 0.05) v.currentTime = tr.a; v.play().catch(() => {}); icon($("tr-play"), "more", "fill"); $("tr-play").innerHTML = '<svg viewBox="0 0 24 24" class="fill"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'; }
    else { v.pause(); icon($("tr-play"), "play", "fill"); }
  });
  const tAt = (e) => { const r = track.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * tr.dur; };
  track.addEventListener("pointerdown", (e) => {
    const h = e.target.closest(".h");
    const t = tAt(e);
    tr.drag = h ? +h.dataset.h : Math.abs(t - tr.a) < Math.abs(t - tr.b) ? 0 : 1;   // a touch on the bar moves the nearer end
    track.setPointerCapture(e.pointerId);
    tr.v.pause(); icon($("tr-play"), "play", "fill");
    move(e);
  });
  function move(e) {
    if (tr.drag < 0) return;
    const t = tAt(e), gap = Math.min(0.5, tr.dur / 2);
    if (tr.drag === 0) tr.a = Math.min(t, tr.b - gap); else tr.b = Math.max(t, tr.a + gap);
    tr.v.currentTime = tr.drag === 0 ? tr.a : Math.max(tr.a, tr.b - 0.05);
    paint();
  }
  track.addEventListener("pointermove", move);
  const endTr = () => { tr.drag = -1; };
  track.addEventListener("pointerup", endTr); track.addEventListener("pointercancel", endTr);
  $("tr-done").addEventListener("click", () => {
    const it = tr.it, a = tr.a, b = tr.b;
    if (!it) return;
    const go = async (mode) => {
      toast("Trimming...");
      const r = await api("/api/photos/trim", { id: it.id, start: Math.round(a * 100) / 100, end: Math.round(b * 100) / 100, mode }).catch(() => ({ ok: false }));
      if (!r.ok) return toast(r.error || "Could not trim");
      closeTrim();
      await loadAll();
      toast(mode === "copy" ? "Saved as a new clip" : "Trimmed");
      if (mode === "copy" && r.id) showItem(r.id);
    };
    choose("Trim", [{ label: "Save as new clip", icon: "trim", run: () => go("copy") }, { label: "Trim original", icon: "edit", small: "keeps the original", run: () => go("replace") }]);
  });

  window.extras = { after };
})();
