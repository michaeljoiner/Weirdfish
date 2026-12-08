"use strict";
// Files: Recents, Browse, Clean, folder screens, previews. Back end: shell/files.mjs (docs/APPS.md, "Files app").
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
// Every call has a timeout (the kit's PK.api) and answers {ok:false, error} instead of throwing.
const api = (p, body, ms) => PK.api(p, { body, timeout: ms || 20000 }).catch((e) => ({ ok: false, error: e.message || "The phone did not answer" }));
const fileUrl = (p) => "/api/files/file?path=" + enc(p);
const thumbUrl = (p, n) => "/api/files/thumb?size=" + n + "&path=" + enc(p);

// WebKitGTK follows every touch tap with an emulated mouse press 20 to 40 ms later (see apps/photos/app.js).
// Mouse pointer events within 500 ms of a touch are dropped; a click on the same target within 450 ms of the last one too.
let touchAt = -1e9;
for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
  if (e.pointerType === "touch") touchAt = performance.now();
  else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
}, true);
let lastClick = { t: 0, el: null };
window.addEventListener("click", (e) => {
  const now = performance.now();
  if (now - lastClick.t < 450 && lastClick.el === e.target) { e.stopImmediatePropagation(); e.preventDefault(); return; }
  lastClick = { t: now, el: e.target };
}, true);

const P = (d) => `<svg viewBox="0 0 24 24">${d}</svg>`;
const ICON = {
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  file: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/>',
  image: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M5 18l5-5 3 3 2-2 4 4"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 11l5-3v8l-5-3z"/>',
  audio: '<path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2.2"/><circle cx="17" cy="16" r="2.2"/>',
  pdf: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 14h6M9 17h6M9 11h2"/>',
  archive: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 3v7M10 6h2M12 8h2M10 10h2M12 12h2"/><rect x="10" y="14" width="4" height="4" rx="1"/>',
  text: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 12h6M9 15h6M9 18h4"/>',
  doc: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5M9 13h6M9 16h6"/>',
  apk: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M10 7h4M12 17v.01"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  chev: '<path d="M9 5l7 7-7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.2"/><rect x="13" y="4" width="7" height="7" rx="1.2"/><rect x="4" y="13" width="7" height="7" rx="1.2"/><rect x="13" y="13" width="7" height="7" rx="1.2"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  more: '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>',
  share: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
  move: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><path d="M9 14h7M13 11l3 3-3 3"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/>',
  restore: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>',
  pin: '<path d="M12 17v5M8 3h8l-1 6 3 4H6l3-4z"/>',
  newf: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><path d="M12 11v6M9 14h6"/>',
  zip: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 3v9M10 6h2M12 8h2"/>',
  open: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  dup: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V6a2 2 0 012-2h10"/>',
  sort: '<path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/>',
  select: '<circle cx="12" cy="12" r="8"/><path d="M8 12l3 3 5-6"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  usb: '<rect x="5" y="9" width="14" height="10" rx="2"/><path d="M9 9V5h6v4M10 13h.01M14 13h.01"/>',
  dl: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  music: '<path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2.2"/><circle cx="17" cy="16" r="2.2"/>',
  desktop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  broom: '<path d="M14 4l6 6M4 20l8-8M10 10l4 4-7 7H3v-4z"/>',
  big: '<path d="M4 18V8l4-4h12v14z"/><path d="M8 4v4H4M9 13h7"/>',
  dupes: '<rect x="8" y="8" width="12" height="12" rx="2"/><rect x="4" y="4" width="12" height="12" rx="2"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  zoom: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4M8.5 11h5M11 8.5v5"/>',
};
const ic = (n) => P(ICON[n] || ICON.file);
const iconOf = (it) => (it.d ? "folder" : ICON[it.k] ? it.k : "file");

// ---------------------------------------------------------------- helpers
function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, html, fn, label) { const b = h("button", cls); b.innerHTML = html; if (fn) b.onclick = fn; if (label) b.setAttribute("aria-label", label); return b; }
function fmtSize(n) {
  if (!n && n !== 0) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1000 && i < 4) { v /= 1000; i++; }
  return (i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)) + " " + u[i];
}
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(m, full) {
  if (!m) return "";
  const d = new Date(m), n = new Date();
  const time = PK.time(d);
  if (d.toDateString() === n.toDateString()) return full ? "Today, " + time : time;
  const y = new Date(n - 864e5);
  if (d.toDateString() === y.toDateString()) return full ? "Yesterday, " + time : "Yesterday";
  const s = MON[d.getMonth()] + " " + d.getDate() + (d.getFullYear() !== n.getFullYear() ? ", " + d.getFullYear() : "");
  return full ? s + ", " + time : s;
}
function dayGroup(m) {
  const d = new Date(m), n = new Date();
  const days = Math.floor((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  return MON[d.getMonth()] + " " + d.getFullYear();
}
const KIND_NAME = { folder: "Folder", image: "Image", video: "Video", audio: "Audio", pdf: "PDF document", archive: "Archive", text: "Text", doc: "Document", apk: "Android app", file: "File" };
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const join = (d, n) => (d.endsWith("/") ? d : d + "/") + n;
const extOf = (n) => { const i = n.lastIndexOf("."); return i > 0 ? n.slice(i + 1).toUpperCase().slice(0, 4) : ""; };

// Plain toasts are the kit's; a toast with an action (Undo, Open) is #toast, the same look plus a button.
let toastT = 0;
function toast(text, label, fn) {
  const t = $("toast");
  clearTimeout(toastT);
  if (!label) { t.classList.remove("pk-open"); PK.toast(text, 2800); return; }
  const kit = document.querySelector(".pk-toast:not(.f-act)");
  if (kit) kit.classList.remove("pk-open");
  t.textContent = "";
  t.append(h("span", "", text), btn("", label, () => { t.classList.remove("pk-open"); fn(); }));
  t.classList.add("pk-open");
  toastT = setTimeout(() => t.classList.remove("pk-open"), 6000);
}
function report(r, verb) {
  if (!r.ok && r.error) { toast(r.error); return false; }
  if (r.failed && r.failed.length) toast((r.done ? verb + " " + plural(r.done, "item") + "; " : "") + r.failed[0].name + ": " + r.failed[0].error);
  return true;
}

// ---------------------------------------------------------------- sheets and dialogs
// Kit bottom sheets (PK.sheet): swipe down, backdrop tap or Back close them.
function rowBtn(cls, icon, label, note, fn) {
  const b = btn("pk-row " + cls, icon ? ic(icon) : "", fn);
  const m = h("div", "pk-main"); m.append(h("div", "pk-label", label)); b.append(m);
  if (note) b.append(h("span", "pk-value", note));
  return b;
}
function actions(title, list) {
  const g = h("div", "pk-group");
  const s = PK.sheet({ title: title || "", body: g });
  for (const a of list) if (a) g.append(rowBtn(a.red ? "pk-danger" : "", a.icon || "file", a.label, a.note, () => { s.close(); a.fn(); }));
  return s;
}
function prompt(title, value, ok, sel) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    const inp = h("input", "f-input"); inp.type = "text"; inp.value = value || ""; inp.autocapitalize = "off"; inp.spellcheck = false;
    const two = h("div", "f-two"), body = h("div");
    body.append(inp, two);
    const s = PK.sheet({ title, body, onClose: () => fin(null) });
    const go = () => { const v = inp.value.trim(); if (!v) return; fin(v); s.close(); };
    two.append(btn("pk-btn", "Cancel", () => s.close()), btn("pk-btn pk-primary", ok || "OK", go));
    inp.onkeydown = (e) => { if (e.key === "Enter") go(); };
    setTimeout(() => { inp.focus(); if (sel) { const i = (value || "").lastIndexOf("."); inp.setSelectionRange(0, i > 0 ? i : (value || "").length); } else inp.select(); }, 300);
  });
}
const confirmBox = (title, text, ok, red) => PK.confirm(title, { ok, danger: !!red, detail: text || "" });

// ---------------------------------------------------------------- state
let roots = null, prefs = { sort: "name", dir: "asc", view: "list", hidden: false }, favs = [];
let basicsP = null;
function loadBasics() {   // one request at a time, shared by whoever asks
  if (!basicsP) basicsP = (async () => {
    const [r, s] = await Promise.all([api("/api/files/roots"), api("/api/files/state")]);
    if (r.ok) roots = r;
    if (s.ok) { prefs = s.prefs; favs = s.favorites; }
  })().finally(() => { basicsP = null; });
  return basicsP;
}
function savePrefs(p) { Object.assign(prefs, p); api("/api/files/prefs", p); }
const normItem = (dir, e) => ({ p: join(dir, e.n), n: e.n, d: e.d, s: e.s, m: e.m, k: e.k, l: e.l, c: e.c });
function sortItems(items) {
  const dir = prefs.dir === "desc" ? -1 : 1, by = prefs.sort;
  const nat = (a, b) => a.n.localeCompare(b.n, undefined, { numeric: true, sensitivity: "base" });
  return items.slice().sort((a, b) => {
    if (a.d !== b.d) return a.d ? -1 : 1;
    let r = 0;
    if (by === "date") r = a.m - b.m; else if (by === "size") r = a.s - b.s;
    else if (by === "kind") r = (a.n.split(".").pop() || "").localeCompare(b.n.split(".").pop() || "");
    return (r || nat(a, b)) * dir;
  });
}

// ---------------------------------------------------------------- selection
const sel = { on: false, set: new Set(), ctx: null, unBack: null, screen: null };
// A screen's list is rebuilt with a new ctx on every load (coming back to the app, a refresh, a search, a sort). The
// selection belonged to the old ctx: the bar kept "3 items selected", no row showed a tick and Trash took the three
// files nobody could see (#149). It now follows its screen's current ctx and keeps only paths that are still listed.
function adoptSel(ctx) {
  const have = new Set(ctx.items.map((i) => i.p));
  for (const p of [...sel.set]) if (!have.has(p)) sel.set.delete(p);
  sel.ctx = ctx;
  if (ctx.els) for (const [p, b] of ctx.els) b.classList.toggle("sel", sel.set.has(p));
}
function syncSel() {
  if (sel.on && sel.screen && sel.screen.ctx && sel.screen.ctx !== sel.ctx) { adoptSel(sel.screen.ctx); drawSelbar(); }
}
const io = new IntersectionObserver((es) => {
  for (const e of es) if (e.isIntersecting) {
    const img = e.target; io.unobserve(img);
    img.onload = () => img.classList.add("in");
    img.onerror = () => img.remove();
    img.src = img.dataset.src;
  }
}, { rootMargin: "300px 0px" });
function thumbBox(it, cls) {
  const t = h("div", "th");
  t.innerHTML = ic(iconOf(it));
  if (!it.d && it.k !== "file" && !["archive", "text", "doc", "apk"].includes(it.k)) {
    const img = h("img"); img.alt = ""; img.draggable = false;
    img.dataset.src = thumbUrl(it.p, cls === "tl" ? 256 : 128);
    t.append(img); io.observe(img);
  }
  if (!it.d && ["archive", "text", "doc", "apk", "file", "pdf", "audio"].includes(it.k) && extOf(it.n)) t.append(h("small", "", extOf(it.n)));
  return t;
}
function subOf(it, ctx) {
  if (it.sub) return it.sub;
  if (it.d) return (it.c != null ? plural(it.c, "item") : "Folder") + (it.m ? " · " + fmtDate(it.m) : "");
  return fmtSize(it.s) + (it.m ? " · " + fmtDate(it.m) : "");
}
// A list or grid of items in container el. ctx: {items, view, onOpen(it, ctx), actions:"std"|"trash"|"clean", els:Map}
function renderItems(el, ctx) {
  el.textContent = "";
  ctx.els = new Map();
  ctx.byPath = new Map(ctx.items.map((i) => [i.p, i]));
  const adopt = sel.on && sel.screen && sel.screen.ctx === ctx && sel.ctx !== ctx;
  if (adopt) adoptSel(ctx);
  const grid = ctx.view === "grid";
  let box = el;
  const mk = (it) => {
    const b = h("button", (grid ? "tl" : "rw") + " k-" + (it.d ? "folder" : it.k));
    b.append(thumbBox(it, grid ? "tl" : "rw"));
    const tx = h("div", "tx");
    tx.append(h("div", "nm", it.n), h("div", "sb", subOf(it, ctx)));
    b.append(tx);
    const ck = h("div", "ck"); ck.innerHTML = ic("check");
    b.append(ck);
    if (!grid && it.d) { const c = h("div", "chev"); c.innerHTML = ic("chev"); b.append(c); }
    if (sel.on && sel.ctx === ctx && sel.set.has(it.p)) b.classList.add("sel");
    wireRow(b, it, ctx);
    ctx.els.set(it.p, b);
    return b;
  };
  const addAll = (parent, items) => {
    if (grid) { const g = h("div", "grid"); for (const it of items) g.append(mk(it)); parent.append(g); }
    else { const r = h("div", "rows"); for (const it of items) r.append(mk(it)); parent.append(r); }
  };
  if (ctx.groups) {
    for (const g of ctx.groups) {
      el.append(h("div", "pk-section-h", g.title));
      addAll(el, g.items);
    }
  } else addAll(box, ctx.items);
  if (adopt) drawSelbar();
}
function wireRow(b, it, ctx) {
  PK.longPress(b, () => { if (ctx.actions) { if (!sel.on || sel.ctx !== ctx) startSelect(ctx); toggleSel(it.p, ctx); PK.haptic("click"); } });
  b.addEventListener("contextmenu", (e) => e.preventDefault());
  b.addEventListener("click", () => {
    if (sel.on && sel.ctx === ctx) toggleSel(it.p, ctx);
    else ctx.onOpen(it, ctx);
  });
}
function startSelect(ctx) {
  sel.on = true; sel.ctx = ctx; sel.set.clear();
  sel.screen = screens.find((s) => s.ctx === ctx) || null;
  if (!sel.unBack) sel.unBack = PK.onBack(() => endSelect());
  document.body.classList.add("selecting");
  drawSelbar();
}
function toggleSel(p, ctx) {
  if (sel.set.has(p)) sel.set.delete(p); else sel.set.add(p);
  const b = ctx.els.get(p);
  if (b) b.classList.toggle("sel", sel.set.has(p));
  drawSelbar();
}
function endSelect() {
  if (sel.unBack) { sel.unBack(); sel.unBack = null; }
  if (!sel.on) return;
  sel.on = false; sel.set.clear();
  if (sel.ctx && sel.ctx.els) for (const b of sel.ctx.els.values()) b.classList.remove("sel");
  sel.ctx = null; sel.screen = null;
  document.body.classList.remove("selecting");
  $("selbar").hidden = true;
}
function selItems() { syncSel(); return sel.ctx ? [...sel.set].map((p) => sel.ctx.byPath.get(p)).filter(Boolean) : []; }
function drawSelbar() {
  const bar = $("selbar"), items = selItems(), ctx = sel.ctx, n = items.length;   // selItems first: it may move sel.ctx
  bar.hidden = false;
  bar.textContent = "";
  const top = h("div", "top");
  top.append(btn("", "Done", endSelect), h("div", "grow center", n ? plural(n, "item") + " selected" : "Select items"));
  top.lastChild.style.textAlign = "center";
  const all = ctx.items.length === n;
  top.append(btn("", all ? "None" : "All", () => {
    sel.set = all ? new Set() : new Set(ctx.items.map((i) => i.p));
    for (const [p, b] of ctx.els) b.classList.toggle("sel", sel.set.has(p));
    drawSelbar();
  }));
  const acts = h("div", "acts");
  const add = (icon, label, fn, red, off) => { const b = btn(red ? "red" : "", ic(icon), fn); b.append(h("span", "", label)); b.disabled = !!off || !n; acts.append(b); };
  if (ctx.actions === "trash") {
    add("restore", "Restore", () => trashRestore(items));
    add("trash", "Delete", () => trashPurge(items), true);
  } else if (ctx.actions === "clean") {
    add("trash", "Move to trash", () => doTrash(items), true);
  } else {
    const onlyFiles = true;
    add("share", "Share", () => doShare(items), false, !onlyFiles);
    add("copy", "Copy", () => pickFolder("Copy", items, "copy"));
    add("move", "Move", () => pickFolder("Move", items, "move"));
    add("trash", "Trash", () => doTrash(items), true);
    add("more", "More", () => moreMenu(items));
  }
  bar.append(top, acts);
}

// ---------------------------------------------------------------- operations
async function afterChange() { await refreshTop(); if (tabCur === "recents") loadRecents(); if (tabCur === "clean") loadClean(); }
async function doTrash(items) {
  if (!items.length) return;
  const names = items.length === 1 ? '"' + items[0].n + '"' : plural(items.length, "item");
  const paths = items.map((i) => i.p);
  endSelect();
  const r = await api("/api/files/trash", { paths });
  if (!report(r, "Moved")) return;
  if (r.done) toast(names + " moved to Trash", "Undo", async () => {
    const t = await api("/api/files/trash");
    const want = new Set(r.paths);
    const ids = (t.items || []).filter((i) => want.has(i.orig)).map((i) => i.id);
    const u = await api("/api/files/restore", { ids });
    report(u, "Restored"); afterChange();
  });
  closePreviewIfGone();
  afterChange();
}
async function doShare(items) {
  if (!items.length) return;
  const r = await api("/api/files/share", { paths: items.map((i) => i.p) });
  if (!r.ok) toast(r.error || "Could not open the share sheet");
}
async function doRename(it) {
  const name = await prompt("Rename", it.n, "Rename", true);
  if (!name || name === it.n) return;
  const r = await api("/api/files/rename", { path: it.p, name });
  if (!r.ok) { toast(r.error); return; }
  endSelect(); afterChange();
}
async function doDup(items) {
  const r = await api("/api/files/duplicate", { paths: items.map((i) => i.p) }, 600000);
  if (report(r, "Duplicated")) { endSelect(); toast(plural(r.done, "item") + " duplicated"); afterChange(); }
}
async function doZip(items) {
  toast("Compressing…");
  const r = await api("/api/files/compress", { paths: items.map((i) => i.p) }, 600000);
  if (!r.ok) { toast(r.error); return; }
  endSelect(); toast("Created " + baseName(r.path)); afterChange();
}
async function doExtract(it) {
  toast("Extracting…");
  const r = await api("/api/files/extract", { path: it.p }, 600000);
  if (!r.ok) { toast(r.error); return; }
  endSelect(); closePreview();
  toast("Extracted to " + baseName(r.path), "Open", () => openFolder(r.path)); afterChange();
}
async function togglePin(it) {
  const on = !favs.some((f) => f.path === it.p);
  const r = await api("/api/files/favorite", { path: it.p, on });
  if (!r.ok) { toast(r.error); return; }
  const s = await api("/api/files/state");
  if (s.ok) favs = s.favorites;
  toast(on ? "Added to favorites" : "Removed from favorites");
  if (tabCur === "browse") drawBrowse();
}
async function doOpen(it) {
  const r = await api("/api/files/open", { path: it.p });
  if (!r.ok) toast(r.error || "Could not open");
}
async function openWithMenu(it) {
  const r = await api("/api/files/openwith?path=" + enc(it.p));
  const list = (r.apps || []).map((a) => ({ icon: "open", label: a.name, fn: async () => { const x = await api("/api/files/openwith", { path: it.p, app: a.id }); if (!x.ok) toast(x.error); } }));
  if (!list.length) { toast("No app on this phone opens this kind of file"); return; }
  actions("Open " + it.n + " with", list);
}
function moreMenu(items) {
  const one = items.length === 1 ? items[0] : null;
  actions(one ? one.n : plural(items.length, "item"), [
    one && { icon: "edit", label: "Rename", fn: () => doRename(one) },
    { icon: "dup", label: "Duplicate", fn: () => doDup(items) },
    { icon: "zip", label: "Compress to ZIP", fn: () => doZip(items) },
    one && one.k === "archive" && { icon: "archive", label: "Extract here", fn: () => doExtract(one) },
    one && !one.d && { icon: "open", label: "Open with…", fn: () => openWithMenu(one) },
    one && one.d && { icon: "pin", label: favs.some((f) => f.path === one.p) ? "Remove from favorites" : "Add to favorites", fn: () => togglePin(one) },
    one && { icon: "info", label: "Get info", fn: () => showInfo(one) },
  ]);
}
async function trashRestore(items) {
  const r = await api("/api/files/restore", { ids: items.map((i) => i.id) });
  if (report(r, "Restored")) { endSelect(); if (r.done) toast(plural(r.done, "item") + " restored"); refreshTop(); }
}
async function trashPurge(items) {
  const ok = await confirmBox("Delete forever?", items.length === 1 ? "\"" + items[0].n + "\" will be gone for good." : plural(items.length, "item") + " will be gone for good.", "Delete", true);
  if (!ok) return;
  const r = await api("/api/files/purge", { ids: items.map((i) => i.id) });
  if (report(r, "Deleted")) { endSelect(); refreshTop(); }
}

// ---------------------------------------------------------------- screens (folders, Trash, clean-up lists)
// Pushed screens slide in from the right (PK.push); Back, the back button and the edge swipe pop them.
const screens = [];   // {el, kind, path, name, load(), ctx, title, pop}
function pushScreen(s) {
  const el = h("section", "f-screen");
  s.el = el;
  $("screens").append(el);
  const prev = screens[screens.length - 1];
  s.backLabel = prev ? prev.name : TABS[tabCur][1];
  screens.push(s);
  endSelect();
  s.build();
  const ld = s.load;
  s.load = async (...a) => { const v = await ld(...a); syncSel(); return v; };   // an empty reload drops the selection too
  s.pop = PK.push(el, { onPop: () => {
    const i = screens.indexOf(s);
    if (i >= 0) screens.splice(i, 1);
    if (s.sf) s.sf.drop();
    endSelect();
    topChanged();
  } });
  s.load();
}
let topQ = false;
function topChanged() {   // after one or more pops: the screen now on top refreshes once
  if (topQ) return;
  topQ = true;
  queueMicrotask(() => {
    topQ = false;
    const t = screens[screens.length - 1];
    if (t && (t.kind !== "folder" || t.lazy || t.stale)) { t.lazy = false; t.load(); }
    syncBar();
  });
}
function popScreen() { const s = screens[screens.length - 1]; if (!s) return false; s.pop(); return true; }
function refreshTop() { const t = screens[screens.length - 1]; return t ? t.load(true) : Promise.resolve(); }
function popTo(i) { while (screens.length > i + 1) screens[screens.length - 1].pop(); }

// Kit header: back button naming the screen below, actions on the right, large title that collapses on scroll.
function headerFor(s, extra) {
  const hd = h("header", "pk-header"), nav = h("div", "pk-nav");
  const back = btn("pk-back", "", () => popScreen(), "Back");
  back.textContent = s.backLabel || "Back";
  s.navTitle = h("div", "pk-nav-title");
  nav.append(back, s.navTitle);
  for (const x of extra || []) nav.append(x);
  s.title = h("h1", "pk-title", s.name || "");
  s.navTitle.textContent = s.name || "";
  hd.append(nav, s.title);
  s.hd = hd;
  return hd;
}
function setTitle(s, t) { s.title.textContent = t; s.navTitle.textContent = t; }

// ---- folders
function openFolder(path) {
  if (!roots) return;
  const top = screens[screens.length - 1];
  if (top && top.kind === "folder" && top.path === path) { top.load(true); return; }
  // reuse a screen already in the stack for this path
  const at = screens.findIndex((s) => s.kind === "folder" && s.path === path);
  if (at >= 0) { popTo(at); return; }
  // chain of ancestors so Back goes to the parent, as in iOS Files
  const rts = [roots.home, ...roots.media.map((m) => m.path)];
  const root = rts.find((r) => path === r || path.startsWith(r + "/"));
  if (root && !screens.length) {
    const parts = path.slice(root.length).split("/").filter(Boolean);
    let cur = root;
    const chain = [root];
    for (const p of parts) { cur = join(cur, p); chain.push(cur); }
    for (const c of chain.slice(0, -1)) pushLazy(c);
    pushFolder(path);
    return;
  }
  pushFolder(path);
}
function pushLazy(path) { pushFolder(path, true); }
function pushFolder(path, lazy) {
  const name = roots && path === roots.home ? "On this phone" : baseName(path) || path;
  const s = { kind: "folder", path, name, data: null, query: "", loaded: false, lazy };
  s.build = () => {
    const el = s.el;
    const sb = btn("pk-tb", "Select", () => { if (s.ctx && s.ctx.items.length) { startSelect(s.ctx); drawSelbar(); } });
    const mb = btn("pk-ib", ic("more"), () => folderMenu(s), "More");
    const hd = headerFor(s, [sb, mb]);
    s.sf = searchField("Search in " + name, (q) => { s.query = q; runScoped(q); });
    s.crumbs = h("div", "crumbs");
    hd.append(s.sf.el, s.crumbs);
    s.body = h("div", "pk-scroll");
    el.append(hd, s.body);
    PK.collapse(hd, s.body);
    let seq = 0;
    async function runScoped(q) {
      const my = ++seq;
      if (q.trim().length < 1) { if (s.data) draw(); return; }
      const r = await api("/api/files/search?q=" + enc(q) + "&path=" + enc(s.path));
      if (my !== seq || !r.ok) return;
      const items = r.results.map((x) => ({ p: x.p, n: x.n, d: x.d, s: x.s, m: x.m, k: x.k, sub: dirName(x.p).replace(roots.home, "~") }));
      s.ctx = { items, view: "list", onOpen: openAny, actions: "std" };
      s.body.textContent = "";
      if (!items.length) s.body.append(emptyBox("search", "No results", "Nothing in this folder matches."));
      else renderItems(s.body, s.ctx);
    }
    function draw() {
      setTitle(s, s.data.name);
      drawCrumbs();
      let items = sortItems(s.data.entries.map((e) => normItem(s.data.path, e)));
      s.ctx = { items, view: prefs.view, onOpen: openAny, actions: "std" };
      s.body.textContent = "";
      if (!items.length) s.body.append(emptyBox("folder", "This folder is empty", s.data.writable ? "Use the ... menu to create a folder." : ""));
      else renderItems(s.body, s.ctx);
      if (s.data.truncated) s.body.append(h("div", "f-note", "Only the first 6000 items are shown."));
      syncSel();
    }
    s.draw = draw;
    function drawCrumbs() {
      s.crumbs.textContent = "";
      const d = s.data, rootName = d.root === roots.home ? "On this phone" : baseName(d.root);
      const rel = d.path.slice(d.root.length).split("/").filter(Boolean);
      const mkc = (label, p, first) => {
        const b = btn("", first ? "" : ic("chev"), () => openFolder(p));
        b.append(document.createTextNode(label));
        return b;
      };
      s.crumbs.append(mkc(rootName, d.root, true));
      let cur = d.root;
      for (const r of rel) { cur = join(cur, r); s.crumbs.append(mkc(r, cur)); }
      s.crumbs.lastChild.scrollIntoView({ inline: "end", block: "nearest" });
    }
  };
  s.isTop = () => screens[screens.length - 1] === s;
  s.load = async (force) => {
    if (s.lazy) { s.stale = true; return; }          // an ancestor under the screen above: loaded when it comes back
    if (s.loaded && !force && !s.stale) { syncBar(); return; }
    s.stale = false;
    const r = await api("/api/files/list?path=" + enc(s.path) + (prefs.hidden ? "&hidden=1" : ""));
    if (!r.ok) { s.body.textContent = ""; s.body.append(emptyBox("folder", "Cannot open this folder", r.error || "")); setTitle(s, baseName(s.path)); return; }
    s.data = r; s.loaded = true;
    if (s.query) return;
    s.draw();
    syncBar();
  };
  pushScreen(s);
}
function folderMenu(s) {
  const d = s.data;
  if (!d) return;
  const pinned = favs.some((f) => f.path === d.path);
  actions(d.name, [
    d.writable && { icon: "newf", label: "New folder", fn: async () => {
      const name = await prompt("New folder", "", "Create");
      if (!name) return;
      const r = await api("/api/files/mkdir", { dir: d.path, name });
      if (!r.ok) toast(r.error); else s.load(true);
    } },
    { icon: prefs.view === "grid" ? "list" : "grid", label: prefs.view === "grid" ? "View as list" : "View as icons", fn: () => { savePrefs({ view: prefs.view === "grid" ? "list" : "grid" }); redrawFolders(); } },
    { icon: "sort", label: "Sort by…", note: { name: "Name", date: "Date", size: "Size", kind: "Kind" }[prefs.sort], fn: () => sortSheet(s) },
    { icon: "file", label: prefs.hidden ? "Hide hidden files" : "Show hidden files", fn: () => { savePrefs({ hidden: !prefs.hidden }); s.load(true); } },
    { icon: "pin", label: pinned ? "Remove from favorites" : "Add to favorites", fn: () => togglePin({ p: d.path, n: d.name, d: true }) },
    { icon: "info", label: "Get info", fn: () => showInfo({ p: d.path, n: d.name, d: true, k: "folder" }) },
  ]);
}
function sortSheet(s) {
  const body = h("div"), g = h("div", "pk-group"), seg = h("div", "pk-seg");
  const sh = PK.sheet({ title: "Sort by", body });
  for (const [k, label] of [["name", "Name"], ["date", "Date modified"], ["size", "Size"], ["kind", "Kind"]]) {
    const b = rowBtn(prefs.sort === k ? "f-on" : "", null, label, "", () => { savePrefs({ sort: k, dir: k === "date" || k === "size" ? "desc" : "asc" }); sh.close(); redrawFolders(); });
    if (prefs.sort === k) b.insertAdjacentHTML("beforeend", ic("check"));
    g.append(b);
  }
  for (const [k, label] of [["asc", "Ascending"], ["desc", "Descending"]]) seg.append(btn(prefs.dir === k ? "pk-on" : "", label, () => { savePrefs({ dir: k }); sh.close(); redrawFolders(); }));
  body.append(g, seg);
}
function redrawFolders() { for (const s of screens) if (s.kind === "folder" && s.data && s.draw && !s.query.trim()) s.draw(); }

function emptyBox(icon, title, text) {
  const e = h("div", "pk-empty");
  e.innerHTML = ic(icon);
  const b = h("b", "", title);
  e.append(b, document.createTextNode(text || ""));
  return e;
}
// Kit search field. While it holds a query, Back clears it first (registered with PK.onBack); drop() unregisters.
function searchField(placeholder, onQuery) {
  const f = h("div", "pk-search");
  const input = h("input"); input.type = "search"; input.placeholder = placeholder; input.autocomplete = "off"; input.autocapitalize = "off"; input.spellcheck = false;
  const x = btn("x", ic("close"), () => clear(true), "Clear"); x.hidden = true;
  let t = 0, unBack = null;
  const arm = (on) => {
    if (on && !unBack) unBack = PK.onBack(() => { unBack = null; clear(); });
    else if (!on && unBack) { unBack(); unBack = null; }
  };
  function clear(focus) { input.value = ""; x.hidden = true; arm(false); clearTimeout(t); onQuery(""); if (focus) input.focus(); }
  input.addEventListener("input", () => { x.hidden = !input.value; arm(!!input.value); clearTimeout(t); t = setTimeout(() => onQuery(input.value), 220); });
  f.append(input, x);
  return { el: f, input, drop: () => arm(false), rearm: () => arm(!!input.value) };
}

// Open any item (file or folder) from a list.
// Audio and the videos WebKit cannot play (mkv, avi, wmv, flv, mov, HEVC...) open in Player (apps/player); mp4, webm
// and m4v keep the Quick Look preview, which has Open in for Player.
const PLAYER_EXT = /\.(mkv|avi|wmv|flv|mov|ts|m2ts|mts|mpg|mpeg|3gp|ogv|vob|divx|rmvb|asf|mp3|m4a|flac|ogg|oga|opus|wav|aac|wma|amr|aiff?|ape|mka)$/i;
function openAny(it, ctx) {
  if (it.d) { openFolder(it.p); return; }
  if (PLAYER_EXT.test(it.n)) {
    api("/api/files/openwith", { path: it.p, app: "phone-player.desktop" }).then((r) => { if (!r.ok) toast(r.error || "Could not open"); });
    return;
  }
  const list = ctx ? ctx.items.filter((i) => !i.d) : [it];
  openPreview(list, Math.max(0, list.findIndex((i) => i.p === it.p)));
}

// ---- Trash
function pushTrash() {
  const s = { kind: "trash", name: "Trash" };
  s.build = () => {
    const emptyAll = async () => {
      if (!s.items || !s.items.length) { toast("Trash is empty"); return; }
      if (!(await confirmBox("Empty trash?", "Everything in the trash will be deleted for good.", "Empty trash", true))) return;
      const r = await api("/api/files/purge", { all: true }, 120000);
      toast(r.ok ? "Trash emptied" : r.error || "Could not empty"); s.load(true);
    };
    const sb = btn("pk-tb", "Select", () => { if (s.ctx && s.ctx.items.length) { startSelect(s.ctx); drawSelbar(); } });
    const mb = btn("pk-ib", ic("more"), () => actions("Trash", [{ icon: "trash", label: "Empty trash", red: true, fn: emptyAll }]), "More");
    const hd = headerFor(s, [sb, mb]);
    s.body = h("div", "pk-scroll");
    s.el.append(hd, s.body);
    PK.collapse(hd, s.body);
  };
  s.load = async () => {
    const r = await api("/api/files/trash");
    s.body.textContent = "";
    if (!r.ok) { s.body.append(emptyBox("trash", "Cannot read the trash", r.error || "")); return; }
    s.items = r.items;
    const items = r.items.map((i) => ({ p: i.id, id: i.id, n: i.name, d: i.d, s: i.s, m: i.at, k: i.k, sub: (i.d ? "Folder" : fmtSize(i.s)) + " · from " + dirName(i.orig).replace(roots.home, "~") + " · " + fmtDate(i.at) }));
    s.ctx = { items, view: "list", actions: "trash", onOpen: (it) => actions(it.n, [
      { icon: "restore", label: "Restore", fn: () => trashRestore([it]) },
      { icon: "trash", label: "Delete forever", red: true, fn: () => trashPurge([it]) },
    ]) };
    if (!items.length) s.body.append(emptyBox("trash", "Trash is empty", "Deleted files wait here until you remove them."));
    else { const box = h("div"); s.body.append(h("div", "pk-section-h", plural(items.length, "item") + " · " + fmtSize(r.bytes)), box); renderItems(box, s.ctx); }
  };
  pushScreen(s);
}

// ---- clean-up lists
function pushClean(kind, title) {
  const s = { kind: "clean", name: title };
  s.build = () => {
    const hd = headerFor(s, []);
    s.note = h("div", "f-note");
    hd.append(s.note);
    s.body = h("div", "pk-scroll");
    s.el.append(hd, s.body);
    PK.collapse(hd, s.body);
  };
  s.load = async () => {
    s.body.textContent = ""; s.body.append(h("div", "pk-spin"));
    const r = await api("/api/files/clean?kind=" + kind, undefined, 180000);
    s.body.textContent = "";
    if (!r.ok) { s.body.append(emptyBox("broom", "Could not scan", r.error || "")); return; }
    if (kind === "dupes") {
      const groups = r.groups.map((g, i) => ({ title: g.length + " copies, " + fmtSize(g[0].s) + " each", items: g.map((f) => ({ ...f, d: false, sub: dirName(f.p).replace(roots.home, "~") + " · " + fmtDate(f.m) })) }));
      const all = groups.flatMap((g) => g.items);
      s.ctx = { items: all, groups, view: "list", actions: "clean", onOpen: openAny };
      if (!all.length) { s.body.append(emptyBox("dupes", "No duplicates", "No identical files of 20 KB or more were found.")); return; }
      const extra = all.length - groups.length;
      s.note.textContent = "Identical files. The oldest copy of each is kept when you choose Select extras.";
      const pick = btn("pk-btn pk-primary", "Select extras", () => {
        startSelect(s.ctx); sel.set = new Set(groups.flatMap((g) => g.items.slice(1).map((f) => f.p)));
        for (const [p, b] of s.ctx.els) b.classList.toggle("sel", sel.set.has(p)); drawSelbar();
      });
      pick.style.margin = "4px 0 8px";
      s.body.append(pick);
      const holder = h("div"); s.body.append(holder);
      renderItems(holder, s.ctx);
    } else {
      const items = r.files.map((f) => ({ ...f, d: false, sub: fmtSize(f.s) + " · " + fmtDate(f.m) + " · " + dirName(f.p).replace(roots.home, "~") }));
      s.ctx = { items, view: "list", actions: "clean", onOpen: openAny };
      s.note.textContent = kind === "large" ? "Files of 50 MB or more, biggest first." : "Downloads untouched for 60 days or more.";
      if (!items.length) { s.body.append(emptyBox("broom", "Nothing to clean", "")); return; }
      renderItems(s.body, s.ctx);
    }
  };
  pushScreen(s);
}

// ---- folder picker for Copy and Move
function pickFolder(verb, items, op) {
  // a modal screen: Cancel on the left, the title in the nav row, the folder list, "<verb> here" at the bottom
  const el = h("section", "picker");
  let cur = null, data = null;
  const hd = h("header", "pk-header pk-collapsed"), row = h("div", "pk-nav");
  const title = h("div", "pk-nav-title", verb + " " + (items.length === 1 ? items[0].n : plural(items.length, "item")));
  let close = () => {};
  row.append(btn("pk-tb", "Cancel", () => close()), title, btn("pk-ib", ic("newf"), async () => {
    if (!data || !data.writable) { toast("This folder cannot be changed"); return; }
    const name = await prompt("New folder", "", "Create");
    if (!name) return;
    const r = await api("/api/files/mkdir", { dir: cur, name });
    if (!r.ok) toast(r.error); else go(r.path);
  }, "New folder"));
  const crumbs = h("div", "crumbs"), body = h("div", "pk-scroll"), foot = h("div", "foot");
  hd.append(row, crumbs);
  const ok = btn("pk-btn pk-primary pk-block", verb + " here", async () => {
    ok.disabled = true;
    toast(verb === "Copy" ? "Copying…" : "Moving…");
    const r = await api("/api/files/" + op, { paths: items.map((i) => i.p), to: cur }, 600000);
    close();
    if (report(r, verb === "Copy" ? "Copied" : "Moved")) { if (r.done) toast((verb === "Copy" ? "Copied " : "Moved ") + plural(r.done, "item")); endSelect(); afterChange(); }
  });
  foot.append(ok);
  el.append(hd, body, foot);
  $("screens").append(el);
  close = PK.push(el);
  async function go(path) {
    const r = await api("/api/files/list?path=" + enc(path) + (prefs.hidden ? "&hidden=1" : ""));
    if (!r.ok) { toast(r.error); return; }
    data = r; cur = r.path;
    ok.disabled = !r.writable || items.some((i) => i.p === cur || cur.startsWith(i.p + "/"));
    crumbs.textContent = "";
    const rel = r.path.slice(r.root.length).split("/").filter(Boolean);
    const mk = (label, p, first) => { const b = btn("", first ? "" : ic("chev"), () => go(p)); b.append(document.createTextNode(label)); return b; };
    crumbs.append(mk(r.root === roots.home ? "On this phone" : baseName(r.root), r.root, true));
    let c = r.root; for (const x of rel) { c = join(c, x); crumbs.append(mk(x, c)); }
    crumbs.lastChild.scrollIntoView({ inline: "end", block: "nearest" });
    body.textContent = "";
    const moving = new Set(items.map((i) => i.p));
    const dirs = sortItems(r.entries.filter((e) => e.d).map((e) => normItem(r.path, e))).filter((i) => !moving.has(i.p));
    if (!dirs.length) body.append(emptyBox("folder", "No folders here", ""));
    const rows = h("div", "rows");
    for (const it of dirs) {
      const b = h("button", "rw k-folder"); b.append(thumbBox(it, "rw"));
      const tx = h("div", "tx"); tx.append(h("div", "nm", it.n), h("div", "sb", subOf(it)));
      b.append(tx); const cv = h("div", "chev"); cv.innerHTML = ic("chev"); b.append(cv);
      b.onclick = () => go(it.p);
      rows.append(b);
    }
    body.append(rows);
    if (r.path === r.root && roots.media.length) {
      body.append(h("div", "pk-section-h", "Removable"));
      const mr = h("div", "rows");
      for (const m of roots.media) { const b = h("button", "rw k-folder"); b.append(thumbBox({ d: true, k: "folder" }, "rw")); const tx = h("div", "tx"); tx.append(h("div", "nm", m.name)); b.append(tx); b.onclick = () => go(m.path); mr.append(b); }
      body.append(mr);
    }
  }
  go(items[0] && dirName(items[0].p).startsWith(roots.home) ? roots.home : roots.home);
}

// ---------------------------------------------------------------- info
async function showInfo(it) {
  const r = await api("/api/files/info?path=" + enc(it.p));
  if (!r.ok) { toast(r.error || "No information"); return; }
  const card = h("div");
  PK.sheet({ title: r.name, body: card });
  {
    const kv = (k, v) => { if (v == null || v === "") return; const d = h("div", "kv"); d.append(h("span", "", k), h("span", "", String(v))); card.append(d); };
    kv("Kind", KIND_NAME[r.kind] || "File"); kv("Type", r.mime);
    kv("Size", r.kind === "folder" ? fmtSize(r.size) + (r.approx ? " (approx.)" : "") + (r.items != null ? " · " + plural(r.items, "item") : "") : fmtSize(r.size) + " (" + r.size.toLocaleString() + " bytes)");
    if (r.w && r.h) kv("Dimensions", r.w + " × " + r.h);
    if (r.duration) { const m = Math.floor(r.duration / 60), s = Math.round(r.duration % 60); kv("Duration", m + ":" + String(s).padStart(2, "0")); }
    if (r.pages) kv("Pages", r.pages);
    kv("Where", r.where.replace(roots.home, "~")); kv("Modified", fmtDate(r.mtime, true)); kv("Created", fmtDate(r.ctime, true));
    kv("Permissions", r.mode); if (r.link) kv("Link to", r.link);
    if (!r.writable) kv("Note", "Read only: this item is part of the system or the phone's settings.");
  }
}

// ---------------------------------------------------------------- tabs
let tabCur = "recents";
const TABS = { recents: ["clock", "Recents"], browse: ["folder", "Browse"], clean: ["broom", "Clean"] };
// The tab bar is the kit's (PK.tabs remembers the last tab); tapping the current tab scrolls it to the top.
let tabsCtl = null;
function setTab(t) {
  if (t === tabCur && tabsCtl) $({ recents: "rc-scroll", browse: "br-scroll", clean: "cl-scroll" }[t]).scrollTo({ top: 0, behavior: "smooth" });
  tabCur = t;
  for (const k of Object.keys(TABS)) $("tab-" + k).hidden = k !== t;
  endSelect();
  // a query left in another tab's search keeps its text, but Back no longer clears it from here
  rcSF.drop(); brSF.drop();
  if (t === "recents") rcSF.rearm(); else if (t === "browse") brSF.rearm();
  if (t === "recents") loadRecents(); else if (t === "browse") loadBrowse(); else loadClean();
}
for (const b of document.querySelectorAll("#tabs button")) b.insertAdjacentHTML("afterbegin", ic(TABS[b.dataset.tab][0]));
function syncBar() { PK.syncBar(pvOpen() ? "#000" : undefined); }

// Recents
let rcSeq = 0, rcQuery = "", rcItems = null;
const rcSF = searchField("Search files", (q) => { rcQuery = q; if (q.trim()) runGlobal(q, $("rc-scroll")); else drawRecents(); });
$("rc-search").append(rcSF.el);
$("rc-select").onclick = () => { if (rcCtx && rcCtx.items.length) { startSelect(rcCtx); drawSelbar(); } };
let rcCtx = null;
async function loadRecents() {
  const my = ++rcSeq;
  if (!rcItems && !rcQuery) { $("rc-scroll").textContent = ""; $("rc-scroll").append(h("div", "pk-spin")); }
  if (!roots) await loadBasics();
  const r = await api("/api/files/recents");
  if (my !== rcSeq) return;
  if (!r.ok) { $("rc-scroll").textContent = ""; $("rc-scroll").append(emptyBox("clock", "Could not list files", r.error || "")); return; }
  rcItems = r.files.map((f) => ({ ...f, d: false, sub: fmtSize(f.s) + " · " + dirName(f.p).replace(roots ? roots.home : "", "~") }));
  if (!rcQuery.trim()) drawRecents();
}
function drawRecents() {
  const sc = $("rc-scroll");
  sc.textContent = "";
  endSelect();
  if (!rcItems || !rcItems.length) { sc.append(emptyBox("clock", "No recent files", "Files you download, save or take show up here.")); rcCtx = null; return; }
  const groups = [];
  for (const it of rcItems) { const g = dayGroup(it.m); let x = groups[groups.length - 1]; if (!x || x.title !== g) { x = { title: g, items: [] }; groups.push(x); } x.items.push(it); }
  rcCtx = { items: rcItems, groups, view: "list", onOpen: openAny, actions: "std" };
  renderItems(sc, rcCtx);
}
let gSeq = 0;
async function runGlobal(q, host) {
  const my = ++gSeq;
  const r = await api("/api/files/search?q=" + enc(q));
  if (my !== gSeq || !r.ok) return;
  const items = r.results.map((x) => ({ p: x.p, n: x.n, d: x.d, s: x.s, m: x.m, k: x.k, sub: dirName(x.p).replace(roots.home, "~") }));
  host.textContent = "";
  endSelect();
  const ctx = { items, view: "list", onOpen: openAny, actions: "std" };
  if (host.id === "rc-scroll") rcCtx = ctx;
  if (!items.length) host.append(emptyBox("search", "No results", "Nothing matches \"" + q + "\"."));
  else renderItems(host, ctx);
}

// Browse
const PLACE_ICON = { downloads: "dl", documents: "doc", pictures: "image", videos: "video", music: "music", desktop: "desktop" };
let brQuery = "", stor = null;
const brSF = searchField("Search files", (q) => { brQuery = q; if (q.trim()) runGlobal(q, $("br-scroll")); else drawBrowse(); });
$("br-search").append(brSF.el);
async function loadBrowse() {
  if (!roots) await loadBasics();
  drawBrowse();
  const [s, r, st] = await Promise.all([api("/api/storage"), api("/api/files/roots"), api("/api/files/state")]);
  if (r.ok) roots = r;
  if (st.ok) { favs = st.favorites; prefs = st.prefs; }
  if (s.ok) stor = s;
  if (tabCur === "browse" && !brQuery.trim()) drawBrowse();
}
function loc(icon, label, small, fn, hold) {
  const b = rowBtn("pk-chev", icon, label, small, fn);
  if (hold) PK.longPress(b, hold);
  return b;
}
function storageCard() {
  if (!stor || !stor.total) return null;
  const c = h("div", "card");
  const used = stor.used, total = stor.total;
  const top = h("div"); top.style.cssText = "display:flex;justify-content:space-between;align-items:baseline";
  top.append(h("b", "", "On this phone"), h("small", "", fmtSize(total - used) + " free of " + fmtSize(total)));
  c.append(top);
  const bar = h("div", "bar-s"), leg = h("div", "legend");
  const cats = (stor.categories || []).filter((x) => x.bytes > total * 0.004).slice(0, 5);
  cats.forEach((x, i) => {
    const op = 1 - i * 0.17;
    const seg = h("i"); seg.style.cssText = `width:${Math.max(0.5, x.bytes / total * 100)}%;background:var(--accent);opacity:${op}`;
    bar.append(seg);
    const l = h("span", "", x.name + " " + fmtSize(x.bytes)); l.style.setProperty("--c", "color-mix(in srgb, var(--accent) " + Math.round(op * 100) + "%, transparent)");
    leg.append(l);
  });
  c.append(bar, leg);
  return c;
}
function drawBrowse() {
  const sc = $("br-scroll");
  if (brQuery.trim()) return;
  sc.textContent = "";
  endSelect();
  if (!roots) { sc.append(h("div", "pk-spin")); return; }
  const sCard = storageCard();
  if (sCard) { sCard.onclick = () => tabsCtl.select("clean"); sc.append(sCard); }
  const fv = favs.filter((f) => f.exists);
  if (fv.length) {
    const g = h("div", "pk-group");
    sc.append(h("div", "pk-section-h", "Favorites"), g);
    for (const f of fv) g.append(loc("pin", f.name, "", () => openFolder(f.path), () => actions(f.name, [{ icon: "pin", label: "Remove from favorites", fn: () => togglePin({ p: f.path }) }])));
  }
  const g = h("div", "pk-group");
  sc.append(h("div", "pk-section-h", "Locations"), g);
  g.append(loc("phone", "On this phone", "", () => openFolder(roots.home)));
  for (const p of roots.places) if (p.exists && (p.id !== "desktop")) g.append(loc(PLACE_ICON[p.id] || "folder", p.name, "", () => openFolder(p.path)));
  for (const m of roots.media) g.append(loc("usb", m.name, "Removable", () => openFolder(m.path)));
  g.append(loc("trash", "Trash", roots.trash && roots.trash.count ? String(roots.trash.count) : "", () => pushTrash()));
}

// Clean
async function loadClean() {
  if (!roots) await loadBasics();
  const sc = $("cl-scroll");
  if (!sc.firstChild) sc.append(h("div", "pk-spin"));
  const [s, c] = await Promise.all([api("/api/storage"), api("/api/files/clean", undefined, 120000)]);
  if (tabCur !== "clean") return;
  sc.textContent = "";
  if (s.ok) stor = s;
  const sCard = storageCard();
  if (sCard) sc.append(sCard);
  if (!c.ok) { sc.append(emptyBox("broom", "Could not scan", c.error || "")); return; }
  const card = (icon, title, text, pill, fn) => {
    const b = btn("clc", "", fn);
    const th = h("div", "th"); th.innerHTML = ic(icon);
    const tx = h("div", "tx"); tx.append(h("b", "", title), h("small", "", text));
    b.append(th, tx);
    if (pill) b.append(h("div", "pill", pill));
    sc.append(b);
  };
  card("big", "Large files", c.large.count ? plural(c.large.count, "file") + " over 50 MB, " + fmtSize(c.large.bytes) : "Nothing over 50 MB", c.large.count ? "Review" : "", () => c.large.count && pushClean("large", "Large files"));
  card("clock", "Old downloads", c.old.count ? plural(c.old.count, "file") + " older than 60 days, " + fmtSize(c.old.bytes) : "No old downloads", c.old.count ? "Review" : "", () => c.old.count && pushClean("old", "Old downloads"));
  card("dupes", "Duplicate files", "Find identical copies", "Scan", () => pushClean("dupes", "Duplicate files"));
  card("trash", "Trash", c.trash.count ? plural(c.trash.count, "item") + ", " + fmtSize(c.trash.bytes) : "Empty", c.trash.count ? "Open" : "", () => pushTrash());
  if (stor && stor.cleanable) card("broom", "App caches", fmtSize(stor.cleanable) + " of browser caches, thumbnails and old packages", "Clear", async () => {
    toast("Clearing…");
    const r = await api("/api/storage/clean", {}, 120000);
    toast(r.ok ? "Freed " + fmtSize(r.freed || 0) : "Could not clear"); loadClean();
  });
}

// ---------------------------------------------------------------- preview (Quick Look)
let pv = null, pvUnBack = null;   // {items, i, kill}; Back closes the preview
const pvOpen = () => !$("preview").hidden;
function closePreview() {
  if (!pvOpen()) return;
  if (pv && pv.kill) pv.kill();
  $("pv-stage").textContent = "";
  $("preview").hidden = true; pv = null;
  if (pvUnBack) { pvUnBack(); pvUnBack = null; }
  document.body.classList.remove("hide-ui", "pv-on"); $("preview").classList.remove("hide-ui");
  syncBar();
}
function closePreviewIfGone() { if (pvOpen()) closePreview(); }
$("pv-close").innerHTML = ic("close"); $("pv-prev").innerHTML = ic("back"); $("pv-next").innerHTML = ic("chev");
$("pv-close").onclick = closePreview;
$("pv-prev").onclick = () => pvGo(-1);
$("pv-next").onclick = () => pvGo(1);
function pvGo(d) { if (!pv) return; const n = pv.i + d; if (n < 0 || n >= pv.items.length) return; pv.i = n; showPv(); }
function openPreview(items, i) {
  pv = { items, i, kill: null };
  $("preview").hidden = false;
  $("preview").classList.remove("hide-ui");
  document.body.classList.add("pv-on");
  if (!pvUnBack) pvUnBack = PK.onBack(() => { pvUnBack = null; closePreview(); });
  PK.syncBar("#000");
  showPv();
}
function toggleUi() { $("preview").classList.toggle("hide-ui"); }
async function showPv() {
  const it = pv.items[pv.i];
  if (pv.kill) { pv.kill(); pv.kill = null; }
  const stage = $("pv-stage");
  stage.textContent = "";
  $("pv-title").textContent = it.n;
  $("pv-sub").textContent = fmtSize(it.s) + (it.m ? " · " + fmtDate(it.m) : "") + (pv.items.length > 1 ? "  (" + (pv.i + 1) + " of " + pv.items.length + ")" : "");
  $("pv-prev").hidden = $("pv-next").hidden = pv.items.length < 2;
  $("pv-prev").disabled = pv.i === 0; $("pv-next").disabled = pv.i === pv.items.length - 1;
  const my = it;
  const live = () => pv && pv.items[pv.i] === my;
  drawPvBar(it);
  const k = it.k;
  if (k === "image") pvImage(stage, it);
  else if (k === "video") pvVideo(stage, it);
  else if (k === "audio") pvAudio(stage, it);
  else if (k === "pdf") pvPdf(stage, it, live);
  else if (k === "archive") pvArchive(stage, it, live);
  else if (k === "text" || k === "file") pvText(stage, it, live);
  else pvOther(stage, it);
}
function drawPvBar(it) {
  const bar = $("pv-bar");
  bar.textContent = "";
  const add = (icon, label, fn, red) => { const b = h("button", red ? "red" : ""); b.innerHTML = ic(icon); b.append(h("span", "", label)); b.onclick = fn; bar.append(b); };
  add("share", "Share", () => doShare([it]));
  if (it.k === "archive") add("archive", "Extract", () => doExtract(it));
  add("open", "Open in…", () => previewOpenMenu(it));
  add("info", "Info", () => showInfo(it));
  add("trash", "Trash", async () => { if (await confirmBox("Move to trash?", "\"" + it.n + "\" goes to the trash.", "Move to trash", true)) doTrash([it]); }, true);
}
function previewOpenMenu(it) {
  actions(it.n, [
    { icon: "open", label: it.k === "image" || it.k === "video" ? "Open in Photos or default app" : "Open with default app", fn: () => doOpen(it) },
    { icon: "open", label: "Open with…", fn: () => openWithMenu(it) },
  ]);
}
function pvImage(stage, it) {
  const wrap = h("div", "pv-img"), img = h("img");
  img.draggable = false;
  // WebKit cannot draw HEIC, TIFF and the like: a fitted JPEG from the server instead
  // A 2048 px JPEG first (#149: the full original decoded for every preview, 50 to 200 MB at 12.5 to 50 MP); the
  // original past 1.5x zoom (apply, below). GIF and SVG load whole: motion, and vectors stay sharp.
  const ext = it.n.split(".").pop();
  const whole = /^(gif|svg)$/i.test(ext);
  img.src = whole ? fileUrl(it.p) : thumbUrl(it.p, 2048);
  let full = !whole && !/^(heic|heif|tif|tiff|jxl|bmp)$/i.test(ext) ? fileUrl(it.p) : null;
  img.onerror = () => { if (!img.dataset.fb) { img.dataset.fb = 1; img.src = whole ? thumbUrl(it.p, 2048) : fileUrl(it.p); full = null; } };
  wrap.append(img); stage.append(wrap);
  let s = 1, x = 0, y = 0, dragX = 0, dragY = 0;
  const ptrs = new Map();
  let g = null, lastTap = 0, tapTimer = 0;
  const apply = (anim) => {
    if (full && s > 1.5) { const u = full, pre = new Image(); full = null; pre.src = u; pre.decode().then(() => { if (img.isConnected) img.src = u; }, () => {}); }
    img.style.transition = anim ? "transform .2s" : "none";
    img.style.transform = `translate(${x + dragX}px,${y + dragY}px) scale(${s})`;
    wrap.style.opacity = dragY > 0 ? String(Math.max(.3, 1 - dragY / 500)) : "1";
  };
  const clamp = () => {
    const mx = Math.max(0, (img.offsetWidth * s - wrap.clientWidth) / 2), my = Math.max(0, (img.offsetHeight * s - wrap.clientHeight) / 2);
    x = Math.max(-mx, Math.min(mx, x)); y = Math.max(-my, Math.min(my, y));
  };
  const dist = () => { const [a, b] = [...ptrs.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  wrap.addEventListener("pointerdown", (e) => {
    wrap.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) g = { type: "pinch", d: dist(), s };
    else g = { type: "one", sx: e.clientX, sy: e.clientY, x0: x, y0: y, t: performance.now(), moved: false };
  });
  wrap.addEventListener("pointermove", (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!g) return;
    if (g.type === "pinch" && ptrs.size >= 2) { s = Math.max(1, Math.min(6, g.s * dist() / g.d)); if (s === 1) { x = y = 0; } clamp(); apply(); return; }
    if (g.type !== "one") return;
    const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
    if (Math.abs(dx) + Math.abs(dy) > 8) g.moved = true;
    if (s > 1) { x = g.x0 + dx; y = g.y0 + dy; clamp(); apply(); }
    else if (g.moved) {
      if (!g.axis) g.axis = Math.abs(dx) > Math.abs(dy) ? "h" : "v";
      if (g.axis === "h") { dragX = dx; dragY = 0; } else { dragY = Math.max(0, dy); dragX = 0; }
      apply();
    }
  });
  const end = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (!g) return;
    if (g.type === "pinch") { if (ptrs.size < 2) g = ptrs.size === 1 ? { type: "one", sx: [...ptrs.values()][0].x, sy: [...ptrs.values()][0].y, x0: x, y0: y, t: performance.now(), moved: true } : null; if (s < 1.02) { s = 1; x = y = 0; apply(true); } return; }
    const gg = g; g = null;
    const dx = dragX, dy = dragY;
    dragX = dragY = 0;
    if (!gg.moved && e.type === "pointerup") {
      const now = performance.now();
      if (now - lastTap < 300) {
        clearTimeout(tapTimer); lastTap = 0;
        if (s > 1) { s = 1; x = y = 0; } else { s = 2.6; const r = wrap.getBoundingClientRect(); x = (r.width / 2 - e.clientX) * (s - 1) * 0.9; y = (r.height / 2 - e.clientY) * (s - 1) * 0.9; clamp(); }
        apply(true);
      } else { lastTap = now; tapTimer = setTimeout(toggleUi, 300); }
      return;
    }
    if (s === 1) {
      if (gg.axis === "v" && dy > 110) { closePreview(); return; }
      if (gg.axis === "h" && Math.abs(dx) > 70) { const ni = pv.i + (dx < 0 ? 1 : -1); if (ni >= 0 && ni < pv.items.length) { pvGo(dx < 0 ? 1 : -1); return; } }
    }
    apply(true);
  };
  wrap.addEventListener("pointerup", end); wrap.addEventListener("pointercancel", end);
}
function pvVideo(stage, it) {
  const wrap = h("div", "pv-vid"), v = h("video");
  v.controls = true; v.playsInline = true; v.preload = "metadata"; v.src = fileUrl(it.p);
  v.onerror = () => { wrap.textContent = ""; pvOther(wrap, it, "This video cannot be played here."); };
  wrap.append(v); stage.append(wrap);
  wrap.addEventListener("click", (e) => { if (e.target === wrap) toggleUi(); });
  v.play().catch(() => {});
  pv.kill = () => { try { v.pause(); v.removeAttribute("src"); v.load(); } catch (e) { /* gone */ } };
}
function pvAudio(stage, it) {
  const c = h("div", "pv-card");
  const big = h("div", "big"); big.innerHTML = ic("audio");
  const cover = h("img"); cover.src = thumbUrl(it.p, 256); cover.onerror = () => cover.remove(); big.append(cover);
  const a = new Audio(); a.src = fileUrl(it.p); a.preload = "metadata";
  const play = h("button", "pv-play"); play.innerHTML = ic("play");
  const seek = h("input", "pv-seek"); seek.type = "range"; seek.min = 0; seek.max = 1000; seek.value = 0;
  const times = h("div", "pv-time"), t1 = h("span", "", "0:00"), t2 = h("span", "", "");
  times.append(t1, t2);
  const mmss = (s) => (isFinite(s) ? Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0") : "");
  play.onclick = () => (a.paused ? a.play().catch(() => toast("This audio cannot be played here")) : a.pause());
  a.onplay = () => { play.innerHTML = ic("pause"); play.firstChild.style.cssText = "fill:none;stroke:currentColor;stroke-width:3"; };
  a.onpause = () => { play.innerHTML = ic("play"); };
  a.ontimeupdate = () => { if (!seeking) seek.value = a.duration ? a.currentTime / a.duration * 1000 : 0; t1.textContent = mmss(a.currentTime); };
  a.onloadedmetadata = () => { t2.textContent = mmss(a.duration); };
  a.onended = () => { play.innerHTML = ic("play"); if (pv && pv.i < pv.items.length - 1 && pv.items[pv.i + 1].k === "audio") pvGo(1); };
  let seeking = false;
  seek.oninput = () => { seeking = true; if (a.duration) a.currentTime = seek.value / 1000 * a.duration; };
  seek.onchange = () => { seeking = false; };
  c.append(big, h("h2", "", it.n), h("p", "", fmtSize(it.s)), play, seek, times);
  stage.append(c);
  a.play().catch(() => {});
  pv.kill = () => { try { a.pause(); a.removeAttribute("src"); a.load(); } catch (e) { /* gone */ } };
}
async function pvPdf(stage, it, live) {
  const sc = h("div", "pv-scroll");
  stage.append(sc);
  const info = await api("/api/files/info?path=" + enc(it.p));
  if (!live()) return;
  const pages = info.ok && info.pages ? Math.min(info.pages, 400) : 0;
  if (!pages) { stage.textContent = ""; pvOther(stage, it, "This PDF cannot be shown here."); return; }
  const inner = h("div", "pdf-in");
  sc.append(inner);
  let zoom = 1;
  const num = h("div", "pg-n", "1 / " + pages);
  stage.append(num);
  // Pages load as they come near and drop their image again when far away (#149: every page image stayed, so a long
  // PDF read to the end held hundreds of decoded pages). A page keeps its measured shape, so nothing jumps.
  const pio = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) {
      const pg = e.target;
      if (pg.firstChild) continue;
      const img = h("img"); img.alt = "";
      const w = Math.min(2000, Math.round(sc.clientWidth * zoom * (window.devicePixelRatio || 1)));
      img.src = "/api/files/pdf?path=" + enc(it.p) + "&page=" + pg.dataset.n + "&w=" + w;
      img.onload = () => { pg.style.aspectRatio = img.naturalWidth + "/" + img.naturalHeight; };
      pg.append(img);
    }
  }, { root: sc, rootMargin: "600px 0px" });
  const far = new IntersectionObserver((es) => {
    for (const e of es) if (!e.isIntersecting && e.target.firstChild) e.target.textContent = "";
  }, { root: sc, rootMargin: "4000px 0px" });
  const build = () => {
    inner.textContent = ""; inner.style.width = (zoom * 100) + "%";
    for (let n = 1; n <= pages; n++) { const pg = h("div", "pg"); pg.dataset.n = n; pg.style.aspectRatio = "0.707"; inner.append(pg); pio.observe(pg); far.observe(pg); }
  };
  build();
  // the page under the middle of the view, by a binary search on offsetTop once per frame (it measured every page with
  // getBoundingClientRect on every scroll event)
  let numQ = 0;
  sc.addEventListener("scroll", () => {
    if (numQ) return;
    numQ = requestAnimationFrame(() => {
      numQ = 0;
      const top = inner.getBoundingClientRect().top - sc.getBoundingClientRect().top;   // .pdf-in is the pages' offsetParent
      const mid = sc.clientHeight / 2 - top, k = inner.children;
      let lo = 0, hi = k.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (k[m].offsetTop + k[m].offsetHeight > mid) hi = m; else lo = m + 1; }
      if (k[lo]) num.textContent = k[lo].dataset.n + " / " + pages;
    });
  }, { passive: true });
  sc.addEventListener("click", toggleUi);
  const z = h("button", "vb"); z.innerHTML = ic("zoom"); z.setAttribute("aria-label", "Zoom");
  z.onclick = (e) => { e.stopPropagation(); zoom = zoom === 1 ? 1.8 : zoom === 1.8 ? 3 : 1; pio.disconnect(); far.disconnect(); build(); };
  $("pv-top").insertBefore(z, $("pv-prev"));
  pv.kill = () => { pio.disconnect(); far.disconnect(); cancelAnimationFrame(numQ); z.remove(); };
}
async function pvArchive(stage, it, live) {
  const sc = h("div", "pv-scroll"); stage.append(sc);
  const r = await api("/api/files/archive?path=" + enc(it.p));
  if (!live()) return;
  if (!r.ok) { stage.textContent = ""; pvOther(stage, it, r.error || "Cannot read this archive."); return; }
  const ul = h("ul", "arc");
  for (const n of r.items) ul.append(h("li", "", n));
  if (r.more) ul.append(h("li", "", "and " + r.more + " more"));
  sc.append(ul);
  sc.addEventListener("click", toggleUi);
}
async function pvText(stage, it, live) {
  const sc = h("div", "pv-scroll"); stage.append(sc);
  if (it.k === "file" && it.s > 2 * 1024 * 1024) { stage.textContent = ""; pvOther(stage, it); return; }
  const r = await api("/api/files/text?path=" + enc(it.p));
  if (!live()) return;
  if (!r.ok) { stage.textContent = ""; pvOther(stage, it); return; }
  const pre = h("pre", "pv-txt"); pre.textContent = r.text || "(empty file)";
  sc.append(pre);
  if (r.truncated) sc.append(h("div", "pv-note", "Showing the first 256 KB of " + fmtSize(r.size)));
  sc.addEventListener("click", (e) => { if (!String(getSelection())) toggleUi(); });
}
function pvOther(stage, it, note) {
  const c = h("div", "pv-card");
  const big = h("div", "big"); big.innerHTML = ic(iconOf(it));
  c.append(big, h("h2", "", it.n), h("p", "", (KIND_NAME[it.k] || "File") + " · " + fmtSize(it.s)));
  if (note) c.append(h("p", "", note));
  const go = h("button", "go", "Open"); go.onclick = () => doOpen(it);
  const w = h("button", "go alt", "Open with…"); w.onclick = () => openWithMenu(it);
  c.append(go, w);
  stage.append(c);
}

// ---------------------------------------------------------------- back, events, start
// Back: everything that can be closed (sheets, the preview, selection, a search query, pushed screens, the Copy/Move
// picker) registers with the kit's back stack (PK.onBack), newest first. With the stack empty the app closes.
window.phoneBack = () => false;
let lastOpen = 0;
function showPath(path, select) {
  if (!path) return;
  while (screens.length) screens[screens.length - 1].pop();
  endSelect(); closePreview();
  if (tabCur !== "browse") tabsCtl.select("browse");
  openFolder(path);
  if (select) setTimeout(() => { const s = screens[screens.length - 1]; if (s && s.ctx && s.ctx.els.get(select)) { const b = s.ctx.els.get(select); b.scrollIntoView({ block: "center" }); b.classList.add("sel"); setTimeout(() => b.classList.remove("sel"), 2200); } }, 500);
}
function onEvent(ev) {
  if (ev.type === "files-open" && ev.at && ev.at !== lastOpen) { lastOpen = ev.at; loadBasics().then(() => showPath(ev.path, ev.select)); }
  else if (ev.type === "files" && !document.hidden) { if (screens.length) refreshTop(); else if (tabCur === "recents") loadRecents(); }
}
let started = false;
try {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* ignore */ } };
  // after a server restart the stream reconnects: refresh what is on screen
  es.onopen = () => { if (started && !document.hidden) { if (screens.length) refreshTop(); else if (tabCur === "recents") loadRecents(); } };
} catch (e) { /* no events */ }
// hidden: a previewed video stops (#149); audio keeps playing, as a music app would
document.addEventListener("visibilitychange", () => { if (document.hidden) { for (const v of document.querySelectorAll("#pv-stage video")) if (!v.paused) v.pause(); return; } if (!document.hidden) { if (screens.length) refreshTop(); else if (tabCur === "recents") loadRecents(); else if (tabCur === "browse") loadBrowse(); } });
window.addEventListener("focus", () => { if (screens.length) refreshTop(); });

(async () => {
  tabsCtl = PK.tabs($("tabs"), setTab, { key: "files" });
  for (const id of ["recents", "browse", "clean"]) PK.collapse($("tab-" + id).querySelector(".pk-header"), $("tab-" + id).querySelector(".pk-scroll"));
  await loadBasics();
  const p = await api("/api/files/pending");
  if (p.ok && p.path && p.at && p.at !== lastOpen) { lastOpen = p.at; showPath(p.path, p.select); }
  started = true;
})();
