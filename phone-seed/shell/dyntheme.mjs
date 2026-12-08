// "From wallpaper" theme: a Material You style palette made from the current wallpaper.
//
// derive(wallpaper, pref) -> { vars, css, preview, key, mode } or null (no wallpaper).
//   * the wallpaper is decoded ONCE by ImageMagick to 48x48 raw RGB (niced), the seed colors are
//     cached in ~/.local/share/phone/dyn-cache.json keyed by file name, size and mtime;
//   * seeds are the strongest hue clusters (population times chroma), not the average;
//   * tones are built in OKLCH (perceptual lightness), gamut clipped, and every text pair is
//     pushed until it passes WCAG AA (4.5:1) on the surfaces it sits on (7:1 for --text);
//   * nothing runs between wallpaper changes: no timers, no watchers.
// Pure functions are exported for tests (node -e).

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { STATE_DIR, PHONE_DIR } from "./util.mjs";

const CACHE = path.join(STATE_DIR, "dyn-cache.json");
const WALL_DIRS = [path.join(STATE_DIR, "wallpapers"), path.join(PHONE_DIR, "theme/wallpapers")];
const N = 48;

// ---- color math (sRGB <-> OKLab, WCAG) --------------------------------------
const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

export function rgbToOklch(r, g, b) {
  const lr = toLin(r / 255), lg = toLin(g / 255), lb = toLin(b / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

function oklchToLin(L, C, h) {
  const a = C * Math.cos((h * Math.PI) / 180), b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}
const inGamut = (v) => v.every((x) => x >= -0.0005 && x <= 1.0005);
const clamp01 = (x) => Math.min(1, Math.max(0, x));

// Hex for an OKLCH color; chroma is reduced until it fits the sRGB gamut.
export function hexOf(L, C, h) {
  let c = C, v = oklchToLin(L, c, h);
  for (let i = 0; i < 24 && !inGamut(v); i++) { c *= 0.9; v = oklchToLin(L, c, h); }
  if (!inGamut(v)) v = oklchToLin(L, 0, h);
  return "#" + v.map((x) => Math.round(toGam(clamp01(x)) * 255).toString(16).padStart(2, "0")).join("");
}

const lumOf = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * toLin(((n >> 16) & 255) / 255) + 0.7152 * toLin(((n >> 8) & 255) / 255) + 0.0722 * toLin((n & 255) / 255);
};
export function contrast(a, b) {
  const x = lumOf(a), y = lumOf(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Move L away from the backgrounds (up on dark, down on light) until `min` is met on every one.
function toneFor(h, C, L0, bgs, min, up) {
  let L = L0, hex = hexOf(L, C, h);
  for (let i = 0; i < 90 && bgs.some((b) => contrast(hex, b) < min); i++) {
    L = clamp01(L + (up ? 0.01 : -0.01));
    hex = hexOf(L, C, h);
  }
  return hex;
}

// ---- seed colors from raw RGB pixels ----------------------------------------
// Returns { seeds: [{h, C, L}, ...] (1 to 3, strongest first), lum, chroma } from an RGB buffer.
export function seedsFromRGB(buf) {
  const BINS = 24, bins = Array.from({ length: BINS }, () => ({ w: 0, x: 0, y: 0, C: 0, L: 0 }));
  let lsum = 0, csum = 0, n = 0;
  for (let i = 0; i + 2 < buf.length; i += 3) {
    const p = rgbToOklch(buf[i], buf[i + 1], buf[i + 2]);
    lsum += lumOf("#" + [buf[i], buf[i + 1], buf[i + 2]].map((x) => x.toString(16).padStart(2, "0")).join(""));
    csum += p.C; n++;
    if (p.C < 0.03 || p.L < 0.15 || p.L > 0.97) continue;       // grays, near black and near white carry no hue
    const w = 1 + Math.min(p.C, 0.2) * 20;
    const k = bins[Math.floor(p.h / (360 / BINS)) % BINS];
    const r = (p.h * Math.PI) / 180;
    k.w += w; k.x += w * Math.cos(r); k.y += w * Math.sin(r); k.C += w * p.C; k.L += w * p.L;
  }
  const lum = n ? lsum / n : 0.1, chroma = n ? csum / n : 0;
  const ranked = bins.filter((k) => k.w > 0).map((k) => ({ ...k, score: k.w * (k.C / k.w + 0.04) })).sort((a, b) => b.score - a.score);
  const seeds = [];
  for (const k of ranked) {
    const h = ((Math.atan2(k.y, k.x) * 180) / Math.PI + 360) % 360;
    if (seeds.some((s) => Math.min(Math.abs(s.h - h), 360 - Math.abs(s.h - h)) < 45)) continue;
    if (seeds.length && k.w < ranked[0].w * 0.12) continue;
    seeds.push({ h, C: k.C / k.w, L: k.L / k.w });
    if (seeds.length === 3) break;
  }
  if (!seeds.length) seeds.push({ h: 255, C: 0, L: 0.5 });   // a gray wallpaper: a neutral palette
  return { seeds, lum, chroma };
}

// ---- decoding (once per wallpaper) ------------------------------------------
function readCache() { try { return JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch { return {}; } }
function writeCache(c) {
  const keys = Object.keys(c);
  if (keys.length > 40) for (const k of keys.slice(0, keys.length - 40)) delete c[k];
  try { fs.writeFileSync(CACHE, JSON.stringify(c)); } catch { /* the cache is optional */ }
}

function findWall(file) {
  const f = path.basename(String(file || ""));
  for (const d of WALL_DIRS) {
    const p = path.join(d, f);
    try { const st = fs.statSync(p); if (st.isFile()) return { p, st }; } catch { /* next */ }
  }
  return null;
}

function decode(file) {
  return new Promise((resolve) => {
    execFile("nice", ["-n", "15", "convert", file + "[0]", "-define", "jpeg:size=192x192", "-resize", `${N}x${N}!`, "-colorspace", "sRGB", "-depth", "8", "rgb:-"],
      { encoding: "buffer", maxBuffer: 1 << 20, timeout: 20000 }, (err, out) => resolve(err || !out || out.length < N * N * 3 ? null : out));
  });
}

export function wallKey(wp) {
  if (!wp) return "none";
  if (wp.kind === "color") return "color:" + wp.value;
  const w = findWall(wp.file);
  return w ? `${wp.file}:${w.st.size}:${Math.round(w.st.mtimeMs)}` : "missing:" + wp.file;
}

async function seedsFor(wp) {
  if (wp.kind === "color") {
    const n = parseInt(wp.value.slice(1), 16);
    return seedsFromRGB(Buffer.from([(n >> 16) & 255, (n >> 8) & 255, n & 255]));
  }
  const key = wallKey(wp), cache = readCache();
  if (cache[key]) return cache[key];
  const w = findWall(wp.file);
  if (!w) return null;
  const buf = await decode(w.p);
  if (!buf) return null;
  const r = seedsFromRGB(buf);
  cache[key] = r;
  writeCache(cache);
  return r;
}

// ---- palette ------------------------------------------------------------------
// mode: "dark" or "light". Returns the CSS variables as an object.
export function palette(s, mode) {
  const dark = mode !== "light";
  const [p, p2 = p] = s.seeds;
  const h = p.h, h2 = p2.h;
  const neutral = p.C < 0.03;
  const ac = neutral ? 0.025 : Math.min(0.15, Math.max(0.1, p.C * 1.1));     // accent chroma
  const sc = neutral ? 0.006 : 0.016;                                         // surface chroma
  const v = {};
  if (dark) {
    v["--bg"] = hexOf(0.15, sc, h);
    v["--bg-outer"] = hexOf(0.12, sc, h);
    v["--card"] = hexOf(0.185, sc, h);
    v["--surface"] = hexOf(0.215, sc, h);
    v["--surface-2"] = hexOf(0.26, sc * 1.1, h);
    v["--surface-3"] = hexOf(0.3, sc * 1.1, h);
    v["--border"] = hexOf(0.3, sc * 1.2, h);
    v["--border-2"] = hexOf(0.35, sc * 1.2, h);
    v["--track"] = hexOf(0.3, sc * 1.2, h);
    v["--dot-off"] = hexOf(0.4, sc, h);
  } else {
    v["--bg"] = hexOf(0.965, sc * 0.7, h);
    v["--bg-outer"] = hexOf(0.93, sc * 0.7, h);
    v["--card"] = hexOf(0.99, sc * 0.3, h);
    v["--surface"] = hexOf(0.99, sc * 0.3, h);
    v["--surface-2"] = hexOf(0.925, sc * 0.9, h);
    v["--surface-3"] = hexOf(0.99, sc * 0.3, h);
    v["--border"] = hexOf(0.88, sc, h);
    v["--border-2"] = hexOf(0.8, sc, h);
    v["--track"] = hexOf(0.89, sc, h);
    v["--dot-off"] = hexOf(0.84, sc, h);
    // Light like the fixed light themes: white switch knobs and segment thumbs (style.css, settings.js)
    v["--seg-thumb"] = "var(--surface)";
  }
  // The worst surfaces text can sit on.
  const bgs = [v["--bg"], v["--card"], v["--surface"], v["--surface-2"], v["--surface-3"]];
  const tc = neutral ? 0.004 : 0.012;
  const up = dark;           // text gets lighter on dark, darker on light
  const t = (L, min) => toneFor(h, tc, L, bgs, min, up);
  if (dark) {
    v["--text"] = t(0.94, 7);
    v["--text-dim"] = t(0.72, 4.5); v["--text-dim-2"] = t(0.78, 4.5); v["--text-dim-3"] = t(0.71, 4.5);
    v["--text-dim-4"] = t(0.7, 4.5); v["--text-dim-5"] = t(0.7, 4.5); v["--text-label"] = t(0.84, 4.5);
  } else {
    v["--text"] = t(0.22, 7);
    v["--text-dim"] = t(0.5, 4.5); v["--text-dim-2"] = t(0.44, 4.5); v["--text-dim-3"] = t(0.49, 4.5);
    v["--text-dim-4"] = t(0.5, 4.5); v["--text-dim-5"] = t(0.5, 4.5); v["--text-label"] = t(0.34, 4.5);
  }
  // Accent: 4.5:1 on the page and cards too, so accent text and icons stay readable.
  v["--accent"] = toneFor(h, ac, dark ? 0.82 : 0.5, [v["--bg"], v["--card"], v["--surface-2"]], 4.5, up);
  v["--accent-text"] = toneFor(h, 0.03, dark ? 0.2 : 0.99, [v["--accent"]], 7, !up);
  if (contrast(v["--accent-text"], v["--accent"]) < 4.5) v["--accent-text"] = dark ? "#000000" : "#ffffff";
  // Status colors keep their meaning; only the tone follows the mode.
  v["--danger"] = toneFor(25, 0.17, dark ? 0.75 : 0.5, bgs, 4.5, up);
  v["--ok"] = toneFor(150, 0.15, dark ? 0.78 : 0.48, bgs, 4.5, up);
  v["--tile-from"] = hexOf(dark ? 0.31 : 0.995, neutral ? 0.006 : 0.03, h);
  v["--tile-to"] = hexOf(dark ? 0.2 : 0.925, neutral ? 0.006 : 0.02, h2);
  v["--tile-border"] = dark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.08)";
  return v;
}

const seedHex = (x) => hexOf(0.7, Math.max(0.05, x.C), x.h);

// "auto" follows the wallpaper: dark unless it is bright overall.
export const autoMode = (s) => (s.lum > 0.3 ? "light" : "dark");

// derive(wp, pref): pref is "auto", "dark" or "light". null when there is nothing to derive from.
export async function derive(wp, pref = "dark") {
  if (!wp || (wp.kind !== "image" && wp.kind !== "color")) return null;
  const s = await seedsFor(wp);
  if (!s) return null;
  const mode = pref === "auto" ? autoMode(s) : pref === "light" ? "light" : "dark";
  const vars = palette(s, mode);
  const css = "/* phone:dyn */ :root{" + Object.entries(vars).map(([k, x]) => `${k}:${x}`).join(";") + "} /* /phone:dyn */";
  return {
    mode, vars, css, key: wallKey(wp) + "|" + mode,
    preview: { bg: vars["--bg"], surface: vars["--surface-2"], text: vars["--text"], accent: vars["--accent"], seeds: s.seeds.map(seedHex) },
  };
}
