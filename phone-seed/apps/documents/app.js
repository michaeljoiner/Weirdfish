// Documents (board #352): our PDF reader, in place of GNOME Papers. Plain modules, no build step, no network.
// The server side is shell/files.mjs: /api/files/docs (every PDF), /api/files/info (pages), /api/files/pdf (one page as
// a JPEG, pdftoppm), /api/files/docsearch (pdftotext), /api/files/docpending and the "documents-open" event (a PDF
// handed over by bin/phone-documents, the application/pdf handler), /api/files/share and /api/files/show.
// Kept in localStorage under "documents." (this origin is shared by every app): the recently opened list and the page
// each PDF was left on.
const $ = (id) => document.getElementById(id);
const { el } = PK;
const enc = encodeURIComponent;
const REC = "documents.recent", POS = "documents.pos";
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "") || d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };
const glyph = (name) => el("i", { class: "g", style: "--m:url(ic/" + name + ".png)", "aria-hidden": "true" });
const nameOf = (p) => p.split("/").pop();
const folderOf = (p) => { const d = p.replace(/^\/home\/[^/]+\/?/, "").split("/").slice(0, -1).join("/"); return d || "Home"; };
const fmtSize = (b) => b < 1024 ? b + " B" : b < 1048576 ? Math.round(b / 1024) + " KB" : (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB";
function fmtDate(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return PK.time ? PK.time(d) : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

// ---------- the list ----------
let docs = [], q = "";
function row(f, at) {
  const th = el("div", { class: "doc-th" });
  const img = el("img", { alt: "", loading: "lazy", decoding: "async" });
  img.onerror = () => { img.remove(); th.append(glyph("doc")); };
  img.src = "/api/files/thumb?path=" + enc(f.p) + "&size=192&m=" + (f.m || 0);
  th.append(img);
  const pos = load(POS, {})[f.p];
  const detail = el("div", { class: "pk-detail" }, folderOf(f.p) + (f.m ? " · " + fmtDate(f.m) : "") + (f.s ? " · " + fmtSize(f.s) : ""));
  const main = el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: nameOf(f.p) }), detail);
  if (at && pos && pos.page > 1) main.append(el("div", { class: "pk-detail doc-at", text: "Page " + pos.page + (pos.pages ? " of " + pos.pages : "") }));
  const r = el("button", { class: "pk-row pk-chev doc-row", type: "button", onclick: () => openDoc(f.p) }, th, main);
  PK.longPress(r, () => rowMenu(f), { haptic: "click" });
  return r;
}
function rowMenu(f) {
  PK.actions(nameOf(f.p), [
    { label: "Open", run: () => openDoc(f.p) },
    { label: "Share", run: () => shareDoc(f.p) },
    { label: "Show in Files", run: () => showInFiles(f.p) },
    ...(load(REC, []).some((x) => x.p === f.p) ? [{ label: "Remove from Recently opened", run: () => { store(REC, load(REC, []).filter((x) => x.p !== f.p)); draw(); } }] : []),
  ]);
}
function draw() {
  const known = new Map(docs.map((f) => [f.p, f]));
  const rec = load(REC, []).filter((x) => known.has(x.p)).slice(0, 6);
  const t = q.trim().toLowerCase();
  const match = (f) => !t || nameOf(f.p).toLowerCase().includes(t) || folderOf(f.p).toLowerCase().includes(t);
  const all = docs.filter(match);
  const showRec = !t && rec.length > 0;
  $("loading").hidden = true;
  $("empty").hidden = docs.length > 0;
  $("none").hidden = !(docs.length && t && !all.length);
  $("recent-h").hidden = $("recent").hidden = !showRec;
  $("all-h").hidden = $("list").hidden = !all.length;
  $("all-h").textContent = t ? "Results" : "All PDFs";
  $("recent").replaceChildren(...(showRec ? rec.map((x) => row(known.get(x.p), true)) : []));
  $("list").replaceChildren(...all.slice(0, 300).map((f) => row(f, false)));
}
async function loadDocs() {
  try { const r = await PK.api("/api/files/docs"); docs = r.files || []; }
  catch (e) { if (!docs.length) { $("loading").hidden = true; $("empty").hidden = false; } return; }
  draw();
}
$("q").addEventListener("input", () => { q = $("q").value; $("q-x").hidden = !q; draw(); });
$("q-x").addEventListener("click", () => { $("q").value = q = ""; $("q-x").hidden = true; draw(); $("q").focus(); });

async function shareDoc(p) {
  try { await PK.api("/api/files/share", { body: { paths: [p] } }); } catch (e) { PK.toast("Could not share: " + e.message); }
}
async function showInFiles(p) {
  try { await PK.api("/api/files/show", { body: { path: p } }); } catch (e) { PK.toast("Could not open Files: " + e.message); }
}

// ---------- the reader ----------
let reader = null;   // {path, pop, goTo}
function remember(p, page, pages) {
  const pos = load(POS, {});
  pos[p] = { page, pages, at: Date.now() };
  const keys = Object.keys(pos);
  if (keys.length > 200) for (const k of keys.sort((a, b) => pos[a].at - pos[b].at).slice(0, keys.length - 200)) delete pos[k];
  store(POS, pos);
}
function addRecent(p) {
  store(REC, [{ p, at: Date.now() }, ...load(REC, []).filter((x) => x.p !== p)].slice(0, 12));
}

async function openDoc(p, page) {
  if (reader && reader.path === p) { if (page) reader.goTo(page); return; }
  if (reader) reader.pop();
  addRecent(p);
  const scr = el("div", { class: "rd", "data-screen": nameOf(p) });
  const sc = el("div", { class: "rd-scroll" });
  const inner = el("div", { class: "rd-in" });
  const num = el("button", { class: "rd-num", type: "button", "aria-label": "Go to page", text: "" });
  const more = el("button", { class: "pk-ib", type: "button", "aria-label": "More" }, glyph("more"));
  const find = el("button", { class: "pk-ib", type: "button", "aria-label": "Search in this PDF" }, glyph("search"));
  const share = el("button", { class: "pk-ib", type: "button", "aria-label": "Share", onclick: () => shareDoc(p) }, glyph("share"));
  const hdr = el("header", { class: "pk-header" }, el("div", { class: "pk-nav" },
    el("button", { class: "pk-back", type: "button", text: "Documents", onclick: () => PK.back() }),
    el("span", { class: "pk-nav-title", text: nameOf(p).replace(/\.pdf$/i, "") }), find, share, more));
  sc.append(inner);
  scr.append(hdr, sc, num);
  const pop = PK.push(scr, { onPop: () => { stop(); if (reader && reader.path === p) reader = null; draw(); } });
  const self = { path: p, pop, goTo: () => {} };
  reader = self;

  const info = await PK.api("/api/files/info?path=" + enc(p)).catch((e) => ({ ok: false, error: e.message }));
  if (reader !== self) return;
  const pages = info.ok && info.pages ? Math.min(info.pages, 2000) : 0;
  if (!pages) { inner.append(el("div", { class: "rd-msg", text: info.error ? "This PDF cannot be opened: " + info.error : "This PDF cannot be opened." })); num.hidden = true; return; }
  if (info.title && !/^(untitled|microsoft word|\s*)$/i.test(info.title)) hdr.querySelector(".pk-nav-title").textContent = info.title;

  // Layout: each page is a box with the page's shape (the first page's until its own image says otherwise), so
  // scrolling and the page counter work before any image has loaded. zoom 1 = the screen's width.
  let zoom = 1, ratio = 0.707, cur = 1;
  const dpr = window.devicePixelRatio || 1;
  const boxes = [];
  const width = () => Math.round(sc.clientWidth * zoom);
  const want = () => Math.min(2400, Math.ceil(width() * dpr / 200) * 200);   // in steps, so the server cache hits
  function setSrc(pg) {
    const w = want();
    let img = pg.firstChild;
    if (img && +img.dataset.w >= w) return;
    const fresh = el("img", { alt: "", decoding: "async" });
    fresh.dataset.w = w;
    fresh.onload = () => {
      const r = fresh.naturalWidth / fresh.naturalHeight;
      if (!pg.dataset.r) { pg.dataset.r = r; pg.style.aspectRatio = String(r); }
      if (pg.dataset.n === "1" && Math.abs(r - ratio) > 0.01) { ratio = r; for (const b of boxes) if (!b.dataset.r) b.style.aspectRatio = String(r); }
      if (img && img.isConnected) img.replaceWith(fresh); else if (!pg.firstChild) pg.append(fresh);
      img = fresh;
    };
    fresh.onerror = () => { if (!pg.firstChild) pg.append(el("div", { class: "rd-msg", text: "Page " + pg.dataset.n + " could not be drawn." })); };
    fresh.src = "/api/files/pdf?path=" + enc(p) + "&page=" + pg.dataset.n + "&w=" + w;
  }
  // near pages get an image, far ones drop theirs (a long PDF read to the end would hold hundreds of decoded pages)
  const near = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) setSrc(e.target); }, { root: sc, rootMargin: "800px 400px" });
  const far = new IntersectionObserver((es) => { for (const e of es) if (!e.isIntersecting && e.target.firstChild) e.target.textContent = ""; }, { root: sc, rootMargin: "5000px 3000px" });
  for (let n = 1; n <= pages; n++) {
    const pg = el("div", { class: "pg" });
    pg.dataset.n = n; pg.style.aspectRatio = String(ratio);
    boxes.push(pg); inner.append(pg); near.observe(pg); far.observe(pg);
  }
  const layout = () => { inner.style.width = width() + "px"; };
  layout();

  // the page under the middle of the view (binary search on offsetTop, once per frame)
  let numQ = 0, saveT = 0;
  const pageAt = () => {
    const mid = sc.scrollTop + sc.clientHeight / 2;
    let lo = 0, hi = boxes.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (boxes[m].offsetTop + boxes[m].offsetHeight > mid) hi = m; else lo = m + 1; }
    return lo + 1;
  };
  const showNum = () => { cur = pageAt(); num.textContent = cur + " of " + pages; };
  sc.addEventListener("scroll", () => {
    if (!numQ) numQ = requestAnimationFrame(() => { numQ = 0; showNum(); });
    clearTimeout(saveT); saveT = setTimeout(() => remember(p, cur, pages), 400);
  }, { passive: true });
  function goTo(n, mark) {
    n = Math.max(1, Math.min(pages, n | 0));
    const b = boxes[n - 1];
    sc.scrollTop = b.offsetTop - 8;
    showNum(); remember(p, n, pages);
    if (mark) { b.classList.add("hit"); setTimeout(() => b.classList.remove("hit"), 1600); }
  }
  self.goTo = (n) => goTo(n, true);
  const start = page || (load(POS, {})[p] || {}).page || 1;
  requestAnimationFrame(() => { goTo(start); showNum(); });

  // zoom around a point of the view (cx, cy): pinch with two fingers, or double tap (1x and 2.5x)
  function zoomTo(z, cx, cy) {
    z = Math.max(1, Math.min(4, z));
    const fx = (sc.scrollLeft + cx) / inner.offsetWidth, fy = (sc.scrollTop + cy) / inner.offsetHeight;
    zoom = z; layout();
    sc.scrollLeft = fx * inner.offsetWidth - cx; sc.scrollTop = fy * inner.offsetHeight - cy;
    for (const b of boxes) if (b.firstChild && b.firstChild.tagName === "IMG") setSrc(b);
    showNum();
  }
  let pinch = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  sc.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 2) return;
    const r = sc.getBoundingClientRect();
    const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
    pinch = { d: dist(e.touches), cx, cy, s: 1 };
    inner.style.transformOrigin = (sc.scrollLeft + cx) + "px " + (sc.scrollTop + cy) + "px";
  }, { passive: true });
  sc.addEventListener("touchmove", (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    pinch.s = Math.max(1 / zoom, Math.min(4 / zoom, dist(e.touches) / pinch.d));
    inner.style.transform = "scale(" + pinch.s + ")";
  }, { passive: false });
  const endPinch = () => {
    if (!pinch) return;
    const { s, cx, cy } = pinch; pinch = null;
    inner.style.transform = ""; inner.style.transformOrigin = "";
    if (Math.abs(s - 1) > 0.02) zoomTo(zoom * s, cx, cy);
  };
  sc.addEventListener("touchend", (e) => { if (e.touches.length < 2) endPinch(); }, { passive: true });
  sc.addEventListener("touchcancel", endPinch, { passive: true });
  // one tap shows or hides the bars; two quick taps zoom
  let tapT = 0, lastTap = 0;
  sc.addEventListener("click", (e) => {
    const now = Date.now();
    if (now - lastTap < 300) {
      clearTimeout(tapT); lastTap = 0;
      const r = sc.getBoundingClientRect();
      zoomTo(zoom > 1.05 ? 1 : 2.5, e.clientX - r.left, e.clientY - r.top);
      PK.haptic("click");
      return;
    }
    lastTap = now;
    tapT = setTimeout(() => { scr.classList.toggle("bare"); }, 300);
  });

  async function askPage() {
    const v = await PK.prompt("Go to page", { value: String(cur), placeholder: "1 to " + pages, ok: "Go", type: "number" });
    if (v == null) return;
    const n = parseInt(v, 10);
    if (!(n >= 1 && n <= pages)) { PK.toast("Pick a page from 1 to " + pages); return; }
    goTo(n, true);
  }
  num.onclick = askPage;
  find.onclick = () => searchIn(p, goTo);
  more.onclick = () => PK.actions(nameOf(p), [
    { label: "Go to page (" + cur + " of " + pages + ")", run: askPage },
    { label: "Search in this PDF", run: () => searchIn(p, goTo) },
    { label: zoom > 1.05 ? "Fit width" : "Zoom in", run: () => zoomTo(zoom > 1.05 ? 1 : 2, sc.clientWidth / 2, sc.clientHeight / 2) },
    { label: "Share", run: () => shareDoc(p) },
    { label: "Show in Files", run: () => showInFiles(p) },
  ]);
  const onResize = () => { layout(); showNum(); };
  window.addEventListener("resize", onResize);
  function stop() { near.disconnect(); far.disconnect(); cancelAnimationFrame(numQ); clearTimeout(saveT); clearTimeout(tapT); window.removeEventListener("resize", onResize); remember(p, cur, pages); }
}

// search inside one PDF: a sheet with the field and the hits, a tap goes to that page
function searchIn(p, goTo) {
  const input = el("input", { type: "search", placeholder: "Find in this PDF", autocomplete: "off", enterkeyhint: "search" });
  const note = el("div", { class: "hits-note" });
  const list = el("div", { class: "pk-group hits-list", hidden: true });
  const s = PK.sheet({ title: "Search", body: el("div", {}, el("label", { class: "pk-search" }, input), note, list) });
  let seq = 0;
  async function run() {
    const t = input.value.trim();
    if (!t) return;
    const my = ++seq;
    note.textContent = "Searching..."; list.hidden = true;
    let r;
    try { r = await PK.api("/api/files/docsearch?path=" + enc(p) + "&q=" + enc(t)); } catch (e) { if (my === seq) note.textContent = e.message; return; }
    if (my !== seq) return;
    if (!r.hasText) { note.textContent = "This PDF has no text to search (it is made of scanned images)."; return; }
    note.textContent = r.total ? r.total + (r.total === 1 ? " match" : " matches") + (r.total > r.results.length ? ", the first " + r.results.length + " shown" : "") : "No matches.";
    list.replaceChildren(...r.results.map((h) => el("button", { class: "pk-row hit-row", type: "button", onclick: () => { s.close(); goTo(h.page, true); } },
      el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: "Page " + h.page }),
        el("div", { class: "pk-detail" }, h.before, el("b", { text: h.match }), h.after)))));
    list.hidden = !r.results.length;
  }
  let typeT = 0;
  input.addEventListener("input", () => { clearTimeout(typeT); if (input.value.trim().length >= 2) typeT = setTimeout(run, 350); });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); clearTimeout(typeT); input.blur(); run(); } });
  setTimeout(() => input.focus(), 250);
}

// ---------- a PDF handed over by the system (Files, a download, a share): phone-documents ----------
let lastOpen = 0;
function onEvent(ev) {
  if (ev.type === "documents-open" && ev.at && ev.at !== lastOpen) { lastOpen = ev.at; openDoc(ev.path); }
  else if (ev.type === "files" && !document.hidden && !reader) loadDocs();
}
try {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
} catch { /* no events */ }
document.addEventListener("visibilitychange", () => { if (!document.hidden && !reader) loadDocs(); });

(async () => {
  PK.collapse($("hdr"), $("home"));
  await loadDocs();
  try {
    const r = await PK.api("/api/files/docpending");
    if (r.path && r.at && r.at !== lastOpen) { lastOpen = r.at; openDoc(r.path); }
  } catch { /* nothing handed over */ }
})();
