"use strict";
// Photos editor: rotate, crop, adjustments, filters, Auto, Markup (pen and highlighter, as in the Screenshots app). Pixels are processed in JavaScript (no canvas filter
// property, which not every web view has), a preview at screen size while editing and the full picture on save.
// Save overwrites the picture (the server keeps the original, Info > Revert to Original) or writes a copy.
(() => {
  const FILTERS = [
    { id: "none", name: "Original" },
    { id: "vivid", name: "Vivid", bright: 3, contrast: 12, sat: 35 },
    { id: "warm", name: "Warm", warm: 40, sat: 10 },
    { id: "cool", name: "Cool", warm: -40, sat: -5 },
    { id: "chrome", name: "Chrome", contrast: 22, sat: 25, bright: -2 },
    { id: "fade", name: "Fade", contrast: -18, sat: -15, fade: 0.12 },
    { id: "sepia", name: "Sepia", sepia: 0.85, contrast: 5 },
    { id: "mono", name: "Mono", gray: 1 },
    { id: "noir", name: "Noir", gray: 1, contrast: 38, bright: -8, vig: 30 },
  ];
  const SLIDERS = [["bright", "Brightness", -100, 100], ["contrast", "Contrast", -100, 100], ["sat", "Saturation", -100, 100], ["warm", "Warmth", -100, 100], ["vig", "Vignette", 0, 100]];
  const ASPECTS = [["Free", null], ["Original", "orig"], ["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["3:2", 3 / 2], ["2:3", 2 / 3], ["16:9", 16 / 9], ["9:16", 9 / 16]];
  const zero = () => ({ bright: 0, contrast: 0, sat: 0, warm: 0, vig: 0 });
  let E = null;   // the open edit: {it, img, work, nw, nh, rot, crop, adj, filter, tab, aspect, base, bw, bh, css}

  const web = (id) => /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(id);

  const COLORS = ["#ff453a", "#ffd60a", "#30d158", "#0a84ff", "#ffffff", "#000000"];
  window.openEditor = async (it, opt = {}) => {
    if (!it || it.k === "v") return;
    const img = new Image();
    img.decoding = "async";
    img.src = web(it.id) ? fileUrl(it) : `/api/photos/thumb?id=${enc(it.id)}&size=2048&v=${it.s}`;
    try { await img.decode(); } catch (e) { toast("Could not open it for editing"); return; }
    const nw = img.naturalWidth, nh = img.naturalHeight, k = Math.min(1, 1600 / Math.max(nw, nh));
    const work = document.createElement("canvas");
    work.width = Math.round(nw * k); work.height = Math.round(nh * k);
    work.getContext("2d").drawImage(img, 0, 0, work.width, work.height);
    E = { it, img, work, nw, nh, rot: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, adj: zero(), filter: "none", tab: "adjust", aspect: null, base: null, raf: 0,
      marks: [], redo: [], tool: "pen", color: COLORS[0], cap: !!opt.capture, proc: null };
    $("editor").hidden = false;
    $("e-cancel").textContent = E.cap ? "Done" : "Cancel";
    $("e-done").hidden = E.cap; $("e-share").hidden = !E.cap;
    icon($("e-auto"), "wand"); icon($("e-reset"), "reset"); icon($("e-share"), "share");
    setTab(opt.tab || "adjust");
  };
  window.closeEditor = () => { $("editor").hidden = true; E = null; $("e-panel").replaceChildren(); $("e-crop").hidden = true; $("e-draw").hidden = true; };
  window.editorBack = () => { if (E) cancel(); };

  const dirty = () => E && (E.rot || E.marks.length || E.filter !== "none" || Object.values(E.adj).some(Boolean) || E.crop.w < 1 || E.crop.h < 1);
  async function cancel() {
    if (E.cap) return capDone();
    if (!dirty() || await confirmSheet("Discard changes?", "", "Discard")) window.closeEditor();
  }
  // Opened as the post-screenshot editor (POST /api/photos/open {mode:"edit"}): Done keeps or deletes the screenshot, then
  // hands the screen back to the app that was in front.
  function capDone() {
    const e = E, ch = dirty();
    choose(ch ? "Save your changes?" : "Keep this screenshot?", [
      { label: ch ? "Save" : "Keep", icon: "check", run: async () => { if (ch && !(await save(e.it.id.match(/\.(jpe?g|png)$/i) ? "replace" : "copy", true))) return; finishCap(); } },
      { label: "Delete", icon: "trash", red: true, run: async () => { await api("/api/photos/delete", { ids: [e.it.id] }); finishCap(); } },
    ]);
  }
  function finishCap() { window.closeEditor(); if (window.closeViewerAll) window.closeViewerAll(); loadAll(); api("/api/photos/done", {}).catch(() => {}); }
  $("e-share").addEventListener("click", async () => {
    if (!E) return;
    let r;
    if (dirty()) { const blob = await render_out(); r = blob && await fetch(`/api/photos/save?id=${enc(E.it.id)}&mode=tmp`, { method: "POST", body: blob }).then((x) => x.json()); if (!r || !r.ok) return toast("Could not prepare it"); }
    r = r ? await api("/api/share/sheet", { files: [r.path], from: "photos" }) : await api("/api/photos/share", { ids: [E.it.id] });
    if (!r.ok) toast(r.error || "Could not open Share");
  });
  $("e-cancel").addEventListener("click", cancel);
  $("e-reset").addEventListener("click", () => {
    if (!E) return;
    E.rot = 0; E.crop = { x: 0, y: 0, w: 1, h: 1 }; E.adj = zero(); E.filter = "none"; E.aspect = null; E.marks = []; E.redo = [];
    setTab(E.tab);
  });
  $("e-auto").addEventListener("click", () => { if (E) { auto(); setTab(E.tab === "crop" ? "adjust" : E.tab); toast("Auto enhanced"); } });
  document.querySelectorAll(".etabs button").forEach((b) => b.addEventListener("click", () => E && setTab(b.dataset.et)));

  // ---- geometry: the picture turned, cropped, drawn at a size
  const rdims = (w, h) => (E.rot % 2 ? [h, w] : [w, h]);
  function geometry(cv, src, sw, sh, crop, outW, outH) {
    const [rw, rh] = rdims(sw, sh);
    cv.width = outW; cv.height = outH;
    const c = cv.getContext("2d", { willReadFrequently: true });
    c.save();
    c.scale(outW / (crop.w * rw), outH / (crop.h * rh));
    c.translate(-crop.x * rw, -crop.y * rh);
    c.translate(rw / 2, rh / 2);
    c.rotate(E.rot * Math.PI / 2);
    c.drawImage(src, -sw / 2, -sh / 2, sw, sh);
    c.restore();
    return c;
  }

  // ---- pixels
  function eff() {
    const F = FILTERS.find((f) => f.id === E.filter) || {}, a = E.adj;
    return { bright: a.bright + (F.bright || 0), contrast: a.contrast + (F.contrast || 0), sat: a.sat + (F.sat || 0), warm: a.warm + (F.warm || 0),
      vig: Math.min(100, a.vig + (F.vig || 0)), gray: F.gray || 0, sepia: F.sepia || 0, fade: F.fade || 0 };
  }
  function process(data, w, h, P) {
    const gain = 1 + P.bright / 100 * 0.6, cf = 1 + P.contrast / 100 * 0.8, sf = Math.max(0, 1 + P.sat / 100) * (1 - P.gray);
    const wr = P.warm * 0.25, wg = P.warm * 0.05, wb = -P.warm * 0.25, fade = P.fade * 255, vig = P.vig / 100;
    const cx = w / 2, cy = h / 2, rmax2 = cx * cx + cy * cy;
    for (let y = 0; y < h; y++) {
      const dy2 = (y - cy) * (y - cy);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        let r = data[i] * gain, g = data[i + 1] * gain, b = data[i + 2] * gain;
        r = (r - 128) * cf + 128; g = (g - 128) * cf + 128; b = (b - 128) * cf + 128;
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        r = l + (r - l) * sf; g = l + (g - l) * sf; b = l + (b - l) * sf;
        if (P.sepia) {
          const sr = 0.393 * r + 0.769 * g + 0.189 * b, sg = 0.349 * r + 0.686 * g + 0.168 * b, sb = 0.272 * r + 0.534 * g + 0.131 * b;
          r += (sr - r) * P.sepia; g += (sg - g) * P.sepia; b += (sb - b) * P.sepia;
        }
        r += wr; g += wg; b += wb;
        if (fade) { r = r * (1 - P.fade) + fade * 0.5; g = g * (1 - P.fade) + fade * 0.5; b = b * (1 - P.fade) + fade * 0.55; }
        if (vig) { const d = ((x - cx) * (x - cx) + dy2) / rmax2, f = 1 - vig * 0.75 * d * d; r *= f; g *= f; b *= f; }
        data[i] = r < 0 ? 0 : r > 255 ? 255 : r; data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g; data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
  }

  // ---- the preview
  function fit() {
    const st = $("e-stage"), W = st.clientWidth - 24, H = st.clientHeight - 24;
    const crop = E.tab === "crop" || E.tab === "markup" ? { x: 0, y: 0, w: 1, h: 1 } : E.crop;
    const [rw, rh] = rdims(E.work.width, E.work.height);
    const cw = crop.w * rw, ch = crop.h * rh, s = Math.min(W / cw, H / ch);
    const cssW = Math.max(8, Math.round(cw * s)), cssH = Math.max(8, Math.round(ch * s));
    return { crop, cssW, cssH, left: Math.round((st.clientWidth - cssW) / 2), top: Math.round((st.clientHeight - cssH) / 2) };
  }
  function buildBase() {   // geometry once per change of turn, crop or tab; sliders only reprocess it
    const f = fit(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    const k = Math.min(dpr, 1100 / Math.max(f.cssW, f.cssH));
    const bw = Math.max(8, Math.round(f.cssW * k)), bh = Math.max(8, Math.round(f.cssH * k));
    const cv = $("e-cv");
    const tmp = document.createElement("canvas");
    const c = geometry(tmp, E.work, E.work.width, E.work.height, f.crop, bw, bh);
    E.base = c.getImageData(0, 0, bw, bh);
    cv.width = bw; cv.height = bh;
    cv.style.width = f.cssW + "px"; cv.style.height = f.cssH + "px"; cv.style.left = f.left + "px"; cv.style.top = f.top + "px";
    E.css = f;
    render();
  }
  function render(marksOnly) {
    if (!E || !E.base) return;
    if (!marksOnly || !E.proc) {
      const out = new ImageData(new Uint8ClampedArray(E.base.data), E.base.width, E.base.height);
      process(out.data, out.width, out.height, eff());
      E.proc = out;
    }
    const c = $("e-cv").getContext("2d");
    c.putImageData(E.proc, 0, 0);
    paintMarks(c, E.proc.width, E.proc.height, E.css.crop, E.live);
  }
  const renderSoon = (marksOnly) => { if (!E) return; if (!marksOnly) E.dirtyProc = true; if (E.raf) return; E.raf = requestAnimationFrame(() => { if (E) { E.raf = 0; const m = !E.dirtyProc; E.dirtyProc = false; render(m); } }); };

  // ---- markup: strokes are kept in the turned, uncropped picture (u and v from 0 to 1) and painted over the finished pixels
  function paintMarks(c, cw, ch, crop, live) {
    const list = live ? [...E.marks, live] : E.marks;
    if (!list.length) return;
    const [rw, rh] = rdims(E.nw, E.nh), k = cw / (crop.w * rw), unit = Math.min(E.nw, E.nh) * k;
    c.save();
    c.lineCap = "round"; c.lineJoin = "round";
    for (const m of list) {
      const P = m.pts.map(([u, v]) => [(u - crop.x) / crop.w * cw, (v - crop.y) / crop.h * ch]);
      c.strokeStyle = m.color; c.lineWidth = (m.tool === "marker" ? 0.031 : 0.0083) * unit; c.globalAlpha = m.tool === "marker" ? 0.38 : 1;
      c.beginPath(); c.moveTo(P[0][0], P[0][1]);
      if (P.length === 1) c.lineTo(P[0][0] + 0.1, P[0][1]);
      for (let i = 1; i < P.length - 1; i++) c.quadraticCurveTo(P[i][0], P[i][1], (P[i][0] + P[i + 1][0]) / 2, (P[i][1] + P[i + 1][1]) / 2);
      if (P.length > 1) c.lineTo(P[P.length - 1][0], P[P.length - 1][1]);
      c.stroke();
    }
    c.restore();
  }
  function drawLayer() {
    const d = $("e-draw"), f = E.css;
    d.hidden = E.tab !== "markup";
    Object.assign(d.style, { left: f.left + "px", top: f.top + "px", width: f.cssW + "px", height: f.cssH + "px" });
  }
  (() => {
    const d = $("e-draw");
    const pt = (e) => { const r = d.getBoundingClientRect(), c = E.css.crop; return [c.x + (e.clientX - r.left) / r.width * c.w, c.y + (e.clientY - r.top) / r.height * c.h]; };
    d.addEventListener("pointerdown", (e) => {
      if (!E || E.live) return;
      d.setPointerCapture(e.pointerId);
      E.live = { tool: E.tool, color: E.color, pts: [pt(e)], id: e.pointerId };
      renderSoon(true);
    });
    d.addEventListener("pointermove", (e) => {
      if (!E || !E.live || e.pointerId !== E.live.id) return;
      const ces = e.getCoalescedEvents ? e.getCoalescedEvents() : null;   // WebKitGTK may return an empty list
      for (const ce of (ces && ces.length ? ces : [e])) E.live.pts.push(pt(ce));
      renderSoon(true);
    });
    const end = (e) => {
      if (!E || !E.live || e.pointerId !== E.live.id) return;
      E.marks.push({ tool: E.live.tool, color: E.live.color, pts: E.live.pts }); E.redo = []; E.live = null;
      renderSoon(true); marksBar();
    };
    d.addEventListener("pointerup", end); d.addEventListener("pointercancel", end);
  })();
  function marksBar() {
    const u = $("e-panel").querySelector("#m-undo"), r = $("e-panel").querySelector("#m-redo");
    if (u) u.disabled = !E.marks.length; if (r) r.disabled = !E.redo.length;
  }

  // ---- panels
  function setTab(t) {
    E.tab = t;
    document.querySelectorAll(".etabs button").forEach((b) => b.classList.toggle("on", b.dataset.et === t));
    $("e-crop").hidden = t !== "crop";
    const p = $("e-panel");
    if (t === "markup") {
      p.innerHTML = `<div class="mk"><button data-tool="pen" aria-label="Pen" class="${E.tool === "pen" ? "on" : ""}">${ic("pen")}</button><button data-tool="marker" aria-label="Highlighter" class="${E.tool === "marker" ? "on" : ""}">${ic("marker")}</button><span class="sep"></span>` +
        COLORS.map((c) => `<button class="sw${c === E.color ? " on" : ""}" data-c="${c}" aria-label="Colour" style="background:${c}"></button>`).join("") +
        `<span class="sep"></span><button id="m-undo" aria-label="Undo">${ic("reset")}</button><button id="m-redo" aria-label="Redo" style="transform:scaleX(-1)">${ic("reset")}</button></div>`;
      p.querySelector(".mk").addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.tool) E.tool = b.dataset.tool;
        else if (b.dataset.c) E.color = b.dataset.c;
        else if (b.id === "m-undo" && E.marks.length) E.redo.push(E.marks.pop());
        else if (b.id === "m-redo" && E.redo.length) E.marks.push(E.redo.pop());
        p.querySelectorAll("[data-tool]").forEach((x) => x.classList.toggle("on", x.dataset.tool === E.tool));
        p.querySelectorAll("[data-c]").forEach((x) => x.classList.toggle("on", x.dataset.c === E.color));
        renderSoon(true); marksBar();
      });
      marksBar();
    } else if (t === "adjust") {
      p.innerHTML = SLIDERS.map(([k, l, lo, hi]) => `<div class="sl"><label>${l}</label><input type="range" min="${lo}" max="${hi}" value="${E.adj[k]}" data-k="${k}"><output>${E.adj[k]}</output></div>`).join("");
      const fill = (i) => { const lo = +i.min, hi = +i.max, v = (+i.value - lo) / (hi - lo) * 100, z = (0 - lo) / (hi - lo) * 100; i.style.setProperty("--a", Math.min(v, z) + "%"); i.style.setProperty("--b", Math.max(v, z) + "%"); };
      p.querySelectorAll("input").forEach((i) => { fill(i); i.addEventListener("input", () => { E.adj[i.dataset.k] = +i.value; i.nextElementSibling.textContent = i.value; fill(i); renderSoon(); }); });
    } else if (t === "filter") {
      p.innerHTML = `<div class="flt">${FILTERS.map((f) => `<button data-f="${f.id}" class="${f.id === E.filter ? "on" : ""}"><canvas width="76" height="76"></canvas>${f.name}</button>`).join("")}</div>`;
      filterThumbs();
      p.querySelector(".flt").addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        E.filter = b.dataset.f;
        p.querySelectorAll(".flt button").forEach((x) => x.classList.toggle("on", x === b));
        renderSoon();
      });
    } else {
      p.innerHTML = `<div class="asp"><button id="e-rot" aria-label="Rotate">${ic("rotate")}</button>${ASPECTS.map(([n, v], i) => `<button data-i="${i}" class="${sameAspect(v) ? "on" : ""}">${n}</button>`).join("")}</div>`;
      p.querySelector("#e-rot").style.width = "44px"; p.querySelector("#e-rot").style.padding = "0";
      p.querySelector(".asp").addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.id === "e-rot") return rotate();
        const v = ASPECTS[+b.dataset.i][1];
        E.aspect = v;
        p.querySelectorAll(".asp button[data-i]").forEach((x) => x.classList.toggle("on", x === b));
        if (v != null) fitAspect(v === "orig" ? rdims(E.nw, E.nh)[0] / rdims(E.nw, E.nh)[1] : v);
        cropBox();
      });
    }
    buildBase();
    drawLayer();
    if (t === "crop") cropBox();
  }
  const sameAspect = (v) => (v == null && E.aspect == null) || (v === E.aspect);
  function filterThumbs() {
    const src = document.createElement("canvas"), s = 76, [rw, rh] = rdims(E.work.width, E.work.height), m = Math.min(rw, rh);
    const sq = { x: (rw - m) / 2 / rw, y: (rh - m) / 2 / rh, w: m / rw, h: m / rh };
    const c = geometry(src, E.work, E.work.width, E.work.height, sq, s, s);
    const base = c.getImageData(0, 0, s, s), keep = E.filter;
    $("e-panel").querySelectorAll(".flt canvas").forEach((cv, i) => {
      E.filter = FILTERS[i].id;
      const d = new ImageData(new Uint8ClampedArray(base.data), s, s);
      const P = eff(); P.bright -= E.adj.bright; P.contrast -= E.adj.contrast; P.sat -= E.adj.sat; P.warm -= E.adj.warm; P.vig = Math.min(100, P.vig - E.adj.vig);
      process(d.data, s, s, P);
      cv.getContext("2d").putImageData(d, 0, 0);
    });
    E.filter = keep;
  }
  function rotate() {   // a quarter turn counterclockwise; the crop box and a locked ratio turn with it
    const c = E.crop;
    E.crop = { x: c.y, y: 1 - c.x - c.w, w: c.h, h: c.w };
    E.rot = (E.rot + 3) % 4;
    for (const m of [...E.marks, ...E.redo]) m.pts = m.pts.map(([u, v]) => [v, 1 - u]);
    if (typeof E.aspect === "number") E.aspect = 1 / E.aspect;
    setTab("crop");
  }

  // ---- crop box (drawn over the whole turned picture; corners and edges drag, the inside moves)
  function fitAspect(r) {   // the biggest box of ratio r (width over height in pixels) around the current centre
    const [rw, rh] = rdims(E.nw, E.nh), c = E.crop;
    let hp = Math.min(rh, rw / r), wp = hp * r;
    const w = wp / rw, h = hp / rh;
    const cx = Math.min(1 - w / 2, Math.max(w / 2, c.x + c.w / 2)), cy = Math.min(1 - h / 2, Math.max(h / 2, c.y + c.h / 2));
    E.crop = { x: cx - w / 2, y: cy - h / 2, w, h };
  }
  function cropBox() {
    const host = $("e-crop"), f = E.css;
    host.hidden = false;
    host.innerHTML = '<div class="box"></div>' + [[-1, -1, "c"], [1, -1, "c"], [-1, 1, "c"], [1, 1, "c"], [0, -1, "ey"], [0, 1, "ey"], [-1, 0, "ex"], [1, 0, "ex"]]
      .map(([x, y, k]) => `<div class="h ${k}" data-hx="${x}" data-hy="${y}"></div>`).join("");
    const box = host.firstElementChild;
    const place = () => {
      const c = E.crop, l = f.left + c.x * f.cssW, t = f.top + c.y * f.cssH, w = c.w * f.cssW, h = c.h * f.cssH;
      Object.assign(box.style, { left: l + "px", top: t + "px", width: w + "px", height: h + "px" });
      host.querySelectorAll(".h").forEach((el) => {
        const hx = +el.dataset.hx, hy = +el.dataset.hy;
        el.style.left = l + (hx < 0 ? 0 : hx > 0 ? w : w / 2) + "px"; el.style.top = t + (hy < 0 ? 0 : hy > 0 ? h : h / 2) + "px";
        el.hidden = typeof E.aspect === "number" || E.aspect === "orig" ? hx === 0 || hy === 0 : false;
      });
    };
    place();
    let d = null;
    const ratio = () => (E.aspect == null ? null : E.aspect === "orig" ? rdims(E.nw, E.nh)[0] / rdims(E.nw, E.nh)[1] : E.aspect);
    host.onpointerdown = (e) => {
      const hd = e.target.closest(".h"), onBox = e.target === box;
      if (!hd && !onBox) return;
      host.setPointerCapture(e.pointerId);
      const c = E.crop;
      d = { x: e.clientX, y: e.clientY, hx: hd ? +hd.dataset.hx : 0, hy: hd ? +hd.dataset.hy : 0, move: !hd,
        l: c.x * f.cssW, t: c.y * f.cssH, r: (c.x + c.w) * f.cssW, b: (c.y + c.h) * f.cssH };
    };
    host.onpointermove = (e) => {
      if (!d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y, W = f.cssW, H = f.cssH, MIN = 48;
      let { l, t, r, b } = d;
      if (d.move) {
        const w = r - l, h = b - t;
        l = Math.min(W - w, Math.max(0, l + dx)); t = Math.min(H - h, Math.max(0, t + dy)); r = l + w; b = t + h;
      } else {
        const q = ratio();
        if (d.hx < 0) l = Math.min(r - MIN, Math.max(0, l + dx)); else if (d.hx > 0) r = Math.max(l + MIN, Math.min(W, r + dx));
        if (d.hy < 0) t = Math.min(b - MIN, Math.max(0, t + dy)); else if (d.hy > 0) b = Math.max(t + MIN, Math.min(H, b + dy));
        if (q && d.hx && d.hy) {   // corner with a locked ratio: the width leads, the height follows
          let w = r - l, h = b - t;
          const maxW = Math.min(d.hx < 0 ? d.r : W - d.l, (d.hy < 0 ? d.b : H - d.t) * q);
          w = Math.min(Math.max(w, MIN), maxW); h = w / q;
          if (d.hx < 0) l = d.r - w; else r = d.l + w;
          if (d.hy < 0) t = d.b - h; else b = d.t + h;
        }
      }
      E.crop = { x: l / W, y: t / H, w: (r - l) / W, h: (b - t) / H };
      place();
    };
    host.onpointerup = host.onpointercancel = () => { d = null; };
  }

  // ---- Auto: levels and exposure from the picture's own histogram
  function auto() {
    const s = 160, k = Math.min(1, s / Math.max(E.work.width, E.work.height));
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(E.work.width * k)); cv.height = Math.max(1, Math.round(E.work.height * k));
    const c = cv.getContext("2d", { willReadFrequently: true });
    c.drawImage(E.work, 0, 0, cv.width, cv.height);
    const d = c.getImageData(0, 0, cv.width, cv.height).data, hist = new Uint32Array(256);
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const l = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]); hist[l]++; sum += l; n++; }
    const pct = (p) => { let a = 0; for (let i = 0; i < 256; i++) { a += hist[i]; if (a >= n * p) return i; } return 255; };
    const lo = pct(0.01), hi = pct(0.99), mean = sum / n;
    const span = Math.max(70, hi - lo);
    E.adj.contrast = Math.round(Math.max(0, Math.min(35, (255 / span - 1) * 45)));
    E.adj.bright = Math.round(Math.max(-25, Math.min(35, (118 / Math.max(30, mean) - 1) * 70)));
    E.adj.sat = Math.max(E.adj.sat, 12);
  }

  // ---- save
  $("e-done").addEventListener("click", () => {
    if (!E) return;
    if (!dirty()) return window.closeEditor();
    const canReplace = /\.(jpe?g|png)$/i.test(E.it.id);
    sheet(`<h2>Save</h2>${canReplace ? `<button class="btn" data-m="replace">Save<small>keeps the original</small></button>` : ""}<button class="btn" data-m="copy">Save as new copy</button><button class="btn" data-m="">Cancel</button>`,
      (el, close) => el.addEventListener("click", (e) => { const b = e.target.closest(".btn"); if (!b) return; close(); if (b.dataset.m) save(b.dataset.m); }));
  });
  async function render_out() {   // the edited picture at full size as a JPEG or PNG blob
    const e = E, png = /\.png$/i.test(e.it.id);
    const [rw, rh] = rdims(e.nw, e.nh), cw = e.crop.w * rw, ch = e.crop.h * rh, k = Math.min(1, 4096 / Math.max(cw, ch));
    const ow = Math.max(1, Math.round(cw * k)), oh = Math.max(1, Math.round(ch * k));
    const cv = document.createElement("canvas");
    const c = geometry(cv, e.img, e.nw, e.nh, e.crop, ow, oh);
    const id = c.getImageData(0, 0, ow, oh);
    process(id.data, ow, oh, eff());
    c.putImageData(id, 0, 0);
    paintMarks(c, ow, oh, e.crop, null);
    return new Promise((res) => cv.toBlob(res, png ? "image/png" : "image/jpeg", 0.93));
  }
  async function save(mode, quiet) {
    const e = E;
    toast("Saving...");
    await new Promise((r) => setTimeout(r, 30));   // let the toast paint
    try {
      const blob = await render_out();
      if (!blob) throw new Error("could not encode");
      const r = await fetch(`/api/photos/save?id=${enc(e.it.id)}&mode=${mode}`, { method: "POST", body: blob }).then((x) => x.json());
      if (!r.ok) throw new Error(r.error || "save failed");
      if (quiet) return true;
      window.closeEditor();
      await loadAll();
      if (mode === "copy" && r.id && typeof showItem === "function") showItem(r.id);
      toast(mode === "copy" ? "Saved a copy" : "Saved");
      return true;
    } catch (x) { toast("Could not save: " + x.message); return false; }
  }
})();
