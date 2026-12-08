// Random edits against the home layout model (shell/ui/homeedit.js): moves into empty and occupied
// cells, folders, drags out of folders, moves into and out of the dock, hide and unhide, row count changes
// (Apps 1 with fewer rows than the other pages, the weather widget's band), save and reload, installs, uninstalls (kept as ghosts), returns and forgets. After every step each installed app
// must be in exactly one place.
// Run: node shell/test/homeedit.test.mjs [rounds]   (exit 1 on the first broken invariant)
import * as HM from "../ui/homeedit.js";

let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const ROUNDS = Number(process.argv[2]) || 400, STEPS = 120;

function fail(msg, s, step) {
  console.error("FAIL", msg, "at", step);
  console.error(JSON.stringify(HM.serialize(s)));
  process.exit(1);
}

// 1. Migration: an old flowing order shows the same pages as the old grid did.
{
  const keys = Array.from({ length: 30 }, (_, i) => "a" + i);
  const s = HM.load({ order: keys }, { known: () => true, defaults: keys, rows: 6 });
  const flat = s.pages.map((p) => p.filter(Boolean));
  if (flat.length !== 2 || flat[0].length !== 24 || flat[1].length !== 6 || flat[0][0] !== "a0" || flat[1][0] !== "a24") fail("migration", s, 0);
  if (s.pages[1][6] !== null) fail("migration gap", s, 0);
}
// 2. Empty cells survive save and reload; fewer rows spill to a free cell; more rows keep cells.
{
  const keys = ["a", "b", "c"];
  const s = HM.load(null, { known: () => true, defaults: keys, rows: 6 });
  HM.removeKey(s, "c"); HM.placeAt(s, "c", 0, 22);
  const lay = HM.serialize(s);
  const r = HM.load(lay, { known: () => true, defaults: keys, rows: 6 });
  if (r.pages[0][22] !== "c" || r.pages[0][2] !== null) fail("gap kept", r, 0);
  const small = HM.load(lay, { known: () => true, defaults: keys, rows: 4 });
  if (HM.locate(small, "c").p !== 0 || HM.check(small, keys).length) fail("spill", small, 0);
  const big = HM.load(lay, { known: () => true, defaults: keys, rows: 7 });
  if (big.pages[0][22] !== "c") fail("more rows", big, 0);
}
// 2b. An app new to the layout with "home": false (libraryOnly) starts hidden (App Library only), on a fresh phone and
// on a saved layout alike; a saved place on a page wins.
{
  const keys = ["a", "b", "mods"];
  const libraryOnly = (k) => k === "mods";
  const fresh = HM.load(null, { known: () => true, defaults: keys, rows: 6, libraryOnly });
  if (!fresh.hidden.has("mods") || HM.locate(fresh, "mods").p !== undefined || HM.check(fresh, keys).length) fail("library only, fresh", fresh, 0);
  const lay = HM.serialize(HM.load(null, { known: () => true, defaults: ["a", "b"], rows: 6 }));
  const saved = HM.load(lay, { known: () => true, defaults: keys, rows: 6, libraryOnly });
  if (!saved.hidden.has("mods") || saved.pages[0][2] !== null || HM.check(saved, keys).length) fail("library only, saved", saved, 0);
  HM.unhide(saved, "mods");
  const back = HM.load(HM.serialize(saved), { known: () => true, defaults: keys, rows: 6, libraryOnly });
  if (back.hidden.has("mods") || HM.locate(back, "mods").p === undefined) fail("library only, added to Home", back, 0);
}
// 3. A folder takes 300 apps and keeps them through save and reload.
{
  const keys = Array.from({ length: 302 }, (_, i) => "x" + i);
  const s = HM.load(null, { known: () => true, defaults: keys, rows: 6 });
  const fk = HM.merge(s, "x1", "x0", "Big");
  for (let i = 2; i < 302; i++) HM.merge(s, "x" + i, fk);
  const r = HM.load(HM.serialize(s), { known: () => true, defaults: keys, rows: 6 });
  if (r.folders.get(fk.slice(7)).apps.length !== 302 || r.pages.length !== 1 || HM.check(r, keys).length) fail("big folder", r, 0);
}

// 4. Dock migration (2026-10-21) on the owner's real saved layout (8 rows, the bottom row of Apps 1 was Camera,
// Settings, X, Browser): that row becomes the dock, every other cell stays where it was, nothing is lost or doubled.
{
  const lay = {"order":["weather","clock","maps","youtube","yt-music","desktop:Half-Life","instagram","desktop:steam-bigpicture","builtin:files","camera","builtin:settings","x","builtin:browser","translate","builtin:terminal","folder:fmvbhahi4","folder:fmvb2w4rr","desktop:waydroid.org.fossify.filemanager","desktop:waydroid.com.android.settings","screenshots"],
    "pages":[[null,null,null,null,"weather","clock","maps","youtube","yt-music","desktop:Half-Life","instagram","desktop:steam-bigpicture","builtin:files",null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,"camera","builtin:settings","x","builtin:browser"],
      [null,null,null,null,"translate","builtin:terminal","folder:fmvbhahi4","folder:fmvb2w4rr",null,"desktop:waydroid.org.fossify.filemanager","desktop:waydroid.com.android.settings","screenshots"]],
    "cols":4,"folders":{"fmvb2w4rr":{"name":"Utilities","apps":["desktop:org.gnome.TextEditor","desktop:org.gnome.Showtime","notes","tipcalc"]},
      "fmvbhahi4":{"name":"Android","apps":["desktop:waydroid.org.breezyweather","share"]}},"hidden":[]};
  const all = [...new Set([...lay.order.filter((k) => !HM.isFolder(k)), ...Object.values(lay.folders).flatMap((f) => f.apps)])];
  const ctx = (rows, fullRows) => ({ known: (k) => all.includes(k), defaults: all, rows, fullRows });
  const want = ["camera", "builtin:settings", "x", "builtin:browser"];
  for (const [rows, full] of [[7, 8], [8, 8], [6, 8], [7, undefined]]) {
    const s = HM.load(lay, ctx(rows, full));
    if (JSON.stringify(s.dock) !== JSON.stringify(want) || !s.dockMigrated) fail("dock migration rows " + rows, s, 0);
    if (s.pages[0][4] !== "weather" || s.pages[0][12] !== "builtin:files" || s.pages[1][6] !== "folder:fmvbhahi4") fail("cells kept rows " + rows, s, 0);
    if (s.pages.length !== 2 || HM.check(s, all).length) fail("migration check rows " + rows + ": " + HM.check(s, all).join("; "), s, 0);
    const r = HM.load(JSON.parse(JSON.stringify(HM.serialize(s))), ctx(rows, full));
    if (JSON.stringify(r.dock) !== JSON.stringify(want) || r.dockMigrated || HM.check(r, all).length) fail("dock reload", r, 0);
    if (!HM.serialize(r).order.includes("x")) fail("order lists the dock", r, 0);
  }
  // Page 1 fits the grid and has no bottom row: DOCK_DEFAULTS that sit in a cell move into the dock.
  const small = HM.load({ pages: [["a", "builtin:browser", "camera"]], cols: 4, folders: {}, hidden: [] }, { known: () => true, defaults: ["a", "builtin:browser", "camera"], rows: 6, fullRows: 7 });
  if (JSON.stringify(small.dock) !== '["builtin:browser","camera"]' || small.pages[0][0] !== "a" || small.pages[0][1] !== null) fail("dock defaults from cells", small, 0);
}
// 4b. A fresh phone puts LIBRARY_DEFAULTS in the App Library (hidden), not on a page; a saved layout doesn't (8.2).
{
  const keys = ["builtin:browser", "camera", "notes", ...HM.LIBRARY_DEFAULTS];
  const ctx = { known: (k) => keys.includes(k), defaults: keys, rows: 6 };
  const f = HM.load(null, ctx);
  if (!HM.LIBRARY_DEFAULTS.every((k) => f.hidden.has(k)) || f.pages.flat().some((k) => HM.LIBRARY_DEFAULTS.includes(k)) || HM.check(f, keys).length) fail("fresh library defaults", f, 0);
  if (HM.flatOrder(f)[0] !== "notes") fail("fresh page 1 starts with the rest", f, 0);
  const saved = HM.load({ pages: [["notes"]], cols: 4, folders: {}, hidden: [], dock: ["builtin:browser", "camera"] }, ctx);
  if (HM.LIBRARY_DEFAULTS.some((k) => saved.hidden.has(k))) fail("saved layout: new installs go on Home", saved, 0);
}
// 5. A fresh phone and the old flowing format take DOCK_DEFAULTS before flowing; a saved empty dock stays empty;
// a key saved in the dock and in a cell is kept in the dock only; a full dock and folders are refused.
{
  const keys = ["builtin:terminal", "builtin:browser", "builtin:files", "builtin:settings", "camera", "x", "y"];
  const ctx = { known: (k) => keys.includes(k), defaults: keys, rows: 6 };
  for (const lay of [null, { order: keys.slice().reverse() }]) {
    const s = HM.load(lay, ctx);
    if (JSON.stringify(s.dock) !== JSON.stringify(HM.DOCK_DEFAULTS) || HM.check(s, keys).length) fail("fresh dock", s, 0);
    if (s.pages[0].filter((_, i) => !HM.coveredCells(s, 0).has(i)).slice(0, 3).some((c) => c == null)) fail("fresh dock leaves no holes", s, 0);
  }
  const e = HM.load({ pages: [keys], cols: 4, folders: {}, hidden: [], dock: [] }, ctx);
  if (e.dock.length || e.dockMigrated || HM.check(e, keys).length) fail("empty dock kept", e, 0);
  const d = HM.load({ pages: [["x", "y"]], cols: 4, folders: {}, hidden: [], dock: ["x", "x", "nope"] }, ctx);
  if (JSON.stringify(d.dock) !== '["x"]' || d.pages[0][0] !== null || HM.check(d, keys).length) fail("dock wins over a cell", d, 0);
  if (HM.dockAt(d, "folder:z", 0)) fail("folder in dock", d, 0);
  for (const k of ["builtin:files", "builtin:settings", "camera"]) { HM.removeKey(d, k); HM.dockAt(d, k, 0); }
  HM.removeKey(d, "y");
  if (HM.dockAt(d, "y", 1) || d.dock.length !== 4) fail("full dock", d, 0);
  HM.append(d, "y");
  if (HM.check(d, keys).length) fail("dock edits: " + HM.check(d, keys).join("; "), d, 0);
}

// 6. Apps missing from /api/apps for a moment (issue #530, 2026-10-21): a save made meanwhile keeps their cell,
// dock slot, folder (also a folder whose apps are all missing) and hidden state, and they come back in place.
// Gone for over GHOST_MS, or forgotten (uninstalled), they are dropped.
{
  const T = 1_800_000_000_000;
  const all = ["a", "b", "c", "d", "x", "y", "z", "w1", "w2", "h", "n"];
  const lay = { pages: [["a", "b", null, "c", "folder:F"], [null, "d"]], cols: 4, folders: { F: { name: "Android", apps: ["w1", "w2"] } },
    hidden: ["h"], dock: ["x", "y", "z"] };
  const gone = new Set(["b", "y", "w1", "w2", "h", "d"]);
  const ctx = (miss, now = T) => ({ known: (k) => all.includes(k) && !miss.has(k), defaults: all, rows: 6, now });
  const live = (miss) => all.filter((k) => !miss.has(k));
  const s = HM.load(lay, ctx(gone));
  if (s.pages[0][1] !== null || s.pages[0][4] !== null || JSON.stringify(s.dock) !== '["x","z"]' || s.folders.size || s.hidden.size) fail("missing apps are not drawn", s, 0);
  if (s.pages.length !== 1 || HM.check(s, live(gone)).length) fail("missing check: " + HM.check(s, live(gone)).join("; "), s, 0);
  // An edit while they are missing (a new app lands on cell 2), then the save.
  HM.placeAt(s, "n", 0, 2);
  const saved = JSON.parse(JSON.stringify(HM.serialize(s)));
  if (saved.pages[0][1] !== "b" || saved.pages[0][4] !== "folder:F" || saved.pages[1][1] !== "d") fail("ghost cells saved", s, 0);
  if (JSON.stringify(saved.dock) !== '["x","y","z"]' || JSON.stringify(saved.folders.F) !== '{"name":"Android","apps":["w1","w2"]}') fail("ghost dock and folder saved", s, 0);
  if (!saved.hidden.includes("h") || saved.missing.b !== T || saved.missing.w2 !== T || saved.order.includes("b")) fail("ghost hidden and missing saved", s, 0);
  // Still missing a day later: the first-missing time is kept. Back again: every app in its old place.
  const later = HM.load(saved, ctx(gone, T + 864e5));
  if (later.ghosts.get("b").since !== T || HM.serialize(later).missing.y !== T) fail("since kept", later, 0);
  const back = HM.load(saved, ctx(new Set()));
  if (back.pages[0][1] !== "b" || back.pages[0][2] !== "n" || back.pages[1][1] !== "d" || back.pages[0][4] !== "folder:F" || back.folders.get("F").apps.join() !== "w1,w2") fail("came back in place", back, 0);
  if (JSON.stringify(back.dock) !== '["x","y","z"]' || !back.hidden.has("h") || back.ghosts.size || HM.check(back, all).length) fail("came back: " + HM.check(back, all).join("; "), back, 0);
  if (Object.keys(HM.serialize(back).missing).length) fail("nothing missing after the return", back, 0);
  // Its cell taken meanwhile: the nearest free cell of the same page. A full dock: it comes back at the end.
  const t2 = HM.load(lay, ctx(gone));
  HM.placeAt(t2, "n", 0, 1);
  HM.removeKey(t2, "c"); HM.dockAt(t2, "c", 2); HM.removeKey(t2, "a"); HM.dockAt(t2, "a", 0);
  const s2 = JSON.parse(JSON.stringify(HM.serialize(t2)));
  const r2 = HM.load(s2, ctx(new Set()));
  if (HM.locate(r2, "b").p !== 0 || r2.pages[0][1] !== "n" || r2.dock.length !== 4 || !HM.locate(r2, "y") || HM.check(r2, all).length) fail("cell taken, dock full: " + HM.check(r2, all).join("; "), r2, 0);
  // Missing for over GHOST_MS: forgotten. forget(): dropped at once, a folder left with no apps too.
  const old = HM.load(saved, ctx(gone, T + HM.GHOST_MS + 1));
  const so = HM.serialize(old);
  if (so.pages[0].includes("b") || so.folders.F || so.dock.includes("y") || Object.keys(so.missing).length) fail("expired ghosts", old, 0);
  const f = HM.load(saved, ctx(gone));
  for (const k of ["b", "w1", "w2"]) HM.forget(f, k);
  const sf = HM.serialize(f);
  if (sf.pages[0].includes("b") || sf.folders.F || sf.pages[0].includes("folder:F") || !sf.dock.includes("y")) fail("forget", f, 0);
  // Rows shrink while d is missing on page 2: it keeps its page.
  const sm = HM.load(saved, { ...ctx(gone), rows: 1 });
  const back2 = HM.load(JSON.parse(JSON.stringify(HM.serialize(sm))), { ...ctx(new Set()), rows: 1 });
  if (HM.check(back2, all).length || !HM.locate(back2, "d")) fail("rows shrink with ghosts: " + HM.check(back2, all).join("; "), back2, 0);
}

// 7. Widgets on the grid (#79, docs/WIDGETS.md). The owner's layout saved under the old band (Apps 1 had 5 rows, the
// others 6) migrates once: the band becomes a medium widget on Apps 1's top two rows, Apps 1's icons move down two rows,
// Apps 2 and later stay as they were, and the saved result loads back unchanged (no second move).
{
  const lay = {"order":["weather","builtin:files","instagram","youtube","yt-music","desktop:Half-Life","desktop:steam-bigpicture","translate","builtin:terminal","folder:fmvbhahi4","folder:fmvb2w4rr","clock","desktop:waydroid.org.fossify.filemanager","desktop:waydroid.com.android.settings","screenshots","gmail","galaga","pong","rss-reader","camera","builtin:settings","x","builtin:browser"],
    "pages":[[null,null,null,null,"weather","builtin:files","instagram","youtube","yt-music","desktop:Half-Life",null,"desktop:steam-bigpicture"],[null,null,null,null,"translate","builtin:terminal","folder:fmvbhahi4","folder:fmvb2w4rr","clock","desktop:waydroid.org.fossify.filemanager","desktop:waydroid.com.android.settings","screenshots"],["gmail","galaga","pong","rss-reader"]],
    "cols":4,"folders":{"fmvb2w4rr":{"name":"Utilities","apps":["notes","tipcalc"]},"fmvbhahi4":{"name":"Android","apps":["share"]}},"hidden":["maps"],"dock":["camera","builtin:settings","x","builtin:browser"],"missing":{},
    "band":[{"type":"weather","size":"wide"}]};
  const all = [...new Set([...lay.order.filter((k) => !HM.isFolder(k)), ...Object.values(lay.folders).flatMap((f) => f.apps), "maps"])];
  const ctx = { known: (k) => all.includes(k), defaults: all, rows: 6 };
  const s = HM.load(lay, ctx);
  if (!s.widgetsMigrated || s.widgets.length !== 1 || s.widgets[0].size !== "medium" || s.widgets[0].p !== 0 || s.widgets[0].row !== 0 || s.widgets[0].col !== 0) fail("band to widget", s, 0);
  if (s.pages[0][12] !== "weather" || s.pages[0][19] !== "desktop:steam-bigpicture" || s.pages[0].slice(0, 8).some((c) => c != null)) fail("Apps 1 icons moved down two rows", s, 0);
  if (JSON.stringify(s.pages[1]) !== JSON.stringify([...lay.pages[1], ...Array(12).fill(null)]) || s.pages[2][3] !== "rss-reader") fail("Apps 2 and 3 unchanged", s, 0);
  if (HM.check(s, all).length || s.pages.some((p) => p.length !== 24)) fail("migrated check: " + HM.check(s, all).join("; "), s, 0);
  const saved = JSON.parse(JSON.stringify(HM.serialize(s)));
  if (!Array.isArray(saved.widgets) || saved.widgets.length !== 1) fail("widgets saved", s, 0);
  const again = HM.load({ ...saved, band: lay.band }, ctx);
  if (again.widgetsMigrated || JSON.stringify(HM.serialize(again).pages) !== JSON.stringify(saved.pages)) fail("migrates once", again, 0);
  // Two small cards side by side; no band at all; a band card the standard does not know is skipped.
  const two = HM.load({ ...lay, band: [{ type: "clock", size: "small" }, { type: "app", app: "notes", widget: "glance", size: "small" }] }, ctx);
  if (two.widgets.length !== 2 || two.widgets[1].col !== 2 || two.widgets[1].app !== "notes" || HM.check(two, all).length) fail("two small", two, 0);
  const none = HM.load({ ...lay, band: [] }, ctx);
  if (none.widgets.length || none.pages[0][4] !== "weather") fail("no band, no move", none, 0);
  // The old flowing format flows around the widget.
  const keys = Array.from({ length: 50 }, (_, i) => "k" + i);
  const o = HM.load({ order: keys, band: [{ type: "weather", size: "wide" }] }, { known: () => true, defaults: keys, rows: 6 });
  if (o.pages[0][8] !== "k0" || o.pages[0][23] !== "k15" || o.pages[1][0] !== "k16" || HM.check(o, keys).length) fail("flow around the widget", o, 0);
  HM.append(o, "k50");
  if (o.pages[2][10] !== "k50") fail("append after the last icon", o, 0);
}
// 7b. Widget edits: add at the top of a full page (icons move on, nothing lost, order kept), move to another page,
// resize to a size that fits or refuse one that does not, remove, a page with only a widget is not empty.
{
  const keys = Array.from({ length: 24 }, (_, i) => "a" + i);
  const ctx = { known: () => true, defaults: keys, rows: 6 };
  const s = HM.load({ order: keys, widgets: [] }, ctx);
  const w = HM.addWidget(s, { type: "clock", size: "small" }, 0);
  if (!w || w.row !== 0 || w.col !== 0 || HM.check(s, keys).length) fail("add: " + HM.check(s, keys).join("; "), s, 0);
  if (HM.flatOrder(s).join() !== keys.join() || s.pages[1].filter(Boolean).length !== 4) fail("add keeps order, spills 4", s, 0);
  if (!HM.moveWidget(s, w.id, 1, 3, 2) || HM.findWidget(s, w.id).p !== 1 || HM.findWidget(s, w.id).row !== 3 || HM.check(s, keys).length) fail("move to Apps 2", s, 0);
  if (!HM.resizeWidget(s, w.id, "large") || HM.findWidget(s, w.id).col !== 0 || HM.findWidget(s, w.id).row !== 2 || HM.check(s, keys).length) fail("resize to large", s, 0);
  const m = HM.addWidget(s, { type: "weather", size: "medium" }, 1);
  if (!m || m.p !== 1 || m.row !== 0 || HM.check(s, keys).length) fail("medium above the large", s, 0);
  if (HM.resizeWidget(s, m.id, "large") !== false || HM.findWidget(s, m.id).size !== "medium") fail("no room for large: refused", s, 0);
  if (HM.resizeWidget(s, m.id, "huge") !== false) fail("unknown size refused", s, 0);
  for (const k of keys) HM.hide(s, k);
  HM.dropEmptyPages(s);
  if (s.pages.length !== 2 || HM.findWidget(s, w.id).p !== 1) fail("widget page kept", s, 0);
  HM.removeWidget(s, w.id); HM.removeWidget(s, m.id);
  HM.dropEmptyPages(s);
  if (s.pages.length !== 1 || s.widgets.length) fail("removed, page goes", s, 0);
  // An icon dropped on a widget's cell goes to the first free cell after it.
  const t = HM.load({ pages: [["x"]], cols: 4, dock: [], widgets: [{ id: "c", type: "clock", size: "small", p: 0, row: 0, col: 0 }] }, { known: () => true, defaults: ["x"], rows: 6 });
  HM.placeAt(t, "y", 0, 1);
  if (t.pages[0][2] !== "y" || t.pages[0][3] !== "x" || HM.check(t, ["x", "y"]).length) fail("drop on a widget cell", t, 0);
  // A widget moved along its page swaps with the icons it lands on: they take the cells it left, the rest stays put.
  const sw = HM.load({ pages: [[null, null, "a", "b", null, null, "c", "d", "e", "f"]], cols: 4, dock: [], widgets: [{ id: "s", type: "clock", size: "small", p: 0, row: 0, col: 0 }] }, { known: () => true, defaults: ["a", "b", "c", "d", "e", "f"], rows: 6 });
  if (!HM.moveWidget(sw, "s", 0, 0, 2) || HM.findWidget(sw, "s").col !== 2 || [0, 1, 4, 5, 8, 9].map((i) => sw.pages[0][i]).join() !== "a,b,c,d,e,f" || HM.check(sw, ["a", "b", "c", "d", "e", "f"]).length) fail("move swaps into the cells left", sw, 0);
  // Saved widgets are clamped to this grid: a 5-column col, a large widget on a 3-row grid, an overlap.
  const c = HM.load({ pages: [[]], cols: 4, dock: [], widgets: [{ id: "a", type: "clock", size: "medium", p: 0, row: 0, col: 1 },
    { id: "b", type: "weather", size: "large", p: 0, row: 0, col: 0 }, { id: "bad", type: "rocket", size: "small", p: 0, row: 0, col: 0 }] }, { known: () => true, defaults: [], rows: 3 });
  if (c.widgets.length !== 2 || c.widgets[0].col !== 0 || c.widgets[1].size !== "medium" || c.widgets[1].p !== 1 || HM.check(c, []).length) fail("clamped: " + JSON.stringify(c.widgets) + HM.check(c, []).join("; "), c, 0);
}

// 8. Five columns (appearance.gridCols, 2026-11-01): a 4-column layout is not cut to 5 (it flows from order), the
// flowed 5-column layout keeps its cells through save and reload, then the random rounds below run at 5 wide too.
{
  HM.setCols(5);
  const keys = Array.from({ length: 30 }, (_, i) => "a" + i);
  const four = { order: keys, pages: [keys.slice(0, 24), keys.slice(24)], cols: 4, folders: {}, hidden: [], dock: [] };
  const s = HM.load(four, { known: () => true, defaults: keys, rows: 7 });
  if (s.pages[0].length !== 35 || s.pages[0][0] !== "a0" || s.pages[0][29] !== "a29" || s.pages.length !== 1) fail("5 columns flow", s, 0);
  HM.removeKey(s, "a3"); HM.placeAt(s, "a3", 0, 33);
  const lay = HM.serialize(s);
  if (lay.cols !== 5) fail("5 columns saved as 5", s, 0);
  const r = HM.load(lay, { known: () => true, defaults: keys, rows: 7 });
  if (r.pages[0][33] !== "a3" || r.pages[0][3] !== null) fail("5 columns cells kept", r, 0);
  HM.setCols(4);
}

for (let round = 0; round < ROUNDS * 2; round++) {
  if (round === ROUNDS) HM.setCols(5);       // the second half at 5 columns
  let all = Array.from({ length: 10 + Math.floor(rnd() * 60) }, (_, i) => "app" + round + "_" + i);
  let gone = [];
  let rows = 3 + Math.floor(rnd() * 5);
  const ctxOf = () => ({ known: (k) => all.includes(k), defaults: all, rows });
  const BANDS = [[], [{ type: "weather", size: "wide" }], [{ type: "clock", size: "small" }, { type: "battery", size: "small" }]];
  let s = HM.load(rnd() < 0.5 ? { order: all.slice().sort(() => rnd() - 0.5), band: pick(BANDS) } : null, ctxOf());
  let next = all.length;
  for (let step = 0; step < STEPS; step++) {
    const op = Math.floor(rnd() * 14);
    const onPage = HM.flatOrder(s).concat(s.dock);
    const apps = all.filter((k) => !s.hidden.has(k));
    if (op <= 2 && onPage.length) {                    // drag a cell to a random cell (empty or not), maybe a new page
      const k = pick(onPage);
      HM.removeKey(s, k);
      HM.placeAt(s, k, Math.floor(rnd() * (s.pages.length + 1)), Math.floor(rnd() * s.cap));
      if (rnd() < 0.5) HM.dropEmptyPages(s);
    } else if (op === 3 && apps.length > 1) {          // drop an app on another icon or folder
      const k = pick(apps), t = pick(onPage);
      HM.merge(s, k, t, "F");
    } else if (op === 4 && s.folders.size) {           // drag out of a folder onto the grid
      const f = pick([...s.folders.values()]);
      const k = pick(f.apps);
      HM.removeKey(s, k);
      HM.placeAt(s, k, Math.floor(rnd() * (s.pages.length + 1)), Math.floor(rnd() * s.cap));
    } else if (op === 5 && s.folders.size) {           // move inside or between folders
      const f = pick([...s.folders.values()]);
      HM.addToFolder(s, pick(apps), f.id, Math.floor(rnd() * 5));
    } else if (op === 6 && apps.length) {              // hide, unhide
      const k = pick(all);
      if (s.hidden.has(k)) HM.unhide(s, k); else HM.hide(s, k);
    } else if (op === 7) {                             // the row count changes (display size, labels)
      rows = 2 + Math.floor(rnd() * 6);
      s = HM.load(HM.serialize(s), ctxOf());
    } else if (op === 8) {                             // install, uninstall (or missing for a moment), come back, forget
      const r = rnd();
      if (r < 0.3) { all = all.concat("new" + round + "_" + next++); }
      else if (r < 0.6 && all.length > 3) { const k = pick(all); all = all.filter((x) => x !== k); gone.push(k); }
      else if (r < 0.9 && gone.length) { const k = pick(gone); gone = gone.filter((x) => x !== k); all = all.concat(k); }
      else if (gone.length) { const k = pick(gone); gone = gone.filter((x) => x !== k); HM.forget(s, k); }
      s = HM.load(JSON.parse(JSON.stringify(HM.serialize(s))), ctxOf());
      for (const k of s.ghosts.keys()) if (!gone.includes(k)) fail("ghost " + k + " is not missing", s, step);
    } else if (op === 9 && s.folders.size) {           // remove folder
      HM.unfolder(s, pick([...s.folders.keys()]));
    } else if (op === 10 && apps.length) {             // drag an app (from a cell, a folder or the dock) into the dock
      const k = pick(apps);
      if (s.dock.length < HM.DOCK_MAX || s.dock.includes(k)) {
        HM.removeKey(s, k);
        if (!HM.dockAt(s, k, Math.floor(rnd() * 5))) fail("dockAt refused with room", s, step);
      }
    } else if (op === 11) {                            // widgets (#79): add one, or remove one
      if (s.widgets.length && rnd() < 0.3) HM.removeWidget(s, pick(s.widgets).id);
      else HM.addWidget(s, pick([{ type: "clock", size: "small" }, { type: "weather", size: "medium" }, { type: "app", app: "notes", widget: "glance", size: "large" }]), Math.floor(rnd() * (s.pages.length + 1)));
    } else if (op === 12 && s.widgets.length) {        // move a widget anywhere (maybe a new page), or resize it
      const w = pick(s.widgets);
      if (rnd() < 0.6) HM.moveWidget(s, w.id, Math.floor(rnd() * (s.pages.length + 1)), Math.floor(rnd() * 6), Math.floor(rnd() * 5));
      else HM.resizeWidget(s, w.id, pick(["small", "medium", "large", "wide"]));
      if (rnd() < 0.5) HM.dropEmptyPages(s);
    } else {                                           // save and reload
      s = HM.load(JSON.parse(JSON.stringify(HM.serialize(s))), ctxOf());
    }
    const e = HM.check(s, all);
    if (e.length) fail(e.slice(0, 3).join("; "), s, "round " + round + " step " + step + " op " + op);
  }
}
HM.setCols(4);
console.log("ok", ROUNDS, "rounds x", STEPS, "steps at 4 columns and", ROUNDS, "at 5");
