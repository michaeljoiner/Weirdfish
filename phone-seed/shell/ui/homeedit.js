// Home screen layout model (homeedit lane, 2026-10-19). Pure data, no DOM: app.js renders it and
// shell/test/homeedit.test.mjs runs random edits against it.
//
// The Apps pages are grids of cells, COLS wide and `rows` high (rows come from measure() in app.js).
// Each page is an array of cap = rows * COLS cells; cell i is row floor(i / COLS), column i % COLS, and
// holds an app key, a folder key ("folder:<id>") or null. Every page has the same rows (cap cells; until #79 Apps 1
// had fewer, s.cap0, under the widget band). Page 0 is never dropped as empty. Empty cells stay empty: nothing packs the
// grid (iOS 18, Android). Folders are ordered lists of app keys. Hidden apps sit in no cell.
// Invariant (check()): every known app key is in exactly one place: one cell, one folder, the dock, or hidden.
//
// Widgets (#79, docs/WIDGETS.md): s.widgets lists the placed widgets, {id, type, size, p, row, col} (+ app, widget for an
// app's own widget). Each covers a block of cells (widgetsize.js: small 2x2, medium 4x2, large 4x4) on page p from
// (row, col). Covered cells are blocked: they stay null, and every placer (placeAt, nextFree, the flow, the spill, the
// ghosts in serialize) skips them, so icons reflow around a widget. Widgets never overlap. A page with a widget is not
// empty. Saved as `widgets` in the layout (independent of 4 or 5 columns: col is clamped at load). A layout saved
// before widgets were grid items carries `band` instead (GET /api/apps/layout: appearance.widgets, the old band above
// Apps 1): load() turns it into widgets on Apps 1's top rows, moves Apps 1's icons down by the band's two rows and sets
// s.widgetsMigrated so app.js saves the result once.
//
// Dock (2026-10-21, owner: "make the bottom app row like iPhone and persist across home pages"): up to
// DOCK_MAX app keys in a packed row (no empty slots, no folders) that stays put under every Apps page. An
// app in the dock is in no cell.
//
// Saved form (POST /api/apps/layout): {order, pages, cols, rows, folders, hidden, dock}. `pages` is the cell
// arrays with trailing nulls cut; `order` is the same keys flattened (then the dock), for readers that only
// know the old flowing order. A layout without `pages` (the old format) is migrated by flowing `order` into
// the cells, which is exactly what the old grid showed. A layout without `dock` (saved before the dock) gets
// one at load: the apps of Apps page 1's last used row when that row was the grid's bottom row or no longer
// fits (the dock took its place; on the owner's phone that was Camera, Settings, X, Browser), else
// DOCK_DEFAULTS that sit in a cell. `s.dockMigrated` tells app.js to save the result once, so the dock stays as made.
//
// Missing apps (issue #530, 2026-10-21): an app in the saved layout that GET /api/apps does not list right
// now (its desktop file is being rewritten by an update, Waydroid is not up yet, a slow rescan) is kept as a
// ghost: s.ghosts maps its key to {since, and where it was: p and i for a cell, dock (slot), fid and j for a
// folder, or hidden}. A folder whose apps are all missing is kept the same way in s.ghostFolders (id ->
// {id, name, p, i}). Ghosts are not drawn and are not part of the invariant; edits treat their cells as empty.
// serialize() writes them back where they were (their cell, or the nearest free cell of that page when an icon
// took it; their dock slot while the dock has room; their folder) and adds `missing: {key: since}`, so a
// save made meanwhile no longer drops them and the app comes back in its place, not at the end. A ghost
// missing for over GHOST_MS is forgotten at the next load; forget() drops one at once (the app was uninstalled).

import { SIZES, normSize, WIDGET_TYPES, WIDGET_MAX, cleanItem } from "./widgetsize.js";

// 4 columns, or 5 when the owner opts in (appearance.gridCols; app.js calls setCols before HM.load). The saved
// 5-column cells live apart from the 4-column ones (server: appsPages5), so a layout of the other width is
// flowed from `order` once, never cut to fit.
export let COLS = 4;
export function setCols(n) { COLS = n === 5 ? 5 : 4; }
export const FOLDER_MAX = 500;       // apps per folder; the server takes up to 500 too
export const DOCK_MAX = 4;
// Owner 2026-11-25 (8.2): the dock starts with just the Browser and the Camera.
export const DOCK_DEFAULTS = ["builtin:browser", "camera"];
// Installed but in the App Library only on a fresh phone (owner 2026-11-25): the owner adds them to Home if wanted.
export const LIBRARY_DEFAULTS = ["recorder", "player", "documents", "calculator", "share"];
export const GHOST_MS = 7 * 24 * 3600 * 1000;

let fseq = 0;
export const newFolderId = () => "f" + Date.now().toString(36) + (fseq++ % 1296).toString(36);
export const isFolder = (k) => typeof k === "string" && k.startsWith("folder:");

export function empty() { return { pages: [], folders: new Map(), hidden: new Set(), dock: [], cap: COLS, widgets: [], ghosts: new Map(), ghostFolders: new Map() }; }
// Cells of page p (every page has the same since #79; kept as a function for its callers).
export const capOf = (s) => s.cap;
// Blank pages up to n pages (a drag past the last page).
export function padPages(s, n) { while (s.pages.length < n) s.pages.push(blank(capOf(s, s.pages.length))); }

export function clone(s) {
  const f = new Map();
  for (const [id, v] of s.folders) f.set(id, { id, name: v.name, apps: v.apps.slice() });
  const g = new Map(), gf = new Map();
  for (const [k, v] of s.ghosts || []) g.set(k, { ...v });
  for (const [id, v] of s.ghostFolders || []) gf.set(id, { ...v });
  return { pages: s.pages.map((p) => p.slice()), folders: f, hidden: new Set(s.hidden), dock: s.dock.slice(), cap: s.cap, widgets: (s.widgets || []).map((w) => ({ ...w })), ghosts: g, ghostFolders: gf };
}

// ---- widgets (#79) ----
let wseq = 0;
export const newWidgetId = () => "w" + Date.now().toString(36) + (wseq++ % 1296).toString(36);
export const widgetKey = (id) => "widget:" + id;
export const isWidgetKey = (k) => typeof k === "string" && k.startsWith("widget:");
const rowsOf = (s) => Math.max(1, Math.round(s.cap / COLS));
// A widget's block in cells on this grid: its size's cols and rows (a 5-column grid keeps the counts).
export function widgetDims(w) { const d = SIZES[normSize(w && w.size) || "small"]; return { cols: Math.min(COLS, d.cols), rows: d.rows }; }
export const findWidget = (s, id) => (s.widgets || []).find((w) => w.id === id) || null;
// The cells widget w covers on its page.
export function widgetCells(w) {
  const d = widgetDims(w), out = [];
  for (let r = 0; r < d.rows; r++) for (let c = 0; c < d.cols; c++) out.push((w.row + r) * COLS + w.col + c);
  return out;
}
// The cells of page p that widgets cover (skip: one widget id to leave out).
export function coveredCells(s, p, skip) {
  const out = new Set();
  for (const w of s.widgets || []) if (w.p === p && w.id !== skip) for (const i of widgetCells(w)) out.add(i);
  return out;
}
export const widgetAt = (s, p, i) => (s.widgets || []).find((w) => w.p === p && widgetCells(w).includes(i)) || null;
// Does a block of size `size` fit at (row, col) on page p: inside the grid, over no other widget.
export function fitsAt(s, p, row, col, size, skip) {
  const d = widgetDims({ size });
  if (row < 0 || col < 0 || col + d.cols > COLS || row + d.rows > rowsOf(s)) return false;
  for (const w of s.widgets || []) {
    if (w.p !== p || w.id === skip) continue;
    const e = widgetDims(w);
    if (row < w.row + e.rows && w.row < row + d.rows && col < w.col + e.cols && w.col < col + d.cols) return false;
  }
  return true;
}
// The anchor nearest (row, col) on page p where the block fits, or null. Ties go to the earlier cell.
export function nearestAnchor(s, p, row, col, size, skip) {
  const d = widgetDims({ size });
  let best = null, bd = Infinity;
  for (let r = 0; r + d.rows <= rowsOf(s); r++) for (let c = 0; c + d.cols <= COLS; c++) {
    if (!fitsAt(s, p, r, c, size, skip)) continue;
    const dd = (r - row) * (r - row) * 1.01 + (c - col) * (c - col);
    if (dd < bd) { bd = dd; best = { row: r, col: c }; }
  }
  return best;
}
// The biggest standard size no larger than `size` that fits this grid's rows at all (a 4x4 on a 3-row grid is medium).
function sizeFor(s, size) {
  const order = ["large", "medium", "small"], n = normSize(size) || "small";
  for (const k of order.slice(order.indexOf(n))) if (widgetDims({ size: k }).rows <= rowsOf(s)) return k;
  return "small";
}
// Icons under widget w move out of its block: each goes, last first, to the nearest free cell from where it was, so
// they keep their order and flow on to the next page when the page is full.
// prefer: cells to fill first, in reading order (the cells a moved widget left: the icons it lands on swap into them,
// as on iOS, instead of pushing the rest of the page on).
function displace(s, w, prefer = []) {
  padPages(s, w.p + 1);
  const pg = s.pages[w.p], hit = [], blk = coveredCells(s, w.p);
  for (const i of widgetCells(w).sort((a, b) => a - b)) if (i < pg.length && pg[i] != null) { hit.push([i, pg[i]]); pg[i] = null; }
  const open = prefer.filter((i) => i < pg.length && pg[i] == null && !blk.has(i)).sort((a, b) => a - b);
  const rest = [];
  for (const h of hit) { const j = open.shift(); if (j === undefined) rest.push(h); else pg[j] = h[1]; }
  for (const [i, k] of rest.reverse()) placeAt(s, k, w.p, i);
}
// Put a widget item (in no list yet) on page p as near (row, col) as it fits. False when page p has no room for it.
export function placeWidget(s, item, p, row, col) {
  if (!s.widgets) s.widgets = [];
  const size = sizeFor(s, item.size);
  padPages(s, p + 1);
  const at = nearestAnchor(s, p, row | 0, col | 0, size, item.id);
  if (!at) return false;
  const w = { ...item, size, p, row: at.row, col: at.col };
  // a widget that was on this page (a move or a resize: item still carries its old place) leaves cells to swap into
  const left = Number.isInteger(item.p) && item.p === p && Number.isInteger(item.row) && Number.isInteger(item.col) ? widgetCells({ ...item, size: normSize(item.size) || size }) : [];
  s.widgets = s.widgets.filter((x) => x.id !== item.id).concat(w);
  displace(s, w, left);
  return w;
}
// A new widget: on page p, at the first place it fits from the top (iOS puts it at the top and moves the icons down),
// else the next page that has room, else a new page. item: {type, size, app?, widget?}. Returns the placed widget.
export function addWidget(s, item, p = 0) {
  if ((s.widgets || []).length >= WIDGET_MAX || !WIDGET_TYPES.includes(item.type)) return null;
  const w = { id: item.id || newWidgetId(), type: item.type, size: normSize(item.size) || "small", ...(item.type === "app" ? { app: item.app, widget: item.widget } : {}) };
  for (let q = Math.max(0, p | 0); q < Math.max(p + 1, s.pages.length) + 1; q++) {
    padPages(s, q + 1);
    const at = nearestAnchor(s, q, 0, 0, sizeFor(s, w.size));
    if (at) return placeWidget(s, w, q, at.row, at.col);
  }
  return null;
}
export function removeWidget(s, id) {
  const w = findWidget(s, id);
  if (w) s.widgets = s.widgets.filter((x) => x.id !== id);
  return w;
}
// Move widget id to page p near (row, col). False (and nothing changed) when it does not fit there.
export function moveWidget(s, id, p, row, col) {
  const w = findWidget(s, id);
  if (!w) return false;
  const was = s.widgets.slice();
  s.widgets = s.widgets.filter((x) => x.id !== id);
  const r = placeWidget(s, w, p, row, col);
  if (!r) s.widgets = was;
  return r;
}
// Resize widget id to `size` (the caller offers only the sizes the widget declares). It keeps its corner when the new
// block fits there, else takes the nearest place on its page that fits; false when none does.
export function resizeWidget(s, id, size) {
  const w = findWidget(s, id), n = normSize(size);
  if (!w || !n) return false;
  const was = s.widgets.slice();
  s.widgets = s.widgets.filter((x) => x.id !== id);
  const at = nearestAnchor(s, w.p, w.row, w.col, n, id);
  if (!at) { s.widgets = was; return false; }
  return placeWidget(s, { ...w, size: n }, w.p, at.row, at.col);
}
// Is page p empty: no icon and no widget.
export const pageEmpty = (s, p) => !!s.pages[p] && s.pages[p].every((c) => c == null) && !(s.widgets || []).some((w) => w.p === p);
// The band above Apps 1 (appearance.widgets before #79) as widgets on Apps 1's top rows: a wide card is medium at col 0,
// small cards sit side by side from col 0. Bad entries are skipped.
export function bandToWidgets(band) {
  const out = [];
  let col = 0;
  for (const b of Array.isArray(band) ? band : []) {
    if (!b || !WIDGET_TYPES.includes(b.type)) continue;
    const size = normSize(b.size) || "small", d = widgetDims({ size });
    if (col + d.cols > COLS) break;
    const w = cleanItem({ id: "band" + out.length, type: b.type, size, p: 0, row: 0, col, app: b.app, widget: b.widget });
    if (!w) continue;
    out.push(w);
    col += d.cols;
  }
  return out;
}
export const BAND_DEFAULT = [{ type: "weather", size: "wide" }];

const blank = (cap) => new Array(cap).fill(null);

// lay: what GET /api/apps/layout gave (or null). known(key): is this an installed app. defaults: every
// app key in the default order (new apps are placed in this order). rows: the grid's row count now.
// firstRows (optional): Apps 1's row count when it differs (the widget band), else rows.
// fullRows (optional): the rows Apps 1 had before the dock took its space, for the dock migration.
// now (optional, tests): the clock for the ghosts' age.
// libraryOnly(key) (optional): an app new to this layout that starts in the App Library only (hidden), not on a page:
// its manifest says "home": false (no stock app since 2026-11-27, when Mods moved to Home). The owner can still add it to Home; the saved place wins after that.
export function load(lay, { known, defaults, rows, firstRows, fullRows, now, libraryOnly }) {
  // cap0: Apps 1's cells in a layout saved before the dock, when it had fewer rows (only the dock migration reads it)
  const cap = Math.max(1, rows | 0) * COLS, cap0 = firstRows ? Math.max(1, firstRows | 0) * COLS : cap;
  const s = { pages: [], folders: new Map(), hidden: new Set(), dock: [], cap, widgets: [], ghosts: new Map(), ghostFolders: new Map() };
  const capAt = (p) => capOf(s, p);
  // Widgets first, so the icons below fill only the cells they leave. Saved ones as saved (clamped to this grid, moved
  // to the nearest place that fits when they now overlap); none saved: the old band (the server sends `band`, the
  // default weather card when the owner never picked one), or the default band when there is no layout at all.
  const savedW = !!lay && Array.isArray(lay.widgets);
  const wantW = savedW ? lay.widgets.map(cleanItem).filter(Boolean) : bandToWidgets(!lay ? BAND_DEFAULT : Array.isArray(lay.band) ? lay.band : []);
  const seenW = new Set();
  for (const w of wantW.slice(0, WIDGET_MAX)) {
    if (seenW.has(w.id)) continue;
    seenW.add(w.id);
    const size = sizeFor(s, w.size), d = widgetDims({ size });
    const row = Math.min(w.row, rowsOf(s) - d.rows), col = Math.min(w.col, COLS - d.cols);
    for (let q = w.p; q < w.p + 100; q++) {
      const at = nearestAnchor(s, q, q === w.p ? row : 0, q === w.p ? col : 0, size);
      if (at) { s.widgets.push({ ...w, size, p: q, row: at.row, col: at.col }); break; }
    }
  }
  const blocked = (p, i) => s.widgets.some((w) => w.p === p && widgetCells(w).includes(i));
  // The band's icons sat under it on Apps 1: they move down by its rows (2) when it becomes widgets.
  const shift0 = !savedW && lay && s.widgets.some((w) => w.p === 0) ? 2 * COLS : 0;
  if (!savedW) s.widgetsMigrated = true;
  const used = new Set();
  const take = (k) => { if (typeof k !== "string" || used.has(k) || !known(k)) return false; used.add(k); return true; };
  // A saved app key that is not installed right now: a ghost at `at`, unless it has been missing too long.
  const t = Number.isFinite(now) ? now : Date.now();
  const missing = lay && lay.missing && typeof lay.missing === "object" && !Array.isArray(lay.missing) ? lay.missing : {};
  const ghost = (k, at) => {
    if (typeof k !== "string" || !k || isFolder(k) || used.has(k) || s.ghosts.has(k) || known(k)) return;
    const was = Number(missing[k]);
    const since = Number.isFinite(was) && was > 0 && was <= t ? was : t;
    if (t - since <= GHOST_MS) s.ghosts.set(k, { since, ...at });
  };
  for (const k of (lay && Array.isArray(lay.hidden) ? lay.hidden : [])) if (take(k)) s.hidden.add(k); else ghost(k, { hidden: true });
  const hasDock = !!lay && Array.isArray(lay.dock);
  if (hasDock) lay.dock.forEach((k, j) => { if (s.dock.length < DOCK_MAX && !isFolder(k) && take(k)) s.dock.push(k); else ghost(k, { dock: j }); });
  const fdefs = lay && lay.folders && typeof lay.folders === "object" && !Array.isArray(lay.folders) ? lay.folders : {};
  for (const id of Object.keys(fdefs)) {
    const f = fdefs[id];
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !f) continue;
    const apps = [];
    (Array.isArray(f.apps) ? f.apps : []).forEach((k, j) => { if (apps.length < FOLDER_MAX && take(k)) apps.push(k); else ghost(k, { fid: id, j }); });
    const name = String(f.name || "Folder").slice(0, 24);
    if (apps.length) s.folders.set(id, { id, name, apps });
    else if ([...s.ghosts.values()].some((g) => g.fid === id)) s.ghostFolders.set(id, { id, name });
  }
  const placedFolders = new Set();
  const ok = (k) => {
    if (isFolder(k)) { const id = k.slice(7); if (!s.folders.has(id) || placedFolders.has(id)) return false; placedFolders.add(id); return true; }
    return take(k);
  };
  // A cell whose app or folder is missing right now: remember the cell, leave it empty.
  const ghostCell = (k, p, i) => {
    if (isFolder(k)) { const g = s.ghostFolders.get(k.slice(7)); if (g && g.p === undefined) { g.p = p; g.i = i; } }
    else ghost(k, { p, i });
  };
  const spill = [];       // [pageIndex, key]: cells that no longer fit (fewer rows now)
  const pagesFmt = !!lay && Array.isArray(lay.pages) && (lay.cols === undefined || lay.cols === COLS);
  // No dock saved yet: Apps page 1's last used row becomes the dock when it was the grid's bottom row or the
  // grid no longer reaches it (taken before the cells, so those apps sit in no cell and nothing spills for them).
  const dockCells = new Set();
  if (!hasDock && pagesFmt) {
    const src = lay.pages.find((x) => Array.isArray(x));
    let n = src ? src.length : 0;
    while (n > 0 && src[n - 1] == null) n--;
    const row = Math.floor((n - 1) / COLS);
    if (n > 0 && (row >= cap0 / COLS || row === (fullRows | 0) - 1)) {
      for (let i = row * COLS; i < n; i++) {
        const k = src[i];
        if (k == null || isFolder(k) || s.dock.length >= DOCK_MAX || !take(k)) continue;
        s.dock.push(k);
        dockCells.add(i);
      }
    }
  }
  // A fresh phone or the old flowing format: DOCK_DEFAULTS go to the dock before the rest flows into cells.
  if (!hasDock && !pagesFmt) for (const k of DOCK_DEFAULTS) if (s.dock.length < DOCK_MAX && defaults.includes(k) && take(k)) s.dock.push(k);
  if (pagesFmt) {
    let first = true;
    for (const src of lay.pages) {
      if (!Array.isArray(src)) continue;
      const pi = s.pages.length, pg = blank(capAt(pi)), mine = first;
      first = false;
      src.forEach((k, i0) => {
        if (k == null || (mine && dockCells.has(i0))) return;
        const i = mine ? i0 + shift0 : i0;
        if (!ok(k)) { ghostCell(k, pi, i); return; }
        if (i < pg.length && !blocked(pi, i)) pg[i] = k; else spill.push([pi, k]);
      });
      s.pages.push(pg);
    }
  } else {
    // Old format: the keys flowed in this order, a page's free cells per page.
    const flow = (lay && Array.isArray(lay.order) ? lay.order : []).filter(ok);
    for (let n = 0; n < flow.length; ) {
      const pi = s.pages.length, pg = blank(capAt(pi));
      for (let i = 0; i < pg.length && n < flow.length; i++) if (!blocked(pi, i)) pg[i] = flow[n++];
      s.pages.push(pg);
      if (pi > 200) break;
    }
  }
  padPages(s, Math.max(0, ...s.widgets.map((w) => w.p + 1)));
  // Rows shrank: a cell past the last row goes to a free cell of its own page, else to new pages
  // right after it, so nothing jumps far and nothing is lost. Last page first keeps indexes valid.
  const byPage = new Map();
  for (const [pi, k] of spill) { if (!byPage.has(pi)) byPage.set(pi, []); byPage.get(pi).push(k); }
  for (const pi of [...byPage.keys()].sort((a, b) => b - a)) {
    const pg = s.pages[pi], rest = [];
    for (const k of byPage.get(pi)) { const f = pg.findIndex((c, i) => c == null && !blocked(pi, i)); if (f >= 0) pg[f] = k; else rest.push(k); }
    const add = [];
    for (let j = 0; j < rest.length; j += cap) { const np = blank(cap); rest.slice(j, j + cap).forEach((k, n) => (np[n] = k)); add.push(np); }
    s.pages.splice(pi + 1, 0, ...add);
    if (add.length) for (const g of [...s.ghosts.values(), ...s.ghostFolders.values(), ...s.widgets]) if (g.p !== undefined && g.p > pi) g.p += add.length;
  }
  // A ghost folder whose cell was not found (it was on no page) is kept anyway; its apps come back into it.
  for (const g of s.ghostFolders.values()) if (g.p === undefined) { g.p = Math.max(0, s.pages.length - 1); g.i = capAt(g.p) - 1; }
  // Folders not on any page, then apps nowhere yet (new installs): first free cell after the last
  // icon of the last page, or a new page.
  for (const id of s.folders.keys()) if (!placedFolders.has(id)) { placedFolders.add(id); append(s, "folder:" + id); }
  // A fresh phone (nothing saved at all): LIBRARY_DEFAULTS start in the App Library too. Later installs of them don't.
  const fresh = !lay || (!hasDock && !pagesFmt && !(Array.isArray(lay.order) && lay.order.length) && !(Array.isArray(lay.hidden) && lay.hidden.length));
  for (const k of defaults) if (take(k)) { if ((libraryOnly && libraryOnly(k)) || (fresh && LIBRARY_DEFAULTS.includes(k))) s.hidden.add(k); else append(s, k); }
  // Saved cells, but page 1 still fits the grid: DOCK_DEFAULTS that sit in a cell move to the dock.
  if (!hasDock && pagesFmt && !s.dock.length) {
    for (const k of DOCK_DEFAULTS) {
      if (s.dock.length >= DOCK_MAX) break;
      const at = locate(s, k);
      if (at && at.p !== undefined) { s.pages[at.p][at.i] = null; s.dock.push(k); }
    }
  }
  if (!hasDock) s.dockMigrated = true;
  dropEmptyPages(s);
  return s;
}

// The cell after the last occupied cell of the last page (or cell 0 of a new page).
export function nextFree(s) {
  let last = s.pages.length - 1;
  while (last > 0 && pageEmpty(s, last)) last--;      // empty pages at the end (a drag made them) do not count
  if (last < 0) return { p: 0, i: 0 };
  const pg = s.pages[last], held = ghostCells(s, last), blk = coveredCells(s, last);    // a missing app's cell counts as used (#530), a widget's too (#79)
  let i = pg.length - 1;
  while (i >= 0 && pg[i] == null && !held.has(i) && !blk.has(i)) i--;
  let j = i + 1;
  while (j < pg.length && blk.has(j)) j++;
  return j < pg.length ? { p: last, i: j } : { p: last + 1, i: 0 };
}
// The cells of page p that missing apps and folders keep (issue #530).
function ghostCells(s, p) {
  const out = new Set();
  for (const g of [...(s.ghosts ? s.ghosts.values() : []), ...(s.ghostFolders ? s.ghostFolders.values() : [])]) if (g.p === p) out.add(g.i);
  return out;
}
export function append(s, k) {
  const at = nextFree(s);
  padPages(s, at.p + 1);
  s.pages[at.p][at.i] = k;
  return at;
}

export function locate(s, k) {
  for (let p = 0; p < s.pages.length; p++) { const i = s.pages[p].indexOf(k); if (i >= 0) return { p, i }; }
  for (const f of s.folders.values()) { const j = f.apps.indexOf(k); if (j >= 0) return { fid: f.id, j }; }
  const d = s.dock.indexOf(k);
  if (d >= 0) return { dock: true, j: d };
  if (s.hidden.has(k)) return { hidden: true };
  return null;
}

// Take k out of wherever it is. A folder left empty is deleted with its cell (iOS keeps a folder
// with one app; it goes when the last app leaves). Returns where it was.
export function removeKey(s, k) {
  const at = locate(s, k);
  if (!at) return null;
  if (at.hidden) s.hidden.delete(k);
  else if (at.dock) s.dock.splice(at.j, 1);
  else if (at.fid) {
    const f = s.folders.get(at.fid);
    f.apps.splice(at.j, 1);
    if (!f.apps.length) { s.folders.delete(at.fid); const c = locate(s, "folder:" + at.fid); if (c && c.p !== undefined) s.pages[c.p][c.i] = null; }
  } else s.pages[at.p][at.i] = null;
  return at;
}

// Put k (not placed anywhere) at page p, cell i. An empty cell just takes it. An occupied cell makes
// room by shifting the icons between it and the nearest empty cell of the page one step toward that
// cell (a plain reorder when the empty cell is where k came from). A full page pushes its last icon
// onto the start of the next page the same way (a new page past the last).
// Widgets (#79): the cells a widget covers are not there for this: the page is its free cells in order (slots), cell i
// is the first slot at or after it, and the shifts run over slots, so icons step around a widget.
export function placeAt(s, k, p, i) {
  padPages(s, p + 1);
  const pg = s.pages[p], cap = pg.length, blk = coveredCells(s, p);
  i = Math.max(0, Math.min(cap - 1, i));
  const slots = [];
  for (let j = 0; j < cap; j++) if (!blk.has(j)) slots.push(j);
  if (!slots.length) { placeAt(s, k, p + 1, 0); return; }        // a page all widgets: on to the next
  let si = slots.findIndex((j) => j >= i);
  if (si < 0) si = slots.length - 1;
  const at = slots[si], n = slots.length;
  if (pg[at] == null) { pg[at] = k; return; }
  let g = -1;
  for (let d = 1; d < n; d++) {
    if (si + d < n && pg[slots[si + d]] == null) { g = si + d; break; }
    if (si - d >= 0 && pg[slots[si - d]] == null) { g = si - d; break; }
  }
  if (g > si) { for (let j = g; j > si; j--) pg[slots[j]] = pg[slots[j - 1]]; pg[at] = k; return; }
  if (g >= 0) { for (let j = g; j < si; j++) pg[slots[j]] = pg[slots[j + 1]]; pg[at] = k; return; }
  const out = pg[slots[n - 1]];
  for (let j = n - 1; j > si; j--) pg[slots[j]] = pg[slots[j - 1]];
  pg[at] = k;
  placeAt(s, out, p + 1, 0);
}

// Put app k (placed nowhere) into the dock at position j (packed, so j is clamped to its length).
// False for a folder or a full dock.
export function dockAt(s, k, j) {
  if (!k || isFolder(k) || s.dock.length >= DOCK_MAX) return false;
  s.dock.splice(Math.max(0, Math.min(s.dock.length, j | 0)), 0, k);
  return true;
}

// Drop app k onto target t (an app or a folder). Returns the folder key, or null when not allowed.
export function merge(s, k, t, name) {
  if (!k || !t || k === t || isFolder(k)) return null;
  const tat = locate(s, t);
  if (!tat || tat.p === undefined) return null;
  if (isFolder(t)) {
    const f = s.folders.get(t.slice(7));
    if (!f) return null;
    return addToFolder(s, k, f.id) ? t : null;
  }
  removeKey(s, k);
  const at = locate(s, t);
  const id = newFolderId();
  s.folders.set(id, { id, name: String(name || "Folder").slice(0, 24), apps: [t, k] });
  s.pages[at.p][at.i] = "folder:" + id;
  return "folder:" + id;
}

// Into folder fid at position j (end when omitted).
export function addToFolder(s, k, fid, j) {
  const f = s.folders.get(fid);
  if (!f || isFolder(k)) return false;
  const at = f.apps.indexOf(k);
  if (at >= 0) f.apps.splice(at, 1);              // a move inside the folder
  else if (f.apps.length >= FOLDER_MAX) return false;
  else removeKey(s, k);
  f.apps.splice(j === undefined ? f.apps.length : Math.max(0, Math.min(f.apps.length, j)), 0, k);
  return true;
}

// A folder's apps take its cell and the cells after it (shifting like placeAt).
export function unfolder(s, fid) {
  const f = s.folders.get(fid);
  if (!f) return;
  const at = locate(s, "folder:" + fid);
  s.folders.delete(fid);
  if (!at || at.p === undefined) { for (const k of f.apps) append(s, k); return; }
  s.pages[at.p][at.i] = null;
  const cap = s.pages[at.p].length;
  // Each app goes in right after the one before it, running on to the next page's start: in the folder's order, with
  // the icons that were after the folder after them (#146: the ones past the page's end all went in at its last cell,
  // and came out reversed).
  let p = at.p, i = at.i;
  for (const k of f.apps) {
    placeAt(s, k, p, i);
    if (++i >= s.pages[p].length) { p++; i = 0; }
  }
}

export function hide(s, k) { if (isFolder(k)) return; removeKey(s, k); s.hidden.add(k); }
export function unhide(s, k) { if (!s.hidden.delete(k)) return; append(s, k); }

// Empty pages go (all of them, iOS), except page 0 (Apps 1, the home page). A page with a widget is not empty.
// keep: one more page index to keep even when empty. Returns old -> new index.
export function dropEmptyPages(s, keep = -1) {
  const map = [], gmap = [];
  const out = [];
  s.pages.forEach((pg, p) => {
    gmap.push(out.length);
    if (p !== 0 && p !== keep && pageEmpty(s, p)) { map.push(Math.max(0, out.length - 1)); return; }
    map.push(out.length);
    out.push(pg);
  });
  s.pages = out;
  for (const w of s.widgets || []) if (w.p < map.length) w.p = map[w.p];
  // Ghosts follow their page; one on a page that went (it held only missing apps) keeps the place of that
  // page, so serialize() makes it again after the page before it (issue #530).
  for (const g of [...(s.ghosts ? s.ghosts.values() : []), ...(s.ghostFolders ? s.ghostFolders.values() : [])])
    if (g.p !== undefined && g.p < gmap.length) g.p = gmap[g.p];
  return map;
}

// The app was uninstalled: forget it everywhere, also as a ghost (a folder ghost left with no apps goes too).
export function forget(s, k) {
  removeKey(s, k);
  const g = s.ghosts && s.ghosts.get(k);
  if (!g) return;
  s.ghosts.delete(k);
  if (g.fid !== undefined && s.ghostFolders && ![...s.ghosts.values()].some((x) => x.fid === g.fid)) s.ghostFolders.delete(g.fid);
}

// The flowing order (pages, then cells), what old readers of `order` expect.
export const flatOrder = (s) => s.pages.flatMap((pg) => pg.filter((c) => c != null));

export function serialize(s) {
  const rows = s.cap / COLS;
  const pages = s.pages.map((pg) => pg.slice());
  const folders = {};
  for (const [id, f] of s.folders) folders[id] = { name: f.name, apps: f.apps.slice() };
  const hidden = [...s.hidden], dock = s.dock.slice(), missing = {};
  // Ghosts go back where they were (see "Missing apps" at the top). cell(): page p at cell i, else the
  // nearest free cell of that page; false when the page is full.
  const cell = (k, p, i) => {
    if (p === undefined) return false;
    while (pages.length <= p) pages.push(blank(capOf(s, pages.length)));
    const pg = pages[p], cap = pg.length, blk = coveredCells(s, p);
    i = Math.max(0, Math.min(cap - 1, i | 0));
    for (let d = 0; d < cap; d++) {
      if (i + d < cap && pg[i + d] == null && !blk.has(i + d)) { pg[i + d] = k; return true; }
      if (i - d >= 0 && pg[i - d] == null && !blk.has(i - d)) { pg[i - d] = k; return true; }
    }
    return false;
  };
  const gfCell = new Map();
  for (const [id, g] of s.ghostFolders || []) {
    if (s.folders.has(id)) continue;
    const k = "folder:" + id;
    if (!cell(k, g.p, g.i)) continue;
    folders[id] = { name: g.name, apps: [] };
    gfCell.set(id, k);
  }
  const order = (g) => (g.dock !== undefined ? g.dock : g.j !== undefined ? g.j : 0);
  for (const [k, g] of [...(s.ghosts || [])].sort((a, b) => order(a[1]) - order(b[1]))) {
    let kept = false;
    if (g.hidden) { hidden.push(k); kept = true; }
    else if (g.dock !== undefined) { if (dock.length < DOCK_MAX) { dock.splice(Math.min(g.dock, dock.length), 0, k); kept = true; } }
    else if (g.fid !== undefined) {
      const f = folders[g.fid];
      if (f && f.apps.length < FOLDER_MAX) { f.apps.splice(Math.min(g.j | 0, f.apps.length), 0, k); kept = true; }
    } else kept = cell(k, g.p, g.i);
    if (kept) missing[k] = g.since;
  }
  // A ghost folder none of whose apps found a place is not saved.
  for (const [id, k] of gfCell) if (!folders[id].apps.length) { delete folders[id]; for (const pg of pages) { const i = pg.indexOf(k); if (i >= 0) pg[i] = null; } }
  for (let p = 0; p < pages.length; p++) { let n = pages[p].length; while (n > 0 && pages[p][n - 1] == null) n--; pages[p] = pages[p].slice(0, n); }
  while (pages.length > s.pages.length && !pages[pages.length - 1].length) pages.pop();
  const widgets = (s.widgets || []).map(cleanItem).filter(Boolean);
  return { order: flatOrder(s).concat(s.dock), pages, cols: COLS, rows, folders, hidden, dock, missing, widgets };
}

// Problems with the invariant (empty list = fine). all: every installed app key.
export function check(s, all) {
  const err = [], seen = new Map();
  const note = (k, where) => { if (seen.has(k)) err.push(k + " twice (" + seen.get(k) + ", " + where + ")"); else seen.set(k, where); };
  s.pages.forEach((pg, p) => {
    if (pg.length !== capOf(s, p)) err.push("page " + p + " has " + pg.length + " cells, cap " + capOf(s, p));
    pg.forEach((k, i) => {
      if (k == null) return;
      if (isFolder(k)) { if (!s.folders.has(k.slice(7))) err.push("dangling " + k); note(k, "p" + p + "c" + i); }
      else note(k, "p" + p + "c" + i);
    });
  });
  for (const [id, f] of s.folders) {
    if (!seen.has("folder:" + id)) err.push("folder " + id + " on no page");
    if (!f.apps.length) err.push("folder " + id + " empty");
    if (f.apps.length > FOLDER_MAX) err.push("folder " + id + " over max");
    f.apps.forEach((k) => { if (isFolder(k)) err.push("folder in folder " + k); note(k, "folder " + id); });
  }
  if (s.dock.length > DOCK_MAX) err.push("dock over max");
  s.dock.forEach((k, j) => { if (k == null || isFolder(k)) err.push("bad dock slot " + j + " " + k); else note(k, "dock " + j); });
  for (const k of s.hidden) note(k, "hidden");
  for (const k of all) if (!seen.has(k)) err.push(k + " lost");
  for (const k of seen.keys()) if (!isFolder(k) && !all.includes(k)) err.push(k + " unknown");
  for (const k of s.ghosts ? s.ghosts.keys() : []) if (seen.has(k)) err.push(k + " placed and missing");
  for (const id of s.ghostFolders ? s.ghostFolders.keys() : []) if (s.folders.has(id)) err.push("folder " + id + " live and missing");
  // widgets (#79): on a page, inside the grid, not over each other, not over an icon, ids once
  const wids = new Set();
  for (const w of s.widgets || []) {
    if (wids.has(w.id)) err.push("widget " + w.id + " twice");
    wids.add(w.id);
    if (!cleanItem(w)) err.push("widget " + w.id + " malformed");
    if (!s.pages[w.p]) { err.push("widget " + w.id + " on no page"); continue; }
    if (!fitsAt(s, w.p, w.row, w.col, w.size, w.id)) err.push("widget " + w.id + " out of the grid or over another");
    for (const i of widgetCells(w)) if (s.pages[w.p][i] != null) err.push("widget " + w.id + " covers " + s.pages[w.p][i]);
  }
  return err;
}
