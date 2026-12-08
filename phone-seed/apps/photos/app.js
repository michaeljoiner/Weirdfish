"use strict";
// Photos: library, albums, search, viewer. Back end: shell/photos.mjs (docs/APPS.md, "Photos app"). The editor is edit.js.
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
// fetch with a 20 s timeout (docs/APP-DESIGN.md "Stability"); throws like before when the phone does not answer
const api = (p, body, ms = 20000) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  return fetch(p, body === undefined ? { signal: ctl.signal } : { method: "POST", body: JSON.stringify(body), signal: ctl.signal }).then((r) => r.json()).finally(() => clearTimeout(t));
};
// WebKitGTK follows every touch tap with an emulated mouse press and release 20 to 40 ms later at the same spot (as
// shell/ui/app.js notes). The viewer took it for a second tap, so one tap zoomed like a double tap (owner 2026-10-29), and
// a tap in select mode could toggle twice. Mouse pointer events within 500 ms of a touch are dropped before any handler.
let touchAt = -1e9;
for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
  if (e.pointerType === "touch") touchAt = performance.now();
  else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
}, true);

// The home status bar above this app takes its colour from this tag (shell/ui/app.js appBar): black under the viewer,
// the page background otherwise (PK.syncBar with no colour reads it).
function barColor(c) { PK.syncBar(c || undefined); document.body.classList.toggle("viewing", !!c); }

const store = {
  get(k, d) { try { const v = localStorage.getItem("photos." + k); return v == null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("photos." + k, v); } catch (e) {} },
};

const ICON = {
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 017-2.6A4 4 0 0119 10c0 5.6-7 10-7 10z"/>',
  share: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>',
  edit: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  photos: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M5 18l5-5 3 3 2-2 4 4"/>',
  albums: '<rect x="5" y="8" width="14" height="12" rx="2"/><path d="M7 4.5h10"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  more: '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.2"/><rect x="13" y="4" width="7" height="7" rx="1.2"/><rect x="4" y="13" width="7" height="7" rx="1.2"/><rect x="13" y="13" width="7" height="7" rx="1.2"/>',
  wand: '<path d="M5 19L16 8"/><path d="M15 3v4M13 5h4M19 10v3M17.5 11.5h3"/>',
  rotate: '<path d="M4 4v6h6"/><path d="M5.6 15a7.5 7.5 0 101.8-8.3L4 10"/>',
  reset: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
  addalb: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>',
  minus: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12h8"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 11l5-3v8l-5-3z"/>',
  shot: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M10 18h4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  dl: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  text: '<path d="M4 7V5h16v2M12 5v14M9 19h6"/>',
  trim: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8 7.5L20 18M8 16.5L20 6"/>',
  eyeoff: '<path d="M3 3l18 18M10.6 6.1A9 9 0 0121 12a9.8 9.8 0 01-2.3 3.2M6.5 7.3A9.8 9.8 0 003 12c1.8 3.7 5 6 9 6 1.3 0 2.4-.2 3.5-.7"/><path d="M9.9 10a3 3 0 004.1 4.1"/>',
  eye: '<path d="M3 12c1.8-3.7 5-6 9-6s7.2 2.3 9 6c-1.8 3.7-5 6-9 6s-7.2-2.3-9-6z"/><circle cx="12" cy="12" r="3"/>',
  pen: '<path d="M4 20l4-1 11-11-3-3L5 16l-1 4z"/>',
  marker: '<path d="M9 15l-4 4h6l1-1M9 15l8-8 3 3-8 8-3-3z"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16v4M17 18h4"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
};
const ic = (n, cls = "") => `<svg viewBox="0 0 24 24"${cls ? ` class="${cls}"` : ""}>${ICON[n]}</svg>`;
const icon = (el, n, cls) => { el.innerHTML = ic(n, cls); };

// ---------------------------------------------------------------- state
let lib = [];                 // every item of the Library (not Downloads, not trash), newest first
let all = [];                 // plus Downloads
const byId = new Map();       // id -> item, trash items included
let st = { favorites: new Set(), albums: [], trash: [], edited: new Set(), hidden: new Set() };
let hiddenList = [];          // the Hidden album: kept out of the Library, Recents, search and the other albums
let loaded = false;

function prep(it) { it.d = it.d || 0; return it; }
async function loadAll() {
  let l, s;
  try { [l, s] = await Promise.all([api("/api/photos/library"), api("/api/photos/state")]); } catch (e) { return; }
  if (!l.ok || !s.ok) return;
  const raw = l.items.map(prep), hid = new Set(s.hidden || []);
  all = raw.filter((i) => !hid.has(i.id));
  hiddenList = raw.filter((i) => hid.has(i.id));
  lib = all.filter((i) => i.o !== "d");
  byId.clear();
  for (const i of raw) byId.set(i.id, i);
  for (const t of s.trash) { prep(t); byId.set(t.id, t); }
  st = { favorites: new Set(s.favorites), albums: s.albums, trash: s.trash, edited: new Set(s.edited), hidden: hid };
  loaded = true;
  renderAll();
}
let reloadTimer = null;
const reloadSoon = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(loadAll, 250); };

// ---------------------------------------------------------------- helpers
const WD = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const dayKey = (t) => { const d = new Date(t); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
function dayLabel(t) {
  const d = new Date(t), now = new Date(), diff = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff > 1 && diff < 7) return WD[d.getDay()];
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}
const monthLabel = (t) => new Date(t).toLocaleDateString(undefined, { month: "long" });
const timeLabel = (t) => PK.time(new Date(t));
const fmtDur = (s) => { s = Math.round(s); const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`; };
const fmtSize = (n) => n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;
const thumb = (it) => `/api/photos/thumb?id=${enc(it.id)}&v=${it.s}`;
// the album covers and the Months and Years cards show wider than a grid tile: the 512 px crop keeps them sharp
const thumbL = (it) => `/api/photos/thumb?id=${enc(it.id)}&size=512&v=${it.s}`;
const fileUrl = (it) => `/api/photos/file?id=${enc(it.id)}&v=${it.s}`;
const isFav = (it) => st.favorites.has(it.id);
function counts(items) {
  const v = items.filter((i) => i.k === "v").length;
  return [items.length - v ? plural(items.length - v, "Photo") : "", v ? plural(v, "Video") : ""].filter(Boolean).join(", ");
}
const toast = (msg) => PK.toast(msg, 2200);

// ---------------------------------------------------------------- sheets
// Bottom sheets are the kit's (PK.sheet: grabber, swipe down, backdrop, Back). sheet(html, setup) keeps the old call
// shape for edit.js and livetext.js: a leading <h2> becomes the sheet's title, ".btn" rows become kit rows in a group,
// ".two" buttons become kit buttons. setup(body, close); returns {el (the sheet, its title is el's h2), close}.
function sheet(html, setup, cls = "", onClose = null) {
  let title = "";
  const m = /^<h2>([\s\S]*?)<\/h2>/.exec(html);
  if (m) { const t = document.createElement("div"); t.innerHTML = m[1]; title = t.textContent; html = html.slice(m[0].length); }
  const s = PK.sheet({ title, body: html, cls, onClose });
  const body = s.body;
  const rows = [...body.querySelectorAll(":scope > .btn")];
  if (rows.length) { const g = document.createElement("div"); g.className = "pk-group"; rows[0].before(g); g.append(...rows); }
  for (const b of rows) b.classList.add("pk-row", ...(b.classList.contains("red") ? ["pk-danger"] : []));
  for (const b of body.querySelectorAll(".two > button")) b.classList.add("pk-btn", ...(b.classList.contains("pri") ? ["pk-primary"] : b.classList.contains("red") ? ["pk-danger"] : []));
  if (setup) setup(body, s.close);
  return { el: s.el, close: s.close };
}
function choose(title, buttons) {   // buttons: [{label, icon?, red?, small?, run}]
  return sheet(`${title ? `<h2>${esc(title)}</h2>` : ""}` + buttons.map((b, i) => `<button class="btn${b.red ? " red" : ""}" data-i="${i}">${b.icon ? ic(b.icon) : ""}<span class="pk-main pk-label">${b.label}</span>${b.small ? `<small>${b.small}</small>` : ""}</button>`).join(""),
    (el, close) => el.addEventListener("click", (e) => { const b = e.target.closest(".btn"); if (b) { close(); buttons[+b.dataset.i].run(); } }));
}
const confirmSheet = (title, msg, ok, danger = true) => PK.confirm(title, { ok, danger, detail: msg || "" });
function promptSheet(title, value, ok) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    sheet(`<h2>${esc(title)}</h2><input type="text" maxlength="60" value="${esc(value)}"><div class="two"><button data-v="0">Cancel</button><button class="pri" data-v="1">${ok}</button></div>`,
      (el, close) => {
        const inp = el.querySelector("input");
        const go = () => { const v = inp.value.trim(); if (v) { fin(v); close(); } };
        el.addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; if (b.dataset.v === "1") go(); else close(); });
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
        setTimeout(() => { inp.focus(); inp.select(); }, 300);
      }, "", () => fin(null));
  });
}

// ---------------------------------------------------------------- actions on ids
const idsOf = (items) => items.map((i) => i.id);
async function shareIds(ids) {
  const r = await api("/api/photos/share", { ids }).catch(() => ({ ok: false }));
  if (!r.ok) toast(r.error || "Could not open Share");
}
async function favIds(ids, on) {
  for (const id of ids) on ? st.favorites.add(id) : st.favorites.delete(id);
  refreshMarks();
  await api("/api/photos/favorite", { ids, on });
  reloadSoon();
}
async function deleteIds(ids) {
  const r = await api("/api/photos/delete", { ids });
  if (r.ok) toast(ids.length === 1 ? "Moved to Recently deleted" : `${ids.length} moved to Recently deleted`);
  await loadAll();
  return r.ok;
}
async function addToAlbum(ids, then) {
  const pick = async (a) => {
    const r = await api("/api/photos/album", { action: "add", id: a.id, ids });
    toast(r.ok ? `Added to ${a.name}` : "Could not add");
    await loadAll();
    if (then) then();
  };
  const create = async () => {
    const name = await promptSheet("New album", "", "Save");
    if (!name) return;
    const r = await api("/api/photos/album", { action: "create", name, ids });
    toast(r.ok ? `Added to ${name}` : r.error || "Could not create");
    await loadAll();
    if (then) then();
  };
  const html = `<h2>Add to album</h2><div class="pk-group"><button class="pk-row albrow" data-n="1"><span class="ph">${ic("plus")}</span><span class="pk-main pk-label">New album</span></button>` +
    st.albums.map((a, i) => { const c = a.items.map((x) => byId.get(x)).filter(Boolean)[0]; return `<button class="pk-row albrow" data-a="${i}">${c ? `<img src="${thumb(c)}" alt="">` : `<span class="ph">${ic("photos")}</span>`}<span class="pk-main pk-label">${esc(a.name)}</span></button>`; }).join("") + `</div>`;
  sheet(html, (el, close) => el.addEventListener("click", (e) => {
    const b = e.target.closest(".albrow");
    if (!b) return;
    close();
    if (b.dataset.n) create(); else pick(st.albums[+b.dataset.a]);
  }));
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
async function askDelete(ids) {
  const one = ids.length === 1, it = byId.get(ids[0]);
  const w = one ? (it && it.k === "v" ? "Video" : "Photo") : `${ids.length} Items`;
  return confirmSheet(`Delete ${w}?`, "It stays in Recently deleted for 30 days.", `Delete ${w}`) .then((ok) => ok && deleteIds(ids));
}
async function purgeIds(ids) {
  const ok = await confirmSheet(ids.length === 1 ? "Delete this item for good?" : `Delete ${ids.length} items for good?`, "This can't be undone.", "Delete");
  if (!ok) return false;
  await api("/api/photos/purge", { ids });
  await loadAll();
  return true;
}
async function restoreIds(ids) {
  await api("/api/photos/restore", { ids });
  toast(ids.length === 1 ? "Restored" : `${ids.length} restored`);
  await loadAll();
}

// ---------------------------------------------------------------- Grid: days, months or years, lazy thumbnails, selection
class Grid {
  constructor(el, o) {
    this.el = el; this.o = o; this.items = []; this.mode = "days"; this.sel = new Set(); this.selecting = false;
    this.io = new IntersectionObserver((es) => {
      for (const e of es) {
        const img = e.target.querySelector("img");
        if (!img) continue;
        if (e.isIntersecting) { if (!img.getAttribute("src")) img.src = img.dataset.src; } else if (img.getAttribute("src")) img.removeAttribute("src");
      }
    }, { root: el, rootMargin: "700px 0px" });
    el.addEventListener("click", (e) => this.click(e));
    el.addEventListener("pointerdown", (e) => this.down(e));
    el.addEventListener("pointermove", (e) => this.move(e));
    el.addEventListener("pointerup", (e) => this.up(e));
    el.addEventListener("pointercancel", (e) => this.up(e, true));
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.pts = new Map();
  }
  set(items, mode = this.mode) {
    this.items = items; this.mode = mode;
    const keep = this.el.scrollTop;
    this.io.disconnect();
    this.el.replaceChildren();
    this.el.classList.toggle("selecting", this.selecting);
    this.sel = new Set([...this.sel].filter((id) => items.some((i) => i.id === id)));
    if (!items.length) { this.el.innerHTML = this.o.empty ? this.o.empty() : '<div class="pk-empty"><b>Nothing here</b></div>'; return; }
    const frag = document.createDocumentFragment();
    if (mode === "days") this.buildDays(frag); else this.buildCards(frag, mode);
    this.el.append(frag);
    this.el.style.setProperty("--cols", this.o.cols ? this.o.cols() : 3);
    this.el.querySelectorAll(".t").forEach((t) => this.io.observe(t));
    this.el.scrollTop = keep;
    this.refresh();
  }
  tile(it, i) {
    const b = document.createElement("button");
    b.className = "t" + (it.p ? " proc" : ""); b.dataset.i = i; b.dataset.id = it.id;
    // a name for screen readers and the phone-use agent (an unlabeled tile needed the owner's OK to tap, #102)
    b.setAttribute("aria-label", `${it.k === "v" ? "Video" : "Photo"}, ${dayLabel(it.t)} ${timeLabel(it.t)}`);
    b.innerHTML = `<img alt="" draggable="false" data-src="${thumb(it)}">` +
      (it.k === "v" ? `<span class="dur">${ic("play", "fill")}${it.d ? fmtDur(it.d) : ""}</span>` : "") +
      `<span class="fv" hidden>${ic("heart", "fill")}</span><span class="ck">${ic("check")}</span>`;
    return b;
  }
  buildDays(frag) {
    let cur = null, g = null, key = 0, n = 0;
    this.items.forEach((it, i) => {
      const k = dayKey(it.t);
      if (k !== key) {
        key = k;
        cur = document.createElement("section"); cur.className = "day"; cur.dataset.key = k; cur.dataset.t = it.t;
        const h = document.createElement("div"); h.className = "dh";
        h.innerHTML = `<span>${dayLabel(it.t)}</span><button class="dsel" hidden>Select</button>`;
        g = document.createElement("div"); g.className = "g";
        cur.append(h, g); frag.append(cur);
      }
      g.append(this.tile(it, i));
    });
  }
  buildCards(frag, mode) {
    const groups = new Map();
    this.items.forEach((it) => {
      const d = new Date(it.t), k = mode === "years" ? String(d.getFullYear()) : d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    });
    const wrap = document.createElement("div"); wrap.className = "cards";
    let year = 0;
    for (const [k, list] of groups) {
      const d = new Date(list[0].t);
      if (mode === "months" && d.getFullYear() !== year) { year = d.getFullYear(); const y = document.createElement("div"); y.className = "ytitle"; y.textContent = year; y.dataset.year = year; wrap.append(y); }
      const c = document.createElement("button"); c.className = "card t"; c.dataset.key = k; c.dataset.t = list[0].t;
      c.innerHTML = `<img alt="" draggable="false" data-src="${thumbL(list[0])}"><span>${mode === "years" ? d.getFullYear() : monthLabel(list[0].t)}<small>${counts(list)}</small></span>`;
      wrap.append(c);
    }
    frag.append(wrap);
  }
  refresh() {   // heart and selection marks
    this.el.querySelectorAll(".t[data-id]").forEach((t) => {
      const on = this.sel.has(t.dataset.id);
      t.classList.toggle("sel", on);
      const f = t.querySelector(".fv"); if (f) f.hidden = !st.favorites.has(t.dataset.id);
    });
    this.el.querySelectorAll(".dsel").forEach((b) => { b.hidden = !this.selecting; });
    this.el.classList.toggle("selecting", this.selecting);
  }
  setSelecting(on) {
    this.selecting = on;
    if (!on) this.sel.clear();
    this.refresh();
    if (this.o.onSel) this.o.onSel(this);
  }
  toggle(id, on) {
    if (on === undefined) on = !this.sel.has(id);
    on ? this.sel.add(id) : this.sel.delete(id);
    const t = this.el.querySelector(`.t[data-id="${CSS.escape(id)}"]`);
    if (t) t.classList.toggle("sel", on);
    if (this.o.onSel) this.o.onSel(this);
  }
  selected() { return this.items.filter((i) => this.sel.has(i.id)); }
  scrollToKey(k) {
    const d = this.el.querySelector(`.day[data-key="${k}"]`);
    if (d) this.el.scrollTop = d.offsetTop;
  }
  scrollToTime(t) {   // the day group at or after t (newest first: the first one not newer than t)
    const days = [...this.el.querySelectorAll(".day")];
    const d = days.find((x) => +x.dataset.t <= t) || days[days.length - 1];
    if (d) this.el.scrollTop = d.offsetTop;
  }
  click(e) {
    if (this.swallow) { this.swallow = false; return; }
    const ds = e.target.closest(".dsel");
    if (ds) {
      const day = ds.closest(".day"), ts = [...day.querySelectorAll(".t")], all = ts.every((t) => this.sel.has(t.dataset.id));
      ts.forEach((t) => this.toggle(t.dataset.id, !all));
      return;
    }
    const t = e.target.closest(".t");
    if (!t) return;
    if (t.classList.contains("card")) { if (this.o.onJump) this.o.onJump(this.mode, t.dataset.key, +t.dataset.t); return; }
    const it = this.items[+t.dataset.i];
    if (!it) return;
    if (this.selecting) this.toggle(it.id); else this.o.onOpen(it, +t.dataset.i, this.items);
  }
  // long press starts selecting, a sideways drag while selecting sweeps, two fingers pinch (zoom level)
  down(e) {
    this.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pts.size === 2) {
      clearTimeout(this.lp);
      const [a, b] = [...this.pts.values()];
      this.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y), done: false };
      this.drag = null;
      return;
    }
    const t = e.target.closest(".t:not(.card)");
    this.drag = t ? { x: e.clientX, y: e.clientY, sweeping: false, mode: null, last: t.dataset.id, start: t } : null;
    clearTimeout(this.lp);
    if (t && !this.selecting && this.o.canSelect !== false) {
      this.lp = setTimeout(() => {
        if (!this.drag || this.pinch) return;
        this.swallow = true;
        this.setSelecting(true);
        this.toggle(t.dataset.id, true);
        PK.haptic("click");
        this.drag = null;
      }, PK.LONG_PRESS_MS);   // delegated over tiles with pinch and sweep, so it keeps its own timer but the shared time
    }
  }
  move(e) {
    const p = this.pts.get(e.pointerId);
    if (p) { p.x = e.clientX; p.y = e.clientY; }
    if (this.pinch && this.pts.size === 2 && !this.pinch.done) {
      const [a, b] = [...this.pts.values()], r = Math.hypot(a.x - b.x, a.y - b.y) / (this.pinch.d0 || 1);
      if (r > 1.35) { this.pinch.done = true; this.o.onPinch && this.o.onPinch(1); }
      else if (r < 0.72) { this.pinch.done = true; this.o.onPinch && this.o.onPinch(-1); }
      return;
    }
    const d = this.drag;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 10) clearTimeout(this.lp);
    if (!this.selecting) return;
    if (!d.sweeping && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      d.sweeping = true;
      d.mode = !this.sel.has(d.start.dataset.id);   // the first tile decides: select or deselect
      this.toggle(d.start.dataset.id, d.mode);
      try { this.el.setPointerCapture(e.pointerId); } catch (x) {}
    }
    if (d.sweeping) {
      const t = document.elementFromPoint(e.clientX, e.clientY);
      const tile = t && t.closest && t.closest(".t:not(.card)");
      if (tile && tile.dataset.id !== d.last) { d.last = tile.dataset.id; this.toggle(tile.dataset.id, d.mode); }
      this.swallow = true;
    }
  }
  up(e) {
    clearTimeout(this.lp);
    this.pts.delete(e.pointerId);
    if (this.pts.size < 2) this.pinch = null;
    if (this.drag && this.drag.sweeping) this.swallow = true;
    if (this.swallow) setTimeout(() => { this.swallow = false; }, 80);   // the click that follows a long press or a sweep
    if (!this.pts.size) this.drag = null;
  }
}

// ---------------------------------------------------------------- Library tab
let zmode = store.get("zmode", "days");
let cols = +store.get("cols", 3) === 5 ? 5 : 3;
const libGrid = new Grid($("lib-scroll"), {
  cols: () => cols,
  empty: () => `<div class="pk-empty">${ic("photos")}<b>No photos or videos</b>Pictures you take with the Camera, screenshots and videos show up here.<br><button class="pk-btn pk-primary" id="open-cam">Open Camera</button></div>`,
  onOpen: (it, i, list) => openViewer(list, i, "lib"),
  onSel: (g) => selUpdate(g, "lib"),
  onJump: (mode, key, t) => { setZ("days"); libGrid.scrollToTime(t); },
  onPinch: (d) => zoomStep(d),
});
$("lib-scroll").addEventListener("click", (e) => { if (e.target.id === "open-cam") api("/api/open", { app: "camera" }).catch(() => {}); });
function setZ(m) {
  zmode = m; store.set("zmode", m);
  document.querySelectorAll("#lib-seg button").forEach((b) => b.classList.toggle("pk-on", b.dataset.z === m));
  if (m !== "days" && libGrid.selecting) libGrid.setSelecting(false);
  $("lib-select").hidden = m !== "days"; $("lib-cols").hidden = m !== "days";
  libGrid.set(lib, m);
  if (window.extras) extras.after();
}
function setCols(n) { cols = n; store.set("cols", n); $("lib-cols").innerHTML = ic("grid") + `<span>${n}</span>`; $("lib-cols").setAttribute("aria-label", `${n} columns`); libGrid.el.style.setProperty("--cols", n); }
function zoomStep(d) {   // d > 0: zoom in (fewer columns, then days, months, years)
  const order = ["years", "months", "d5", "d3"];
  let i = order.indexOf(zmode === "days" ? (cols === 5 ? "d5" : "d3") : zmode);
  i = Math.max(0, Math.min(3, i + d));
  const s = order[i];
  if (s === "d3") { setCols(3); if (zmode !== "days") setZ("days"); } else if (s === "d5") { setCols(5); if (zmode !== "days") setZ("days"); } else setZ(s);
}
$("lib-seg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setZ(b.dataset.z); });
$("lib-cols").addEventListener("click", () => setCols(cols === 3 ? 5 : 3));
$("lib-select").addEventListener("click", () => libGrid.setSelecting(!libGrid.selecting));

// ---------------------------------------------------------------- selection bar
let selCtx = null;   // {grid, kind, def}
function selUpdate(g, kind, def) {
  const bar = $("selbar");
  const n = g.sel.size;
  const selTitle = (base) => g.selecting ? (n ? `${n} selected` : "Select items") : base;
  if (g === libGrid) { $("lib-select").textContent = g.selecting ? "Cancel" : "Select"; $("lib-title").textContent = $("lib-navt").textContent = selTitle("Library"); }
  if (g === alGrid) { $("al-select").textContent = g.selecting ? "Cancel" : "Select"; $("al-title").textContent = $("al-navt").textContent = selTitle(curAlbum ? curAlbum.name : ""); }
  if (g === pkGrid) { $("pk-title").textContent = n ? `${n} selected` : "Add photos"; $("pk-done").disabled = !n; return; }
  if (g === srGrid) { /* search results: select through long press */ }
  if (!g.selecting) { if (selCtx && selCtx.grid === g) { selCtx = null; bar.hidden = true; } return; }
  selCtx = { grid: g, kind, def };
  const b = (id, i, l, cls = "") => `<button data-a="${id}" class="${cls}"${n ? "" : " disabled"}>${ic(i)}${l}</button>`;
  const user = def && def.kind === "user";
  bar.innerHTML = kind === "trash"
    ? b("restore", "rotate", "Restore") + b("purge", "trash", "Delete", "red")
    : b("share", "share", "Share") + b("fav", "heart", g.selected().length && g.selected().every(isFav) ? "Unfavorite" : "Favorite") + b("add", "addalb", "Add to album") +
      (user ? b("remove", "minus", "Remove") : "") + b("del", "trash", "Delete", "red");
  bar.hidden = false;
}
$("selbar").addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn || !selCtx) return;
  const g = selCtx.grid, items = g.selected(), ids = idsOf(items), a = btn.dataset.a;
  const done = () => g.setSelecting(false);
  if (a === "share") { shareIds(ids); }
  else if (a === "fav") { const on = !items.every(isFav); await favIds(ids, on); done(); }
  else if (a === "add") addToAlbum(ids, done);
  else if (a === "remove") { await api("/api/photos/album", { action: "remove", id: selCtx.def.id.slice(1), ids }); await loadAll(); done(); }
  else if (a === "del") { if (await askDelete(ids)) done(); }
  else if (a === "restore") { await restoreIds(ids); done(); }
  else if (a === "purge") { if (await purgeIds(ids)) done(); }
});

// ---------------------------------------------------------------- Albums tab
const SMART = [
  { id: "all", name: "Recents", icon: "clock", f: () => lib },
  { id: "fav", name: "Favorites", icon: "heart", f: () => lib.filter(isFav) },
  { id: "camera", name: "Camera", icon: "camera", f: () => lib.filter((i) => i.o === "c" && i.k === "i") },
  { id: "videos", name: "Videos", icon: "video", f: () => lib.filter((i) => i.k === "v") },
  { id: "shots", name: "Screenshots", icon: "shot", f: () => lib.filter((i) => i.o === "s") },
  { id: "dl", name: "Downloads", icon: "dl", f: () => all.filter((i) => i.o === "d") },
  { id: "hidden", name: "Hidden", icon: "eyeoff", f: () => hiddenList },
];
function albumItems(def) {
  if (def.kind === "trash") return st.trash;
  if (def.kind === "user") { const a = st.albums.find((x) => "a" + x.id === def.id || x.id === def.id.slice(1)); return a ? a.items.map((i) => byId.get(i)).filter((i) => i && !st.hidden.has(i.id)) : []; }
  return def.f();
}
const sortT = (l) => l.slice().sort((a, b) => b.t - a.t);
function renderAlbums() {
  const el = $("alb-scroll");
  const user = st.albums.map((a) => ({ id: "a" + a.id, name: a.name, kind: "user", a }));
  let h = `<div class="pk-section-h">My albums</div>`;
  if (user.length) {
    h += `<div class="alb">` + user.map((d) => { const l = albumItems(d), c = sortT(l)[0]; return `<button class="ac" data-id="${d.id}"><div class="cv">${c ? `<img alt="" src="${thumbL(c)}">` : ic("photos")}</div><b>${esc(d.name)}</b><small>${l.length}</small></button>`; }).join("") + `</div>`;
  } else h += `<div class="pk-empty" style="padding:24px 28px"><b>No albums yet</b>Tap + to make one.</div>`;
  const row = (id, icn, name, n) => `<button class="pk-row pk-chev" data-id="${id}">${ic(icn)}<span class="pk-main pk-label">${name}</span><span class="pk-value">${n}</span></button>`;
  h += `<div class="pk-section-h">Smart albums</div><div class="pk-group smart">` +
    SMART.map((d) => row(d.id, d.icon, d.name, d.f().length)).join("") + row("trash", "trash", "Recently deleted", st.trash.length) + `</div>`;
  el.innerHTML = h;
}
$("alb-scroll").addEventListener("click", (e) => {
  const b = e.target.closest("[data-id]");
  if (!b) return;
  const id = b.dataset.id;
  if (id === "trash") return openAlbum({ id, name: "Recently deleted", kind: "trash" });
  const s = SMART.find((d) => d.id === id);
  if (s) return openAlbum({ ...s, kind: "smart" });
  const a = st.albums.find((x) => "a" + x.id === id);
  if (a) openAlbum({ id, name: a.name, kind: "user" });
});
$("alb-new").innerHTML = ic("plus");
$("alb-new").addEventListener("click", async () => {
  const name = await promptSheet("New album", "", "Create");
  if (!name) return;
  const r = await api("/api/photos/album", { action: "create", name });
  await loadAll();
  if (r.ok) openAlbum({ id: "a" + r.album.id, name: r.album.name, kind: "user" });
});

// ---------------------------------------------------------------- album view
let curAlbum = null;
const alGrid = new Grid($("al-scroll"), {
  cols: () => cols,
  empty: () => curAlbum && curAlbum.kind === "user" ? `<div class="pk-empty">${ic("albums")}<b>Empty album</b>Add photos and videos from your library.<br><button class="pk-btn pk-primary" id="al-add">Add photos</button></div>`
    : curAlbum && curAlbum.kind === "trash" ? `<div class="pk-empty">${ic("trash")}<b>Nothing deleted</b>Deleted items stay here for 30 days.</div>`
    : `<div class="pk-empty">${ic("photos")}<b>Nothing here</b></div>`,
  onOpen: (it, i, list) => openViewer(list, i, curAlbum.kind === "trash" ? "trash" : curAlbum.kind === "user" ? "user" : "lib", curAlbum),
  onSel: (g) => selUpdate(g, curAlbum && curAlbum.kind === "trash" ? "trash" : "album", curAlbum),
  onPinch: (d) => setCols(d > 0 ? 3 : 5) || alGrid.set(alGrid.items),
});
$("al-scroll").addEventListener("click", (e) => { if (e.target.id === "al-add") openPicker(curAlbum); });
function renderAlbumView() {
  if (!curAlbum) return;
  if (curAlbum.kind === "user") { const a = st.albums.find((x) => "a" + x.id === curAlbum.id); if (!a) return closeAlbum(); curAlbum.name = a.name; }
  const items = sortT(albumItems(curAlbum));
  if (!alGrid.selecting) $("al-title").textContent = $("al-navt").textContent = curAlbum.name;
  $("al-sub").textContent = curAlbum.kind === "trash" ? (items.length ? "Items are deleted for good after 30 days." : "") : counts(items);
  $("al-select").hidden = !items.length;
  alGrid.set(items, "days");
}
// The album is a pushed screen (kit .pk-screen look and slide); Back is window.phoneBack below, because selection
// inside the album must end before the album closes.
let alCloseT = 0;
function openAlbum(def) {
  curAlbum = { ...def };
  clearTimeout(alCloseT);
  const el = $("album");
  el.hidden = false; el.classList.add("pk-screen");
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("pk-open")));
  $("al-head").classList.remove("pk-collapsed");
  alGrid.selecting = false; alGrid.sel.clear();
  $("al-title").textContent = $("al-navt").textContent = def.name;
  $("al-more").hidden = def.kind === "smart";
  icon($("al-more"), "more", "fill");
  $("al-scroll").scrollTop = 0;
  renderAlbumView();
  selUpdate(alGrid, "album", def);
}
function closeAlbum() {
  if (alGrid.selecting) alGrid.setSelecting(false);
  curAlbum = null;
  $("album").classList.remove("pk-open");
  alCloseT = setTimeout(() => { if (curAlbum) return; $("album").hidden = true; $("al-scroll").replaceChildren(); alGrid.io.disconnect(); }, 300);
}
$("al-back").addEventListener("click", closeAlbum);
$("al-select").addEventListener("click", () => alGrid.setSelecting(!alGrid.selecting));
$("al-more").addEventListener("click", () => {
  const d = curAlbum;
  if (!d) return;
  if (d.kind === "trash") {
    if (!st.trash.length) return;
    choose("Recently deleted", [{ label: "Recover all", icon: "rotate", run: () => restoreIds(idsOf(st.trash)) },
      { label: "Delete all", icon: "trash", red: true, run: async () => { if (await confirmSheet("Delete everything for good?", "This can't be undone.", "Delete all")) { await api("/api/photos/purge", { all: true }); await loadAll(); } } }]);
  } else {
    choose(d.name, [
      { label: "Add photos", icon: "plus", run: () => openPicker(d) },
      { label: "Rename album", icon: "edit", run: async () => { const n = await promptSheet("Rename album", d.name, "Save"); if (n) { await api("/api/photos/album", { action: "rename", id: d.id.slice(1), name: n }); await loadAll(); } } },
      { label: "Delete album", icon: "trash", red: true, run: async () => { if (await confirmSheet(`Delete "${d.name}"?`, "The photos stay in your library.", "Delete album")) { await api("/api/photos/album", { action: "delete", id: d.id.slice(1) }); closeAlbum(); await loadAll(); } } },
    ]);
  }
});

// ---------------------------------------------------------------- picker (add to a user album)
let pkAlbum = null;
const pkGrid = new Grid($("pk-scroll"), { cols: () => cols, canSelect: false, onOpen: () => {}, onSel: (g) => selUpdate(g, "picker"), onPinch: (d) => setCols(d > 0 ? 3 : 5) || pkGrid.set(pkGrid.items) });
function openPicker(def) {
  pkAlbum = def;
  $("picker").hidden = false;
  pkGrid.selecting = true; pkGrid.sel.clear();
  const inAlbum = new Set(albumItems(def).map((i) => i.id));
  pkGrid.set(lib.filter((i) => !inAlbum.has(i.id)), "days");
  pkGrid.selecting = true; pkGrid.refresh();
  $("pk-scroll").scrollTop = 0;
  selUpdate(pkGrid, "picker");
}
function closePicker() { $("picker").hidden = true; pkGrid.selecting = false; pkGrid.sel.clear(); pkGrid.io.disconnect(); $("pk-scroll").replaceChildren(); }
pkGrid.o.onOpen = (it) => pkGrid.toggle(it.id);
$("pk-cancel").addEventListener("click", closePicker);
$("pk-done").addEventListener("click", async () => {
  const ids = idsOf(pkGrid.selected());
  closePicker();
  if (ids.length) { await api("/api/photos/album", { action: "add", id: pkAlbum.id.slice(1), ids }); await loadAll(); toast(`Added ${ids.length}`); }
});

// ---------------------------------------------------------------- Search tab
let srTimer = null, ocrIds = new Set(), srSeq = 0;
const srGrid = new Grid($("srch-scroll"), { cols: () => cols, canSelect: true, onOpen: (it, i, list) => openViewer(list, i, "lib"), onSel: (g) => selUpdate(g, "search"), onPinch: (d) => setCols(d > 0 ? 3 : 5) || srGrid.set(srGrid.items),
  empty: () => `<div class="pk-empty">${ic("search")}<b>No results</b>Try a month, a year, a file name, an album or words in a screenshot.</div>` });
function searchText(it, albumNames) {
  if (!it._s) {
    const d = new Date(it.t);
    it._s = [it.id.split("/").pop().toLowerCase(), d.toLocaleDateString("en-US", { month: "long" }).toLowerCase(), d.toLocaleDateString("en-US", { month: "short" }).toLowerCase(),
      String(d.getFullYear()), String(d.getDate()), WD[d.getDay()].toLowerCase(),
      it.k === "v" ? "video videos" : "photo photos picture image", it.o === "s" ? "screenshot screenshots" : "", it.o === "c" ? "camera" : "", it.o === "d" ? "downloads" : ""].join(" ");
  }
  return it._s + " " + (isFav(it) ? "favorite favorites " : "") + (albumNames.get(it.id) || "");
}
function runSearch() {
  const q = $("s-in").value.trim().toLowerCase();
  $("s-clear").hidden = !q;
  const box = $("srch-scroll");
  if (!q) { srGrid.io.disconnect(); renderSuggest(); return; }
  const names = new Map();
  for (const a of st.albums) for (const id of a.items) names.set(id, (names.get(id) || "") + " " + a.name.toLowerCase());
  const toks = q.split(/\s+/);
  const hit = all.filter((it) => { const s = searchText(it, names); return toks.every((t) => s.includes(t)) || ocrIds.has(it.id); });
  box.dataset.mode = "results";
  srGrid.set(hit, "days");
  const seq = ++srSeq;
  clearTimeout(srTimer);
  if (q.length >= 2) srTimer = setTimeout(async () => {   // Live Text of screenshots already read by the Screenshots app
    const r = await api("/api/photos/search?q=" + enc(q)).catch(() => null);
    if (seq !== srSeq || !r || !r.ids) return;
    const n = new Set(r.ids);
    if (n.size !== ocrIds.size || r.ids.some((i) => !ocrIds.has(i))) { ocrIds = n; runSearch(); }
  }, 350);
}
function renderSuggest() {
  const months = [], seen = new Set();
  for (const it of lib) { const d = new Date(it.t), k = d.getFullYear() * 100 + d.getMonth(); if (!seen.has(k)) { seen.add(k); months.push(`${monthLabel(it.t)} ${d.getFullYear()}`); } if (months.length >= 6) break; }
  const words = ["Videos", "Screenshots", "Favorites", "Camera", ...st.albums.slice(0, 6).map((a) => a.name), ...months];
  if (!lib.length && loaded) { $("srch-scroll").dataset.mode = ""; $("srch-scroll").innerHTML = `<div class="pk-empty">${ic("search")}<b>Nothing to search yet</b>Photos, videos and screenshots show up here once there are some.</div>`; return; }
  $("srch-scroll").dataset.mode = "";
  $("srch-scroll").innerHTML = `<div class="chips">${words.map((w) => `<button class="chip">${esc(w)}</button>`).join("")}</div>`;
}
$("srch-scroll").addEventListener("click", (e) => { const c = e.target.closest(".chip"); if (c && c.parentElement.className === "chips" && !c.id) { $("s-in").value = c.textContent; ocrIds = new Set(); runSearch(); } });
$("s-in").addEventListener("input", () => { ocrIds = new Set(); runSearch(); });
$("s-clear").addEventListener("click", () => { $("s-in").value = ""; ocrIds = new Set(); runSearch(); $("s-in").focus(); });
$("s-in").addEventListener("focus", () => setTimeout(() => $("s-in").scrollIntoView({ block: "center" }), 250));
$("s-clear").innerHTML = ic("close");

// ---------------------------------------------------------------- tabs, render
let tab = "lib";
function setTab(t) {
  tab = t;
  for (const n of ["lib", "albums", "search"]) { $("tab-" + n).hidden = n !== t; }
  if (t === "albums") renderAlbums();
  if (t === "search") { runSearch(); }
}
// The kit's tab bar (PK.tabs remembers the tab). Tapping the current tab scrolls it to the top.
document.querySelectorAll("#tabs button").forEach((b, i) => b.insertAdjacentHTML("afterbegin", ic(["photos", "albums", "search"][i])));
let tabsReady = false;
const tabsCtl = PK.tabs($("tabs"), (t) => {
  if (tabsReady && t === tab) { const s = { lib: "lib-scroll", albums: "alb-scroll", search: "srch-scroll" }[tab]; $(s).scrollTo({ top: 0 }); return; }
  if (selCtx) selCtx.grid.setSelecting(false);
  setTab(t);
}, { key: "photos" });
tabsReady = true;
function refreshMarks() { for (const g of [libGrid, alGrid, srGrid, pkGrid]) g.refresh(); }
function renderAll() {
  $("lib-sub").textContent = lib.length ? counts(lib) : "";
  libGrid.set(lib, zmode);
  if (tab === "albums") renderAlbums();
  if (tab === "search") runSearch();
  if (curAlbum) renderAlbumView();
  if (V.open) viewerSync();
  if (window.extras) extras.after();
}

// ---------------------------------------------------------------- viewer
const V = { open: false, list: [], i: 0, ctx: "lib", def: null, z: 1, px: 0, py: 0, tx: 0, chrome: true, el: new Map(), anim: false };
const GAP = 16;
const SW = () => $("vstage").clientWidth, SH = () => $("vstage").clientHeight;
const cur = () => V.list[V.i];
function openViewer(list, i, ctx, def) {
  V.list = list.slice(); V.i = i; V.ctx = ctx; V.def = def || null; V.open = true; V.z = 1; V.px = V.py = V.tx = 0; V.chrome = true;
  $("viewer").hidden = false;
  $("vstage").style.transform = ""; $("viewer").style.background = "";
  buildBars();
  viewerSync();
  setChrome(true);
  barColor("#000");
}
window.closeViewerAll = () => closeViewer();
function closeViewer() {
  V.open = false;
  if (window.liveText) liveText.off();
  for (const [, e] of V.el) { const v = e.querySelector("video"); if (v) { v.pause(); v.removeAttribute("src"); v.load(); } }
  $("vstage").replaceChildren(); V.el.clear();
  $("viewer").hidden = true; closeInfo();
  barColor("");
}
function slideFor(it) {
  const s = document.createElement("div");
  s.className = "slide"; s.dataset.sig = it.id + "|" + it.s;
  if (it.k === "v") {
    const v = document.createElement("video");
    v.controls = true; v.playsInline = true; v.preload = "metadata"; v.poster = thumb(it); v.src = fileUrl(it);
    s.append(v);
  } else {
    const sp = document.createElement("i"); sp.className = "spin"; s.append(sp);
    const im = document.createElement("img");
    im.alt = ""; im.draggable = false; im.decoding = "async";
    const web = /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(it.id) || it.id.startsWith("trash/") && /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(it.id);
    // A 2048 px JPEG first, for this slide and both neighbours: three full originals were 150 MB decoded at 12.5 MP and
    // 600 MB at 50 MP (#149). The original replaces it past 1.5x zoom (fullRes, from layout). GIFs stay whole (motion).
    const gif = /\.gif$/i.test(it.id);
    im.src = gif || it.p ? fileUrl(it) : `/api/photos/thumb?id=${enc(it.id)}&size=2048&v=${it.s}`;
    if (web && !gif && !it.p) im.dataset.full = fileUrl(it);
    im.onload = () => sp.remove(); im.onerror = () => { sp.remove(); if (!im.dataset.fb) { im.dataset.fb = 1; im.src = thumb(it); } };
    s.append(im);
  }
  return s;
}
function viewerSync() {   // slides for i-1, i, i+1; the list may have changed under us
  if (!V.open) return;
  V.list = V.list.map((x) => byId.get(x.id) || null).filter(Boolean);
  if (!V.list.length) return closeViewer();
  V.i = Math.max(0, Math.min(V.list.length - 1, V.i));
  const want = new Map();
  for (const o of [-1, 0, 1]) { const it = V.list[V.i + o]; if (it) want.set(it.id, it); }
  for (const [id, e] of [...V.el]) {
    const it = want.get(id);
    if (!it || e.dataset.sig !== it.id + "|" + it.s) { const v = e.querySelector("video"); if (v) { v.pause(); v.removeAttribute("src"); } e.remove(); V.el.delete(id); }
  }
  for (const [id, it] of want) if (!V.el.has(id)) { const s = slideFor(it); V.el.set(id, s); $("vstage").append(s); }
  layout(false);
  viewerInfo();
  // Only the current slide may play: a swipe from a playing video left it playing, with sound, one slide over (#149).
  const id = V.list[V.i] && V.list[V.i].id;
  for (const [k, e] of V.el) if (k !== id) { const v = e.querySelector("video"); if (v && !v.paused) v.pause(); }
}
function layout(animate) {
  const W = SW();
  for (const [id, e] of V.el) {
    const idx = V.list.findIndex((x) => x.id === id), o = idx - V.i;
    e.style.transition = animate ? "transform .22s ease-out" : "none";
    e.style.transform = `translate3d(${o * (W + GAP) + (o === 0 ? 0 : V.tx)}px,0,0)`;
    if (o === 0) e.style.transform = `translate3d(${V.tx}px,0,0)`;
    const im = e.querySelector("img");
    if (im) { im.style.transition = animate ? "transform .2s ease-out" : "none"; im.style.transform = o === 0 ? `translate(${V.px}px,${V.py}px) scale(${V.z})` : ""; }
    if (im && o === 0 && V.z > 1.5) fullRes(im);
  }
}
// The original, once the current photo is zoomed past 1.5x: decoded off screen, swapped in when ready (no blank frame).
function fullRes(im) {
  const u = im.dataset.full;
  if (!u) return;
  delete im.dataset.full;
  const pre = new Image();
  pre.decoding = "async"; pre.src = u;
  pre.decode().then(() => { if (im.isConnected) im.src = u; }, () => {});
}
function viewerInfo() {
  const it = cur();
  if (!it) return;
  $("v-title").textContent = dayLabel(it.t);
  $("v-sub").textContent = timeLabel(it.t) + (V.list.length > 1 ? `  ·  ${V.i + 1} of ${V.list.length}` : "");
  const f = $("vbar").querySelector('[data-a="fav"]');
  if (f) f.classList.toggle("on", isFav(it));
  const ed = $("vbar").querySelector('[data-a="edit"]'), tx = $("vbar").querySelector('[data-a="text"], [data-a="info"]');
  const vid = it.k === "v";
  if (ed) { ed.disabled = !!it.p; const h = vid ? ic("trim") + "Trim" : ic("edit") + "Edit"; if (ed.dataset.h !== h) { ed.dataset.h = h; ed.innerHTML = h; } }
  if (tx) { tx.dataset.a = vid ? "info" : "text"; const h = vid ? ic("info") + "Info" : ic("text") + "Text"; if (tx.dataset.h !== h) { tx.dataset.h = h; tx.innerHTML = h; } tx.disabled = !vid && !!it.p; tx.classList.toggle("on", !vid && window.liveText && liveText.active()); }
}
function buildBars() {
  icon($("v-back"), "back"); icon($("v-more"), "more", "fill");
  $("vbar").innerHTML = V.ctx === "trash"
    ? `<button data-a="restore">${ic("rotate")}Restore</button><button data-a="purge" class="red">${ic("trash")}Delete</button>`
    : `<button data-a="share">${ic("share")}Share</button><button data-a="fav">${ic("heart")}Favorite</button><button data-a="edit">${ic("edit")}Edit</button><button data-a="text">${ic("text")}Text</button><button data-a="del" class="red">${ic("trash")}Delete</button>`;
  $("v-more").hidden = V.ctx === "trash";
}
function setChrome(on) { V.chrome = on; $("vtop").classList.toggle("off", !on); $("vbar").classList.toggle("off", !on); }
function go(d) {
  const n = V.i + d;
  if (window.liveText) liveText.off();
  if (n < 0 || n >= V.list.length) { V.tx = 0; layout(true); return; }
  const W = SW();
  V.tx = -d * (W + GAP);     // slide the strip one step, then re-centre on the new item
  layout(true);
  setTimeout(() => { V.i = n; V.tx = 0; V.z = 1; V.px = V.py = 0; viewerSync(); }, 230);
  V.anim = true; setTimeout(() => { V.anim = false; }, 240);
}
$("v-back").addEventListener("click", () => { if (!(window.liveText && liveText.off())) closeViewer(); viewerInfo(); });
$("vbar").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b || !cur()) return;
  const it = cur(), a = b.dataset.a;
  if (a === "share") shareIds([it.id]);
  else if (a === "fav") { await favIds([it.id], !isFav(it)); viewerInfo(); }
  else if (a === "edit") { if (it.k === "v") window.openTrim && window.openTrim(it); else window.openEditor && window.openEditor(it); }
  else if (a === "text") { window.liveText.toggle(); viewerInfo(); }
  else if (a === "info") openInfo();
  else if (a === "del") { if (await askDelete([it.id])) afterRemoved(it.id); }
  else if (a === "restore") { await restoreIds([it.id]); }
  else if (a === "purge") { await purgeIds([it.id]); }
});
function afterRemoved() { /* viewerSync (from loadAll) drops the item and shows the next one */ }
$("v-more").addEventListener("click", () => {
  const it = cur();
  if (!it) return;
  choose("", [
    { label: "Add to album", icon: "addalb", run: () => addToAlbum([it.id]) },
    ...(V.ctx === "user" && V.def ? [{ label: "Remove from this album", icon: "minus", run: async () => { await api("/api/photos/album", { action: "remove", id: V.def.id.slice(1), ids: [it.id] }); await loadAll(); } }] : []),
    { label: V.ctx !== "trash" && st.hidden.has(it.id) ? "Unhide" : "Hide", icon: st.hidden.has(it.id) ? "eye" : "eyeoff", run: async () => {
      const on = !st.hidden.has(it.id);
      await api("/api/photos/hide", { ids: [it.id], on });
      toast(on ? "Hidden. Find it in Albums > Hidden" : "Unhidden");
      await loadAll();
    } },
    ...(it.k === "i" ? [{ label: "Copy", icon: "copy", run: async () => { const r = await api("/api/photos/copy", { id: it.id }); toast(r.ok ? "Image copied" : "Could not copy"); } }] : []),     // kept: an image copy gets no system Copied chip (it shows text copies only, #1343)
    ...(it.k === "i" ? [{ label: "Use as wallpaper", icon: "photos", run: async () => { const r = await api("/api/photos/wallpaper", { id: it.id }); toast(r.ok ? "Set as wallpaper" : r.error || "Could not set the wallpaper"); } }] : []),
    { label: "Info", icon: "info", run: openInfo },
  ]);
});

// viewer gestures: swipe, pinch, pan, double tap, swipe down to close, swipe up for info
const pts = new Map();
let g = null, lastTap = null, tapTimer = null;
const stage = $("vstage");
function clampPan() {
  const im = stage.querySelector(".slide img");
  const cu = V.el.get(cur() && cur().id), img = cu && cu.querySelector("img");
  if (!img || V.z <= 1) { V.px = V.py = 0; return; }
  const mx = Math.max(0, (img.clientWidth * V.z - SW()) / 2), my = Math.max(0, (img.clientHeight * V.z - SH()) / 2);
  V.px = Math.max(-mx, Math.min(mx, V.px)); V.py = Math.max(-my, Math.min(my, V.py));
}
stage.addEventListener("pointerdown", (e) => {
  if (V.anim) return;
  const vid = e.target.tagName === "VIDEO";
  if (vid && e.clientY > e.target.getBoundingClientRect().bottom - 80) return;      // the native controls
  if (e.isPrimary) { pts.clear(); g = null; }   // a lost pointerup (a pinch whose second finger never reported) must not block the next touch
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) g = { x0: e.clientX, y0: e.clientY, t0: performance.now(), kind: null, px0: V.px, py0: V.py, vid, last: { x: e.clientX, t: performance.now() }, vx: 0, vy: 0 };
  else if (pts.size === 2 && !vid) {
    const [a, b] = [...pts.values()];
    g = { kind: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: V.z, mx0: (a.x + b.x) / 2, my0: (a.y + b.y) / 2, px0: V.px, py0: V.py };
  }
});
stage.addEventListener("pointermove", (e) => {
  const p = pts.get(e.pointerId);
  if (!p || !g) return;
  p.x = e.clientX; p.y = e.clientY;
  const W = SW(), H = SH();
  if (g.kind === "pinch") {
    if (pts.size < 2) return;
    const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const z = Math.max(0.7, Math.min(6, g.z0 * d / g.d0)), cx = W / 2, cy = H / 2;
    const k = (g.mx0 - cx - g.px0) / g.z0, l = (g.my0 - cy - g.py0) / g.z0;   // the point under the fingers stays there
    V.z = z; V.px = mx - cx - z * k; V.py = my - cy - z * l;
    layout(false); setChrome(false);
    return;
  }
  if (pts.size > 1) return;
  const dx = e.clientX - g.x0, dy = e.clientY - g.y0, now = performance.now();
  if (now - g.last.t > 40) { g.vx = (e.clientX - g.last.x) / (now - g.last.t); g.vy = (e.clientY - (g.last.y ?? g.y0)) / (now - g.last.t); g.last = { x: e.clientX, y: e.clientY, t: now }; }
  if (!g.kind && Math.abs(dx) + Math.abs(dy) > 10) g.kind = V.z > 1.02 ? "pan" : Math.abs(dx) > Math.abs(dy) ? "swipe" : dy > 0 ? "close" : "up";
  if (g.kind === "swipe") {
    const end = (dx > 0 && V.i === 0) || (dx < 0 && V.i === V.list.length - 1);
    V.tx = end ? dx / 3 : dx; layout(false);
  } else if (g.kind === "pan") {
    V.px = g.px0 + dx; V.py = g.py0 + dy; clampPan(); layout(false);
  } else if (g.kind === "close") {
    const s = Math.max(0.6, 1 - dy / 1400);
    stage.style.transform = `translate(${dx * 0.6}px,${dy}px) scale(${s})`;
    $("viewer").style.background = `rgba(0,0,0,${Math.max(0, 1 - dy / 450)})`;
    $("vtop").classList.add("off"); $("vbar").classList.add("off");
  }
});
function stageUp(e) {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (!g) return;
  if (g.kind === "pinch") {
    if (pts.size) { const [r] = [...pts.values()]; g = { x0: r.x, y0: r.y, t0: performance.now(), kind: "pan", px0: V.px, py0: V.py, last: { x: r.x, t: performance.now() }, vx: 0, vy: 0 }; return; }
    if (V.z < 1.05) { V.z = 1; V.px = V.py = 0; setChrome(true); } else clampPan();
    layout(true); g = null; return;
  }
  if (pts.size) return;
  const k = g.kind, dx = e.clientX - g.x0, dy = e.clientY - g.y0, W = SW(), fast = Math.abs(g.vx) > 0.5;
  const gg = g; g = null;
  if (e.type === "pointercancel") { V.tx = 0; stage.style.transform = ""; $("viewer").style.background = ""; layout(true); setChrome(V.chrome); return; }
  if (k === "swipe") {
    if ((dx < -W * 0.22 || (fast && gg.vx < 0)) && V.i < V.list.length - 1) go(1);
    else if ((dx > W * 0.22 || (fast && gg.vx > 0)) && V.i > 0) go(-1);
    else { V.tx = 0; layout(true); }
  } else if (k === "pan") layout(true);
  else if (k === "close") {
    if (dy > 110 || gg.vy > 0.6) { stage.style.transition = "opacity .15s"; stage.style.opacity = "0"; setTimeout(() => { closeViewer(); stage.style.transition = ""; stage.style.opacity = ""; }, 140); }
    else { stage.style.transition = "transform .2s"; stage.style.transform = ""; $("viewer").style.background = ""; setTimeout(() => { stage.style.transition = ""; }, 220); setChrome(V.chrome); }
  } else if (k === "up") {
    if (dy < -70 && V.ctx !== "trash") openInfo();
  } else if (!k && performance.now() - gg.t0 < 450) tapped(e.clientX, e.clientY, gg.vid);
}
stage.addEventListener("pointerup", stageUp);
stage.addEventListener("pointercancel", stageUp);
function tapped(x, y, vid) {
  const now = performance.now();
  if (vid) { return; }
  if (lastTap && now - lastTap.t < 300 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
    clearTimeout(tapTimer); lastTap = null;
    if (V.z > 1.02) { V.z = 1; V.px = V.py = 0; setChrome(true); }
    else { V.z = 2.6; V.px = -(x - SW() / 2) * (V.z - 1); V.py = -(y - SH() / 2) * (V.z - 1); clampPan(); setChrome(false); }
    layout(true);
    return;
  }
  lastTap = { t: now, x, y };
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { lastTap = null; if (V.z <= 1.02) setChrome(!V.chrome); }, 300);
}

// info panel
// info: a kit sheet over the viewer (swipe down, backdrop or Back close it)
let infoS = null;
function closeInfo() { if (infoS) { const s = infoS; infoS = null; s.close(); } }
async function openInfo() {
  const it = cur();
  if (!it) return;
  closeInfo();
  const s = PK.sheet({ title: "Info", body: `<div class="pk-spin"></div>`, onClose: () => { if (infoS === s) infoS = null; } });
  infoS = s;
  const card = s.body, head = s.el.querySelector(".pk-sheet-h h2");
  const i = await api("/api/photos/info?id=" + enc(it.id)).catch(() => ({ ok: false }));
  if (cur() !== it || infoS !== s) return;
  if (!i.ok) { card.innerHTML = `<p>No details.</p>`; return; }
  const kv = (k, v) => (v ? `<div class="kv"><span>${k}</span><span>${esc(v)}</span></div>` : "");
  const d = new Date(i.taken), x = i.exif || {};
  const cam = [x.make && x.model && x.model.startsWith(x.make) ? "" : x.make, x.model].filter(Boolean).join(" ");
  const expo = [x.focal35 ? `${x.focal35} mm` : x.focal ? `${x.focal} mm` : "", x.fNumber ? `f/${x.fNumber}` : "", x.exposure, x.iso ? `ISO ${x.iso}` : ""].filter(Boolean).join("  ");
  const mp = i.w && i.h ? `${i.w} x ${i.h}` + (i.w * i.h > 1e6 ? `  (${(i.w * i.h / 1e6).toFixed(i.w * i.h > 1e7 ? 0 : 1)} MP)` : "") : "";
  let loc = "";
  if (i.gps) loc = (i.place ? [i.place.name, i.place.region, i.place.country].filter(Boolean).join(", ") + "\n" : "") + `${i.gps.lat.toFixed(5)}, ${i.gps.lon.toFixed(5)}`;
  head.textContent = `${dayLabel(i.taken)}, ${timeLabel(i.taken)}`;
  card.innerHTML =
    kv("Date", d.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" }) + ", " + PK.time(d)) +
    kv("File", i.name) + kv("Size", fmtSize(i.size)) + kv("Dimensions", mp) + kv("Length", i.duration ? fmtDur(i.duration) : "") +
    kv("Camera", cam) + kv("Lens", x.lens) + kv("Exposure", expo) + kv("Location", loc) + kv("Where", i.path ? i.path.replace(/^\/home\/[^/]+/, "~") : "") +
    (i.edited && it.id.indexOf("trash/") !== 0 ? `<div class="two"><button class="pk-btn" id="i-revert">Revert to original</button></div>` : "") +
    `<div class="two"><button id="i-close" class="pk-btn pk-primary">Done</button></div>`;
  $("i-close").onclick = closeInfo;
  const rv = $("i-revert");
  if (rv) rv.onclick = async () => { const r = await api("/api/photos/revert", { id: it.id }).catch(() => ({ ok: false })); toast(r.ok ? "Reverted" : r.error || "Could not revert"); closeInfo(); await loadAll(); };
}

// ---------------------------------------------------------------- opened from elsewhere (the Camera's thumbnail, a file)
let lastOpen = +store.get("openAt", 0);
async function showItem(id, at, mode) {
  if (at) { lastOpen = at; store.set("openAt", at); }
  if (!loaded || !byId.has(id)) await loadAll();
  const it = byId.get(id);
  if (!it) return;
  if (V.open) closeViewer();
  closeInfo();
  if (!$("editor").hidden && window.closeEditor) window.closeEditor();
  if (curAlbum) closeAlbum();
  if (!$("picker").hidden) closePicker();
  if (selCtx) selCtx.grid.setSelecting(false);
  tabsCtl.select("lib");
  if (zmode !== "days") setZ("days");
  const list = it.id.startsWith("trash/") ? st.trash : lib.includes(it) ? lib : all;
  openViewer(list, Math.max(0, list.indexOf(it)), "lib");
  libGrid.scrollToTime(it.t);
  if (mode === "text") setTimeout(() => window.liveText && liveText.start(), 400);
  else if (mode === "markup" || mode === "edit") window.openEditor && window.openEditor(it, { tab: "markup", capture: mode === "edit" });
}
async function checkPending() {
  const p = await api("/api/photos/pending").catch(() => null);
  if (p && p.id && p.at !== lastOpen) showItem(p.id, p.at, p.mode);
}
try {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.type === "photos") reloadSoon();
    else if (ev.type === "photos-open") { if (ev.id) showItem(ev.id, ev.at, ev.mode); else if (ev.at) { lastOpen = ev.at; store.set("openAt", ev.at); } }
  };
} catch (e) {}
// hidden (Home, another app, screen off): no video keeps playing behind it (#149)
document.addEventListener("visibilitychange", () => { if (!document.hidden) { reloadSoon(); checkPending(); } else for (const v of document.querySelectorAll("video")) if (!v.paused) v.pause(); });

// Back (left-edge swipe: the home page asks window.phoneBack first)
// Kit sheets (PK.sheet: menus, confirms, Info) sit on the kit's back stack and close first; this runs after them.
window.phoneBack = () => {
  if (!$("editor").hidden) { window.editorBack && window.editorBack(); return true; }
  if (!$("trim").hidden) { window.trimBack && window.trimBack(); return true; }
  if (V.open) { if (!(window.liveText && liveText.off())) closeViewer(); else viewerInfo(); return true; }
  if (!$("picker").hidden) { closePicker(); return true; }
  if (selCtx) { selCtx.grid.setSelecting(false); return true; }
  if (curAlbum) { closeAlbum(); return true; }
  if (tab !== "lib") { tabsCtl.select("lib"); return true; }
  return false;
};

// ---------------------------------------------------------------- start
setCols(cols);
document.querySelectorAll("#lib-seg button").forEach((b) => b.classList.toggle("pk-on", b.dataset.z === zmode));
$("lib-select").hidden = zmode !== "days"; $("lib-cols").hidden = zmode !== "days";
libGrid.el.innerHTML = '<div class="pk-spin"></div>';
// large titles collapse into the nav row while scrolled; the scrubber starts under the Library header
PK.collapse($("lib-head"), $("lib-scroll"));
PK.collapse($("al-head"), $("al-scroll"));
for (const id of ["albums", "search"]) PK.collapse($("tab-" + id).querySelector(".pk-header"), $("tab-" + id).querySelector(".pk-scroll"));
new ResizeObserver(() => $("tab-lib").style.setProperty("--scrub-top", $("lib-head").offsetHeight + "px")).observe($("lib-head"));
loadAll().then(checkPending);
