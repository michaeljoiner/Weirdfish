// Harmony: a fixed theme over the owner's wallpaper.
//
// Theme files define opaque surfaces made for the theme's own background. Over a picked wallpaper
// those read as blocks pasted on a picture (Bloomberg's black and amber on a blue star field). The
// Agents page is the one page whose cards sit on the wallpaper, so there the surfaces become glass:
// the theme's own surface colours, translucent, so the wallpaper's hue shows through while the
// theme keeps its text, accent, radii and font. Per region of the page (header and agent chips,
// thread list, composer) the opacity is picked from the wallpaper itself:
//   * a floor by mode (dark glass 0.62, light glass 0.72) raised by how busy the region is;
//   * raised again until --text reaches 7:1 against the worst 10 percent of the region;
//   * dim text, labels and the accent are then pushed in OKLCH lightness (hue and chroma kept)
//     until they pass 4.5:1 (3:1 for the accent) on that glass.
// The result goes on the page elements as inline custom properties (--surface, --card, --border,
// --text-dim ...), so only the Agents page changes; apps, sheets and trays keep the theme as designed.
// Cost: one 20x44 sample per wallpaper (cached), a few ms of math per wallpaper or theme change,
// nothing while idle (no timers, no listeners besides the stylesheet load event in customize.js).

import { wallCopy } from "./wallcopy.js";

const GW = 20, GH = 44;                  // sample grid: the screen's aspect (360x804), cover fit
const grids = new Map();                 // wallpaper key -> Uint8ClampedArray (RGBA, GW*GH), once each
const SET = new Map();                   // element -> names of the properties we set on it

// ---------- colour math ----------
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const gam = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
export const lum = (p) => 0.2126 * lin(p[0]) + 0.7152 * lin(p[1]) + 0.0722 * lin(p[2]);
export const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const mix = (s, w, a) => [s[0] * a + w[0] * (1 - a), s[1] * a + w[1] * (1 - a), s[2] * a + w[2] * (1 - a)];
const hex = (p) => "#" + p.slice(0, 3).map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
const rgba = (p, a) => "rgba(" + p.slice(0, 3).map((v) => Math.round(v)).join(", ") + ", " + (Math.round(a * 1000) / 1000) + ")";

function oklch(p) {
  const r = lin(p[0]), g = lin(p[1]), b = lin(p[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}
function fromOklch(L, C, h) {
  for (let c = C, i = 0; i < 30; i++, c *= 0.88) {
    const a = c * Math.cos((h * Math.PI) / 180), b = c * Math.sin((h * Math.PI) / 180);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const v = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
    if (v.every((x) => x >= -0.0005 && x <= 1.0005) || c < 0.002) return v.map((x) => gam(Math.min(1, Math.max(0, x))) * 255);
  }
  return [L * 255, L * 255, L * 255];
}

// Any CSS colour (hex, rgb(), rgba(), names) -> [r, g, b, a], through the canvas parser.
let cv = null;
export function parseColor(str) {
  if (!str || /var\(|color-mix/.test(str)) return null;
  cv = cv || document.createElement("canvas").getContext("2d");
  cv.fillStyle = "#010203";
  cv.fillStyle = String(str).trim();
  const v = cv.fillStyle;
  if (v === "#010203" && !/^#?010203$/i.test(String(str).trim())) return null;
  if (v[0] === "#") return [parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16), 1];
  const m = v.match(/[\d.]+/g);
  return m ? [+m[0], +m[1], +m[2], m[3] == null ? 1 : +m[3]] : null;
}

// ---------- the wallpaper sample (once per wallpaper) ----------

async function grid(wp) {
  const key = wp.kind === "color" ? "c:" + wp.value : "i:" + wp.file;
  if (grids.has(key)) return grids.get(key);
  const c = document.createElement("canvas");
  c.width = GW; c.height = GH;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  if (wp.kind === "color") { g.fillStyle = wp.value; g.fillRect(0, 0, GW, GH); }
  else {
    const img = await wallCopy("/api/wallpaper?file=" + encodeURIComponent(wp.file));   // the shared small copy
    // Two steps (4x, then 1x) so small bright details average out instead of being picked or skipped.
    const mid = document.createElement("canvas");
    mid.width = GW * 4; mid.height = GH * 4;
    const m = mid.getContext("2d");
    const s = Math.max(mid.width / img.naturalWidth, mid.height / img.naturalHeight);
    const w = img.naturalWidth * s, h = img.naturalHeight * s;
    m.imageSmoothingQuality = "high";
    m.drawImage(img, (mid.width - w) / 2, (mid.height - h) / 2, w, h);
    g.imageSmoothingQuality = "high";
    g.drawImage(mid, 0, 0, GW, GH);
  }
  const px = g.getImageData(0, 0, GW, GH).data;
  grids.set(key, px);
  return px;
}

// Pixels of the rows between y0 and y1 (fractions of the screen height), dim layer applied.
function region(px, y0, y1, dim) {
  const out = [], k = 1 - dim;
  for (let y = Math.floor(y0 * GH); y < Math.min(GH, Math.ceil(y1 * GH)); y++)
    for (let x = 0; x < GW; x++) { const i = (y * GW + x) * 4; out.push([px[i] * k, px[i + 1] * k, px[i + 2] * k]); }
  return out;
}

// How busy a region is: mean OKLab lightness step between neighbours, 0 (smooth) to 1 (a photo).
function busyness(px, y0, y1) {
  let s = 0, n = 0;
  const L = (x, y) => { const i = (y * GW + x) * 4; return oklch([px[i], px[i + 1], px[i + 2]]).L; };
  for (let y = Math.floor(y0 * GH); y < Math.min(GH - 1, Math.ceil(y1 * GH)); y++)
    for (let x = 0; x < GW - 1; x++) { const v = L(x, y); s += Math.abs(v - L(x + 1, y)) + Math.abs(v - L(x, y + 1)); n += 2; }
  return n ? Math.min(1, Math.max(0, (s / n - 0.006) / 0.035)) : 0;
}

// n pixels spread evenly over a region's luminance range, both ends included (the darkest and the
// brightest decide the worst case).
function spread(pxs, n = 49) {
  if (pxs.length <= n) return pxs;
  const s = pxs.map((p) => [lum(p), p]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (let i = 0; i < n; i++) out.push(s[Math.round((i / (n - 1)) * (s.length - 1))][1]);
  return out;
}

// Contrast of text t over glass S at opacity a, against the worst sample of the region (each sample
// is the mean of a block of the picture, so a lone star or speck does not count).
function worst(t, S, a, pxs) {
  let m = 99;
  for (const w of pxs) { const r = ratio(t, mix(S, w, a)); if (r < m) m = r; }
  return m;
}
const AA = 4.58, UI = 3.05;              // WCAG 4.5:1 text and 3:1 graphics, with room for rounding

// Push a colour's OKLCH lightness away from the glass until it passes min (hue and chroma kept).
function push(t, S, a, pxs, min, dark) {
  if (worst(t, S, a, pxs) >= min) return null;
  const o = oklch(t);
  for (let i = 1; i <= 60; i++) {
    const L = Math.min(1, Math.max(0, o.L + (dark ? 0.01 : -0.01) * i));
    const c = fromOklch(L, o.C, o.h);
    if (worst(c, S, a, pxs) >= min || L <= 0 || L >= 1) return c;
  }
  return dark ? [255, 255, 255] : [0, 0, 0];
}

// ---------- the step itself ----------
// Regions as fractions of the screen height (the Agents page runs edge to edge).
// apps: the app pages (folder tiles); lock: notification and media cards on the lock screen.
const REGIONS = { top: [0.06, 0.27], list: [0.27, 0.86], foot: [0.84, 1], apps: [0.08, 0.92], lock: [0.3, 0.9] };
const TEXTS = ["--text-dim", "--text-dim-2", "--text-dim-3", "--text-dim-4", "--text-dim-5", "--text-label"];
export let last = null;                  // the last result, for checks (window.phoneHarmony)

function themeVars() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => parseColor(cs.getPropertyValue(n));
  const T = { surface: v("--surface"), surface2: v("--surface-2"), surface3: v("--surface-3"), card: v("--card"), bg: v("--bg"),
    border: v("--border"), border2: v("--border-2"), text: v("--text"), accent: v("--accent"), accentText: v("--accent-text") };
  for (const n of TEXTS) T[n] = v(n);
  return T;
}

// The wallpaper's hue in a region: the OKLab mean (so a rainbow of colours averages to grey and
// tints nothing), returned as OKLCH lightness, chroma and hue.
function tone(pxs) {
  let L = 0, A = 0, B = 0;
  for (const p of pxs) { const o = oklch(p); L += o.L; A += o.C * Math.cos((o.h * Math.PI) / 180); B += o.C * Math.sin((o.h * Math.PI) / 180); }
  const n = Math.max(1, pxs.length);
  return { L: L / n, C: Math.hypot(A, B) / n, h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

// Tint a theme colour toward the wallpaper's hue, keeping its lightness. Neutral themes (Bloomberg,
// Graphite, Paper) take the hue fully at a low chroma; themes with their own colour (Synthwave's
// purple, Tron's cyan black) keep most of it. Mixed in OKLab, so two far hues pass through grey.
// The tint fades out when glass and picture are far apart in lightness: dark glass over a light warm
// picture would turn brown, while the picture's colour already shows through the glass a little.
const nearness = (S, w) => Math.min(1, Math.max(0, 1 - (Math.abs(oklch(S).L - w.L) - 0.3) / 0.35));
function tint(c, w, dark, near = 1) {
  if (!c) return c;
  const o = oklch(c);
  const k = near * Math.min(1, w.C / 0.05) * (1 - 0.7 * Math.min(1, o.C / 0.06));
  if (k <= 0.01) return c;
  const tc = dark ? Math.min(0.045, 0.014 + w.C * 0.3) : Math.min(0.022, 0.006 + w.C * 0.12);
  const ah = (h) => (h * Math.PI) / 180;
  const a0 = o.C * Math.cos(ah(o.h)), b0 = o.C * Math.sin(ah(o.h));
  const a1 = tc * Math.cos(ah(w.h)), b1 = tc * Math.sin(ah(w.h));
  const a = a0 + (a1 - a0) * k, b = b0 + (b1 - b0) * k;
  const out = fromOklch(o.L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360);
  out[3] = c[3];
  return out;
}

export function glassFor(T, px, name, dim) {
  const [y0, y1] = REGIONS[name];
  const all = region(px, y0, y1, dim);
  const dark = lum(T.bg || T.surface) < 0.2;
  const w = tone(all), m = mean(all);
  const pxs = spread(all);              // 49 samples across the region's range keep the loops below cheap
  const near = nearness(T.surface, w);
  const S = tint(T.surface, w, dark, near);
  const busy = busyness(px, y0, y1);
  // Floor: by mode, more on a busy picture, more when glass and picture are far apart in lightness
  // (white glass at 70 percent over black reads as grey, not as paper).
  const far = Math.abs(oklch(S).L - w.L);
  let a = (dark ? 0.62 : 0.72) + 0.26 * busy + 0.4 * Math.max(0, far - 0.3);
  const need = (t, min) => { let x = a; while (x < 0.96 && worst(t, S, x, pxs) < min) x += 0.02; return x; };
  a = Math.max(a, need(T.text, AA));                   // AA for the main text, always
  a = Math.max(a, Math.min(0.9, need(T.text, 7)));     // 7:1 where the glass can stay below 90 percent
  a = Math.min(0.96, a);
  const vars = {};
  vars["--surface"] = rgba(S, a);
  // The blur strips behind the header and the composer tint with --bg (style.css, agents full bleed):
  // the same wallpaper tint, so the band matches the cards instead of the theme's own page colour.
  if (T.bg && (name === "top" || name === "foot")) vars["--bg"] = hex(tint(T.bg, w, dark, near));
  vars["--card"] = rgba(tint(T.card || T.surface, w, dark, near), a);
  // Raised layers (selected chip, agent button, pressed row) stay a step stronger than the glass.
  if (T.surface2) vars["--surface-2"] = rgba(tint(T.surface2, w, dark, near), Math.min(0.97, a + 0.12));
  if (T.surface3) vars["--surface-3"] = rgba(tint(T.surface3, w, dark, near), Math.min(0.97, a + 0.1));
  // Hairlines: the theme's own colour, a little stronger than the glass so the edge holds on any picture.
  // (Themes whose hairlines are translucent already, like Tron's, keep them.)
  for (const [n, c] of [["--border", T.border], ["--border-2", T.border2]]) if (c && c[3] === 1) vars[n] = rgba(tint(c, w, dark, near), Math.min(1, Math.max(0.55, a + 0.08)));
  // Main text, dim text and labels: 4.5:1 on the glass (the theme's colour when it already passes).
  const pushed = [];
  for (const n of ["--text", ...TEXTS]) {
    const t = n === "--text" ? T.text : T[n];
    if (!t) continue;
    const c = push(t, S, a, pxs, AA, dark);
    if (c) { vars[n] = hex(c); pushed.push(n); }
  }
  // Accent as an outline or icon on the glass: 3:1.
  if (T.accent) {
    const c = push(T.accent, S, a, pxs, UI, dark);
    if (c) {
      vars["--accent"] = hex(c); pushed.push("--accent");
      if (T.accentText && ratio(c, T.accentText) < 4.5) vars["--accent-text"] = ratio(c, [0, 0, 0]) >= ratio(c, [255, 255, 255]) ? "#000000" : "#FFFFFF";
    }
  }
  const comp = mix(S, m, a);
  // A soft shadow when the glass and the picture are close in tone, so cards do not melt into it.
  const sep = ratio(comp, m);
  vars["--glass-shadow"] = sep >= 1.35 ? "0 0 0 0 transparent" : dark ? "inset 0 1px 0 rgba(255, 255, 255, 0.06)" : "0 1px 2px rgba(0, 0, 0, 0.08), 0 6px 18px rgba(0, 0, 0, 0.1)";
  const minText = Math.min(...["--text", ...TEXTS].map((n) => (vars[n] ? hexRgb(vars[n]) : n === "--text" ? T.text : T[n])).filter(Boolean).map((t) => worst(t, S, a, pxs)));
  return { vars, a: Math.round(a * 100) / 100, busy: Math.round(busy * 100) / 100, tint: hex(S), pushed, minText: Math.round(minText * 100) / 100 };
}

function mean(pxs) {
  const s = [0, 0, 0];
  for (const p of pxs) { s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; }
  return s.map((v) => v / Math.max(1, pxs.length));
}

function setVars(el, vars) {
  if (!el) return;
  const old = SET.get(el) || [];
  for (const n of old) if (!(n in vars) || vars[n] == null) el.style.removeProperty(n);
  const now = [];
  for (const [n, v] of Object.entries(vars)) if (v != null) { el.style.setProperty(n, v); now.push(n); }
  SET.set(el, now);
}

export function clearHarmony() {
  for (const el of [...SET.keys()]) setVars(el, {});
  document.documentElement.removeAttribute("data-harmony");
  last = null;
}

let token = 0;
// wp: the current wallpaper ({kind:"image", file, dim} or {kind:"color", value}) or null.
export async function harmonize(wp) {
  const my = ++token;
  if (!wp || (wp.kind !== "image" && wp.kind !== "color")) { clearHarmony(); return null; }
  const t0 = performance.now();
  let px = null;
  try { px = await grid(wp); } catch (e) { px = null; }
  if (my !== token) return null;
  if (!px) { clearHarmony(); return null; }
  const t1 = performance.now();
  const T = themeVars();
  if (!T.surface || !T.text) { clearHarmony(); return null; }
  const dim = wp.kind === "image" ? Math.min(0.6, Math.max(0, Number(wp.dim) || 0)) : 0;
  const top = glassFor(T, px, "top", dim), list = glassFor(T, px, "list", dim), foot = glassFor(T, px, "foot", dim);
  // top/list/foot are measured for the status readout only: the home Agents page they tinted is gone (#164).
  // App pages: only the surfaces (folder tiles, icon plates); their text sits on the wallpaper (--on-wall).
  const apps = glassFor(T, px, "apps", dim), lock = glassFor(T, px, "lock", dim);
  const only = (v, names) => Object.fromEntries(names.filter((n) => v[n]).map((n) => [n, v[n]]));
  setVars(document.getElementById("track"), only(apps.vars, ["--surface", "--surface-2", "--card", "--border", "--border-2"]));
  // The lock screen shows notifications and the media card on the same picture.
  setVars(document.getElementById("lock"), lock.vars);
  document.documentElement.setAttribute("data-harmony", "on");
  last = { ms: Math.round((performance.now() - t1) * 10) / 10, sampleMs: Math.round((t1 - t0) * 10) / 10,
    top: { a: top.a, busy: top.busy, tint: top.tint, min: top.minText, pushed: top.pushed },
    list: { a: list.a, busy: list.busy, tint: list.tint, min: list.minText, pushed: list.pushed },
    foot: { a: foot.a, busy: foot.busy, tint: foot.tint, min: foot.minText, pushed: foot.pushed },
    lock: { a: lock.a, min: lock.minText }, apps: { a: apps.a } };
  return last;
}
if (typeof window !== "undefined") window.phoneHarmony = () => last;

// ---------- picker helpers ----------
// Whole-wallpaper facts for the theme picker: mean OKLab lightness, its hue and chroma, busyness.
// wallInfo(wp) samples once (the same cached grid); infoFromGrid is pure, for tests in node.
export function infoFromGrid(px, dim = 0) {
  const pxs = region(px, 0, 1, dim);
  return { ...tone(pxs), busy: busyness(px, 0.06, 1), pxs: quantiles(region(px, REGIONS.list[0], REGIONS.list[1], dim)) };
}
export async function wallInfo(wp) {
  if (!wp || (wp.kind !== "image" && wp.kind !== "color")) return null;
  try {
    const px = await grid(wp);
    return px ? infoFromGrid(px, wp.kind === "image" ? Math.min(0.6, Math.max(0, Number(wp.dim) || 0)) : 0) : null;
  } catch (e) { return null; }
}
const quantiles = (pxs) => spread(pxs, 24);     // enough for a preview estimate
const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || "").trim()); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(1) : null; };

// How well a theme (an index.json entry: mode, bg, surface, accent) suits a wallpaper, 0 to 1.
// Mode counts most (a dark theme on a dark picture); then hue: a theme with its own colour suits a
// wallpaper of the same hue family or its complement; neutral themes and grey pictures suit anything.
export function fitScore(t, info) {
  if (!t || !info) return 0;
  const dark = t.mode !== "light";
  const cl = (x) => Math.min(1, Math.max(0, x));
  const mode = dark ? cl((0.8 - info.L) / 0.25) : cl((info.L - 0.52) / 0.25);
  const sur = hexRgb(t.surface), acc = hexRgb(t.accent);
  const so = sur ? oklch(sur) : { C: 0 }, ao = acc ? oklch(acc) : { C: 0 };
  const own = so.C > 0.025 ? so.h : ao.C > 0.06 ? ao.h : null;
  let hue = 0.8;
  if (own != null && info.C > 0.03) {
    const d = Math.min(Math.abs(own - info.h), 360 - Math.abs(own - info.h));
    hue = d < 40 ? 1 : d < 75 ? 0.75 : d > 140 ? 0.6 : 0.35;
  }
  return Math.round((0.6 * mode + 0.4 * hue) * 100) / 100;
}
export const SUITS = 0.85;

// The glass a theme card would show over this wallpaper: {glass: css colour, text, accent}.
export function previewGlass(t, info) {
  const S0 = hexRgb(t.surface), text = hexRgb(t.text);
  if (!S0 || !text || !info) return null;
  const dark = t.mode !== "light";
  const S = tint(S0, info, dark, nearness(S0, info));
  let a = (dark ? 0.62 : 0.72) + 0.26 * info.busy + 0.4 * Math.max(0, Math.abs(oklch(S).L - info.L) - 0.3);
  while (a < 0.96 && worst(text, S, a, info.pxs) < AA) a += 0.02;
  return { glass: rgba(S, Math.min(0.96, a)), text: t.text, accent: t.accent };
}
