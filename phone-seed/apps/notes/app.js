"use strict";
// Notes: list, folders, tags, search, Markdown editor, Recently Deleted. Back end: shell/notes.mjs (docs/APPS.md, "Notes app").
// Notes are Markdown files in ~/Documents/Notes; this page only talks to /api/notes/*.
const $ = (id) => document.getElementById(id);
const enc = encodeURIComponent;
const api = (p, body) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);   // every call gives up after 15 s
  return fetch(p, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), signal: ctl.signal }).then((r) => r.json())
    .catch(() => ({ ok: false, error: "The phone did not answer" })).finally(() => clearTimeout(t));
};
const M = NotesMD;

// WebKitGTK follows every touch tap with an emulated mouse press 20 to 40 ms later; drop those (as apps/photos does).
let touchAt = -1e9;
for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
  if (e.pointerType === "touch") touchAt = performance.now();
  else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
}, true);

const store = {
  get(k, d) { try { const v = localStorage.getItem("notes2." + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("notes2." + k, JSON.stringify(v)); } catch (e) {} },
};

const ICON = {
  back: '<path d="M15 5l-7 7 7 7"/>', plus: '<path d="M12 5v14M5 12h14"/>', compose: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  fnew: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><path d="M12 10v6M9 13h6"/>',
  all: '<rect x="5" y="3.5" width="14" height="17" rx="2.5"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/>',
  pin: '<path d="M12 17v5M8 3h8l-1 6 3 4H6l3-4z"/>', pinoff: '<path d="M12 17v5M8 3h8l-1 6 3 4H6l3-4z"/><path d="M4 4l16 16"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>',
  more: '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>',
  share: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>', redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 000 12h3"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>', grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  bullet: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>',
  num: '<path d="M10 6h10M10 12h10M10 18h10M4 5l1.5-1v4M3.5 14h3l-3 3.5h3"/>',
  check: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12.2l2.5 2.5 4.5-5"/>', link: '<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>',
  photo: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M5 18l5-5 3 3 2-2 4 4"/>',
  indent: '<path d="M4 6h16M12 12h8M12 18h8M4 9l3 3-3 3"/>', outdent: '<path d="M4 6h16M12 12h8M12 18h8M8 9l-3 3 3 3"/>',
  quote: '<path d="M6 17c0-4 1-7 4-9M14 17c0-4 1-7 4-9"/>', code: '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
  tag: '<path d="M4 12V5h7l9 9-7 7z"/><circle cx="8" cy="9" r="1" fill="currentColor"/>', restore: '<path d="M4 4v6h6"/><path d="M5.6 15a7.5 7.5 0 101.8-8.3L4 10"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', tick: '<path d="M5 12l5 5 9-10"/>',
};
const ic = (n) => `<svg viewBox="0 0 24 24">${ICON[n]}</svg>`;
const put = (el, n, label) => { el.innerHTML = ic(n) + (label ? `<span>${label}</span>` : ""); };

// ---------------------------------------------------------------- state
const S = {
  screen: "list",            // folders | list | note
  scope: store.get("scope", { t: "all" }),    // {t: all|folder|none|tag|trash, name?}
  sort: store.get("sort", "edited"), view: store.get("view", "list"),
  data: null, trash: [], q: "", results: null,
};
const cur = { id: null, folder: "", pin: false, base: 0, atts: [], mode: "view", loaded: false };
let saveTimer = null, chain = Promise.resolve(), dirty = false, saving = 0;

// ---------------------------------------------------------------- small helpers
const when = (t) => {
  const d = new Date(t), n = new Date(), day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(n) - day(d)) / 86400000);
  if (diff === 0) return PK.time(d);
  if (diff === 1) return "Yesterday";
  if (diff < 7 && diff > 0) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" });
};
const groupOf = (n) => {
  if (n.pin) return "Pinned";
  const t = S.sort === "created" ? n.c : n.m, d = new Date(t), now = new Date();
  const days = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days <= 0) return "Today"; if (days === 1) return "Yesterday"; if (days < 7) return "Previous 7 Days"; if (days < 30) return "Previous 30 Days";
  return d.getFullYear() === now.getFullYear() ? d.toLocaleDateString([], { month: "long" }) : d.toLocaleDateString([], { month: "long", year: "numeric" });
};
let toastTimer = null;
function toast(text, action, fn) {
  const t = $("toast");
  t.innerHTML = "";
  const s = document.createElement("span"); s.textContent = text; t.append(s);
  if (action) { const b = document.createElement("button"); b.textContent = action; b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, action ? 5000 : 2500);
}
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

// Sheets and dialogs are the kit's (PK.sheet, PK.confirm), one at a time; Back, a swipe down or the backdrop closes them.
let layer = null;
function closeLayer() { const l = layer; layer = null; if (l) l.close(); }
function openLayer(opts) {
  closeLayer();
  const s = PK.sheet({ ...opts, onClose: () => { if (layer === s) layer = null; if (opts.onClose) opts.onClose(); } });
  layer = s;
  return s;
}
function sheet(title, items, onClose) {
  const body = el("div", "menu");
  let g = el("div", "pk-group"); body.append(g);
  for (const it of items) {
    if (it === "-") { g = el("div", "pk-group"); body.append(g); continue; }
    const b = el("button", "pk-row it" + (it.danger ? " pk-danger" : "") + (it.on ? " on" : ""), (it.icon ? ic(it.icon) : "<i></i>") + `<span class="pk-main pk-label">${M.esc(it.label)}</span>` + (it.small ? `<span class="pk-value">${M.esc(it.small)}</span>` : "") + (it.on ? ic("tick") : ""));
    b.onclick = () => { closeLayer(); if (it.fn) it.fn(); };
    g.append(b);
  }
  return openLayer({ title, body, onClose }).body;
}
// A question (no fields) is PK.confirm; one with text fields is a small sheet with a primary button.
function dialog(title, { text, fields = [], ok = "OK", danger = false, cancel = "Cancel" } = {}) {
  closeLayer();
  if (!fields.length) return PK.confirm(title, { ok, danger, detail: text || "" });
  return new Promise((resolve) => {
    let done = false, s = null;
    const fin = (v) => { if (done) return; done = true; resolve(v); if (s) s.close(); };
    const d = el("form", "dlg");
    if (text) d.append(el("p", "", M.esc(text)));
    const ins = fields.map((f) => { const w = el("div", "pk-search plain"), i = el("input"); i.placeholder = f.label; i.value = f.value || ""; i.type = f.type || "text"; i.autocomplete = "off"; i.setAttribute("autocapitalize", f.cap || "sentences"); w.append(i); d.append(w); return i; });
    const o = el("button", "pk-btn pk-block " + (danger ? "pk-danger" : "pk-primary"), M.esc(ok)); o.type = "submit";
    d.append(o);
    d.onsubmit = (e) => { e.preventDefault(); fin(ins.map((i) => i.value)); };
    const c = el("button", "pk-tb", M.esc(cancel)); c.type = "button"; c.onclick = () => fin(null);
    s = openLayer({ title, body: d, left: c, onClose: () => fin(null) });
  });
}

// ---------------------------------------------------------------- data
async function load(quiet) {
  const q = new URLSearchParams({ sort: S.sort });
  const r = await api("/api/notes/list?" + q);
  if (!r.ok) { if (!quiet) toast(r.error || "Could not load notes"); return; }
  S.data = r;
  if (S.scope.t === "trash") { const t = await api("/api/notes/trash"); S.trash = t.notes || []; }
  paint();
}
function scopeNotes() {
  const d = S.data; if (!d) return [];
  const sc = S.scope;
  let l = d.notes;
  if (sc.t === "folder") l = l.filter((n) => n.folder === sc.name);
  else if (sc.t === "none") l = l.filter((n) => !n.folder);
  else if (sc.t === "tag") l = l.filter((n) => n.tags.includes(sc.name));
  else if (sc.t === "trash") l = S.trash;
  return l;
}
const scopeTitle = () => ({ all: "All notes", none: "Unfiled", trash: "Recently deleted" }[S.scope.t] || (S.scope.t === "tag" ? "#" + S.scope.name : S.scope.name));
function setScope(sc) { S.scope = sc; store.set("scope", sc); S.q = ""; $("q").value = ""; S.results = null; show("list"); load(true); paint(); }

function show(name) {
  S.screen = name;
  for (const [k, id] of [["folders", "s-folders"], ["list", "s-list"], ["note", "s-note"]]) $(id).hidden = k !== name;
  closeLayer();
}

// ---------------------------------------------------------------- painting: list
function paint() {
  if (S.screen === "folders") paintFolders();
  else if (S.screen === "list") paintList();
}
function hilite(text, q) {
  const s = M.esc(text);
  if (!q) return s;
  let out = s;
  for (const w of q.split(/\s+/).filter((x) => x.length > 1)) out = out.replace(new RegExp("(" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")(?![^<]*>)", "ig"), '<span class="hl">$1</span>');
  return out;
}
function paintList() {
  const sc = S.scope, searching = S.results != null;
  $("l-title").textContent = $("l-navtitle").textContent = searching ? "Search" : scopeTitle();
  put($("l-more"), "more"); put($("l-new"), "compose");
  $("q-x").innerHTML = ic("x"); $("q-x").hidden = !S.q;
  $("l-new").style.visibility = sc.t === "trash" ? "hidden" : "";
  const box = $("l-scroll");
  const notes = searching ? S.results : scopeNotes();
  const keep = box.scrollTop;
  box.innerHTML = "";
  if (!S.data) { box.append(el("div", "pk-spin")); return; }
  $("l-count").textContent = sc.t === "trash" ? (notes.length ? "Deleted notes stay here for 30 days" : "") : `${notes.length} ${notes.length === 1 ? "note" : "notes"}`;
  if (!notes.length) {
    box.append(el("div", "pk-empty", ic(searching ? "search" : sc.t === "trash" ? "trash" : "all") + (searching ? `<b>No results</b>Nothing matches "${M.esc(S.q)}".` : sc.t === "trash" ? "<b>Nothing deleted</b>Notes you delete wait here for 30 days." : "<b>No notes</b>Tap the pencil to write one.")));
    return;
  }
  const showFolder = sc.t === "all" || searching || sc.t === "tag";
  const groups = []; let g = null;
  for (const n of notes) {
    const name = searching || sc.t === "trash" ? "" : groupOf(n);
    if (!g || g.name !== name) { g = { name, list: [] }; groups.push(g); }
    g.list.push(n);
  }
  for (const gr of groups) {
    if (gr.name) box.append(el("div", "grp", M.esc(gr.name)));
    if (S.view === "grid" && sc.t !== "trash") {
      const c = el("div", "cards");
      for (const n of gr.list) c.append(card(n));
      box.append(c);
    } else {
      const c = el("div", "card-g");
      for (const n of gr.list) c.append(rowFor(n, showFolder));
      box.append(c);
    }
  }
  box.scrollTop = keep;
}
function card(n) {
  const b = el("button", "cd");
  b.innerHTML = `<div class="tt">${n.pin ? ic("pin") : ""}${hilite(n.title, S.q)}</div><div class="pv">${hilite(n.snippet || n.preview, S.q)}</div><div class="dt">${when(S.sort === "created" ? n.c : n.m)}</div>`;
  press(b, n, () => openNote(n.id));
  return b;
}
function rowFor(n, showFolder) {
  const trash = S.scope.t === "trash" && S.results == null;
  const rw = el("div", "rw");
  if (!trash) {
    rw.append(el("div", "al", `<button data-a="pin">${ic(n.pin ? "pinoff" : "pin")}<span>${n.pin ? "Unpin" : "Pin"}</span></button>`));
    rw.append(el("div", "ar", `<button class="mv" data-a="move">${ic("folder")}<span>Move</span></button><button class="dl" data-a="del">${ic("trash")}<span>Delete</span></button>`));
  }
  const rc = el("div", "rc");
  const meta = trash ? `${n.left} ${n.left === 1 ? "day" : "days"} left` : when(S.sort === "created" ? n.c : n.m);
  rc.innerHTML = `<div class="tt">${n.pin ? ic("pin") : ""}<span>${hilite(n.title, S.q)}</span></div><div class="ds"><span class="dt">${meta}</span>${hilite(n.snippet || n.preview || (n.img ? "Photo" : "No additional text"), S.q)}</div>` +
    (showFolder && n.folder ? `<div class="mt">${ic("folder")}${M.esc(n.folder)}</div>` : "");
  rw.append(rc);
  swipe(rw, rc, n, trash);
  return rw;
}

// long press (action sheet) and tap
function press(node, n, tap) {
  PK.longPress(node, () => noteMenu(n));
  node.addEventListener("click", (e) => tap(e));
}

// swipe: left reveals Move and Delete, right reveals Pin; a long swipe does the first action
let openRow = null;
function closeRow(animate = true) { if (!openRow) return; const r = openRow; openRow = null; r.classList.toggle("snap", animate); r.style.transform = ""; r.dataset.x = 0; setTimeout(() => { if (openRow !== r) r.parentNode && r.parentNode.classList.remove("sw"); }, 220); }
function swipe(rw, rc, n, trash) {
  let sx = 0, sy = 0, base = 0, mode = 0, moved = false, id = -1, timer = null, fired = false;
  const W = () => rw.clientWidth;
  rc.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    sx = e.clientX; sy = e.clientY; mode = 0; moved = false; fired = false; id = e.pointerId;
    base = openRow === rc ? parseFloat(rc.dataset.x || "0") : 0;
    if (openRow && openRow !== rc) closeRow();
    rc.classList.remove("snap");
    clearTimeout(timer);
  });
  PK.longPress(rc, () => { if (!mode && !moved) { fired = true; noteMenu(n, trash); } });
  rc.addEventListener("pointermove", (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!mode) {
      if (Math.abs(dx) + Math.abs(dy) > 10) { moved = true; clearTimeout(timer); }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.4 && !trash) { mode = 1; try { rc.setPointerCapture(e.pointerId); } catch (x) {} }
      else if (Math.abs(dy) > 10) mode = -1;
    }
    if (mode !== 1) return;
    const x = Math.max(-W(), Math.min(W(), base + dx));
    rw.classList.add("sw"); rc.style.transform = `translateX(${x}px)`; rc.dataset.x = x;
  });
  const end = (e) => {
    clearTimeout(timer);
    if (e.pointerId !== id || mode !== 1) return;
    id = -1;
    const x = parseFloat(rc.dataset.x || "0");
    rc.classList.add("snap");
    if (x < -W() * 0.6) { rc.style.transform = `translateX(${-W()}px)`; delNote(n); return; }
    if (x > W() * 0.55) { rc.style.transform = ""; rc.dataset.x = 0; pinNote(n); return; }
    if (x < -60) { rc.style.transform = "translateX(-144px)"; rc.dataset.x = -144; openRow = rc; }
    else if (x > 40) { rc.style.transform = "translateX(72px)"; rc.dataset.x = 72; openRow = rc; }
    else { rc.style.transform = ""; rc.dataset.x = 0; if (openRow === rc) openRow = null; setTimeout(() => { if (openRow !== rc) rw.classList.remove("sw"); }, 220); }
  };
  rc.addEventListener("pointerup", end); rc.addEventListener("pointercancel", end);
  rc.addEventListener("click", () => {
    if (fired) { fired = false; return; }
    if (moved && mode === 1) return;
    if (openRow) { closeRow(); return; }
    if (trash) trashMenu(n); else openNote(n.id);
  });
  rw.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-a]"); if (!b) return;
    closeRow(false);
    const a = b.dataset.a;
    if (a === "pin") pinNote(n); else if (a === "del") delNote(n); else if (a === "move") moveMenu(n);
  });
}

// ---------------------------------------------------------------- note actions (list and editor)
async function pinNote(n) { await api("/api/notes/pin", { id: n.id, on: !n.pin }); await load(true); }
async function delNote(n) {
  const r = await api("/api/notes/delete", { id: n.id });
  await load(true);
  if (r.ok) toast("Note deleted", "Undo", async () => { await api("/api/notes/restore", { id: n.id }); load(true); });
}
async function shareNote(n) { const r = await api("/api/notes/share", { id: n.id }); if (!r.ok) toast(r.error || "Could not share"); }
function moveMenu(n, after) {
  const d = S.data;
  const items = [{ label: "Unfiled", icon: "all", on: !n.folder, fn: () => doMove(n, "", after) }];
  for (const f of d.folders) items.push({ label: f.name, icon: "folder", on: n.folder === f.name, fn: () => doMove(n, f.name, after) });
  items.push("-", { label: "New folder", icon: "fnew", fn: async () => { const f = await newFolder(); if (f) doMove(n, f, after); } });
  sheet("Move to", items);
}
async function doMove(n, folder, after) {
  const r = await api("/api/notes/move", { id: n.id, folder });
  if (!r.ok) toast(r.error || "Could not move"); else { n.folder = folder; if (after) after(folder); }
  load(true);
}
function noteMenu(n, trash) {
  if (trash || S.scope.t === "trash") return trashMenu(n);
  sheet(n.title, [
    { label: n.pin ? "Unpin" : "Pin", icon: n.pin ? "pinoff" : "pin", fn: () => pinNote(n) },
    { label: "Move", icon: "folder", fn: () => moveMenu(n) },
    { label: "Share", icon: "share", fn: () => shareNote(n) },
    "-", { label: "Delete", icon: "trash", danger: true, fn: () => delNote(n) }]);
}
function trashMenu(n) {
  sheet(`${n.title} (${n.left} days left)`, [
    { label: "Restore", icon: "restore", fn: async () => { await api("/api/notes/restore", { id: n.id }); load(true); toast("Note restored"); } },
    { label: "Delete permanently", icon: "trash", danger: true, fn: async () => { if (await dialog("Delete this note for good?", { text: "It cannot be restored.", ok: "Delete", danger: true })) { await api("/api/notes/purge", { id: n.id }); load(true); } } }]);
}
async function newFolder() {
  const v = await dialog("New folder", { fields: [{ label: "Name", cap: "words" }], ok: "Create" });
  const name = v && v[0].trim(); if (!name) return null;
  const r = await api("/api/notes/folder", { action: "create", name });
  if (!r.ok) { toast(r.error); return null; }
  await load(true);
  return name;
}

// ---------------------------------------------------------------- painting: folders
function paintFolders() {
  const d = S.data, box = $("f-scroll");
  put($("f-new"), "fnew");
  box.innerHTML = "";
  if (!d) return;
  const l = el("div", "fl");
  const add = (icon, label, n, fn, extra) => { const b = el("button", "", ic(icon) + `<span>${M.esc(label)}</span><small>${n}</small>`); b.onclick = fn; if (extra) extra(b); l.append(b); };
  add("all", "All notes", d.total, () => setScope({ t: "all" }));
  if (d.folders.length) add("folder", "Unfiled", d.none, () => setScope({ t: "none" }));
  box.append(l);
  if (d.folders.length) {
    box.append(el("div", "fh", "Folders"));
    const fl = el("div", "fl");
    for (const f of d.folders) {
      const b = el("button", "", ic("folder") + `<span>${M.esc(f.name)}</span><small>${f.n}</small>`);
      PK.longPress(b, () => folderMenu(f));
      b.onclick = () => { setScope({ t: "folder", name: f.name }); };
      fl.append(b);
    }
    box.append(fl);
  }
  if (d.tags.length) {
    box.append(el("div", "fh", "Tags"));
    const tg = el("div", "tags");
    for (const t of d.tags) { const b = el("button", "", `#${M.esc(t.tag)}<small>${t.n}</small>`); b.onclick = () => setScope({ t: "tag", name: t.tag }); tg.append(b); }
    box.append(tg);
  }
  const tl = el("div", "fl");
  const b = el("button", "", ic("trash") + `<span>Recently deleted</span><small>${d.trash}</small>`); b.onclick = () => setScope({ t: "trash" });
  tl.append(b); box.append(tl);
  box.append(Object.assign(el("div", "fnote"), { textContent: "Notes are plain Markdown files in Documents/Notes. Folders are real folders there. Write #tags anywhere in a note." }));
}
function folderMenu(f) {
  sheet(f.name, [
    { label: "Rename", icon: "edit", fn: async () => {
      const v = await dialog("Rename folder", { fields: [{ label: "Name", value: f.name, cap: "words" }], ok: "Rename" });
      const to = v && v[0].trim(); if (!to || to === f.name) return;
      const r = await api("/api/notes/folder", { action: "rename", name: f.name, to });
      if (!r.ok) toast(r.error); else if (S.scope.name === f.name) S.scope = { t: "folder", name: to };
      load(true);
    } },
    { label: "Delete folder", icon: "trash", danger: true, fn: async () => {
      if (!await dialog(`Delete "${f.name}"?`, { text: f.n ? `Its ${f.n} ${f.n === 1 ? "note moves" : "notes move"} to Recently deleted.` : "The folder is empty.", ok: "Delete", danger: true })) return;
      const r = await api("/api/notes/folder", { action: "delete", name: f.name });
      if (!r.ok) toast(r.error); else if (S.scope.name === f.name) S.scope = { t: "all" };
      load(true);
    } }]);
}

// ---------------------------------------------------------------- list header buttons
$("l-back").onclick = () => { closeRow(false); show("folders"); paintFolders(); load(true); };
$("f-back").onclick = () => { show("list"); paint(); };
$("f-new").onclick = () => newFolder();
$("l-more").onclick = () => {
  const items = [
    { label: "Sort by date edited", icon: "edit", on: S.sort === "edited", fn: () => { S.sort = "edited"; store.set("sort", "edited"); load(true); } },
    { label: "Sort by date created", icon: "plus", on: S.sort === "created", fn: () => { S.sort = "created"; store.set("sort", "created"); load(true); } }];
  if (S.scope.t !== "trash") items.push("-", { label: S.view === "list" ? "View as gallery" : "View as list", icon: S.view === "list" ? "grid" : "list", fn: () => { S.view = S.view === "list" ? "grid" : "list"; store.set("view", S.view); paintList(); } });
  if (S.scope.t === "trash" && S.trash.length) items.push("-", { label: "Delete all", icon: "trash", danger: true, fn: async () => { if (await dialog("Delete all notes for good?", { text: "They cannot be restored.", ok: "Delete all", danger: true })) { await api("/api/notes/purge", { all: true }); load(true); } } });
  sheet("Notes", items);
};
$("l-new").onclick = () => openNote(null, { folder: S.scope.t === "folder" ? S.scope.name : "" });
let qTimer = null;
$("q").addEventListener("input", () => {
  S.q = $("q").value.trim(); $("q-x").hidden = !S.q;
  clearTimeout(qTimer);
  if (!S.q) { S.results = null; paintList(); return; }
  // only the answer for what the field holds now: a slow earlier answer painted over a newer one (#149)
  const q = S.q;
  qTimer = setTimeout(async () => { const r = await api("/api/notes/search?q=" + enc(q)); if (S.q === q) { S.results = r.notes || []; paintList(); } }, 140);
});
$("q-x").onclick = () => { $("q").value = ""; S.q = ""; S.results = null; paintList(); };
$("l-scroll").addEventListener("scroll", () => { if (openRow) closeRow(); if (document.activeElement === $("q")) $("q").blur(); }, { passive: true });
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") $("q").blur(); });

// ================================================================= the note
const ed = $("ed"), view = $("view");
let hist = [], hi = 0, histAt = 0, boundary = true;

function snap() { return { v: ed.value, s: ed.selectionStart, e: ed.selectionEnd }; }
function histReset() { hist = [snap()]; hi = 0; boundary = true; histState(); }
function histPush(force) {
  const now = Date.now(), st = snap();
  if (hi < hist.length - 1) hist.length = hi + 1;
  if (!force && !boundary && now - histAt < 700 && hist.length > 1) hist[hi] = st;
  else { hist.push(st); hi = hist.length - 1; if (hist.length > 300) { hist.shift(); hi--; } }
  histAt = now; boundary = false;
  histState();
}
function histState() { $("n-undo").disabled = hi <= 0; $("n-redo").disabled = hi >= hist.length - 1; for (const [id, d] of [["t-undo", hi <= 0], ["t-redo", hi >= hist.length - 1]]) { const b = $(id); if (b) b.disabled = d; } }
function histGo(d) {
  const n = hi + d; if (n < 0 || n >= hist.length) return;
  hi = n; const st = hist[hi];
  const top = ed.scrollTop; ed.value = st.v; ed.setSelectionRange(st.s, st.e); ed.scrollTop = top;
  boundary = true; histState(); changed(); keepCaret();
}
function applyEdit(r) {   // a toolbar edit: value + selection, always its own undo step
  if (!r) return;
  const top = ed.scrollTop;
  ed.value = r.text; ed.setSelectionRange(r.s, r.e); ed.scrollTop = top;
  boundary = true; histPush(true); boundary = true; changed(); keepCaret();
}

function changed() { dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(() => flush(false), 700); meta(); }
let metaTimer = null;
function meta(now) {
  clearTimeout(metaTimer);
  const go = () => {
    const t = ed.value, w = (t.replace(/!\[[^\]]*\]\([^)]*\)/g, " ").match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
    const when2 = cur.base ? "Edited " + new Date(cur.base).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " · " : "";
    $("n-meta").textContent = `${when2}${w} ${w === 1 ? "word" : "words"} · ${t.length} ${t.length === 1 ? "character" : "characters"}`;
  };
  if (now) go(); else metaTimer = setTimeout(go, 200);
}
const fullText = () => M.compose(ed.value, cur.atts);

function flush(settle) {
  clearTimeout(saveTimer);
  const text = fullText(), id = cur.id, folder = cur.folder;
  if (!dirty && !settle) return chain;
  if (!id && !text.trim()) { dirty = false; return chain; }
  dirty = false;
  chain = chain.then(async () => {
    const mine = cur.id || id;
    if (mine && !text.trim() && settle) { const r = await api("/api/notes/delete", { id: mine }); cur.id = null; return r; }
    saving++;
    const r = await api("/api/notes/save", { id: mine || undefined, text, folder, base: cur.base || undefined, settle: !!settle });
    saving--;
    if (r.ok && r.id) { if (!cur.id || cur.id === mine) { cur.id = r.id; cur.base = r.m; } if (r.kept) toast("Saved. The earlier version was kept as its own note."); }
    else if (!r.ok) { dirty = true; toast(r.error || "Could not save"); }
    return r;
  });
  return chain;
}

function renderView() {
  const body = ed.value;
  view.innerHTML = body.trim() ? M.render(body) : '<div class="p" style="color:var(--text-dim)">Tap to write</div>';
  const a = $("atts");
  const pics = cur.atts.map((p) => `<img src="/api/notes/file?p=${enc(p)}" data-p="${M.esc(p)}" alt="">`).join("");
  if (cur.atts.length) { const d = el("div", "pics", pics); view.append(d); }
  void a;
}
function renderAtts() {
  const a = $("atts");
  a.hidden = !cur.atts.length || cur.mode !== "edit";
  a.innerHTML = "";
  cur.atts.forEach((p, i) => {
    const d = el("div", "at", `<img src="/api/notes/file?p=${enc(p)}" alt=""><button class="rm" aria-label="Remove picture">${ic("x")}</button>`);
    d.querySelector(".rm").addEventListener("pointerdown", (e) => e.preventDefault());
    d.querySelector(".rm").onclick = () => { cur.atts.splice(i, 1); renderAtts(); changed(); };
    a.append(d);
  });
}
function mode(m) {
  cur.mode = m;
  view.hidden = m !== "view"; ed.hidden = m !== "edit"; $("tools").hidden = m !== "edit";
  $("n-done").hidden = m !== "edit"; $("n-undo").hidden = $("n-redo").hidden = m !== "edit"; $("n-share").hidden = $("n-more").hidden = m === "edit";
  $("n-back").textContent = S.scope.t === "folder" ? S.scope.name : "Notes";
  renderAtts();
  if (m === "view") renderView();
}
function enterEdit(line) {
  mode("edit");
  histReset();
  ed.focus({ preventScroll: true });
  let p = ed.value.length;
  if (line != null) p = M.lineEnd(ed.value, line);
  ed.setSelectionRange(p, p);
  keepCaret(true);
}
function done() {
  ed.blur(); mode("view"); flush(true);
}

async function openNote(id, opts = {}) {
  closeRow(false);
  Object.assign(cur, { id: id || null, folder: opts.folder || "", pin: false, base: 0, atts: [], loaded: false });
  dirty = false; ed.value = "";
  if (id) {
    const r = await api("/api/notes/note?id=" + enc(id));
    if (!r.ok) { store.set("open", null); toast("That note is gone"); load(true); return; }
    const sp = M.split(r.text);
    Object.assign(cur, { folder: r.folder, pin: r.pin, base: r.m, atts: sp.atts });
    ed.value = sp.body;
  }
  cur.loaded = true;
  show("note"); histReset(); meta(true);
  if (id) mode("view"); else enterEdit();
  $("s-note").dataset.id = id || "";
  store.set("open", id || null);
}
async function leaveNote() {
  if (cur.mode === "edit") ed.blur();
  await flush(true);
  store.set("open", null);
  show("list"); load(true);
}
$("n-back").onclick = leaveNote;
$("n-done").onclick = done;
$("n-undo").onclick = () => histGo(-1);
$("n-redo").onclick = () => histGo(1);
$("n-share").onclick = async () => { await flush(false); await chain; if (!cur.id) return toast("Nothing to share yet"); const r = await api("/api/notes/share", { id: cur.id }); if (!r.ok) toast(r.error || "Could not share"); };
$("n-more").onclick = () => {
  const n = { id: cur.id, pin: cur.pin, folder: cur.folder, title: "Note" };
  if (!cur.id) return;
  sheet("Note", [
    { label: cur.pin ? "Unpin" : "Pin", icon: cur.pin ? "pinoff" : "pin", fn: async () => { await api("/api/notes/pin", { id: cur.id, on: !cur.pin }); cur.pin = !cur.pin; } },
    { label: "Move to folder", icon: "folder", small: cur.folder || "Unfiled", fn: () => moveMenu(n, (f) => { cur.folder = f; mode(cur.mode); }) },
    { label: "Edit", icon: "edit", fn: () => enterEdit() },
    "-", { label: "Delete", icon: "trash", danger: true, fn: async () => { const id = cur.id; ed.value = ""; cur.atts = []; dirty = false; await chain; const r = await api("/api/notes/delete", { id }); cur.id = null; show("list"); await load(true); if (r.ok) toast("Note deleted", "Undo", async () => { await api("/api/notes/restore", { id }); load(true); }); } }]);
};

// taps on the rendered note: a checkbox toggles, a link opens, a tag filters, anything else starts editing there
view.addEventListener("click", (e) => {
  const cb = e.target.closest(".cb");
  if (cb) { ed.value = M.toggleCheck(ed.value, +cb.dataset.l); renderView(); histPush(true); changed(); return; }
  const a = e.target.closest("a");
  if (a) {
    e.preventDefault();
    if (a.dataset.t) { setScope({ t: "tag", name: a.dataset.t }); flush(true); return; }
    const u = a.dataset.u; if (u) api("/api/open", { url: u });
    return;
  }
  const img = e.target.closest("img[data-p]");
  if (img) { const v = el("div"); v.id = "viewer"; v.innerHTML = `<img src="${img.src}" alt="">`; v.onclick = () => v.remove(); document.body.append(v); return; }
  const blk = e.target.closest("[data-l]");
  enterEdit(blk ? +blk.dataset.l : null);
});

// ---- the editor
ed.addEventListener("input", () => { histPush(false); changed(); });
ed.addEventListener("beforeinput", (e) => {
  if (e.inputType === "historyUndo") { e.preventDefault(); histGo(-1); return; }
  if (e.inputType === "historyRedo") { e.preventDefault(); histGo(1); return; }
  if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph" || (e.inputType === "insertText" && e.data === "\n")) {
    const r = M.enter(ed.value, ed.selectionStart, ed.selectionEnd);
    if (r) { e.preventDefault(); applyEdit(r); }
  }
});
ed.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === "z") { e.preventDefault(); histGo(e.shiftKey ? 1 : -1); }
    else if (k === "y") { e.preventDefault(); histGo(1); }
  } else if (e.key === "Tab") { e.preventDefault(); applyEdit(M.indent(ed.value, ed.selectionStart, ed.selectionEnd, e.shiftKey ? -1 : 1)); }
});
ed.addEventListener("blur", () => { if (dirty) flush(false); });

// keep the caret in view above the keyboard (the page shrinks when the keyboard comes up)
let mirror = null;
function keepCaret(soon) {
  if (cur.mode !== "edit") return;
  const go = () => {
    if (!mirror) { mirror = el("div"); mirror.style.cssText = "position:absolute;visibility:hidden;left:-9999px;top:0;white-space:pre-wrap;overflow-wrap:break-word;word-break:normal"; document.body.append(mirror); }
    const cs = getComputedStyle(ed);
    mirror.style.width = ed.clientWidth + "px"; mirror.style.font = cs.font; mirror.style.lineHeight = cs.lineHeight; mirror.style.padding = `0 ${cs.paddingRight} 0 ${cs.paddingLeft}`; mirror.style.letterSpacing = cs.letterSpacing; mirror.style.tabSize = cs.tabSize;
    mirror.textContent = ed.value.slice(0, ed.selectionEnd);
    const s = el("span"); s.textContent = "​"; mirror.append(s);
    const lh = parseFloat(cs.lineHeight) || 26, top = s.offsetTop + parseFloat(cs.paddingTop);
    const pad = lh * 1.2;
    if (top < ed.scrollTop + pad) ed.scrollTop = Math.max(0, top - pad);
    else if (top + lh > ed.scrollTop + ed.clientHeight - pad) ed.scrollTop = top + lh - ed.clientHeight + pad;
  };
  if (soon) { requestAnimationFrame(() => requestAnimationFrame(go)); setTimeout(go, 350); } else go();
}
let rsT = null;
window.addEventListener("resize", () => { clearTimeout(rsT); rsT = setTimeout(() => keepCaret(), 120); });
ed.addEventListener("focus", () => keepCaret(true));
ed.addEventListener("keyup", () => keepCaret());

// ---- the toolbar (it never takes focus, so the keyboard and the selection stay)
const TOOLS = [
  ["t-undo", "undo", "Undo", () => histGo(-1)], ["t-redo", "redo", "Redo", () => histGo(1)], "|",
  ["", "Aa", "Style", () => styleMenu()],
  ["", "B", "Bold", () => fmt((t, s, e) => M.wrap(t, s, e, "**"))], ["", "I", "Italic", () => fmt((t, s, e) => M.wrap(t, s, e, "*"))], "|",
  ["", "bullet", "Bulleted list", () => fmt((t, s, e) => M.list(t, s, e, "-"))], ["", "num", "Numbered list", () => fmt((t, s, e) => M.list(t, s, e, "1"))],
  ["", "check", "Checklist", () => fmt((t, s, e) => M.list(t, s, e, "[ ]"))],
  ["", "outdent", "Outdent", () => fmt((t, s, e) => M.indent(t, s, e, -1))], ["", "indent", "Indent", () => fmt((t, s, e) => M.indent(t, s, e, 1))], "|",
  ["", "link", "Link", () => linkDialog()], ["", "photo", "Add photo", () => photoPicker()],
];
function fmt(fn) { applyEdit(fn(ed.value, ed.selectionStart, ed.selectionEnd)); }
function styleMenu() {
  const sel = [ed.selectionStart, ed.selectionEnd];
  const back = () => { ed.focus({ preventScroll: true }); ed.setSelectionRange(sel[0], sel[1]); };
  const H = (lv) => () => { back(); fmt((t, s, e) => M.heading(t, s, e, lv)); };
  sheet("Style", [
    { label: "Title", fn: H(1) }, { label: "Heading", fn: H(2) }, { label: "Subheading", fn: H(3) }, { label: "Body", fn: H(0) }, "-",
    { label: "Strikethrough", fn: () => { back(); fmt((t, s, e) => M.wrap(t, s, e, "~~")); } },
    { label: "Monospaced", icon: "code", fn: () => { back(); fmt((t, s, e) => M.wrap(t, s, e, "`")); } },
    { label: "Quote", icon: "quote", fn: () => { back(); fmt((t, s, e) => { const [a, b] = [t.lastIndexOf("\n", s - 1) + 1, e]; const line = t.slice(a, b); return line.startsWith("> ") ? { text: t.slice(0, a) + line.slice(2) + t.slice(b), s: Math.max(a, s - 2), e: Math.max(a, e - 2) } : { text: t.slice(0, a) + "> " + t.slice(a), s: s + 2, e: e + 2 }; }); } },
    { label: "Divider", fn: () => { back(); fmt((t, s, e) => { const ins = (s > 0 && t[s - 1] !== "\n" ? "\n" : "") + "---\n"; return { text: t.slice(0, s) + ins + t.slice(e), s: s + ins.length, e: s + ins.length }; }); } }], back);
}
async function linkDialog() {
  const sel = [ed.selectionStart, ed.selectionEnd], picked = ed.value.slice(sel[0], sel[1]);
  const v = await dialog("Add link", { fields: picked ? [{ label: "Address (https://...)", type: "url", cap: "none" }] : [{ label: "Text" }, { label: "Address (https://...)", type: "url", cap: "none" }], ok: "Add" });
  ed.focus({ preventScroll: true }); ed.setSelectionRange(sel[0], sel[1]);
  if (!v) return;
  let url = v[v.length - 1].trim(), text = picked || (v.length > 1 ? v[0].trim() : "");
  if (!url) return;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = "https://" + url;
  text = text || url;
  const ins = `[${text}](${url})`;
  applyEdit({ text: ed.value.slice(0, sel[0]) + ins + ed.value.slice(sel[1]), s: sel[0] + ins.length, e: sel[0] + ins.length });
}
async function photoPicker() {
  const sel = [ed.selectionStart, ed.selectionEnd];
  const lib = await api("/api/photos/library");
  const items = (lib.items || []).filter((i) => i.k === "i").slice(0, 160);
  const sh = el("div");
  const grid = el("div", "pgrid"), chosen = new Set();
  const ok = el("button", "pk-btn pk-primary pk-block addp", "<span>Add</span>"); ok.hidden = true;
  for (const it of items) {
    const b = el("button", "", `<img loading="lazy" src="/api/photos/thumb?id=${enc(it.id)}" alt=""><span class="ck"></span>`);
    b.onclick = () => { if (chosen.has(it.id)) { chosen.delete(it.id); b.classList.remove("sel"); } else { chosen.add(it.id); b.classList.add("sel"); } ok.hidden = !chosen.size; ok.querySelector("span").textContent = `Add ${chosen.size}`; };
    grid.append(b);
  }
  if (!items.length) sh.append(el("div", "pk-empty", ic("photo") + (lib.ok === false ? "<b>Couldn't load photos</b>" + M.esc(lib.error || "") : "<b>No photos yet</b>Photos you take or save show up here.")));
  sh.append(grid, ok);
  openLayer({ title: "Add photos", body: sh, onClose: () => { ed.focus({ preventScroll: true }); ed.setSelectionRange(sel[0], sel[1]); } });
  ok.onclick = async () => {
    const ids = [...chosen]; closeLayer(); toast("Adding...");
    for (const id of ids) {
      try {
        const blob = await (await fetch(`/api/photos/thumb?id=${enc(id)}&size=1600`)).blob();
        const r = await (await fetch(`/api/notes/attach?ext=jpg`, { method: "POST", body: blob })).json();
        if (r.ok) cur.atts.push(r.p); else toast(r.error || "Could not add the photo");
      } catch (e) { toast("Could not add the photo"); }
    }
    renderAtts(); changed(); $("toast").hidden = true;
  };
}
{
  const tb = $("tools");
  for (const t of TOOLS) {
    if (t === "|") { tb.append(el("button", "sep")); tb.lastChild.disabled = true; continue; }
    const [id, k, label, fn] = t;
    const b = el("button", "", ICON[k] ? ic(k) : M.esc(k)); b.setAttribute("aria-label", label); if (id) b.id = id;
    if (k === "B") b.style.fontWeight = "800"; if (k === "I") b.style.fontStyle = "italic";
    for (const ev of ["pointerdown", "mousedown", "touchstart"]) b.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
    b.addEventListener("click", (e) => { e.preventDefault(); fn(); });
    tb.append(b);
  }
}

// ---------------------------------------------------------------- back, events, start
window.phoneBack = () => {
  if ($("viewer")) { $("viewer").remove(); return true; }
  if (S.screen === "note") { if (cur.mode === "edit") { done(); return true; } leaveNote(); return true; }
  if (S.screen === "folders") { show("list"); paint(); return true; }
  if (S.q) { $("q-x").click(); return true; }
  if (openRow) { closeRow(); return true; }
  return false;
};
document.addEventListener("pointerdown", (e) => { if (openRow && !e.target.closest(".rw")) closeRow(); }, true);
addEventListener("pagehide", () => { if (dirty) flush(true); });
document.addEventListener("visibilitychange", () => { if (document.hidden) { if (dirty) flush(false); } else if (S.screen !== "note") load(true); });
try {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.type !== "notes") return;
    if (S.screen !== "note") load(true);
    else if (!dirty && !saving && cur.id && cur.mode === "view") api("/api/notes/note?id=" + enc(cur.id)).then((r) => { if (r.ok && r.m !== cur.base) { const sp = M.split(r.text); cur.base = r.m; cur.atts = sp.atts; ed.value = sp.body; renderView(); meta(true); } });
  };
} catch (e) {}

// The old page kept one note in localStorage ("notes.text"): hand it to the server once.
async function migrate() {
  let old = ""; try { old = localStorage.getItem("notes.text") || ""; } catch (e) {}
  if (store.get("migrated", false)) return;
  const r = await api("/api/notes/migrate", { text: old });
  if (r.ok) { store.set("migrated", true); if (r.id) toast("Your earlier note was moved into the new Notes"); }
}
PK.collapse($("l-hdr"), $("l-scroll"));
PK.collapse($("f-hdr"), $("f-scroll"));
(async () => {
  put($("l-new"), "compose"); put($("l-more"), "more");
  await migrate();
  await load();
  // A deep link from system search (ui lane, board #71): #note=ID opens that note.
  const id = new URLSearchParams(location.hash.slice(1)).get("note");
  if (id) { history.replaceState(null, "", location.pathname); openNote(id); }
  // the note that was open when the app was closed or killed (memd frees frozen apps): back to it, as iOS does (#149)
  else if (store.get("open", null)) openNote(store.get("open", null));
})();
