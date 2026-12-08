// Appearance for the home screen: wallpaper, icon style and shape, theme picker. Two users:
//   * Settings > Appearance (settings.js imports the builders below)
// applyAppearance(ap) is called by app.js at start and on every `appearance` event, so
// changes show live without a reload. Everything is saved through POST /api/appearance.
//
// Wallpaper: the server stores {kind:"image", file, dim, blur} or {kind:"color", value} or null.
// The page sets --wallpaper on <html> (used by <body> and the lock screen) to a dim layer
// plus the image, after the image has been decoded once. The optional blur is a tiny
// downscaled copy drawn once on a canvas and shown by the static #wall element, so there is
// no CSS filter and nothing to re-blur while the pages slide.

import { harmonize, wallInfo, fitScore, SUITS } from "./harmony.js";
import { applyGlass, glassLevel } from "./glass.js";
import { setClock24 } from "./timefmt.js";
import { frost } from "./boxblur.js";
import { wallCopy } from "./wallcopy.js";
import { labelStyle, labelStyles, glassAlpha, regionStats, plateTint } from "./labels.js";
import { wallGrid } from "./lockglass.js";
import { setLiveWall, LIVE_LOOKS, lookMean, lookCss, liveThumbs, onStill, liveAccent } from "./livewall.js";

const root = document.documentElement;
const wall = document.getElementById("wall");

export const current = { theme: null, iconStyle: "color", showNames: true, iconShape: "squircle", iconSize: "default", gridCols: 4, wallpaper: null, livewall: null, dynamic: null, dynamicMode: "dark" };

// ---------- applying (no network) ----------
const decoded = new Set();      // image urls already decoded once
const blurred = new Map();      // image url -> object url of the blurred copy
let wpToken = 0;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const imgUrl = (file) => "/api/wallpaper?file=" + encodeURIComponent(file);

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => (img.decode ? img.decode().then(() => resolve(img), () => resolve(img)) : resolve(img));
    img.onerror = reject;
    img.src = url;
  });
}

// W is the small working width (smaller = softer). frost() (boxblur.js) shrinks, blurs and enlarges on pixels:
// WebKitGTK ignores the canvas `filter` and stretches canvases and backgrounds without smoothing here, which
// showed the wallpaper as blocks. The result is OUT px wide (the page stretches it 3x at most). Once per wallpaper.
async function blurCopy(url, W = 96, px = 2, OUT = 360) {
  const key = url + "|" + W;
  if (blurred.has(key)) return blurred.get(key);
  const img = await wallCopy(url);
  const ar = window.innerHeight / Math.max(1, window.innerWidth);
  const c = frost((g, w, h) => {                              // cover crop at the working size
    const s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    g.drawImage(img, (w - img.naturalWidth * s) / 2, (h - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
  }, W, Math.max(2, Math.round(W * ar)), OUT, Math.round(OUT * ar), px);
  if (!c) return null;
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
  if (!blob) return null;
  const u = URL.createObjectURL(blob);
  blurred.set(key, u);
  return u;
}

// Text that sits directly on the wallpaper (home status bar, Agents title, app labels, dots)
// reads --on-wall and --on-wall-dim from <html>. Picked from the wallpaper's luminance, like
// iOS: solid colours are computed, images are sampled once on a 24 px canvas and cached.
const lumCache = new Map();     // image url -> {all, top} luminance stats (linear, 0..1), once per wallpaper
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const rl = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const cr = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const WHITE = 1, INK = 0.0056;      // luminance of #fff and of the dark text #111
// mean plus the 15th and 85th percentile of a luminance list: a bright speck behind white text
// (or a dark one behind dark text) is what makes a busy wallpaper unreadable, not the mean.
function stats(list) {
  const a = list.slice().sort((x, y) => x - y), n = a.length;
  return { mean: a.reduce((s, x) => s + x, 0) / n, lo: a[Math.floor(n * 0.15)], hi: a[Math.min(n - 1, Math.floor(n * 0.85))] };
}
// Choose the text colour for a region and how much help it needs. dim darkens what is behind it.
function pick(st, dim) {
  const k = 1 - dim, m = st.mean * k, lo = st.lo * k, hi = st.hi * k;
  const light = m < 0.179;                            // white text has the better contrast below this
  const worst = light ? cr(WHITE, hi) : cr(INK, lo);     // contrast against the worst 15 percent
  return { light, worst, m, hi };
}
let wallS = null, wallDim = 0;     // what is behind the icons: region stats (and a luminance grid for images)
function setOnWall(S, dim) {
  wallS = S; wallDim = dim || 0;
  setTimeout(() => { paintIcons(); if (current.iconStyle === "glass") restyleIcons(); }, 0);
  const names = ["--on-wall", "--on-wall-dim", "--on-wall-shadow", "--on-bar", "--on-bar-dim", "--bar-scrim-bg", "--lib-dim"];
  if (!S) { for (const n of names) root.style.removeProperty(n); return; }
  const set = (a, b, p) => {
    root.style.setProperty(a, p.light ? "#ffffff" : "#111111");
    root.style.setProperty(b, p.light ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.62)");
  };
  const all = pick(S.all, dim), top = pick(S.top, dim);
  set("--on-wall", "--on-wall-dim", all);
  set("--on-bar", "--on-bar-dim", top);
  // A soft shadow in the opposite tone, stronger when the wallpaper is busy behind the text.
  const a = all.worst >= 7 ? 0.18 : all.worst >= 4.5 ? 0.3 : 0.45;
  root.style.setProperty("--on-wall-shadow", all.light ? "0 1px 2px rgba(0,0,0," + a + ")" : "0 0 2px rgba(255,255,255," + a + ")");
  // The App Library's blurred backdrop (#126): dark enough that white text has 4.5:1 on the blurred wallpaper's mean
  // (a blur averages, so the mean is what is behind the text), 0.3 at least, 0.8 at most.
  const libDim = clamp(1 - 0.183 / Math.max(0.0001, S.all.mean * (1 - (dim || 0))), 0.3, 0.8);
  root.style.setProperty("--lib-dim", libDim.toFixed(2));
  // Status bar band: a short fade behind the bar when the top of the wallpaper is bright and busy.
  if (top.worst < 4.5) {
    const alpha = clamp(top.light ? 0.5 * (1 - top.worst / 4.5) + 0.12 : 0, 0, 0.4);
    root.style.setProperty("--bar-scrim-bg", alpha ? "linear-gradient(rgba(0,0,0," + alpha.toFixed(2) + "),rgba(0,0,0,0))" : "none");
  } else root.style.removeProperty("--bar-scrim-bg");
}
async function imageLum(url) {
  if (lumCache.has(url)) return lumCache.get(url);
  const img = await wallCopy(url);
  const c = document.createElement("canvas");
  c.width = c.height = 24;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  g.drawImage(img, 0, 0, 24, 24);
  const px = g.getImageData(0, 0, 24, 24).data;
  const all = [], top = [];
  for (let i = 0; i < px.length; i += 4) {
    const L = rl(px[i], px[i + 1], px[i + 2]);
    all.push(L);
    if (i < 24 * 2 * 4) top.push(L);                   // the top two rows (about 8 percent: the status bar)
  }
  // A luminance grid of the cover-cropped picture at the screen's aspect (24 columns): the label colours and
  // the glass plates read the part of the wallpaper behind each icon from it (paintIcons below).
  const gw = 24, gh = Math.max(8, Math.round(24 * window.innerHeight / Math.max(1, window.innerWidth)));
  const gc = document.createElement("canvas");
  gc.width = gw; gc.height = gh;
  const gg = gc.getContext("2d", { willReadFrequently: true });
  let grid = null;
  if (gg) {
    const sc = Math.max(gw / img.naturalWidth, gh / img.naturalHeight);
    gg.drawImage(img, (gw - img.naturalWidth * sc) / 2, (gh - img.naturalHeight * sc) / 2, img.naturalWidth * sc, img.naturalHeight * sc);
    const d2 = gg.getImageData(0, 0, gw, gh).data, data = new Float32Array(gw * gh);
    for (let i = 0; i < gw * gh; i++) data[i] = rl(d2[i * 4], d2[i * 4 + 1], d2[i * 4 + 2]);
    grid = { w: gw, h: gh, data };
  }
  const S = { all: stats(all), top: stats(top), grid };
  lumCache.set(url, S);
  return S;
}

function setWall(layers) {
  if (layers) { wall.style.backgroundImage = layers; wall.classList.add("on"); }
  else { wall.classList.remove("on"); wall.style.backgroundImage = ""; }
}

async function applyWallpaper(wp) {
  const token = ++wpToken;
  root.style.removeProperty("--wall-soft");
  root.style.removeProperty("--wall-plate");
  if (current.livewall) { applyLive(current.livewall, token); return; }
  setLiveWall(null);
  if (!wp) { root.style.removeProperty("--wallpaper"); setWall(null); setOnWall(null, 0); harmonize(null); setWallInfo(null); return; }
  if (wp.kind === "color" && /^#[0-9a-f]{6}$/i.test(wp.value || "")) {
    root.style.setProperty("--wallpaper", "linear-gradient(" + wp.value + "," + wp.value + ")");
    root.style.setProperty("--wall-plate", "linear-gradient(" + wp.value + "," + wp.value + ")");     // glass icon plates (style.css)
    setWall(null);
    const h = wp.value, L = rl(parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16));
    const st = { mean: L, lo: L, hi: L };
    setOnWall({ all: st, top: st }, 0);
    harmonize(wp);
    wallInfo(wp).then((i) => { if (token === wpToken) setWallInfo(i); });
    return;
  }
  if (wp.kind !== "image" || !wp.file) return;
  const url = imgUrl(wp.file);
  const dim = clamp(Number(wp.dim) || 0, 0, 0.6);
  const shade = dim ? "linear-gradient(rgba(0,0,0," + dim + "),rgba(0,0,0," + dim + ")), " : "";
  if (!decoded.has(url)) {
    try { await loadImage(url); decoded.add(url); } catch (e) { return; }       // decoded once, then cached
    if (token !== wpToken) return;
  }
  root.style.setProperty("--wallpaper", shade + 'url("' + url + '")');
  try {
    const S = await imageLum(url);
    if (token !== wpToken) return;
    setOnWall(S, dim);        // the dim layer darkens what is behind the text
  } catch (e) { setOnWall(null, 0); }
  harmonize(wp);            // the Agents page cards become glass tuned to this picture (harmony.js)
  wallInfo(wp).then((i) => { if (token === wpToken) setWallInfo(i); });     // for the theme cards
  if (wp.blur) {
    let b = null;
    try { b = await blurCopy(url); } catch (e) { /* show it sharp */ }
    if (token !== wpToken) return;
    setWall(b ? shade + 'url("' + b + '")' : null);
  } else setWall(null);
  // A heavily blurred copy for the app switcher's backdrop (iOS shows the home screen blurred behind
  // the cards): drawn once per wallpaper on a 40 px canvas, a static image, no CSS filter.
  try {
    const soft = await blurCopy(url, 40, 3);
    if (token === wpToken && soft) root.style.setProperty("--wall-soft", 'url("' + soft + '")');
  } catch (e) { /* the switcher keeps its plain backdrop */ }
}

// Live wallpaper (livewall.js): the canvas sits over the body's --wallpaper. Text colours and the glass are
// tuned from the look's mean colour; the lock screen and the blurred backdrops use a still frame of the
// look, captured when it is picked and each time the screen goes off.
let liveSoftFor = "";
function applyLive(lw, token) {
  const mean = lookMean(lw.look);
  root.style.setProperty("--wallpaper", lookCss(lw.look));
  setWall(null);
  const L = rl(parseInt(mean.slice(1, 3), 16), parseInt(mean.slice(3, 5), 16), parseInt(mean.slice(5, 7), 16));
  const st = { mean: L, lo: L * 0.4, hi: Math.min(1, L * 3 + 0.05) };
  setOnWall({ all: st, top: st }, 0);
  const cw = { kind: "color", value: mean };
  harmonize(cw);
  wallInfo(cw).then((i) => { if (token === wpToken) setWallInfo(i); });
  liveSoftFor = "";
  setLiveWall(lw);
}
onStill((url) => {
  const lw = current.livewall;
  if (!lw) return;
  root.style.setProperty("--wallpaper", 'url("' + url + '")');
  if (liveSoftFor === lw.look) return;            // the switcher backdrop: once per look
  liveSoftFor = lw.look;
  blurCopy(url, 40, 3).then((soft) => { if (soft && current.livewall && current.livewall.look === lw.look) root.style.setProperty("--wall-soft", 'url("' + soft + '")'); }).catch(() => {});
});

// A new theme (or accent) arrives as a new theme.css: re-tune the glass for it. Once per change.
let vpW = window.innerWidth, vpH = window.innerHeight, bgLumCache = undefined;
window.addEventListener("resize", () => { vpW = window.innerWidth; vpH = window.innerHeight; });
const readBgLum = () => { bgLumCache = lumOf(getComputedStyle(root).getPropertyValue("--bg")); return bgLumCache; };
const themeLink = document.getElementById("theme-link");
if (themeLink) themeLink.addEventListener("load", () => { bgLumCache = undefined; liveAccent(); harmonize(current.livewall ? { kind: "color", value: lookMean(current.livewall.look) } : current.wallpaper); if (current.iconStyle !== "color") restyleIcons(); paintIcons(); });

// ---------- icon styles (themed, tinted, dark: rendered once per icon on the server, shell/icontint.mjs) ----------
// iconQuery() is what gets appended to /api/appicon urls ("" for full colour). The tint is the current accent,
// the tone follows the theme (light or dark) unless the owner picked one.
const cssHex = (v) => {
  v = String(v || "").trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return m[1].toLowerCase();
  if ((m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v))) return (m[1] + m[1] + m[2] + m[2] + m[3] + m[3]).toLowerCase();
  try {
    const c = document.createElement("canvas").getContext("2d");
    c.fillStyle = "#000"; c.fillStyle = v;
    return /^#[0-9a-f]{6}$/i.test(c.fillStyle) ? c.fillStyle.slice(1) : "";
  } catch { return ""; }
};
// Glass icons: light or dark glyph by the wallpaper (or the theme without one). No tone choice since 2026-11-18.
function glassTone() {
  if (wallS) return wallS.all.mean * (1 - wallDim) > 0.3 ? "light" : "dark";
  const bg = cssHex(getComputedStyle(root).getPropertyValue("--bg")) || "000000", n = parseInt(bg, 16);
  return rl((n >> 16) & 255, (n >> 8) & 255, n & 255) > 0.3 ? "light" : "dark";
}

// Per-icon work that depends on the wallpaper behind it, done once per wallpaper, layout or style change (never
// per frame): the label colour and shadow of every app name (always at least 4.5:1 against the wallpaper under
// it, labels.js), and for the Glass style the position of the shared blurred wallpaper in each plate plus how much
// to darken or lighten it under the glyph.
let paintQ = 0;
// The Agents page's text moves when the page scrolls or a section grows (a running chat, the phone-use card): fitted
// again 200 ms after a scroll stops and when a section changes size. Never per frame.
(function agentsRefit() {
  const sc = document.getElementById("ag-scroll");
  if (!sc) return;
  let t = 0;
  sc.addEventListener("scroll", () => { clearTimeout(t); t = setTimeout(paintAgents, 200); }, { passive: true });
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => paintAgents()); for (const c of sc.children) ro.observe(c); }
})();
export function paintIcons(scope) {
  if (scope) {
    // Folder open (#169): only glass mode needs plates, and only for icons inside the folder, not a full home repaint.
    if (current.iconStyle !== "glass" || !wallS) return;
    requestAnimationFrame(() => {
      const icons = [...scope.querySelectorAll(".app-icon:not(.letter):not(.add)")];
      if (!icons.length) return;
      const W = vpW || window.innerWidth, H = vpH || window.innerHeight, g = wallS.grid, tone = glassTone();
      const boxes = icons.map((i) => [i, i.getBoundingClientRect()]);
      for (const [i, r] of boxes) {
        if (!r.width) continue;
        const reg = g ? regionStats(g.data, g.w, g.h, r.left * g.w / W, r.top * g.h / H, r.right * g.w / W, r.bottom * g.h / H) : wallS.all;
        i.style.setProperty("--gx", -r.left + "px");
        i.style.setProperty("--gy", -r.top + "px");
        i.style.setProperty("--gd", glassAlpha(reg, tone).toFixed(2));
      }
    });
    return;
  }
  if (paintQ) return;
  if (agentQ) { cancelAnimationFrame(agentQ); agentQ = 0; }
  paintQ = requestAnimationFrame(() => { paintQ = 0; doPaint(); });
}
// Only the Agents page's own text (#147: each scroll stop on Agents fitted every app label and plate again).
let agentQ = 0;
function paintAgents() {
  if (paintQ || agentQ) return;
  agentQ = requestAnimationFrame(() => { agentQ = 0; doPaint(true); });
}
function doPaint(agentsOnly) {
  const W = window.innerWidth, H = window.innerHeight;
  const labels = agentsOnly ? [] : [...document.querySelectorAll("#pager .app-name")];
  const glass = !agentsOnly && current.iconStyle === "glass";
  const icons = glass ? [...document.querySelectorAll(".app-icon:not(.letter):not(.add)")] : [];
  if (!wallS) {
    for (const l of labels) { l.style.removeProperty("--lc"); l.style.removeProperty("--ls"); }
    for (const i of icons) { i.style.removeProperty("--gx"); i.style.removeProperty("--gy"); i.style.removeProperty("--gd"); }
    return;
  }
  const g = wallS.grid, k = 1 - wallDim;
  const reg = (x, y, w, h, dim) => {
    if (!g) return { mean: wallS.all.mean * dim, lo: wallS.all.lo * dim, hi: wallS.all.hi * dim };
    const sx = g.w / W, sy = g.h / H;
    const r = regionStats(g.data, g.w, g.h, x * sx, y * sy, (x + w) * sx, (y + h) * sy);
    return { mean: r.mean * dim, lo: r.lo * dim, hi: r.hi * dim };
  };
  // The dock's move off screen on the Agents page (app.js dockFade): its icons are measured where they show.
  const dockShift = (e) => {
    const d = e.closest("#dock");
    if (!d) return 0;
    let x = 0;
    for (let n = d; n; n = n.offsetParent) x += n.offsetLeft;
    return d.getBoundingClientRect().left - x;
  };
  const box = (e) => {      // position inside the page, so a page that is off screen is measured as if it were shown
    const r = e.getBoundingClientRect(), pg = e.closest(".page");
    return { x: r.left - (pg ? pg.getBoundingClientRect().left : dockShift(e)), y: r.top, w: r.width, h: r.height };
  };
  // text pieces by the text's own box (a 44 px button around "Undo last change" reached the dark tree under the orange)
  const textBox = (e) => {
    const rg = document.createRange(); rg.selectNodeContents(e);
    const r = rg.getBoundingClientRect(), pg = e.closest(".page");
    return { x: r.left - (pg ? pg.getBoundingClientRect().left : 0), y: r.top, w: r.width, h: r.height };
  };
  // Batch ALL layout reads before any style writes (#169: avoids forced layouts between label/icon writes and head/text/widget reads).
  const lb = labels.map((l) => [l, box(l)]), ib = icons.map((i) => [i, box(i)]);
  const heads = [...document.querySelectorAll(agentsOnly ? "#ag-head" : "#dots, #indicator, #page-lib .lib-head, #ag-head")]
    .map((e) => { const b = box(e); return [e, { x: b.x - 6, y: b.y - 6, w: b.w + 12, h: b.h + 12 }]; });
  const texts = [...document.querySelectorAll("#ag-scroll .ag-label, #ag-scroll .ag-link, #ag-empty")]
    .map((e) => { const b = textBox(e); return [e, { x: b.x - 4, y: b.y - 4, w: b.w + 8, h: b.h + 8 }]; });
  let widgets = null, wLum = null;
  if (!agentsOnly) {
    if (bgLumCache === undefined) readBgLum();
    const cs = root.dataset.glass ? getComputedStyle(root) : null;
    wLum = cs ? { tY: lumOf(cs.getPropertyValue("--text")), sY: lumOf(cs.getPropertyValue("--surface")) } : null;
    widgets = [...document.querySelectorAll(".wslot > .hw")].map((c) => {
      if (c.classList.contains("glance") || !root.dataset.glass) return [c, null];
      let x = 0, y = 0;
      for (let n = c; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
      return [c, { x, y, w: c.offsetWidth, h: c.offsetHeight, W, H, ...wLum }];
    });
  }
  let worst = 99;
  const shown = lb.filter(([, b]) => b.w);
  const sts = labelStyles(shown.map(([, b]) => reg(b.x + b.w * 0.15, b.y, b.w * 0.7, b.h, k)));
  shown.forEach(([l], i) => {
    const st = sts[i];
    worst = Math.min(worst, st.worst);
    l.style.setProperty("--lc", st.color);
    l.style.setProperty("--ls", st.shadow);
  });
  if (glass) {
    const tone = glassTone();
    root.dataset.iconGlassTone = tone;
    root.style.setProperty("--vw", W + "px");
    root.style.setProperty("--vh", H + "px");
    for (const [i, b] of ib) {
      if (!b.w) continue;
      i.style.setProperty("--gx", -b.x + "px");
      i.style.setProperty("--gy", -b.y + "px");
      i.style.setProperty("--gd", glassAlpha(reg(b.x, b.y, b.w, b.h, 1), tone).toFixed(2));
    }
  }
  // The rest of the text right on the wallpaper (readability sweep, 2026-11-08: twice that day a whole-wallpaper --on-wall
  // drew black text over the dark part of the owner's wallpaper). Each fixed piece is fitted to the wallpaper under its
  // own box, as the app labels are, the Agents page's too: its title, section labels, Undo link and empty text are
  // fitted where they are now, and again when the page stops scrolling or its sections change size (agentsRefit, below;
  // one band for the whole page put white text on the orange top of the owner's wallpaper). --wc colour, --ws shadow,
  // --wcd the dim variant (the full colour unless there is room).
  const fit = (e, b) => {
    if (!b.w || !b.h) return;
    const st = labelStyle(reg(b.x, b.y, b.w, b.h, k));
    e.style.setProperty("--wc", st.color);
    e.style.setProperty("--ws", st.shadow);
    e.style.setProperty("--wcd", st.worst >= 7 ? (st.light ? "rgba(255,255,255,0.78)" : "rgba(0,0,0,0.66)") : st.color);
  };
  for (const [e, b] of heads) fit(e, b);
  for (const [e, b] of texts) fit(e, b);
  if (agentsOnly) return;
  for (const [c, m] of widgets) setWidgetTint(c, m);
  window.phoneLabels = () => ({ labels: lb.length, worstContrast: +worst.toFixed(2), glassIcons: ib.length });
}
// An open folder's name and page dots (#147): they sit on the blurred wallpaper under a 38% tint of the theme's --bg
// (style.css .fo-scrim), not on the panel, and were #fff and --text whatever was behind them. Fitted like the Agents
// text (--wc/--ws), to the wallpaper under each box mixed with the tint. Once per folder open; nothing per frame.
export function fitOverScrim(items) {      // [[element, {x, y, w, h}], ...], boxes in viewport px
  const W = vpW || window.innerWidth, H = vpH || window.innerHeight;
  const bg = bgLumCache !== undefined ? bgLumCache : readBgLum();
  const t = bg == null ? 0 : 0.38, mix = (v) => v * (1 - t) + (bg || 0) * t;
  for (const [e, b] of items) {
    if (!e) continue;
    if (!wallS) { e.style.removeProperty("--wc"); e.style.removeProperty("--ws"); continue; }
    const k = 1 - wallDim, g = wallS.grid;
    let r;
    if (g) {
      const sx = g.w / W, sy = g.h / H;
      r = regionStats(g.data, g.w, g.h, (b.x - 6) * sx, (b.y - 6) * sy, (b.x + b.w + 6) * sx, (b.y + b.h + 6) * sy);
    } else r = wallS.all;
    const st = labelStyle({ mean: mix(r.mean * k), lo: mix(r.lo * k), hi: mix(r.hi * k) });
    e.style.setProperty("--wc", st.color);
    e.style.setProperty("--ws", st.shadow);
  }
}
// The frosted widget plate's tint (style.css --hw-tint), from the wallpaper behind the card where its page rests. Called
// here for every wallpaper, theme and layout change and by app.js frostCards when a card is placed. Written only when it
// changes; nothing per frame.
const lumOf = (v) => { const h = cssHex(v); if (!h) return null; const n = parseInt(h, 16); return rl((n >> 16) & 255, (n >> 8) & 255, n & 255); };
// The wallpaper as lockglass.js reads it (each cell's darkest and brightest pixel), for the weather widget, whose text
// has no plate (#94: fitted like the lock screen's clock, app.js fitGlance). Made on first use for this wallpaper and
// viewport, kept until either changes. A blurred wallpaper is read from its blurred copy; a live one by its mean and
// range (a gradient cannot be read back); none by the theme's --bg.
let wallW = null, wallWKey = "";
export async function widgetWall() {
  const wp = current.wallpaper, lw = current.livewall, vw = window.innerWidth, vh = window.innerHeight;
  const key = JSON.stringify([wp, lw && lw.look, vw, vh, current.theme]);
  if (wallW && wallWKey === key) return wallW;
  let W = null;
  try {
    if (lw && lw.look) {
      W = wallGrid({ color: wallS ? wallS.all.mean : 0.2 }, 0, vw, vh);
      if (wallS) { W.gmin.fill(wallS.all.lo); W.gmax.fill(wallS.all.hi); }
    } else if (wp && wp.kind === "color" && /^#[0-9a-f]{6}$/i.test(wp.value || "")) {
      W = wallGrid({ color: lumOf(wp.value) }, 0, vw, vh);
    } else if (wp && wp.kind === "image" && wp.file) {
      const url = imgUrl(wp.file), dim = clamp(Number(wp.dim) || 0, 0, 0.6);
      const b = wp.blur ? await blurCopy(url) : null;
      W = wallGrid(b ? await loadImage(b) : await wallCopy(url), dim, vw, vh);
    } else {
      W = wallGrid({ color: lumOf(getComputedStyle(root).getPropertyValue("--bg")) ?? 0.02 }, 0, vw, vh);
    }
  } catch (e) { W = null; }
  if (key !== JSON.stringify([current.wallpaper, current.livewall && current.livewall.look, window.innerWidth, window.innerHeight, current.theme])) return null;
  wallW = W; wallWKey = key;
  return W;
}
export function setWidgetTint(card, pre) {
  // the weather widget in the Glance style has no plate to tint: its lines are fitted instead (app.js fitGlance)
  if (card.classList.contains("glance")) { window.dispatchEvent(new Event("phone-widget-fit")); return; }
  let v = "";
  if (wallS && root.dataset.glass) {
    let x, y, cw, ch, W, H, tY, sY;
    if (pre) { ({ x, y, w: cw, h: ch, W, H, tY, sY } = pre); }
    else {
      x = 0; y = 0;
      for (let n = card; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
      cw = card.offsetWidth; ch = card.offsetHeight;
      W = vpW || window.innerWidth; H = vpH || window.innerHeight;
      const cs = getComputedStyle(root);
      tY = lumOf(cs.getPropertyValue("--text")); sY = lumOf(cs.getPropertyValue("--surface"));
    }
    const g = wallS.grid, k = 1 - wallDim;
    const r = g ? regionStats(g.data, g.w, g.h, x * g.w / W, y * g.h / H, (x + cw) * g.w / W, (y + ch) * g.h / H) : wallS.all;
    if (tY != null && sY != null && cw) v = Math.round(plateTint({ mean: r.mean * k, lo: r.lo * k, hi: r.hi * k }, tY, sY) * 100) + "%";
  }
  if (card.style.getPropertyValue("--hw-tint") !== v) { if (v) card.style.setProperty("--hw-tint", v); else card.style.removeProperty("--hw-tint"); }
}

let iconQ = "";
// Old values (2026-11-18): "themed" became "tinted", "original" is "color".
const styleOf = (v) => (v === "themed" ? "tinted" : v === "original" ? "color" : v);
// The query for one style. Tinted plates follow the theme (light theme: light plates, dark theme: dark plates); the
// Dark style is always dark; Glass follows the wallpaper.
function styleQuery(st) {
  if (!st || st === "color") return "";
  if (st === "glass") return "&style=glass&tone=" + glassTone() + "&tint=ffffff";
  const cs = getComputedStyle(root);
  const tint = cssHex(cs.getPropertyValue("--accent")) || "6ea8ff";
  const bg = cssHex(cs.getPropertyValue("--bg")) || "000000", n = parseInt(bg, 16);
  const tone = st === "dark" ? "dark" : (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 > 0.55 ? "light" : "dark";
  return "&style=" + st + "&tone=" + tone + "&tint=" + tint;
}
export function iconQuery() { return styleQuery(current.iconStyle); }
// Point every icon at the variant for the current style. Only the icons whose url changes reload.
const retryLetters = () => document.querySelectorAll(".app-icon.letter").forEach((b) => b._again && b._again());
document.addEventListener("visibilitychange", () => { if (!document.hidden) retryLetters(); });
export function restyleIcons() {
  const q = iconQuery();
  retryLetters();
  if (q === iconQ) return;
  iconQ = q;
  for (const img of document.querySelectorAll(".app-icon > img[data-u]")) {
    const u = img.dataset.u + q;
    if (img.getAttribute("src") !== u) img.src = u;
  }
}

let lastWp = "", apSeen = false;
export function applyAppearance(ap) {
  if (!ap || typeof ap !== "object") return;
  if (ap.theme !== undefined) current.theme = ap.theme;
  // The server echoes the whole appearance after every save (a widget pick, an icon size): restyle and repaint the
  // icons only when their style or tone really changed (each echo repainted every icon, issue #348985b2).
  if (ap.iconStyle) ap = { ...ap, iconStyle: styleOf(ap.iconStyle) };
  const iconsChanged = !apSeen || (ap.iconStyle && ap.iconStyle !== current.iconStyle);
  if (ap.iconStyle) { current.iconStyle = ap.iconStyle; root.dataset.iconStyle = ap.iconStyle; }
  if (typeof ap.showNames === "boolean" && ap.showNames !== current.showNames) {
    current.showNames = ap.showNames; root.dataset.appNames = ap.showNames ? "on" : "off";
    window.dispatchEvent(new Event("phone-relayout"));       // app.js measures the grid again (no label row)
  } else if (typeof ap.showNames === "boolean") root.dataset.appNames = ap.showNames ? "on" : "off";
  if (iconsChanged) { restyleIcons(); paintIcons(); }
  apSeen = true;
  if (ap.iconShape) { current.iconShape = ap.iconShape; root.dataset.iconShape = ap.iconShape; }
  // appearance.widgets (the old band above Apps 1) is read only by the layout migration since #79 (server GET /api/apps/layout "band")
  if (ap.gridCols === 4 || ap.gridCols === 5) {           // app.js setGridCols: reads that width's own layout (once per change)
    current.gridCols = ap.gridCols;
    if (String(ap.gridCols) !== root.dataset.gridCols) window.dispatchEvent(new CustomEvent("phone-grid-cols", { detail: ap.gridCols }));
  }
  if (ap.iconSize && ap.iconSize !== root.dataset.iconSize) {     // the grid's cells change height: app.js measures again
    current.iconSize = ap.iconSize; root.dataset.iconSize = ap.iconSize;
    window.dispatchEvent(new Event("phone-relayout"));
  }
  if (ap.dynamicMode) current.dynamicMode = ap.dynamicMode;
  if (ap.glass !== undefined) applyGlass(ap.glass);          // Liquid Glass level (glass.js, glass.css)
  if (typeof ap.reduceMotion === "boolean" && window.syncReduceMotion) window.syncReduceMotion(ap.reduceMotion);
  setClock24(ap.clock24);                                     // 24-hour time (timefmt.js, #150)
  if (typeof ap.boldText === "boolean") { if (ap.boldText) document.documentElement.dataset.bold = "1"; else delete document.documentElement.dataset.bold; }   // Bold text (style.css)
  if (typeof ap.contrast === "boolean") { if (ap.contrast) document.documentElement.dataset.contrast = "1"; else delete document.documentElement.dataset.contrast; }   // Increase contrast (theme.css, board #74)
  if (ap.dynamic !== undefined) current.dynamic = ap.dynamic;
  if (ap.livewall !== undefined) current.livewall = ap.livewall && ap.livewall.look ? ap.livewall : null;
  if (ap.wallpaper !== undefined || ap.livewall !== undefined) {
    if (ap.wallpaper !== undefined) current.wallpaper = ap.wallpaper || null;
    const key = JSON.stringify([current.wallpaper, current.livewall]);
    if (key !== lastWp) { lastWp = key; applyWallpaper(current.wallpaper); }
  }
}

// ---------- small builders shared with settings.js ----------
// d: {api, el, haptic, toast}
const SHAPES = [["squircle", "Squircle", "36%"], ["circle", "Circle", "50%"], ["rounded", "Rounded", "20%"]];
const SIZES = [["small", "Small"], ["default", "Default"], ["large", "Large"]];
const COLORS = ["#000000", "#0B1020", "#1B1B2F", "#14302B", "#3A1F2E", "#2B2B2B", "#EDEDEA", "#F4EBDD", "#DCE6F2"];

function segmented(d, options, value, onPick) {
  const seg = d.el("div", "seg" + (options.length === 3 && options[0][2] ? " cz-shapes" : ""));
  for (const [val, label, radius] of options) {
    const b = d.el("button", val === value ? "on" : "");
    if (radius) { const i = d.el("i"); i.style.borderRadius = radius; b.append(i); }
    b.append(document.createTextNode(label));
    b.onclick = () => {
      d.haptic("tick");
      seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      onPick(val);
    };
    seg.append(b);
  }
  return seg;
}

// Save a change: apply it here at once, then tell the server (which broadcasts it to the
// shell's other listeners). Wallpaper patches are sent whole.
let saveTimer = 0, pending = {};
function save(d, patch, now) {
  applyAppearance(patch);
  Object.assign(pending, patch);
  clearTimeout(saveTimer);
  const send = () => {
    const body = pending; pending = {};
    d.api("/api/appearance", body).then((r) => { if (r && r.ok === false && r.error) d.toast(r.error); }).catch(() => d.toast("Could not save appearance"));
  };
  if (now) send(); else saveTimer = setTimeout(send, 250);
}

// Settings > Appearance > Home screen, also opened by the Home screen pill of Home's edit mode (app.js editBarInit):
// icon style, app names, icon shape and size, columns. One page, so both ways in show the same controls.
// Icon styles (owner 2026-11-18: "Dark" showed twice and Themed looked like Tinted): Original, Tinted, Dark, Glass. No
// tone choice: Tinted plates follow the theme. Each choice shows three of the owner's own icons in that style.
const ICON_STYLES = [
  ["color", "Original", "The app's own colours"],
  ["tinted", "Tinted", "Your accent colour"],
  ["dark", "Dark", "Dark plates, own colours"],
  ["glass", "Glass", "Clear, over the wallpaper"],
];
// Three sample icons: the dock's first, then the grid's, else stock ones. Plain urls (data-u), styled per card.
function sampleIcons() {
  const out = [];
  for (const img of document.querySelectorAll("#dock .app-icon > img[data-u], #pager .app-icon > img[data-u]")) {
    const u = img.dataset.u;
    if (u && !out.includes(u)) out.push(u);
    if (out.length === 3) return out;
  }
  for (const id of ["settings", "camera", "weather"]) if (out.length < 3) out.push("/api/appicon?app=stock:" + id);
  return out;
}
function stylePicker(d) {
  const grid = d.el("div", "cz-styles");
  grid.setAttribute("role", "radiogroup");
  grid.setAttribute("aria-label", "Icon style");
  const icons = sampleIcons();
  const cards = [];
  const mark = () => { for (const c of cards) { const on = c.dataset.s === current.iconStyle; c.classList.toggle("on", on); c.setAttribute("aria-checked", String(on)); } };
  for (const [val, name, sub] of ICON_STYLES) {
    const b = d.el("button", "cz-style");
    b.type = "button";
    b.dataset.s = val;
    if (val === "glass") b.dataset.tone = glassTone();      // the preview's plate: light or dark, as on Home
    b.setAttribute("role", "radio");
    const pic = d.el("div", "cz-style-pic");
    for (const u of icons) {
      const i = new Image();
      i.alt = ""; i.decoding = "async"; i.draggable = false;
      // A style's first render may still be running on the server: try again once, then show the plain icon.
      const q = styleQuery(val);
      let tries = 0;
      i.onerror = () => { if (++tries === 1 && q) setTimeout(() => { i.src = u + q + "&r=1"; }, 900); else if (tries === 2) i.src = u; };
      i.src = u + q;
      const box = d.el("span", "cz-style-ic");
      box.append(i);
      pic.append(box);
    }
    const txt = d.el("div", "cz-style-txt");
    txt.append(d.el("span", "", name), d.el("span", "dim", sub));
    b.append(pic, txt);
    b.onclick = () => {
      if (current.iconStyle === val) return;
      d.haptic("tick");
      save(d, { iconStyle: val }, true);
      mark();
    };
    cards.push(b);
    grid.append(b);
  }
  mark();
  return grid;
}

export function iconControls(d) {
  const box = d.el("div", "cz-pad cz-home");
  box.append(
    d.el("div", "st-label", "Icon style"),
    stylePicker(d),
    d.el("div", "cz-note", "Tinted icons sit on light plates with a light theme and dark plates with a dark theme."),
    (() => {
      const r = d.el("div", "cz-row");
      r.append(d.el("span", "", "Show app names"));
      const t = d.el("button", "switch" + (current.showNames ? " on" : ""));
      t.setAttribute("aria-pressed", String(current.showNames));
      t.setAttribute("aria-label", "Show app names");
      t.onclick = () => {
        const on = !t.classList.contains("on");
        t.classList.toggle("on", on); t.setAttribute("aria-pressed", String(on));
        d.haptic("tick");
        save(d, { showNames: on }, true);
      };
      r.append(t);
      return r;
    })(),
    d.el("div", "st-label", "Icon shape"),
    segmented(d, SHAPES, current.iconShape, (v) => save(d, { iconShape: v }, true)),
    d.el("div", "st-label", "Icon size"),
    segmented(d, SIZES, current.iconSize, (v) => save(d, { iconSize: v }, true)),
    // 5 columns keep their own arrangement: switching back to 4 shows the 4-column Home Screen exactly as it was.
    d.el("div", "st-label", "Columns"),
    segmented(d, [["4", "4 columns"], ["5", "5 columns"]], String(current.gridCols || 4), (v) => save(d, { gridCols: Number(v) }, true)),
    // (no Home swipe setting since 2026-11-08: down is the shade, up is search, owner)
  );
  return box;
}

// Glass: one slider, 0 (the theme as designed) to 100. Applies live while dragging (once per frame at
// most), saves when the finger lifts.
export function glassControls(d) {
  const box = d.el("div", "cz-pad");
  const head = d.el("div", "cz-row");
  const val = d.el("span", "mono-v", glassLevel() ? glassLevel() + "%" : "Off");
  const label = d.el("span", "", "Glass");
  label.append(d.el("span", "dim", "See-through panes with a frosted, lit edge. Off is the theme as designed."));
  head.append(label, val);
  const slider = d.el("input", "st-slider");
  slider.type = "range"; slider.min = 0; slider.max = 100; slider.step = 5; slider.value = glassLevel();
  slider.setAttribute("aria-label", "Glass");
  let raf = 0, lastTick = Math.floor(glassLevel() / 10);
  slider.oninput = () => {
    const v = Number(slider.value);
    val.textContent = v ? v + "%" : "Off";
    if (Math.floor(v / 10) !== lastTick) { lastTick = Math.floor(v / 10); d.haptic("tick"); }
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => applyGlass(v));
  };
  slider.onchange = () => save(d, { glass: Number(slider.value) }, true);
  box.append(head, slider);
  return box;
}

let wpList = null;     // cached /api/wallpapers items

export function wallpaperControls(d) {
  const box = d.el("div", "cz-sec");
  box.style.padding = "0";
  const strip = d.el("div", "cz-strip");
  const live = d.el("div", "cz-strip");
  const colors = d.el("div", "cz-strip");
  const opts = d.el("div", "cz-pad");
  const liveOpts = d.el("div", "cz-pad");
  const liveLabel = d.el("div", "st-label", "Live");
  liveLabel.style.margin = "0 calc(20px * var(--u))";
  box.append(strip, liveLabel, live, liveOpts, colors, opts);

  const wp = () => current.wallpaper;
  const lw = () => current.livewall;
  const mark = () => {
    const w = lw() ? null : wp(), L = lw();
    for (const n of strip.children) {
      const f = n.dataset.file;
      n.classList.toggle("on", !L && (f === "" ? !w : !!w && w.kind === "image" && w.file === f));
    }
    for (const n of colors.children) n.classList.toggle("on", !!w && w.kind === "color" && w.value.toLowerCase() === n.dataset.color);
    for (const n of live.children) n.classList.toggle("on", !!L && L.look === n.dataset.look);
    opts.hidden = !!L || !w || w.kind !== "image";
    liveOpts.hidden = !L;
  };
  // Live looks (livewall.js): tiles drawn once by the shader itself, CSS stills until they are ready.
  for (const [id, name] of LIVE_LOOKS) {
    const b = d.el("button", "cz-wp");
    b.dataset.look = id;
    b.setAttribute("aria-label", "Live " + name);
    const i = d.el("i");
    i.style.cssText = "position:absolute;inset:0;border-radius:inherit;background:" + lookCss(id).replace(/"/g, "'");
    const s = d.el("span", "", name);
    // The name sits on a soft dark fade at the tile's foot: plain shadowed text was lost on the bright looks (Liquid metal).
    s.style.cssText = "position:absolute;left:0;right:0;bottom:0;padding:calc(16px * var(--u)) 2px calc(6px * var(--u));text-align:center;font-size:calc(11px * var(--t));font-weight:600;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,0.6);background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,0.5))";
    b.style.position = "relative";
    b.style.overflow = "hidden";
    b.append(i, s);
    b.onclick = () => { d.haptic("tick"); save(d, { livewall: { look: id, always: !!(lw() && lw().always) } }, true); mark(); syncLive(); };
    live.append(b);
  }
  liveThumbs((id, u) => {                        // each tile as it is drawn, one per idle slice (#147)
    for (const n of live.children) if (n.dataset.look === id && n.firstChild) n.firstChild.style.background = "center / cover url(" + u + ")";
  });
  const alwaysRow = d.el("div", "cz-row");
  const asw = d.el("button", "switch");
  asw.setAttribute("aria-pressed", "false");
  asw.onclick = () => {
    if (!lw()) return;
    const on = !asw.classList.contains("on");
    asw.classList.toggle("on", on);
    asw.setAttribute("aria-pressed", String(on));
    d.haptic("click");
    save(d, { livewall: { ...lw(), always: on } }, true);
  };
  const albl = d.el("div", "grow");
  albl.append(d.el("span", "", "Always moving"), d.el("span", "dim", "Off: it moves when you unlock, swipe or touch, then rests (no battery cost). On: a slow drift, uses more battery"));
  alwaysRow.append(albl, asw);
  liveOpts.append(alwaysRow);
  const syncLive = () => { const on = !!(lw() && lw().always); asw.classList.toggle("on", on); asw.setAttribute("aria-pressed", String(on)); };

  const tile = (label, file) => {
    const b = d.el("button", "cz-wp");
    b.dataset.file = file;
    b.append(d.el("span", "", label));
    return b;
  };
  const theme = tile("Theme", "");
  theme.onclick = () => { d.haptic("tick"); save(d, { wallpaper: null, livewall: null }, true); mark(); };
  strip.append(theme);
  // Your own picture: Photos opens, and its viewer's More > "Use as Wallpaper" sets it (shell/photos.mjs; the copy
  // lands in ~/.local/share/phone/wallpapers and shows first in this row from then on).
  const fromPhotos = tile("From Photos", "photos:");
  fromPhotos.onclick = () => { d.haptic("tick"); d.api("/api/navigate", { view: "app", app: "photos" }).catch(() => d.toast("Could not open Photos")); };
  strip.append(fromPhotos);

  const fill = (items) => {
    while (strip.children.length > 2) strip.lastChild.remove();     // keeps Theme and From Photos
    for (const w of items) {
      const b = d.el("button", "cz-wp");
      b.dataset.file = w.file;
      b.setAttribute("aria-label", w.name);
      const img = new Image();
      img.alt = ""; img.width = 68; img.height = 120; img.decoding = "async"; img.loading = "lazy"; img.draggable = false;
      img.src = w.thumb || w.url;
      b.append(img);
      b.onclick = () => {
        d.haptic("tick");
        const keep = wp() && wp().kind === "image" ? wp() : { dim: 0.15, blur: false };
        save(d, { wallpaper: { kind: "image", file: w.file, dim: keep.dim, blur: !!keep.blur }, livewall: null }, true);
        mark();
      };
      strip.append(b);
    }
    if (!items.length) strip.append(d.el("div", "cz-row dim", "No stock wallpapers yet"));
    mark();
  };
  if (wpList) fill(wpList);
  d.api("/api/wallpapers").then((r) => { wpList = Array.isArray(r.items) ? r.items : []; fill(wpList); }).catch(() => { if (!wpList) fill([]); });

  for (const c of COLORS) {
    const b = d.el("button", "cz-wp color");
    b.dataset.color = c.toLowerCase();
    b.setAttribute("aria-label", "Solid " + c);
    const i = d.el("i");
    i.style.background = c;
    b.append(i);
    b.onclick = () => { d.haptic("tick"); save(d, { wallpaper: { kind: "color", value: c }, livewall: null }, true); mark(); };
    colors.append(b);
  }
  for (const n of colors.children) { n.style.width = "calc(44px * var(--u))"; n.style.height = "calc(44px * var(--u))"; }

  // Dim and blur apply to image wallpapers.
  const dimRow = d.el("div", "cz-row");
  const dimVal = d.el("span", "mono-v", "0%");
  dimRow.append(d.el("span", "", "Dim"), dimVal);
  const slider = d.el("input", "st-slider");
  slider.type = "range"; slider.min = 0; slider.max = 60; slider.step = 5;
  let raf = 0, lastTick = -1;
  slider.oninput = () => {
    const v = Number(slider.value);
    dimVal.textContent = v + "%";
    if (Math.floor(v / 10) !== lastTick) { lastTick = Math.floor(v / 10); d.haptic("tick"); }
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { if (wp() && wp().kind === "image") applyAppearance({ wallpaper: { ...wp(), dim: v / 100 } }); });
  };
  slider.onchange = () => { if (wp() && wp().kind === "image") save(d, { wallpaper: { ...wp(), dim: Number(slider.value) / 100 } }, true); };
  const blurRow = d.el("div", "cz-row");
  const sw = d.el("button", "switch");
  sw.setAttribute("aria-pressed", "false");
  sw.onclick = () => {
    if (!wp() || wp().kind !== "image") return;
    const on = !sw.classList.contains("on");
    sw.classList.toggle("on", on);
    sw.setAttribute("aria-pressed", String(on));
    d.haptic("click");
    save(d, { wallpaper: { ...wp(), blur: on } }, true);
  };
  const lbl = d.el("div", "grow");
  lbl.append(d.el("span", "", "Blur home screen"), d.el("span", "dim", "The lock screen stays sharp"));
  blurRow.append(lbl, sw);
  opts.append(dimRow, slider, blurRow);

  const sync = () => {
    const w = wp();
    slider.value = w && w.kind === "image" ? Math.round((w.dim || 0) * 100) : 0;
    dimVal.textContent = slider.value + "%";
    const on = !!(w && w.kind === "image" && w.blur);
    sw.classList.toggle("on", on);
    sw.setAttribute("aria-pressed", String(on));
    syncLive();
    mark();
  };
  sync();
  box.refresh = sync;
  return box;
}

// Whole-wallpaper facts (harmony.js wallInfo), once per wallpaper: suggestWallpaper reads them. The theme cards that
// also drew from them were in the customize sheet, removed in #147.
let winfo = null;
function setWallInfo(i) { winfo = i || null; }

// Picking a theme that does not suit the current wallpaper: the Agents page still adapts (harmony.js),
// and if the theme names a stock wallpaper of its own (index.json "wallpaper") a small row offers it.
// card: the theme card that was tapped; the row goes right under its row of cards (a full-width row
// inside a wrapping grid, or under a scrolling strip). d: {api, el, haptic, toast}.
export function suggestWallpaper(d, t, card) {
  for (const x of document.querySelectorAll(".tsuggest")) x.remove();
  const w = current.wallpaper;
  if (!t || !t.wallpaper || !card || !card.parentElement || !w || !winfo) return;
  if (w.kind === "image" && w.file === t.wallpaper) return;
  if (fitScore(t, winfo) >= SUITS) return;
  const show = (items) => {
    const it = items.find((x) => x.file === t.wallpaper);
    if (!it) return;
    const row = d.el("div", "tsuggest");
    const img = new Image();
    img.alt = ""; img.decoding = "async"; img.src = it.thumb || it.url;
    const txt = d.el("div", "grow");
    txt.append(d.el("span", "", t.name + " was made for " + it.name), d.el("span", "dim", "Your wallpaper stays unless you switch"));
    const use = d.el("button", "st-btn primary", "Use it");
    const keep = d.el("button", "st-btn link", "Keep mine");
    use.onclick = () => { d.haptic("tick"); save(d, { wallpaper: { kind: "image", file: it.file, dim: 0, blur: false }, livewall: null }, true); row.remove(); };
    keep.onclick = () => { d.haptic("tick"); row.remove(); };
    const btns = d.el("div", "tsg-btns");
    btns.append(keep, use);
    row.append(img, txt, btns);
    const box = card.parentElement;
    if (getComputedStyle(box).display === "grid") {
      let last = card;
      for (let n = card.nextElementSibling; n && n.offsetTop === card.offsetTop; n = n.nextElementSibling) last = n;
      row.style.gridColumn = "1 / -1";
      last.after(row);
    } else box.after(row);
    if (row.scrollIntoView) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  if (wpList) show(wpList);
  else d.api("/api/wallpapers").then((r) => { wpList = Array.isArray(r.items) ? r.items : []; show(wpList); }).catch(() => {});
}

