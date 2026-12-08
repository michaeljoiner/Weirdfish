// appmake.mjs: the scaffold and the checks behind bin/app-new and bin/app-check (board #117).
// Agents build apps and home widgets from here so the first try already has what docs/APPS.md and docs/APP-DESIGN.md
// ask for: a valid manifest, a raster icon and mono icon on the icon grid, the theme and app kit, the kit header,
// Back, an empty state, and (with a widget) a widget.html that follows the card's ink and a tap that opens its own app.
// No network, no build step, plain files. Library use: import { scaffold, checkApp, iconPng } from "./appmake.mjs".

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { SIZE_NAMES, normSize, specSizes, specProblems, dims } from "./ui/widgetsize.js";   // the home widget standard (#79, docs/WIDGETS.md)

export const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;

// ---------------------------------------------------------------- PNG writer (RGBA, 8 bit), for the placeholder icons
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// 5 x 7 dot letters for the placeholder glyph (the app's initial as round dots, a dot-matrix mark on the keyline)
const DOTS = {
  A: "01110100011000111111100011000110001", B: "11110100011000111110100011000111110", C: "01110100011000010000100001000101110",
  D: "11110100011000110001100011000111110", E: "11111100001000011110100001000011111", F: "11111100001000011110100001000010000",
  G: "01110100011000010111100011000101111", H: "10001100011000111111100011000110001", I: "01110001000010000100001000010001110",
  J: "00111000100001000010000101001001100", K: "10001100101010011000101001001010001", L: "10000100001000010000100001000011111",
  M: "10001110111010110101100011000110001", N: "10001100011100110101100111000110001", O: "01110100011000110001100011000101110",
  P: "11110100011000111110100001000010000", Q: "01110100011000110001101011001001101", R: "11110100011000111110101001001010001",
  S: "01111100001000001110000010000111110", T: "11111001000010000100001000010000100", U: "10001100011000110001100011000101110",
  V: "10001100011000110001100010101000100", W: "10001100011000110101101011010101010", X: "10001100010101000100010101000110001",
  Y: "10001100010101000100001000010000100", Z: "11111000010001000100010001000011111",
};
const hex = (c) => { const m = /^#?([0-9a-f]{6})$/i.exec(c || ""); const n = parseInt(m ? m[1] : "0a84ff", 16); return [n >> 16, (n >> 8) & 255, n & 255]; };

// A full-bleed plate in the app colour (a soft vertical light, as the stock icons), the initial in white dots, its box
// 48% of the icon and centred (tokens.json icons.app.keyline). mono: the same dots, white on transparent.
export function iconPng(letter, color, { size = 512, mono = false } = {}) {
  const S = 4, N = size * S;                                   // drawn at 4x, then averaged down (smooth dot edges)
  const bits = DOTS[String(letter || "A").toUpperCase()] || DOTS.A;
  const box = N * 0.48, cell = box / 7, x0 = (N - cell * 5) / 2, y0 = (N - box) / 2, r = cell * 0.42;
  const [cr, cg, cb] = hex(color);
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let cover = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const px = x * S + sx + 0.5, py = y * S + sy + 0.5;
      const col = Math.floor((px - x0) / cell), row = Math.floor((py - y0) / cell);
      if (col < 0 || col > 4 || row < 0 || row > 6 || bits[row * 5 + col] !== "1") continue;
      const cx = x0 + (col + 0.5) * cell, cy = y0 + (row + 0.5) * cell;
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r) cover++;
    }
    const a = cover / (S * S), i = (y * size + x) * 4;
    if (mono) { out[i] = out[i + 1] = out[i + 2] = 255; out[i + 3] = Math.round(a * 255); continue; }
    const light = 1.08 - 0.16 * (y / size);                    // a little lighter at the top
    const pr = Math.min(255, cr * light), pg = Math.min(255, cg * light), pb = Math.min(255, cb * light);
    out[i] = Math.round(pr + (255 - pr) * a); out[i + 1] = Math.round(pg + (255 - pg) * a); out[i + 2] = Math.round(pb + (255 - pb) * a); out[i + 3] = 255;
  }
  return encodePng(size, size, out);
}

// ---------------------------------------------------------------- the files
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function indexHtml(name) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>${esc(name)}</title>
<link rel="stylesheet" href="/theme/fonts.css">
<link rel="stylesheet" href="/theme/theme.css">
<link rel="stylesheet" href="/theme/app-kit.css">
<link rel="stylesheet" href="style.css">
</head><body>
<div class="pk-app">
  <header class="pk-header" id="hdr">
    <div class="pk-nav">
      <span class="pk-ib" aria-hidden="true"></span>
      <span class="pk-nav-title"></span>
      <button id="add" class="pk-tb pk-accent" type="button">Add</button>
    </div>
    <h1 class="pk-title">${esc(name)}</h1>
  </header>
  <main id="home" class="pk-scroll">
    <div class="pk-empty" id="empty">
      <b>Nothing here yet</b>
      <span>Tap Add to make the first one.</span>
    </div>
    <div class="pk-group" id="list" hidden></div>
  </main>
</div>
<script src="/theme/app-kit.js"></script>
<script type="module" src="app.js"></script>
</body></html>
`;
}

const STYLE = `/* Theme variables only (docs/THEMES.md): the owner's theme, accent and text size change at runtime. */
#home { padding: 0 var(--pk-gutter) calc(var(--pk-gutter) * 2); }
#list { margin-top: 8px; }
.item-x { min-width: var(--pk-row); min-height: var(--pk-row); border: 0; background: none; color: var(--text-dim); font: inherit; }
`;

function appJs(id) {
  return `// ${id}: the app's own code. Plain modules, no build step, no network (the phone may be offline).
// Kit (theme/app-kit.js, docs/APP-DESIGN.md section 5): PK.prompt, PK.actions, PK.toast, PK.haptic, PK.push, PK.api.
// Saved in localStorage under "${id}." (this origin is shared by every app, so keep the prefix).
const KEY = "${id}.items";
const $ = (id) => document.getElementById(id);
let items = [];
try { items = JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { items = []; }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(items)); } catch { /* storage full or blocked */ } };

function draw() {
  $("empty").hidden = items.length > 0;
  $("list").hidden = items.length === 0;
  $("list").replaceChildren(...items.map((it, i) => {
    const row = document.createElement("div");
    row.className = "pk-row";
    const main = document.createElement("div");
    main.className = "pk-main";
    const label = document.createElement("span");
    label.className = "pk-label";
    label.textContent = it.text;
    main.append(label);
    const del = document.createElement("button");
    del.className = "item-x";
    del.type = "button";
    del.setAttribute("aria-label", "Delete " + it.text);
    del.textContent = "\\u00d7";
    del.addEventListener("click", () => {
      const gone = items.splice(i, 1)[0];
      save(); draw(); PK.haptic("click");
      PK.toast("Deleted", { action: { label: "Undo", run: () => { items.splice(i, 0, gone); save(); draw(); } } });
    });
    row.append(main, del);
    return row;
  }));
}

$("add").addEventListener("click", async () => {
  const text = await PK.prompt("New item", { placeholder: "Name", ok: "Add" });
  if (!text || !text.trim()) return;
  items.unshift({ text: text.trim(), at: Date.now() });
  save(); draw(); PK.haptic("click");
});

draw();
`;
}

// The widget page app-new writes (#79, docs/WIDGETS.md): it follows the standard, so app-check passes it as it is. It runs
// in a sandboxed frame (no fetch, no storage, no touches), gets everything in the "widget-data" message, lays out by the
// size that message carries (body[data-size] small | medium | large) and never scrolls or spills (overflow: hidden).
function widgetHtml(name) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<!-- ${esc(name)}'s home widget (docs/WIDGETS.md). It runs in a sandboxed frame: no fetch, no storage, no touches. The home
     screen posts {type: "widget-data", ink, data, size, cols, rows, w, h}; a tap on the card opens the app (manifest tap).
     Lay out for every size the manifest's "sizes" lists: small 2x2 cells, medium 4x2, large 4x4. -->
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; font-family: var(--font); color: var(--ink); }
  body { display: flex; flex-direction: column; justify-content: center; padding: 12px 16px; box-sizing: border-box; -webkit-user-select: none; user-select: none; }
  .kind { line-height: 1.2; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--accent, var(--ink)); }
  .title { line-height: 1.25; margin-top: 3px; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .text { margin-top: 3px; font-size: 13px; line-height: 1.35; color: var(--ink-dim); overflow: hidden; }
  body[data-size="small"] .text { display: none; }
  body[data-size="large"] { justify-content: flex-start; padding-top: 18px; }
  body[data-size="large"] .title { font-size: 17px; white-space: normal; }
  body[data-size="large"] .text { font-size: 15px; }
</style></head><body data-size="small">
<div class="kind">${esc(name)}</div><div class="title" id="title">Open ${esc(name)}</div><div class="text" id="text"></div>
<script>
  addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.type !== "widget-data") return;
    const s = document.documentElement.style, k = m.ink || {};
    if (k.text) s.setProperty("--ink", k.text);
    if (k.dim) s.setProperty("--ink-dim", k.dim);
    if (k.accent) s.setProperty("--accent", k.accent);
    if (k.font) s.setProperty("--font", k.font);
    document.body.dataset.size = m.size || "small";
  });
  parent.postMessage({ type: "widget-ready" }, "*");
</script>
</body></html>
`;
}

// The sizes app-new declares: --widget alone gives small and medium (two sizes, as the stock widgets have); --widget
// SIZE[,SIZE] gives those (old names allowed: wide is medium). An unknown size is an error.
export function widgetSizesArg(v) {
  if (v === true || v === undefined || v === "") return ["small", "medium"];
  const raw = String(v).split(",").map((s) => s.trim()).filter(Boolean), out = [];
  for (const s of raw) { const n = normSize(s); if (!n) throw new Error(`widget size "${s}": use small, medium or large`); out.push(n); }
  return SIZE_NAMES.filter((s) => out.includes(s));
}

// scaffold(appsDir, id, {name, color, description, widget, force, stockDir, agent, asked}) -> {dir, files}
export function scaffold(appsDir, id, o = {}) {
  if (!ID_RE.test(id)) throw new Error(`app id "${id}": lower case letters, digits and dashes, 2 to 31 characters, starting with a letter`);
  if (o.stockDir && path.resolve(appsDir) !== path.resolve(o.stockDir) && fs.existsSync(path.join(o.stockDir, id, "manifest.json"))) {
    throw new Error(`"${id}" is a built-in app: pick another id`);
  }
  const dir = path.join(appsDir, id);
  if (fs.existsSync(dir) && !o.force) throw new Error(`${dir} exists already: pick another id, or edit that app`);
  const name = (o.name || id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase())).trim();
  const color = /^#[0-9a-f]{6}$/i.test(o.color || "") ? o.color.toLowerCase() : "#0a84ff";
  const now = new Date().toISOString();
  const agent = o.agent || process.env.PHONE_AGENT || "";
  const prompt = o.asked ? String(o.asked).trim().slice(0, 300) : "";
  const createdBy = agent || prompt ? { ...(agent ? { agent } : {}), ...(prompt ? { prompt } : {}) } : null;
  const manifest = { name, icon: "icon.png", iconMono: "icon-mono.png", color, description: o.description || `${name}.`,
    ...(o.stockDir && path.resolve(appsDir) !== path.resolve(o.stockDir) ? { created: now, updated: now, ...(createdBy ? { createdBy } : {}) } : {}) };
  if (o.widget) manifest.widgets = [{ id: "main", name, sizes: widgetSizesArg(o.widget), page: "widget.html", app: id, tap: { view: "app", app: id } }];
  const letter = (name.match(/[A-Za-z]/) || ["A"])[0];
  const files = {
    "manifest.json": JSON.stringify(manifest, null, 1) + "\n",
    "index.html": indexHtml(name),
    "style.css": STYLE,
    "app.js": appJs(id),
    "icon.png": iconPng(letter, color),
    "icon-mono.png": iconPng(letter, color, { mono: true }),
    ...(o.widget ? { "widget.html": widgetHtml(name) } : {}),
  };
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  return { dir, files: Object.keys(files) };
}

// ---------------------------------------------------------------- checks design-lint does not make (statically)
// {id, level, msg}. design-lint (port/tools/design-lint, or ~/phone/lib/design-lint on the phone) covers the manifest,
// icons, theme and kit links, remote loads, dialogs, SVG, colours and type; bin/app-check runs both.
const EM = /—/;
export function checkApp(dir) {
  const out = [];
  const add = (id, level, msg) => out.push({ id, level, msg });
  const rd = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return null; } };
  let m = null;
  try { m = JSON.parse(rd("manifest.json") || ""); } catch { add("manifest", "error", "manifest.json is missing or not JSON"); }
  const id = path.basename(path.resolve(dir));
  if (!ID_RE.test(id)) add("id", "error", `folder name "${id}" is not a usable app id (lower case, digits, dashes)`);
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (/\.(html|css|js|mjs|json)$/.test(e.name)) files.push(p);
  } };
  walk(dir);
  for (const f of files) {
    const t = fs.readFileSync(f, "utf8"), rel = path.relative(dir, f);
    // owner's rule: no em dashes in anything the phone shows
    const lines = t.split("\n");
    // vendor/ holds third-party libraries (licence alongside): their code tables and XHR fallbacks are not app text or
    // app network use; a hard-coded remote fetch or WebSocket is still caught below
    const vendor = /^vendor\//.test(rel.split(path.sep).join("/"));
    if (!vendor) lines.forEach((l, i) => { if (EM.test(l)) add("em-dash", "error", `${rel}:${i + 1}: an em dash: use a comma, colon or period`); });
    if (/\.(js|mjs|html)$/.test(rel)) {
      if (/\bfetch\(\s*["'`]https?:\/\/(?!127\.0\.0\.1|localhost)/.test(t) || /new\s+WebSocket\(\s*["'`]wss?:\/\/(?!127\.0\.0\.1|localhost)/.test(t) || (!vendor && /XMLHttpRequest/.test(t)))
        add("network", "error", `${rel}: talks to the network directly: apps work offline; use /api/... on the phone (docs/API.md)`);
      if (/\bon(?:mouseover|mouseenter)\s*=|:hover\s*\{[^}]*display\s*:\s*(?:block|flex)/.test(t)) add("hover", "warn", `${rel}: a hover-only control: there is no hover on a touch screen`);
      if (/addEventListener\(\s*["']contextmenu["']/.test(t)) add("right-click", "warn", `${rel}: contextmenu: there is no right click, use a long press (PK.actions)`);
    }
    if (/\.css$/.test(rel) || /\.html$/.test(rel)) {
      // touch targets set smaller than 44 px on something that is tapped
      const re = /([^{}]*(?:button|\.btn|\[role=["']?button|a\b)[^{}]*)\{([^}]*)\}/g;
      let mm;
      while ((mm = re.exec(t))) {
        for (const p of ["height", "min-height", "width", "min-width"]) {
          const v = new RegExp(`(?:^|;)\\s*${p}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`).exec(mm[2]);
          if (v && +v[1] < 44 && !/design:\s*ok/.test(mm[2])) add("touch", "warn", `${rel}: ${mm[1].trim().slice(0, 40)} sets ${p} ${v[1]}px: touch targets are 44 px or more`);
        }
      }
    }
  }
  // Home widgets (#79, docs/WIDGETS.md): the OS standard. The manifest entry (widgetsize.js specProblems: id, page,
  // sizes, app, tap), then the page: says widget-ready, reads nothing itself, never scrolls or spills out of the card,
  // and lays out by the size it is told when it declares more than one.
  if (m && m.widgets !== undefined && !Array.isArray(m.widgets)) add("widget", "error", 'manifest "widgets" must be a list');
  if (m && Array.isArray(m.widgets)) {
    m.widgets.forEach((w, i) => {
      const name = (w && w.id) || "#" + (i + 1);
      if (!w || !w.page) return add("widget", "error", `widget ${name} has no page`);
      for (const p of specProblems(w, id)) {
        if (/tap/.test(p)) add("widget", "error", `widget ${name}: tap must be {"view": "app", "app": "${id}"}`);
        else if (!/page/.test(p)) add("widget", "error", `widget ${name}: ${p}`);
      }
      if (w.sizes === undefined && w.size !== undefined && specSizes(w).length) add("widget", "warn", `widget ${name}: "size" is the old single size: declare "sizes": [${specSizes(w).map((s) => '"' + s + '"').join(", ")}] (docs/WIDGETS.md)`);
      const page = rd(w.page);
      if (page == null) return add("widget", "error", `widget ${name}: ${w.page} is missing`);
      if (!/widget-ready/.test(page)) add("widget", "error", `widget ${name}: ${w.page} never posts {type: "widget-ready"}, so the card stays blank`);
      if (/\bfetch\s*\(|\b(localStorage|sessionStorage|indexedDB)\s*[.[]/.test(page)) add("widget", "error", `widget ${name}: ${w.page} uses fetch or storage: the widget frame is sandboxed, data comes in the widget-data message (manifest sources)`);
      if (/overflow(?:-[xy])?\s*:\s*(?:auto|scroll)/.test(page)) add("widget", "error", `widget ${name}: ${w.page} scrolls (overflow auto or scroll): a widget takes no touches, so fit the card instead`);
      if (!/(?:html|body)[^{]*\{[^}]*overflow\s*:\s*hidden/.test(page)) add("widget", "error", `widget ${name}: ${w.page} must set overflow: hidden on html and body, so nothing spills out of the card`);
      const sizes = specSizes(w), small = sizes.length ? dims(sizes[0]) : null;
      if (sizes.length > 1 && !/\.size\b|data-size|\bsize\b/.test(page)) add("widget", "warn", `widget ${name}: declares ${sizes.join(", ")} but ${w.page} never reads the size from widget-data (m.size), so every size looks the same`);
      // a fixed width wider than the smallest card it declares overflows it (a small card is about 150 CSS px)
      const wide = [...page.matchAll(/(?:^|[;{\s])(?:min-)?width\s*:\s*(\d+)px/g)].map((x) => +x[1]).filter((v) => small && v > small.cols * 75);
      if (wide.length) add("widget", "warn", `widget ${name}: ${w.page} sets a fixed width of ${Math.max(...wide)} px, wider than its ${sizes[0]} card: use % or flex`);
      const fams = new Set((w.sources || []).map((s) => String(s).split(".")[0]));
      for (const f of fams) if (!(m.api || []).includes(f)) add("widget", "error", `widget ${name}: source family "${f}" needs "${f}" in the manifest's "api"`);
    });
  }
  return out;
}
