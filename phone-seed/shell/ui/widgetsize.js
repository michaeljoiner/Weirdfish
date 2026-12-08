// The home widget size standard (#79, docs/WIDGETS.md). Pure data, no DOM: app.js, homeedit.js, server.mjs
// (POST /api/apps/layout) and appmake.mjs (app-new, app-check) all read it, so the shell, the server and the checks
// agree on one list.
//
// A widget covers a block of Home grid cells, cols x rows, like iOS and Android:
//   small  2 x 2   half a row of icons wide, two icon rows high
//   medium 4 x 2   the full width of a 4-column grid, two rows high
//   large  4 x 4   the full width, four rows high
// The old names stay as aliases: "wide" (the band's full-width card) is medium. A 5-column grid keeps the same cell
// counts (a medium widget leaves one column for an icon).
//
// An app declares its widget's sizes in manifest.json: "widgets": [{"id", "name", "sizes": ["small", "medium"], "page",
// "app", "tap", ...}]. "size": "small" | "wide" (the old single size) still reads as sizes [that size]. "aliases": old ids
// of the same widget (one entry per size before #79), so a widget placed under such an id still finds its entry.

export const SIZES = Object.freeze({ small: Object.freeze({ cols: 2, rows: 2 }), medium: Object.freeze({ cols: 4, rows: 2 }), large: Object.freeze({ cols: 4, rows: 4 }) });
export const SIZE_NAMES = Object.freeze(["small", "medium", "large"]);
export const ALIASES = Object.freeze({ wide: "medium" });
// Built-in widgets (drawn by the shell itself, not by an app page) and the sizes each one draws.
export const BUILTIN_SIZES = Object.freeze({ weather: Object.freeze(["small", "medium"]), clock: Object.freeze(["small", "medium"]), battery: Object.freeze(["small", "medium"]) });
export const WIDGET_TYPES = Object.freeze(["weather", "clock", "battery", "app"]);
export const WIDGET_MAX = 24;            // widgets on the whole Home Screen
export const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const APP_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

// "small" | "medium" | "large", or null. Aliases map to their size.
export function normSize(s) {
  if (typeof s !== "string") return null;
  const k = ALIASES[s] || s;
  return Object.hasOwn(SIZES, k) ? k : null;
}
export const dims = (size) => SIZES[normSize(size) || "small"];

// The sizes a manifest widget entry declares, in standard order, aliases mapped; [] when it declares none that is valid.
// strict: an entry that names an unknown size anywhere gives [] (the checks refuse it; the shell is lenient).
export function specSizes(spec, strict = false) {
  if (!spec || typeof spec !== "object") return [];
  const raw = Array.isArray(spec.sizes) ? spec.sizes : spec.size !== undefined ? [spec.size] : [];
  const got = new Set();
  for (const s of raw) { const n = normSize(s); if (n) got.add(n); else if (strict) return []; }
  return SIZE_NAMES.filter((s) => got.has(s));
}

// The sizes a placed widget item may take: a built-in's own list, or what the app's manifest entry declares.
export function sizesOf(item, spec) {
  if (!item) return [];
  if (item.type === "app") return specSizes(spec);
  return BUILTIN_SIZES[item.type] ? BUILTIN_SIZES[item.type].slice() : [];
}

// Problems with a manifest widget entry against the standard (empty = fine). appId: the app's own id.
export function specProblems(spec, appId) {
  const out = [];
  if (!spec || typeof spec !== "object") return ["is not an object"];
  if (typeof spec.id !== "string" || !ID_RE.test(spec.id)) out.push('needs an "id" (letters, digits, - or _)');
  if (typeof spec.page !== "string" || !/^[\w.-]+\.html$/.test(spec.page)) out.push('needs a "page" (an .html file in the app folder)');
  if (!Array.isArray(spec.sizes) && spec.size === undefined) out.push('declares no "sizes": list one or more of small, medium, large');
  else if (!specSizes(spec, true).length) out.push('"sizes" must list only small, medium or large (wide is an old name for medium)');
  if (spec.aliases !== undefined && (!Array.isArray(spec.aliases) || spec.aliases.length > 8 || !spec.aliases.every((a) => typeof a === "string" && ID_RE.test(a)))) out.push('"aliases" must be a list of old widget ids');
  if (appId !== undefined && spec.app !== appId) out.push(`"app" must be this app's id "${appId}"`);
  if (!spec.tap || spec.tap.view !== "app" || (appId !== undefined && spec.tap.app !== appId)) out.push(`needs "tap": {"view": "app", "app": "${appId || "<id>"}"}`);
  return out;
}

// A placed widget as saved in the layout (POST /api/apps/layout "widgets"): {id, type, size, p, row, col} and, for an
// app widget, {app, widget}. Returns the clean item or null.
// The manifest entry for a placed widget id: by id, else by one of its aliases.
export const findSpec = (list, id) => (Array.isArray(list) ? list : []).find((x) => x && x.id === id) || (Array.isArray(list) ? list : []).find((x) => x && Array.isArray(x.aliases) && x.aliases.includes(id)) || null;
export function cleanItem(w) {
  if (!w || typeof w !== "object" || Array.isArray(w)) return null;
  const size = normSize(w.size);
  if (!size || !WIDGET_TYPES.includes(w.type) || typeof w.id !== "string" || !ID_RE.test(w.id)) return null;
  const int = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  if (!int(w.p, 99) || !int(w.row, 11) || !int(w.col, 4)) return null;
  const out = { id: w.id, type: w.type, size, p: w.p, row: w.row, col: w.col };
  if (w.type === "app") {
    if (typeof w.app !== "string" || !APP_RE.test(w.app) || typeof w.widget !== "string" || !ID_RE.test(w.widget)) return null;
    out.app = w.app; out.widget = w.widget;
  }
  return out;
}
// A whole saved list: null when it is not a list, too long, or has a bad item or a repeated id.
export function cleanList(list) {
  if (!Array.isArray(list) || list.length > WIDGET_MAX) return null;
  const out = [], ids = new Set();
  for (const w of list) { const c = cleanItem(w); if (!c || ids.has(c.id)) return null; ids.add(c.id); out.push(c); }
  return out;
}
