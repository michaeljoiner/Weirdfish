// Icon styles, the way iOS 18 does Tinted and Dark icons (docs/ICONS.md "Icon styles").
//
// tinted(base, style, tone, tint) -> path of a cached 256 px PNG made from a full-bleed 256 px base icon
// (a stock icon, or the output of iconplate.mjs "color"). The result is full-bleed too: the shell clips it.
//   style "tinted"  iOS Tinted: the icon becomes a luminance mask in the tint colour on a dark plate (tone
//                   "dark") or a light one (tone "light"); the glyph keeps its inner shading. The page picks
//                   the tone from the theme (light theme: light plates).
//   style "dark"    iOS Dark: the plate goes dark, the glyph keeps its own colours (lifted if it would not
//                   stand out). Tone is not used.
//   style "glass"   the glyph alone on a transparent plate; the page paints the wallpaper plate under it.
// The old Android-like "themed" style was folded into "tinted" on 2026-11-18 (owner: Themed and Tinted looked
// alike); norm() still takes it and answers with tinted.
// How: the plate is modelled from the four corner patches (bilinear in OKLab), the glyph is whatever differs
// from it (alpha by colour distance), then plate and glyph are repainted in the chosen tones. Icons with no
// clear plate (photos, full-bleed multicolour art) or with a glyph that covers nearly everything are
// grayscale-tinted whole (levels stretched), never flattened to one colour.
// The result is checked: contrast of glyph against plate (WCAG ratio of median luminances; for plate-less
// icons the 90th against the 10th percentile). Below MIN_RATIO the glyph tone is pushed until it passes.
// Cached in ~/.cache/phone-icons, key = base file + style + tone + tint. Nothing runs per render.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { PLATE_DIR } from "./iconplate.mjs";

const VERSION = "t5";
const N = 256;
const FLAT = 0.05, RING = 0.04;
const GLYPH = 0.58, GLYPH_MIN = 0.46, GLYPH_MAX = 0.70;
export const MIN_RATIO = 3;
export const STYLES = ["tinted", "dark", "glass"];

// ---- colour math -------------------------------------------------------------
const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);

function toLab(r, g, b) {
  const lr = toLin(r / 255), lg = toLin(g / 255), lb = toLin(b / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function labLin(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
const fits = (v) => v[0] >= -0.001 && v[0] <= 1.001 && v[1] >= -0.001 && v[1] <= 1.001 && v[2] >= -0.001 && v[2] <= 1.001;
// OKLab (L, a, b) to sRGB bytes; chroma is reduced until it fits the gamut.
function fromLab(L, a, b) {
  L = clamp(L, 0, 1);
  let v = labLin(L, a, b);
  for (let i = 0; i < 14 && !fits(v); i++) { a *= 0.85; b *= 0.85; v = labLin(L, a, b); }
  return [Math.round(toGam(clamp(v[0])) * 255), Math.round(toGam(clamp(v[1])) * 255), Math.round(toGam(clamp(v[2])) * 255)];
}
const fromLch = (L, C, h) => fromLab(L, C * Math.cos(h), C * Math.sin(h));
const lumRGB = (c) => 0.2126 * toLin(c[0] / 255) + 0.7152 * toLin(c[1] / 255) + 0.0722 * toLin(c[2] / 255);
export const ratio = (y1, y2) => (Math.max(y1, y2) + 0.05) / (Math.min(y1, y2) + 0.05);
const median = (arr) => { if (!arr.length) return 0; const s = Float64Array.from(arr).sort(); return s[s.length >> 1]; };
const pct = (arr, p) => { const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const smooth = (x, a, b) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };

export function parseTint(t) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(t || ""));
  const n = m ? parseInt(m[1], 16) : 0x6ea8ff;
  const [L, a, b] = toLab((n >> 16) & 255, (n >> 8) & 255, n & 255);
  return { C: Math.hypot(a, b), h: Math.atan2(b, a) };
}

// ---- analysis ------------------------------------------------------------------
// raw: N*N*4 RGBA bytes. Returns { lab: Float32Array(N*N*3), alpha, bg: Float32Array(N*N*3) | null, a: Float32Array(N*N) }.
function analyse(raw) {
  const n = N * N;
  const lab = new Float32Array(n * 3), alpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    alpha[i] = raw[o + 3] / 255;
    const l = toLab(raw[o], raw[o + 1], raw[o + 2]);
    lab[i * 3] = l[0]; lab[i * 3 + 1] = l[1]; lab[i * 3 + 2] = l[2];
  }
  // Plate model: the colour along the four edges (a few px in, median-filtered so a glyph touching the edge
  // does not count), blended inwards as a Coons patch. Follows vertical, diagonal and top-centre highlight plates.
  const IN = 4, W = 5, R = 12;
  const edge = (get) => {   // get(t, k) -> pixel index at position t along the edge, k px in
    const raw = [];
    for (let t = 0; t < N; t++) {
      const ch = [[], [], []];
      for (let k = IN; k < IN + W; k++) {
        const i = get(t, k);
        if (alpha[i] < 0.9) continue;
        for (let c = 0; c < 3; c++) ch[c].push(lab[i * 3 + c]);
      }
      raw.push(ch[0].length ? [median(ch[0]), median(ch[1]), median(ch[2])] : null);
    }
    const out = [];
    let dev = 0, cnt = 0;
    for (let t = 0; t < N; t++) {
      const win = [[], [], []];
      for (let u = Math.max(0, t - R); u <= Math.min(N - 1, t + R); u++) if (raw[u]) for (let c = 0; c < 3; c++) win[c].push(raw[u][c]);
      if (!win[0].length) return null;
      const m = [median(win[0]), median(win[1]), median(win[2])];
      out.push(m);
      if (raw[t]) { dev += Math.hypot(raw[t][0] - m[0], raw[t][1] - m[1], raw[t][2] - m[2]); cnt++; }
    }
    return { prof: out, dev: dev / Math.max(1, cnt) };
  };
  const top = edge((t, k) => k * N + t), bottom = edge((t, k) => (N - 1 - k) * N + t);
  const left = edge((t, k) => t * N + k), right = edge((t, k) => t * N + (N - 1 - k));
  if (!top || !bottom || !left || !right) return { lab, alpha, bg: null, a: null };
  const flat = Math.max(top.dev, bottom.dev, left.dev, right.dev) < FLAT;
  if (process.env.ICDEBUG) console.error("edge dev", [top, bottom, left, right].map((e) => e.dev.toFixed(3)).join(" "));
  const T = top.prof, B = bottom.prof, Lf = left.prof, Rt = right.prof;
  const cr = (k, a1, a2) => (a1[k] + a2[k]) / 2;
  const c00 = [0, 1, 2].map((k) => cr(k, T[0], Lf[0])), c10 = [0, 1, 2].map((k) => cr(k, T[N - 1], Rt[0]));
  const c01 = [0, 1, 2].map((k) => cr(k, B[0], Lf[N - 1])), c11 = [0, 1, 2].map((k) => cr(k, B[N - 1], Rt[N - 1]));
  const bg = new Float32Array(n * 3);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / (N - 1), v = y / (N - 1), i = (y * N + x) * 3;
    for (let k = 0; k < 3; k++) {
      const bil = (c00[k] * (1 - u) + c10[k] * u) * (1 - v) + (c01[k] * (1 - u) + c11[k] * u) * v;
      bg[i + k] = (1 - v) * T[x][k] + v * B[x][k] + (1 - u) * Lf[y][k] + u * Rt[y][k] - bil;
    }
    bg[i] = clamp(bg[i]);
  }
  // Distance of every pixel from the plate model; alpha from it, scaled by how strong the glyph is.
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let dd = Math.hypot(lab[i * 3] - bg[i * 3], lab[i * 3 + 1] - bg[i * 3 + 1], lab[i * 3 + 2] - bg[i * 3 + 2]);
    if (alpha[i] < 1) dd *= alpha[i];
    d[i] = dd;
  }
  const s = clamp(pct(d, 0.97) / 0.22, 0.4, 1);
  const a = new Float32Array(n);
  let cov = 0;
  for (let i = 0; i < n; i++) { a[i] = smooth(d[i], 0.05 * s, 0.15 * s); if (a[i] > 0.5) cov++; }
  cov /= n;
  // A real plate leaves a margin: the ring 10 to 30 px in from the edge holds (almost) no glyph. Art that runs to
  // the edge (maps, photos, illustrations) is not a glyph on a plate.
  let ring = 0, ringN = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const m = Math.min(x, y, N - 1 - x, N - 1 - y);
    if (m >= 10 && m < 30) { ringN++; if (a[y * N + x] > 0.5) ring++; }
  }
  ring /= ringN;
  if (process.env.ICDEBUG) console.error("ring", ring.toFixed(3));
  const ok = flat && cov > 0.012 && cov < 0.8 && ring < RING;
  return { lab, alpha, bg: ok ? bg : null, a: ok ? a : null, cov, flat, ring };
}

// ---- tones -----------------------------------------------------------------------
// Per style and tone: plate LCH (chroma as a share of the tint's, with a floor), glyph LCH, shading amplitude,
// and the ramp used for plate-less icons.
const TONES = {
  "tinted:light": { plate: [0.95, 0.2, 0.015], glyph: [0.36, 0.85, 0.07], shade: 0.2, ramp: [0.26, 0.96] },
  // glass: no plate (the page paints a frosted wallpaper plate under the glyph); ramp is for plate-less icons
  "glass:light": { glyph: [0.26, 0.5, 0.03], shade: 0.07, ramp: [0.04, 0.72] },
  "glass:dark": { glyph: [0.97, 0.15, 0.01], shade: 0.05, ramp: [0.28, 0.99] },
  "tinted:dark": { plate: [0.15, 0.15, 0.012], glyph: [0.82, 0.85, 0.07], shade: 0.2, ramp: [0.12, 0.88] },
};

function rampLUT(tint, lo, hi, cs) {
  const lut = [];
  for (let i = 0; i < 256; i++) {
    const t = i / 255, L = lo + (hi - lo) * t;
    lut.push(fromLch(L, Math.max(0.02, tint.C * cs) * (0.55 + 0.45 * Math.sin(Math.PI * clamp(t * 0.9 + 0.1))), tint.h));
  }
  return lut;
}

// RGBA raw (N*N*4) -> { rgb: Buffer(N*N*3), report }
export function tintRaw(raw, style, tone, tintHex) {
  const A = analyse(raw);
  const n = N * N, out = Buffer.alloc(n * 3);
  const tint = parseTint(tintHex);
  const key = style + ":" + tone;
  const cfg = TONES[key];
  const report = { plate: !!A.bg, cov: A.cov == null ? null : +A.cov.toFixed(3) };
  const put = (i, c) => { out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2]; };

  if (!A.bg) {
    // No clear plate: grayscale (luminance) the whole icon. Levels are stretched (3rd to 97th percentile); when
    // the result is still flat (most of the icon one tone) the mapping moves towards histogram equalisation
    // until the 90th and 10th percentile luminances are MIN_RATIO + 0.5 apart.
    const Ls = new Float32Array(n);
    for (let i = 0; i < n; i++) Ls[i] = A.lab[i * 3];
    const lo = pct(Ls, 0.03), hi = pct(Ls, 0.97), span = Math.max(hi - lo, 0.001);
    const cdf = new Float32Array(1024);
    for (let i = 0; i < n; i++) cdf[Math.min(1023, Math.floor(clamp(Ls[i]) * 1024))]++;
    for (let i = 1; i < 1024; i++) cdf[i] += cdf[i - 1];
    for (let i = 0; i < 1024; i++) cdf[i] /= n;
    const flatImg = hi - lo < 0.08;
    const lut = style === "dark" ? null : rampLUT(tint, cfg.ramp[0], cfg.ramp[1], style === "tinted" ? 1 : 0.9);
    const ys = new Float32Array(n);
    for (const eq of [0, 0.3, 0.6, 0.85, 1]) {
      for (let i = 0; i < n; i++) {
        const lin = flatImg ? 0.5 : clamp((Ls[i] - lo) / span);
        const t = lin * (1 - eq) + cdf[Math.min(1023, Math.floor(clamp(Ls[i]) * 1024))] * eq;
        if (style === "dark") {
          // keep the icon's colours, dimmed; the lightness follows the same curve
          const L = 0.06 + 0.8 * (flatImg ? Ls[i] : t) * 0.9 + 0.8 * (1 - 0.9) * Ls[i];
          const k = Ls[i] > 0.01 ? L / Ls[i] : 1;
          put(i, fromLab(L, A.lab[i * 3 + 1] * Math.min(k, 1) * 0.95, A.lab[i * 3 + 2] * Math.min(k, 1) * 0.95));
        } else put(i, lut[Math.round(t * 255)]);
        ys[i] = lumRGB([out[i * 3], out[i * 3 + 1], out[i * 3 + 2]]);
      }
      if (flatImg || ratio(pct(ys, 0.9), pct(ys, 0.1)) >= MIN_RATIO + 0.5) break;
    }
    report.ratio = +ratio(pct(ys, 0.9), pct(ys, 0.1)).toFixed(2);
    return { rgb: out, report };
  }

  // Plate + glyph.
  let { lab, bg, a } = A;
  // Feather the mask (3x3 blur of alpha) so the split leaves no hard fringe or halo.
  {
    const b2 = new Float32Array(n);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      let t = 0, w = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
        const k = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
        t += a[yy * N + xx] * k; w += k;
      }
      b2[y * N + x] = t / w;
    }
    a = b2;
  }
  // Optical size: scale the glyph about the centre so its box is about GLYPH of the plate (iOS and Android
  // both keep the symbol near 55 to 62 percent of the tile). Only when it is clearly off.
  {
    let x0 = N, y0 = N, x1 = -1, y1 = -1;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (a[y * N + x] > 0.5) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const side = Math.max(x1 - x0, y1 - y0) / N;
    report.glyph = +side.toFixed(2);
    if (side > 0.05 && (side < GLYPH_MIN || side > GLYPH_MAX)) {
      const sc = clamp(GLYPH / side, 0.8, 1.35), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, c0 = (N - 1) / 2;
      const lab2 = new Float32Array(n * 3), a2 = new Float32Array(n);
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const fx = cx + (x - c0) / sc, fy = cy + (y - c0) / sc;   // glyph centre stays where it was, glyph grows or shrinks around it
        const o = y * N + x;
        if (fx < 0 || fy < 0 || fx > N - 1 || fy > N - 1) { a2[o] = 0; for (let k = 0; k < 3; k++) lab2[o * 3 + k] = bg[o * 3 + k]; continue; }
        const ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy, ix1 = Math.min(N - 1, ix + 1), iy1 = Math.min(N - 1, iy + 1);
        const w = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty], idx = [iy * N + ix, iy * N + ix1, iy1 * N + ix, iy1 * N + ix1];
        let av = 0; for (let j = 0; j < 4; j++) av += w[j] * a[idx[j]];
        a2[o] = av;
        for (let k = 0; k < 3; k++) { let v = 0; for (let j = 0; j < 4; j++) v += w[j] * lab[idx[j] * 3 + k]; lab2[o * 3 + k] = v; }
      }
      lab = lab2; a = a2; report.scaled = +sc.toFixed(2);
    }
  }
  // Glyph statistics (pixels that are clearly glyph) for shading and for the dark style.
  const gL = [];
  for (let i = 0; i < n; i++) if (a[i] > 0.7) gL.push(lab[i * 3]);
  const gMean = gL.length ? gL.reduce((s, v) => s + v, 0) / gL.length : 0.5;
  let gDev = 0;
  for (const v of gL) gDev += Math.abs(v - gMean);
  gDev = Math.max(0.05, gDev / Math.max(1, gL.length));
  const bgMedL = median(Array.from({ length: n }, (_, i) => (a[i] < 0.1 ? bg[i * 3] : NaN)).filter((v) => v === v));

  if (style === "glass") {
    // Glyph only, on a transparent plate: flat tone with a little of the original shading, alpha = the glyph mask.
    const [gLt, gC, gFloor] = cfg.glyph;
    const lutG = [];
    for (let i = 0; i < 256; i++) lutG.push(fromLch(gLt + cfg.shade * ((i / 255) * 2 - 1), Math.max(gFloor, tint.C * gC), tint.h));
    const al = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const sh = clamp(0.5 + (lab[i * 3] - gMean) / (4 * gDev));
      put(i, lutG[Math.round(sh * 255)]);
      al[i] = Math.round(clamp(a[i] * 1.15 - 0.03) * 255);
    }
    report.ratio = +ratio(lumRGB(lutG[128]), tone === "dark" ? 0.12 : 0.55).toFixed(2);   // against the plate the page builds
    return { rgb: out, alpha: al, report };
  }
  if (style === "dark") {
    const flipDark = gMean < bgMedL - 0.02;   // glyph darker than its plate: lighten it
    // Plate: dark, same hue, gradient kept.
    const platePix = (i) => {
      const L = bg[i * 3], ca = bg[i * 3 + 1], cb = bg[i * 3 + 2];
      const Ln = 0.13 + 0.17 * clamp(L);
      return [Ln, ca * 0.75, cb * 0.75];
    };
    // Glyph tone shift (L) so the median glyph pixel clears MIN_RATIO + margin against the plate.
    const plateY = lumRGB(fromLab(...platePix(Math.floor(n / 2) + N / 2)));
    const glyphL = (L) => (flipDark ? 1 - L : L);
    const colorOf = (i, dL) => {
      const L = glyphL(lab[i * 3]) + dL;
      const k = flipDark ? 1 : 1;
      return fromLab(L, lab[i * 3 + 1] * k, lab[i * 3 + 2] * k);
    };
    const medianGlyphY = (dL) => {
      const ys = [];
      for (let i = 0; i < n; i += 3) if (a[i] > 0.7) ys.push(lumRGB(colorOf(i, dL)));
      return median(ys);
    };
    let dL = 0;
    for (let it = 0; it < 40 && ratio(medianGlyphY(dL), plateY) < MIN_RATIO + 0.4; it++) dL += 0.02;
    for (let i = 0; i < n; i++) {
      const pc = fromLab(...platePix(i));
      if (a[i] < 0.02) { put(i, pc); continue; }
      const gc = a[i] > 0.98 ? colorOf(i, dL) : (() => { const c = colorOf(i, dL); return [0, 1, 2].map((k) => Math.round(pc[k] * (1 - a[i]) + c[k] * a[i])); })();
      put(i, gc);
    }
  } else {
    const [pL, pC, pFloor] = cfg.plate, [gLt, gC, gFloor] = cfg.glyph;
    const pCh = Math.max(pFloor, tint.C * pC), gCh = Math.max(gFloor, tint.C * gC);
    const glyphLight = gLt > pL;
    // Push the glyph tone until the contrast holds (it does by construction; this is the guard).
    let gTone = gLt;
    const plateY = lumRGB(fromLch(pL, pCh, tint.h));
    for (let it = 0; it < 60 && ratio(lumRGB(fromLch(gTone, gCh, tint.h)), plateY) < MIN_RATIO + 0.5; it++) gTone += glyphLight ? 0.01 : -0.01;
    const lut = [];
    for (let i = 0; i < 256; i++) {
      const L = gTone + cfg.shade * ((i / 255) * 2 - 1);
      lut.push(fromLch(L, gCh, tint.h));
    }
    for (let i = 0; i < n; i++) {
      const y = (i / N) | 0;
      const pc = fromLch(pL + (0.5 - y / N) * 0.03, pCh, tint.h);
      if (a[i] < 0.02) { put(i, pc); continue; }
      const sh = clamp(0.5 + (lab[i * 3] - gMean) / (4 * gDev));
      const gc = lut[Math.round(sh * 255)];
      if (a[i] > 0.98) put(i, gc);
      else put(i, [0, 1, 2].map((k) => Math.round(pc[k] * (1 - a[i]) + gc[k] * a[i])));
    }
  }
  // Report: median luminance of plate pixels against glyph pixels in the OUTPUT.
  const py = [], gy = [];
  for (let i = 0; i < n; i += 2) {
    const y = lumRGB([out[i * 3], out[i * 3 + 1], out[i * 3 + 2]]);
    if (a[i] < 0.05) py.push(y); else if (a[i] > 0.9) gy.push(y);
  }
  report.ratio = +ratio(median(gy), median(py)).toFixed(2);
  return { rgb: out, report };
}

// ---- files -----------------------------------------------------------------------
const run = (cmd, args, input) => new Promise((resolve, reject) => {
  const p = execFile("nice", ["-n", "10", cmd, ...args], { encoding: "buffer", maxBuffer: 16 << 20, timeout: 20000 },
    (err, out) => err ? reject(err) : resolve(out));
  p.stdin.end(input || undefined);
});

export async function decode(file) {
  return run("magick", [file + "[0]", "-background", "none", "-alpha", "set", "-filter", "Lanczos", "-resize", N + "x" + N + "!", "-unsharp", "0x0.6+0.6+0.02", "-depth", "8", "rgba:-"]);
}
export const encode = (rgb, alpha) => {
  if (!alpha) return run("magick", ["-size", N + "x" + N, "-depth", "8", "rgb:-", "png24:-"], rgb);
  const buf = Buffer.alloc(N * N * 4);
  for (let i = 0; i < N * N; i++) { buf[i * 4] = rgb[i * 3]; buf[i * 4 + 1] = rgb[i * 3 + 1]; buf[i * 4 + 2] = rgb[i * 3 + 2]; buf[i * 4 + 3] = alpha[i]; }
  return run("magick", ["-size", N + "x" + N, "-depth", "8", "rgba:-", "png32:-"], buf);
};

export async function render(file, style, tone, tint) {
  const raw = await decode(file);
  if (raw.length !== N * N * 4) throw new Error("bad decode");
  const r = tintRaw(raw, style, tone, tint);
  return { png: await encode(r.rgb, r.alpha), report: r.report };
}

let chain = Promise.resolve();
const queued = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };
const inflight = new Map();

export const norm = (style, tone, tint) => {
  if (style === "themed") style = "tinted";      // old urls and settings (2026-11-18)
  if (!STYLES.includes(style)) return null;
  const t = /^#?([0-9a-f]{6})$/i.exec(String(tint || ""));
  return { style, tone: tone === "light" ? "light" : "dark", tint: t ? t[1].toLowerCase() : "6ea8ff" };
};

export function cachedPath(base, v) {
  let st;
  try { st = fs.statSync(base); } catch { return null; }
  const key = crypto.createHash("md5").update([VERSION, base, st.mtimeMs, st.size, v.style, v.tone, v.tint].join("|")).digest("hex").slice(0, 20);
  return path.join(PLATE_DIR, "t-" + v.style + "-" + v.tone + "-" + key + ".png");
}

// Cached tinted PNG for a base icon file, made the first time. null when it cannot be made (caller serves the base).
export function tinted(base, style, tone, tint) {
  const v = norm(style, tone, tint);
  if (!v) return Promise.resolve(null);
  const file = cachedPath(base, v);
  if (!file) return Promise.resolve(null);
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (inflight.has(file)) return inflight.get(file);
  const job = queued(async () => {
    fs.mkdirSync(PLATE_DIR, { recursive: true });
    try {
      const { png } = await render(base, v.style, v.tone, v.tint);
      const tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, png);
      fs.renameSync(tmp, file);
      return file;
    } catch { return null; }
  }).finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}
