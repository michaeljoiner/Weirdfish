#!/usr/bin/env node
// design-lint: checks apps and themes against the phone's design system (phone-seed/docs/DESIGN-SYSTEM.md, the numbers
// in phone-seed/docs/design/tokens.json). Passcode lane, board #84, 2026-11-07.
//
//   node lint.mjs                       every app in phone-seed/apps and every theme, static checks
//   node lint.mjs app <dir>...          static checks of app folders (a new app: point it at the folder)
//   node lint.mjs theme <file.css>...   theme checks (variables, contrast, index.json entry)
//   node lint.mjs --render [ids...]     also open each app in headless WebKit (the harness's browser and mock server) at
//                                       360 and 450 px, in a dark and a light theme, and measure what it draws
//   --json                              findings as JSON;  --all  also list findings that known.json accepts
//   SEED=<dir>                          another phone-seed (a stage); default port/phone-seed
//
// Exit 0: no errors (warnings are printed); 1: at least one error not accepted in known.json; 2: the tool itself failed.
// known.json lists accepted findings of first-party apps written before the design system (legacy SVG icons and the like),
// by app and check id, so the harness fails on new problems only. A new app gets no entries: it must be clean.
//
// Library use (the harness): import { lintApp, lintTheme, renderApp, load } from "./lint.mjs".

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import zlib from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = path.resolve(HERE, "../..");
export const SEED = path.resolve(process.env.SEED || path.join(PORT, "phone-seed"));
const TOKENS = JSON.parse(fs.readFileSync(path.join(SEED, "docs/design/tokens.json"), "utf8"));
const KNOWN = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, "known.json"), "utf8")); } catch { return {}; } })();

// ---------------------------------------------------------------- findings
// {where, id, level: "error"|"warn", msg}. ids are stable (known.json and the docs refer to them).
const F = (where, id, level, msg) => ({ where, id, level, msg });
export function accepted(f) {
  const k = KNOWN[f.where] || [];
  return k.includes(f.id) || k.includes(f.id + ":" + f.msg);
}

// ---------------------------------------------------------------- small helpers
const read = (f) => fs.readFileSync(f, "utf8");
const exists = (f) => { try { fs.accessSync(f); return true; } catch { return false; } };
function pngSize(f) {
  const b = fs.readFileSync(f);
  if (b.length < 24 || b.toString("latin1", 1, 4) !== "PNG") return null;
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}
// A small PNG reader (8-bit grey, grey+alpha, RGB, RGBA and palette; not interlaced): enough for app icons, no
// dependencies. Returns {w, h, px: Uint8Array RGBA} or null.
export function readPng(f) {
  const b = fs.readFileSync(f);
  if (b.length < 33 || b.toString("latin1", 1, 4) !== "PNG") return null;
  let o = 8, w = 0, h = 0, depth = 0, type = 0, inter = 0, pal = null, trns = null; const idat = [];
  while (o + 8 <= b.length) {
    const len = b.readUInt32BE(o), kind = b.toString("latin1", o + 4, o + 8), d = b.subarray(o + 8, o + 8 + len);
    if (kind === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; inter = d[12]; }
    else if (kind === "PLTE") pal = d; else if (kind === "tRNS") trns = d; else if (kind === "IDAT") idat.push(d); else if (kind === "IEND") break;
    o += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (depth !== 8 || inter || !ch) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * ch, cur = new Uint8Array(stride * h);
  for (let y = 0, p = 0; y < h; y++) {
    const f0 = raw[p++];
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[y * stride + x - ch] : 0, up = y ? cur[(y - 1) * stride + x] : 0, c = x >= ch && y ? cur[(y - 1) * stride + x - ch] : 0;
      let v = raw[p++];
      if (f0 === 1) v += a; else if (f0 === 2) v += up; else if (f0 === 3) v += (a + up) >> 1;
      else if (f0 === 4) { const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      cur[y * stride + x] = v & 255;
    }
  }
  const px = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const s = cur.subarray(i * ch, i * ch + ch), q = i * 4;
    if (type === 0) { px[q] = px[q + 1] = px[q + 2] = s[0]; px[q + 3] = 255; }
    else if (type === 4) { px[q] = px[q + 1] = px[q + 2] = s[0]; px[q + 3] = s[1]; }
    else if (type === 2) { px[q] = s[0]; px[q + 1] = s[1]; px[q + 2] = s[2]; px[q + 3] = 255; }
    else if (type === 6) { px[q] = s[0]; px[q + 1] = s[1]; px[q + 2] = s[2]; px[q + 3] = s[3]; }
    else { const k = s[0]; px[q] = pal[k * 3]; px[q + 1] = pal[k * 3 + 1]; px[q + 2] = pal[k * 3 + 2]; px[q + 3] = trns && k < trns.length ? trns[k] : 255; }
  }
  return { w, h, px };
}
// Where an icon's artwork sits (board #89). The icon is scaled to 128 px; everything joined to the edge by small colour
// steps is the plate (bands that run off the edge, like Calendar's red top, count as plate). The rest is the artwork:
// its box's centre against the icon's centre (dx, dy in percent of the icon), its size (bw, bh, fractions) and how
// much of the box it fills. mono: the artwork is the alpha of a white glyph on transparent.
export function iconArt(f, { mono = false } = {}) {
  const im = readPng(f); if (!im) return null;
  const N = 128, P = new Float32Array(N * N * 4);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const x0 = Math.floor(x * im.w / N), x1 = Math.max(x0 + 1, Math.floor((x + 1) * im.w / N)), y0 = Math.floor(y * im.h / N), y1 = Math.max(y0 + 1, Math.floor((y + 1) * im.h / N));
    let r = 0, g = 0, bl = 0, a = 0, n = 0;
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const q = (yy * im.w + xx) * 4; r += im.px[q]; g += im.px[q + 1]; bl += im.px[q + 2]; a += im.px[q + 3]; n++; }
    const q = (y * N + x) * 4; P[q] = r / n; P[q + 1] = g / n; P[q + 2] = bl / n; P[q + 3] = a / n;
  }
  const art = new Uint8Array(N * N);
  if (mono) for (let i = 0; i < N * N; i++) art[i] = P[i * 4 + 3] > 40 ? 1 : 0;
  else {
    const plate = new Uint8Array(N * N), q = [];
    const near = (i, j) => Math.hypot(P[i * 4] - P[j * 4], P[i * 4 + 1] - P[j * 4 + 1], P[i * 4 + 2] - P[j * 4 + 2]) < 14;
    for (let i = 0; i < N; i++) for (const k of [i, (N - 1) * N + i, i * N, i * N + N - 1]) if (!plate[k]) { plate[k] = 1; q.push(k); }
    while (q.length) {
      const k = q.pop(), x = k % N, y = (k / N) | 0;
      for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        const j = ny * N + nx; if (!plate[j] && near(k, j)) { plate[j] = 1; q.push(j); }
      }
    }
    for (let i = 0; i < N * N; i++) art[i] = plate[i] ? 0 : 1;
  }
  let x0 = N, y0 = N, x1 = -1, y1 = -1, n = 0;
  for (let i = 0; i < N * N; i++) if (art[i]) { const x = i % N, y = (i / N) | 0; n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (!n) return { empty: true };
  const bw = (x1 - x0 + 1) / N, bh = (y1 - y0 + 1) / N;
  return { dx: ((x0 + x1 + 1) / 2 / N - 0.5) * 100, dy: ((y0 + y1 + 1) / 2 / N - 0.5) * 100, bw, bh, fill: n / ((x1 - x0 + 1) * (y1 - y0 + 1)) };
}
// The icon grid (tokens.json icons.app.grid): artwork centred, and no tile drawn inside the plate.
function iconGrid(f, label, add, mono = false) {
  const G = TOKENS.icons.app.grid, a = iconArt(f, { mono });
  if (!a) return add("icon", "error", `${label} could not be read as an 8-bit PNG`);
  if (a.empty) return mono ? add("icon-mono", "error", `${label} is empty`) : undefined;
  const id = mono ? "icon-mono-center" : "icon-center", ty = mono ? G.centerY : G.centerYColor;
  if (Math.abs(a.dx) > G.centerX || Math.abs(a.dy) > ty)
    add(id, "error", `${label}: the artwork is off centre by ${a.dx.toFixed(1)}% across and ${a.dy.toFixed(1)}% down (allowed ${G.centerX}% and ${ty}%): centre it on the icon`);
  if (!mono && a.bw >= G.nested.minBox && a.bw <= G.nested.maxBox && Math.abs(a.bw - a.bh) <= G.nested.squareTol && a.fill >= G.nested.fill)
    add("icon-nested", "error", `${label}: a ${Math.round(a.bw * 100)}% tile is drawn inside the icon (an icon inside the icon): the plate must be full bleed, with the glyph on it`);
}

const stripComments =(css) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
const lineOf = (text, idx) => text.slice(0, idx).split("\n").length;
function filesOf(dir, exts) {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "__pycache__") continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  } };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------- colour maths (WCAG 2.x relative luminance)
export function parseColor(s) {
  if (!s) return null;
  s = String(s).trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s);
  if (m) { const a = m[4] == null ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]); return [+m[1], +m[2], +m[3], a]; }
  if (s === "white") return [255, 255, 255, 1];
  if (s === "black") return [0, 0, 0, 1];
  if (s === "transparent") return [0, 0, 0, 0];
  return null;
}
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const over = (fg, bg) => { const a = fg[3] ?? 1; return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]; };
export function contrast(a, b) { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }

// ---------------------------------------------------------------- apps, static
// loads only: a script or image src, a stylesheet link, CSS url() and @import, import() and fetch (an <a href> is a link, not a load)
const REMOTE = /\bsrc\s*=\s*["']\s*(https?:)?\/\/(?!127\.0\.0\.1|localhost)[^"']+|<link\b[^>]*\bhref\s*=\s*["']\s*(https?:)?\/\/(?!127\.0\.0\.1|localhost)|url\(\s*["']?\s*(?:https?:)?\/\/(?!127\.0\.0\.1|localhost)|@import\s+["']?(?:https?:)?\/\/(?!127\.0\.0\.1|localhost)|(?:fetch|import)\(\s*["'`]https?:\/\/(?!127\.0\.0\.1|localhost)/i;
const DIALOG = /(?<![\w$.])(?:window\.)?(alert|confirm|prompt)\s*\(/g;
const COLOR_LIT = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(\s*[\d.]/g;
const OK_MARK = /design:\s*ok|design:\s*full-bleed/i;

export function lintApp(dir) {
  const id = path.basename(path.resolve(dir));
  const out = [];
  const add = (cid, level, msg) => out.push(F(id, cid, level, msg));
  const groups = new Map();      // "rel|id" -> {level, head, examples, n}: repeats become one finding per file and check
  const agg = (rel, cid, level, head, ex) => { const k = rel + "|" + cid; const g = groups.get(k) || { rel, cid, level, head, ex: [], n: 0 }; g.n++; if (g.ex.length < 3 && !g.ex.includes(ex)) g.ex.push(ex); groups.set(k, g); };
  // manifest
  const mf = path.join(dir, "manifest.json");
  let m = null;
  if (!exists(mf)) add("manifest", "error", "no manifest.json (docs/APPS.md: name, icon, color, description)");
  else {
    try { m = JSON.parse(read(mf)); } catch (e) { add("manifest", "error", "manifest.json is not valid JSON: " + e.message); }
  }
  if (m) {
    if (typeof m.name !== "string" || !m.name.trim()) add("manifest-name", "error", "manifest has no name");
    else if (m.name.length > 16) add("manifest-name", "warn", `name "${m.name}" is ${m.name.length} characters: the grid label shows about 12 at 450 px`);
    if (typeof m.description !== "string" || !m.description.trim()) add("manifest-description", "warn", "manifest has no one-sentence description");
    if (m.color && !/^#[0-9a-fA-F]{6}$/.test(m.color)) add("manifest-color", "warn", `color "${m.color}" is not #rrggbb`);
    if (m.widgets != null) {
      if (!Array.isArray(m.widgets)) add("widget-tap", "error", "manifest widgets must be a list");
      else m.widgets.forEach((w, i) => {
        const name = (w && w.id) || "#" + (i + 1);
        if (!w || typeof w.app !== "string" || !w.app) return add("widget-tap", "error", `widget ${name} names no owning app`);
        const p = tapProblem(w.tap, w.app === "settings" ? null : w.app, SEED, id);
        if (p) add("widget-tap", "error", `widget ${name}: ${p}`);
        const sp = sizesProblem(w);
        if (sp) add("widget-size", sp.level, `widget ${name}: ${sp.msg}`);
      });
    }
    if (typeof m.icon !== "string" && !(m.iconName && (m.exec || m.class))) add("icon", "error", "manifest has no icon");
    else if (typeof m.icon === "string" && !m.icon.startsWith("stock:")) {
      const f = path.join(dir, m.icon);
      if (!exists(f)) add("icon", "error", `icon ${m.icon} is missing`);
      else if (/\.svg$/i.test(f)) add("icon", "error", "the app icon is SVG: icons are raster (a full-bleed square PNG, 256 px or more)");
      else if (/\.png$/i.test(f)) {
        const s = pngSize(f);
        if (!s) add("icon", "error", `${m.icon} is not a PNG`);
        else if (s[0] !== s[1]) add("icon", "error", `${m.icon} is ${s[0]}x${s[1]}: it must be square`);
        else if (s[0] < TOKENS.icons.app.minPx) add("icon", "warn", `${m.icon} is ${s[0]} px: ${TOKENS.icons.app.minPx} or more`);
        if (s && s[0] === s[1]) iconGrid(f, m.icon, add);
      }
      if (!m.iconMono) add("icon-mono", "warn", "no iconMono (a white symbol on transparent): themed and tinted icon styles fall back to a letter tile");
      else if (!exists(path.join(dir, m.iconMono))) add("icon-mono", "error", `iconMono ${m.iconMono} is missing`);
      else if (/\.png$/i.test(m.iconMono)) iconGrid(path.join(dir, m.iconMono), m.iconMono, add, true);
    } else if (typeof m.icon === "string") {
      // a stock icon (theme/icons/<id>.png and -mono.png) is held to the same grid
      const id = m.icon.slice(6), f = path.join(SEED, "theme/icons", id + ".png"), fm = path.join(SEED, "theme/icons", id + "-mono.png");
      if (!exists(f)) add("icon", "error", `stock icon ${id} is missing (theme/icons/${id}.png)`);
      else iconGrid(f, `theme/icons/${id}.png`, add);
      if (exists(fm)) iconGrid(fm, `theme/icons/${id}-mono.png`, add, true);
    }
  }
  // the page
  const idx = path.join(dir, "index.html");
  // a Chromium web app (type webapp, url) or a native app (exec, class) has no page here: docs/APPS.md and BROWSER.md cover them
  const kind = m && m.type === "webapp" ? "webapp" : m && (m.exec || m.class || m.native || m.desktop) ? "native" : "web";
  if (kind === "webapp" && !/^https:\/\//.test(m.url || "")) add("manifest-url", "error", "a webapp manifest needs an https url");
  if (!exists(idx)) { if (kind === "web") add("index", "error", "no index.html (a web app needs one; a native app sets exec, a Chromium web app type webapp and url)"); return out; }
  const html = read(idx);
  const srcs = filesOf(dir, [".html", ".css", ".js", ".mjs"]);
  const all = srcs.map((f) => [path.relative(dir, f), read(f)]);
  const allText = all.map(([, t]) => t).join("\n");
  if (!/name=["']viewport["']/.test(html)) add("viewport", "error", "index.html has no viewport meta");
  if (!/\/theme\/theme\.css/.test(allText)) add("theme-css", "error", "the theme stylesheet (/theme/theme.css) is not linked: the app will not follow the owner's theme");
  if (!/\/theme\/fonts\.css/.test(allText)) add("fonts-css", "warn", "/theme/fonts.css is not linked: Geist falls back to another font");
  const kitCss = /\/theme\/app-kit\.css/.test(allText), kitJs = /\/theme\/app-kit\.js/.test(allText);
  if (!kitCss || !kitJs) add("app-kit", "warn", "the app kit is not used (" + [!kitCss && "app-kit.css", !kitJs && "app-kit.js"].filter(Boolean).join(", ") + "): its header, sheets, Back and theme-color handling are written once there");
  if (!kitJs && !/name=["']theme-color["']/.test(html)) add("theme-color", "warn", "no theme-color meta and no app-kit.js: the status bar will not match the top of the app");
  if (!kitCss && !/overflow\s*:\s*hidden/.test(allText)) add("body-scroll", "warn", "html/body are not overflow: hidden (or .pk): a rubber band can uncover the home screen");
  for (const [rel, t] of all) {
    const isCss = rel.endsWith(".css"), code = isCss ? stripComments(t) : t;
    let mm;
    if (REMOTE.test(code)) add("remote", "error", `${rel}: loads something from the network (CDN, remote font or script): the phone may be offline`);
    if (!isCss) {
      // a file that defines or destructures its own alert/confirm/prompt (const { prompt, confirm } = window.PK) calls the kit's
      const own = new Set([...code.matchAll(/\bconst\s*\{([^}]*)\}\s*=\s*(?:window\.)?PK\b/g)].flatMap((x) => x[1].split(",").map((w) => w.split(":").pop().trim()))
        .concat([...code.matchAll(/\bfunction\s+(alert|confirm|prompt)\s*\(|\b(?:const|let|var)\s+(alert|confirm|prompt)\s*=/g)].map((x) => x[1] || x[2])));
      DIALOG.lastIndex = 0;
      while ((mm = DIALOG.exec(code))) {
        if (own.has(mm[1]) && !mm[0].startsWith("window.")) continue;
        const before = code.slice(Math.max(0, mm.index - 12), mm.index);
        if (/PK\.\s*$|\.\s*$/.test(before)) continue;
        add("dialog", "error", `${rel}:${lineOf(code, mm.index)}: ${mm[1]}() freezes the home screen's view: use PK.confirm, PK.prompt or a toast`);
      }
    }
    const vendor = /(^|\/)vendor\//.test(rel);           // a third-party library (Leaflet) keeps its own drawing
    if (!vendor && (/<svg[\s>]/i.test(code) || /\.svg["')]/i.test(code))) add("svg", "error", `${rel}: SVG: icons are generated raster images (a PNG used as a CSS mask in currentColor)`);
    // colours and type in CSS (stylesheets and <style> blocks)
    const cssBlocks = vendor ? [] : isCss ? [code] : [...t.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((x) => stripComments(x[1]));
    for (const css of cssBlocks) {
      for (const decl of css.split(/[;{}]/)) {
        const d = decl.trim(); if (!d.includes(":")) continue;
        const [prop, ...rest] = d.split(":"); const val = rest.join(":").trim(); const p = prop.trim().toLowerCase();
        if (OK_MARK.test(decl)) continue;
        if (p.startsWith("--")) continue;                                    // the app's own variables are where literals belong
        const noFallback = val.replace(/var\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "");
        if (COLOR_LIT.test(noFallback) && !/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,/.test(noFallback) && !/^(box|text)-shadow|filter$|mask/.test(p)) agg(rel, "color-literal", "warn", "colour literals: use theme variables (light themes and accents change at runtime), or mark a deliberate full-bleed surface /* design: full-bleed */", `${p}: ${val.slice(0, 40)}`);
        COLOR_LIT.lastIndex = 0;
        if (p === "font-family" && !/^(var\(--font(-mono)?[,)]|inherit)/.test(val)) agg(rel, "font-family", "warn", "font-family not from the theme: use var(--font) or var(--font-mono)", val.slice(0, 40));
        if (p === "font-size") {
          const px = /^([\d.]+)px$/.exec(val);
          if (px && !TOKENS.type.allowedPx.includes(+px[1])) agg(rel, "font-size", "warn", `font sizes off the type scale (${TOKENS.type.allowedPx.join(", ")}): pick one, or mark it /* design: ok */ with a reason`, val);
        }
        if (p === "width" || p === "min-width") {
          const px = /^([\d.]+)px$/.exec(val);
          if (px && +px[1] > TOKENS.screen.widths[0]) agg(rel, "fixed-width", "warn", "fixed widths wider than the 360 px screen (fine only inside a clipped full-bleed layer; the rendered check decides)", `${p}: ${val}`);
        }
      }
    }
    // Title Case button labels (sentence case everywhere except proper names)
    for (const b of code.matchAll(/<button[^>]*>([^<]{3,40})<\/button>/gi)) {
      const words = b[1].trim().split(/\s+/);
      if (words.length >= 2 && words.every((w) => /^[A-Z][a-z]+$/.test(w))) agg(rel, "case", "warn", "Title Case labels: sentence case except proper names", b[1].trim());
    }
  }
  for (const g of groups.values()) add(g.cid, g.level, `${g.rel}: ${g.head} (${g.n}: ${g.ex.join("; ")}${g.n > g.ex.length ? "; ..." : ""})`);
  return out;
}

// ---------------------------------------------------------------- themes
export function themeVars(css) {
  const v = {};
  for (const m of stripComments(css).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) if (!(m[1] in v)) v[m[1]] = m[2].trim();
  return v;
}
function resolveVar(v, name, depth = 0) {
  let s = v[name];
  if (s == null || depth > 6) return null;
  const m = /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(s);
  if (m) return resolveVar(v, m[1], depth + 1) ?? (m[2] || null);
  return s;
}
// Widgets (board #94): every widget belongs to an app and declares its tap target, the POST /api/navigate body a tap
// sends ({view:"app", app, link?} or {view:"settings", section}). tap(where, t, app) checks one; lintWidgets checks
// tokens.json widgets.registry (the shell's types) and widgets.lock; lintApp checks a manifest's own "widgets".
const VIEWS = new Set(["app", "settings"]);
// The home widget size standard (#79, docs/WIDGETS.md; the shell's copy is phone-seed/shell/ui/widgetsize.js): a widget
// declares "sizes", a list of small (2x2 grid cells), medium (4x2), large (4x4); "wide" is the old name of medium and
// "size" the old single size (a warning). This file is copied to lib/design-lint, so the list is written out here.
const WIDGET_SIZES = ["small", "medium", "large"], WIDGET_ALIASES = { wide: "medium" };
function sizesProblem(w) {
  const raw = Array.isArray(w.sizes) ? w.sizes : w.sizes === undefined && w.size !== undefined ? [w.size] : null;
  if (!raw || !raw.length) return { level: "error", msg: 'declares no "sizes": list one or more of small, medium, large (docs/WIDGETS.md)' };
  const bad = raw.filter((s) => !WIDGET_SIZES.includes(WIDGET_ALIASES[s] || s));
  if (bad.length) return { level: "error", msg: `size ${bad.map((s) => JSON.stringify(s)).join(", ")} is not small, medium or large` };
  if (!Array.isArray(w.sizes)) return { level: "warn", msg: '"size" is the old single size: declare "sizes": [...] (docs/WIDGETS.md)' };
  return null;
}
// self: the app being linted (its own widget's tap opens it, wherever it is installed: ~/.local/share/phone/apps too)
function tapProblem(t, app, seed = SEED, self = null) {
  if (!t || typeof t !== "object") return "no tap target";
  if (!VIEWS.has(t.view)) return `tap.view "${t.view}" is not app or settings`;
  if (t.view === "settings") return typeof t.section === "string" && t.section ? null : "a settings tap needs a section";
  if (typeof t.app !== "string" || !t.app) return "an app tap needs an app id";
  if (app && t.app !== app && !t.app.startsWith("<")) return `tap opens ${t.app} but the widget belongs to ${app}`;
  if (!t.app.startsWith("<") && t.app !== self && !exists(path.join(seed, "apps", t.app))) return `tap opens ${t.app}, which is not an app here`;
  if (t.link != null && (typeof t.link !== "string" || /[\s#]/.test(t.link))) return "tap.link must be a plain string (no spaces or #)";
  return null;
}
export function lintWidgets(tokens = TOKENS, seed = SEED) {
  const out = [], W = tokens.widgets || {}, reg = W.registry || {};
  for (const type of W.types || []) {
    const r = reg[type];
    if (!r || typeof r.app !== "string" || !r.app) { out.push(F("widgets", "widget-tap", "error", `widget ${type} names no owning app (tokens.json widgets.registry)`)); continue; }
    const p = tapProblem(r.tap, r.app === "settings" ? null : r.app, seed);
    if (p) out.push(F("widgets", "widget-tap", "error", `widget ${type}: ${p}`));
  }
  for (const [k, r] of Object.entries(W.lock || {})) {
    if (k === "note" || r === null) continue;
    const p = !r || typeof r.app !== "string" ? "names no owning app" : tapProblem(r.tap, r.app === "settings" ? null : r.app, seed);
    if (p) out.push(F("widgets", "widget-tap", "error", `lock ${k}: ${p}`));
  }
  return out;
}

export function lintTheme(file, index = null) {
  const id = path.basename(file, ".css");
  const out = [];
  const add = (cid, level, msg) => out.push(F("theme:" + id, cid, level, msg));
  const css = read(file);
  const head = /\/\*\s*name:\s*([^,]+),\s*mode:\s*(dark|light),\s*accent:\s*(#[0-9a-fA-F]{6})\s*\*\//.exec(css);
  if (!head) add("theme-header", "error", 'first line must be /* name: X, mode: dark|light, accent: #rrggbb */');
  const v = themeVars(css);
  const missing = TOKENS.color.required.filter((k) => !(k in v));
  if (missing.length) add("theme-vars", "error", "missing " + missing.join(", "));
  const rec = TOKENS.color.recommended.filter((k) => !(k in v));
  if (rec.length) add("theme-vars-recommended", "warn", "missing " + rec.join(", ") + " (style.css falls back to dark defaults)");
  for (const rule of TOKENS.color.contrast) {
    const fg = parseColor(resolveVar(v, rule.fg));
    if (!fg) continue;
    for (const on of rule.on) {
      const bg = parseColor(resolveVar(v, on));
      if (!bg) continue;
      const base = parseColor(resolveVar(v, "--bg")) || [0, 0, 0, 1];
      const b2 = over(bg, base), f2 = over(fg, b2);
      const r = contrast(f2, b2);
      if (r + 1e-9 < rule.min) add("theme-contrast", rule.fg === "--text" || rule.fg === "--accent-text" ? "error" : "warn", `${rule.fg} on ${on}: ${r.toFixed(2)}:1, needs ${rule.min}:1`);
    }
  }
  const bg = parseColor(resolveVar(v, "--bg"));
  if (head && bg) {
    const dark = lum(bg) < 0.18;
    if ((head[2] === "dark") !== dark) add("theme-mode", "warn", `header says ${head[2]} but --bg reads ${dark ? "dark" : "light"}`);
  }
  if (index) {
    const e = index.find((x) => x.id === id);
    if (!e) add("theme-index", "error", "no entry in theme/themes/index.json");
    else {
      for (const [k, varName] of [["bg", "--bg"], ["accent", "--accent"], ["surface", "--surface"], ["text", "--text"]]) {
        const a = (e[k] || "").toLowerCase(), b = (resolveVar(v, varName) || "").toLowerCase();
        if (a && b && /^#/.test(b) && a !== b) add("theme-index", "warn", `index.json ${k} ${a} differs from ${varName} ${b}`);
      }
      if (head && e.mode && e.mode !== head[2]) add("theme-index", "warn", `index.json mode ${e.mode} differs from the header's ${head[2]}`);
      const t = e.terminal || {};
      const n = ["regular", "bright"].flatMap((p) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => p + i)).filter((k) => !/^#[0-9a-fA-F]{6}$/.test(t[k] || "")).length;
      if (n) add("theme-terminal", "warn", `terminal palette: ${n} of 16 colours missing or not #rrggbb`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- apps, rendered (headless WebKit, the harness's)
export async function load() {
  const H = path.join(PORT, "tools/harness");
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(H, ".browsers");
  const req = createRequire(path.join(H, "package.json"));
  const { webkit } = req("playwright-core");
  const { start } = await import(path.join(H, "mock-server.mjs"));
  return { webkit, start };
}
// The harness mock answers {ok:true} for any route it has no recording of, which crashes apps that expect a list
// (Files, Notes). fixtures/api/<route>.json (the mock's naming: files_recents = GET /api/files/recents) fills those
// in through the mock's /__state, so a page error in the rendered pass is the app's and not the mock's. The harness's
// own fixtures win where both exist: only routes the harness has no file for are sent.
export async function seedMock(base) {
  const dir = path.join(HERE, "fixtures/api"), have = path.join(PORT, "tools/harness/fixtures"), body = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json")))
    if (!exists(path.join(have, f))) body[f.slice(0, -5)] = JSON.parse(read(path.join(dir, f)));
  const r = await fetch(base + "/__state", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error("mock /__state answered " + r.status);
  return Object.keys(body);
}
export const VIEWPORTS = [{ name: "360", w: 360, h: 804, dpr: 3 }, { name: "450", w: 450, h: 1005, dpr: 2.4 }];
export const THEMES = ["graphite", "flexoki-light"];

// Measures one app page; runs in the page. Returns plain data, the judging is done outside.
function measure(arg) {
  const { touchMin, allowedPx } = arg;
  const W = innerWidth, H = innerHeight;
  const col = (s) => { const m = /rgba?\(([^)]+)\)/.exec(s || ""); if (!m) return null; const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  // opacity multiplies down the tree: a faded-out sheet's text is not on screen even though its own opacity is 1
  const alpha = (el) => { let a = 1; for (let n = el; n && a > 0.05; n = n.parentElement) a *= +getComputedStyle(n).opacity; return a; };
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && r.bottom > 0 && r.top < H && r.right > 0 && r.left < W && !el.closest('[aria-hidden="true"], [inert]') && alpha(el) > 0.05; };
  // something else drawn on top (a sheet, a scrim): the topmost element at the box's centre is unrelated to it.
  // pointer-events:none text falls through to its own ancestor, which still counts as related.
  const covered = (el, r) => { const x = Math.min(W - 1, Math.max(0, r.left + r.width / 2)), y = Math.min(H - 1, Math.max(0, r.top + r.height / 2)); const hit = document.elementFromPoint(x, y); return !!hit && !el.contains(hit) && !hit.contains(el); };
  const out = { overflow: [], targets: [], text: [], fonts: {}, sizes: {}, bg: null, theme: null, top: null };
  // page background: html, body, or a full-screen element
  const hb = col(getComputedStyle(document.documentElement).backgroundColor), bb = col(getComputedStyle(document.body).backgroundColor);
  out.bg = [hb, bb];
  const tm = document.querySelector('meta[name="theme-color"]'); out.theme = tm ? tm.content : null;
  const topEl = document.elementFromPoint(W / 2, 2);
  for (let n = topEl; n; n = n.parentElement) { const c = col(getComputedStyle(n).backgroundColor); if (c && c[3] > 0.5) { out.top = c; break; } }
  // horizontal overflow
  const se = document.scrollingElement || document.documentElement;
  if (se.scrollWidth > W + 1) out.overflow.push({ what: "page", w: se.scrollWidth });
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right > W + 1 || r.left < -1) {
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { const o = getComputedStyle(a); if (/(hidden|clip|auto|scroll)/.test(o.overflowX) || o.transform !== "none") { clipped = true; break; } }
      if (!clipped && getComputedStyle(el).position !== "fixed") out.overflow.push({ what: el.tagName.toLowerCase() + (el.id ? "#" + el.id : el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""), l: Math.round(r.left), r: Math.round(r.right) });
    }
  }
  // touch targets
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [onclick], .pk-tap')) {
    if (!visible(el) || el.closest("p, li > span")) continue;
    if (el.tagName === "INPUT" && el.type === "checkbox" && !el.classList.contains("pk-switch")) continue;
    const r = el.getBoundingClientRect();
    if (covered(el, r)) continue;
    // the hit box can be larger than the box: a wrapping label, an absolutely placed ::before (the kit's invisible
    // 44 px box on header buttons and segments), or for a text field its wrapper with margins (the kit's 40 px
    // .pk-search pill keeps a 44 px touch box through its margins, tokens size.field)
    let w = r.width, h = r.height;
    const grow = (b) => { w = Math.max(w, b.width); h = Math.max(h, b.height); };
    const lab = el.closest("label"); if (lab) grow(lab.getBoundingClientRect());
    const pb = getComputedStyle(el, "::before");
    if (pb.content && pb.content !== "none" && pb.position === "absolute") {
      const px = (v) => (/px$/.test(v) ? parseFloat(v) : 0);
      grow({ width: r.width - px(pb.left) - px(pb.right), height: r.height - px(pb.top) - px(pb.bottom) });
    }
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.parentElement) {
      const p = el.parentElement, pr = p.getBoundingClientRect(), ps = getComputedStyle(p);
      if (p.querySelectorAll("input, textarea, select").length === 1) grow({ width: pr.width, height: pr.height + parseFloat(ps.marginTop) + parseFloat(ps.marginBottom) });
    }
    if (w < touchMin - 0.5 || h < touchMin - 0.5) out.targets.push({ what: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 30), w: Math.round(w), h: Math.round(h) });
  }
  // text: contrast over the nearest opaque background, family, size
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  while (walker.nextNode()) {
    const t = walker.currentNode; if (!t.textContent.trim()) continue;
    const el = t.parentElement; if (!el || seen.has(el) || !visible(el)) continue; seen.add(el);
    const cs = getComputedStyle(el);
    const fam = cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(); out.fonts[fam] = (out.fonts[fam] || 0) + 1;
    const px = parseFloat(cs.fontSize); out.sizes[px] = (out.sizes[px] || 0) + 1;
    let fg = col(cs.color); if (!fg) continue;
    let bg = null, image = false;
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== "none") { image = true; break; }
      const c = col(s.backgroundColor);
      if (c && c[3] > 0) { bg = bg ? [bg[0] * bg[3] + c[0] * (1 - bg[3]), bg[1] * bg[3] + c[1] * (1 - bg[3]), bg[2] * bg[3] + c[2] * (1 - bg[3]), Math.min(1, bg[3] + c[3] * (1 - bg[3]))] : c; if (bg[3] >= 0.99) break; }
    }
    // a disabled control has no contrast minimum (WCAG 1.4.3: text of an inactive component)
    if (image || !bg || el.closest("video, canvas, img, [data-design-skip], :disabled, [aria-disabled=true]")) continue;
    if (covered(el, el.getBoundingClientRect())) continue;
    const op = alpha(el); if (op < 1) fg = [fg[0], fg[1], fg[2], fg[3] * op];
    const bold = +cs.fontWeight >= 700;
    out.text.push({ what: t.textContent.trim().slice(0, 30), fg, bg, px, bold });
  }
  return out;
}

export async function renderApp(browser, base, id, vp, theme, seed = SEED) {
  const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: vp.dpr, hasTouch: true, colorScheme: theme === "graphite" ? "dark" : "light" });
  const page = await ctx.newPage();
  const errs = [], dialogs = [];
  page.on("pageerror", (e) => errs.push(String(e.message || e).slice(0, 160)));
  // a failed load names its URL (the console line alone says only "404")
  page.on("console", (m) => { if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 160)); });
  // only what the page cannot work without: an image may be probed on purpose (Weather tries img/<kind>.png and
  // draws a CSS glyph when it is missing), and an API answer is the app's to handle
  page.on("response", (r) => { if (r.status() >= 400 && ["document", "script", "stylesheet", "font"].includes(r.request().resourceType())) { const u = new URL(r.url()); errs.push(r.status() + " " + u.pathname + (u.search ? "?" + u.search.slice(1, 60) : "")); } });
  page.on("dialog", (d) => { dialogs.push(d.type()); d.dismiss().catch(() => {}); });
  const css = fs.readFileSync(path.join(seed, "theme/themes", theme + ".css"), "utf8");
  await page.route("**/theme/theme.css", (r) => r.fulfill({ status: 200, contentType: "text/css", body: css + "\n" + fs.readFileSync(path.join(seed, "theme/theme.css"), "utf8").replace(/^[\s\S]*?\n}\n/, "") }));
  await page.goto(base + "/apps/" + id + "/index.html", { waitUntil: "load", timeout: 15000 }).catch((e) => errs.push("load: " + e.message.slice(0, 120)));
  await page.waitForTimeout(1200);
  let m = null;
  try { m = await page.evaluate(measure, { touchMin: TOKENS.size.touchMin, allowedPx: TOKENS.type.allowedPx }); } catch (e) { errs.push("measure: " + String(e.message).slice(0, 120)); }
  await ctx.close();
  return judge(id, vp, theme, m, errs, dialogs);
}

export function judge(id, vp, theme, m, errs, dialogs) {
  const out = [], at = ` (${vp.name} px, ${theme})`;
  const add = (cid, level, msg) => out.push(F(id, cid, level, msg + at));
  for (const e of [...new Set(errs)].slice(0, 3)) add("r-errors", "error", "page error: " + e);
  if (dialogs.length) add("dialog", "error", "the page opened " + dialogs.join(", ") + "() on load");
  if (!m) return out;
  const [hb, bb] = m.bg;
  if (!((hb && hb[3] > 0.99) || (bb && bb[3] > 0.99))) add("r-opaque", "error", "html and body are transparent: the home screen shows through");
  if (m.overflow.length) add("r-overflow", "error", "content past the screen edge: " + m.overflow.slice(0, 4).map((o) => o.what + (o.w ? " " + o.w + " px wide" : ` ${o.l}..${o.r}`)).join(", "));
  if (m.targets.length) add("r-touch", "warn", `${m.targets.length} touch target(s) under ${TOKENS.size.touchMin} px: ` + m.targets.slice(0, 5).map((t) => `"${t.what}" ${t.w}x${t.h}`).join(", "));
  const low = [];
  for (const t of m.text) {
    const b = t.bg[3] < 1 ? over(t.bg, m.bg[1] || m.bg[0] || [0, 0, 0, 1]) : t.bg;
    const r = contrast(over(t.fg, b), b);
    const need = t.px >= 24 || (t.bold && t.px >= 18.66) ? 3 : 4.5;
    if (r + 1e-9 < need) low.push(`"${t.what}" ${r.toFixed(2)}:1 (needs ${need})`);
  }
  if (low.length) add("r-contrast", "error", `${low.length} text run(s) below contrast: ` + low.slice(0, 4).join(", "));
  const fams = Object.keys(m.fonts).filter((f) => !/^Geist/.test(f));
  if (fams.length) add("r-font", "warn", "text in " + fams.slice(0, 3).join(", ") + ": the system font is Geist (var(--font))");
  const off = Object.keys(m.sizes).map(Number).filter((px) => !TOKENS.type.allowedPx.some((a) => Math.abs(a - px) < 0.3));
  if (off.length) add("r-type", "warn", "font sizes off the scale: " + off.sort((a, b) => a - b).slice(0, 6).join(", ") + " px");
  const tc = m.theme && /^#|rgb/.test(m.theme) ? parseColor(m.theme) : null;
  if (tc && m.top && contrast(tc, m.top) > 1.15) add("r-theme-color", "warn", `theme-color ${m.theme} does not match the top of the app`);
  return out;
}

// ---------------------------------------------------------------- CLI
async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes("--" + n);
  const pos = args.filter((a) => !a.startsWith("--"));
  const all = [];
  let index = null;
  try { index = JSON.parse(read(path.join(SEED, "theme/themes/index.json"))); } catch { /* none */ }
  const appDirs = [], themeFiles = [];
  if (pos[0] === "app") appDirs.push(...pos.slice(1));
  else if (pos[0] === "theme") themeFiles.push(...pos.slice(1));
  else if (!flag("render") || !pos.length) {
    for (const d of fs.readdirSync(path.join(SEED, "apps")).sort()) if (fs.statSync(path.join(SEED, "apps", d)).isDirectory()) appDirs.push(path.join(SEED, "apps", d));
    for (const f of fs.readdirSync(path.join(SEED, "theme/themes")).sort()) if (f.endsWith(".css")) themeFiles.push(path.join(SEED, "theme/themes", f));
  }
  for (const d of appDirs) all.push(...lintApp(d));
  for (const f of themeFiles) all.push(...lintTheme(f, index));
  if (!pos.length) all.push(...lintWidgets());
  if (flag("render")) {
    const ids = pos[0] === "app" ? appDirs.map((d) => path.basename(path.resolve(d))) : pos.length && pos[0] !== "theme" ? pos : fs.readdirSync(path.join(SEED, "apps")).filter((d) => exists(path.join(SEED, "apps", d, "index.html"))).sort();
    const { webkit, start } = await load();
    const mock = await start(0); const base = "http://127.0.0.1:" + mock.port;
    await seedMock(base);
    const browser = await webkit.launch();
    try {
      for (const id of ids) for (const vp of VIEWPORTS) for (const th of THEMES) all.push(...await renderApp(browser, base, id, vp, th));
    } finally { await browser.close(); mock.close && mock.close(); }
  }
  const shown = flag("all") ? all : all.filter((f) => !accepted(f));
  const errors = shown.filter((f) => f.level === "error" && !accepted(f));
  if (flag("json")) console.log(JSON.stringify({ findings: shown, errors: errors.length, accepted: all.length - all.filter((f) => !accepted(f)).length }, null, 1));
  else {
    let last = "";
    for (const f of shown) {
      if (f.where !== last) { console.log(f.where); last = f.where; }
      console.log(`  ${f.level === "error" ? "ERROR" : "warn "} ${f.id.padEnd(22)} ${f.msg}${accepted(f) ? "  (accepted: known.json)" : ""}`);
    }
    const nacc = all.filter(accepted).length;
    console.log(`\n${errors.length} error(s), ${shown.filter((f) => f.level === "warn").length} warning(s)${nacc ? `, ${nacc} accepted by known.json (--all lists them)` : ""}`);
  }
  return errors.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error("design-lint failed:", e.stack || e); process.exit(2); });
}
