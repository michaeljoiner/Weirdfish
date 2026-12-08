// Pure helpers (no DOM, testable with node) for text and glass icon plates that sit on the wallpaper.
// A "region" is {mean, lo, hi}: linear luminance (0..1) of the wallpaper behind it, with the dim layer already
// counted in; lo and hi are the 15th and 85th percentile (a bright speck behind white text is what hurts).

const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const gam = (y) => (y <= 0.0031308 ? y * 12.92 : 1.055 * Math.pow(y, 1 / 2.4) - 0.055);
export const cr = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const WHITE = 1, INK = 0.0056;       // luminance of #fff and of the dark text #111
export const MIN = 4.5;

// Label text over a region: colour, text shadow and the contrast that results. Pixel's rule (owner 2026-11-08: "the white
// dropshadow doesn't look good, how does pixel do it"): dark text only where it reads bare, with no shadow at all;
// everywhere else white text with a dark shadow, heavier as the region gets brighter or busier. Never a light glow.
// The shadow darkens what is directly behind the glyphs, so the contrast is worked out against the region's worst
// pixel after it (s = share of the shadow, in sRGB space).
export function labelStyle(r) {
  // dark where the region is light on the whole and its darker part still gives 3:1 (a few dark leaves under a label
  // on a light sky made the 4.5:1 test pick white at 1.7:1 against the sky, harness 2026-11-08)
  const darkBare = cr(INK, r.lo);
  if (r.mean >= 0.179 && darkBare >= 3) return { color: "#111111", shadow: "none", worst: darkBare, light: false };
  return whiteLabel(r);
}
function whiteLabel(r) {
  const worstBare = cr(WHITE, r.hi);
  const a = worstBare >= 7 ? 0.22 : worstBare >= MIN ? 0.38 : 0.85;
  const v = gam(r.hi) * (1 - a * 0.6);
  const worst = Math.max(cr(WHITE, lin(v)), worstBare);
  const shadow = a >= 0.8
    ? `0 0 2px rgba(0,0,0,${a}), 0 0 5px rgba(0,0,0,${a}), 0 1px 3px rgba(0,0,0,${a})`
    : `0 1px 2px rgba(0,0,0,${a}), 0 0 3px rgba(0,0,0,${(a * 0.7).toFixed(2)})`;
  return { color: "#ffffff", shadow, worst, light: true };
}

// The Home screen's app names, all at once: one text colour for every name (owner, 8.2 walk: The New York Times sat on a
// bright patch and was the one black name among white ones). Dark only when every name reads dark bare; otherwise
// all white, each with the shadow its own region needs, so each still gets its contrast.
export function labelStyles(regions) {
  const each = regions.map(labelStyle);
  return each.every((s) => !s.light) ? each : each.map((s, i) => (s.light ? s : whiteLabel(regions[i])));
}

// Glass icon plate: how much to darken (tone "dark", white glyph) or lighten (tone "light", dark glyph) the frosted
// wallpaper under one icon so the glyph keeps MIN contrast. Returns the overlay alpha, 0.18 to 0.75.
export function glassAlpha(r, tone) {
  const glyphY = tone === "dark" ? 0.93 : 0.025;
  const base = tone === "dark" ? r.hi : r.lo;
  const v0 = gam(base);
  let a = 0.18;
  for (; a < 0.75; a += 0.03) {
    const v = tone === "dark" ? v0 * (1 - a) : v0 + (1 - v0) * a;
    if (cr(glyphY, lin(v)) >= MIN + 0.3) break;
  }
  return Math.min(0.75, a);
}

// Frosted widget plate (Liquid Glass on, style.css html[data-glass] .hw): the blurred wallpaper under a layer of the theme's
// --surface at alpha a. Returns the smallest a, 0.30 (the look on a dark wallpaper) to 0.88, that gives the card's text
// (textY, the theme's --text) MIN contrast and its dim lines (the text at 74%, style.css) 3:1 against the plate. A
// bright wallpaper behind a dark theme's white text needed this: 1.0 to 2.7:1 at a fixed 0.30 (issue #910).
// The plate is blurred, so the region's mean counts as much as its worst 15 percent. The targets carry a margin (measured
// on the harness wallpaper: the model said 4.5:1, the render gave 4.05:1).
export function plateTint(r, textY, surfY) {
  const light = textY > surfY;
  const base = light ? (r.mean + r.hi) / 2 : (r.mean + r.lo) / 2;
  const w = gam(base), s = gam(surfY), t = gam(textY);
  let a = 0.30;
  for (; a < 0.88; a += 0.02) {
    const p = w * (1 - a) + s * a, d = t * 0.74 + p * 0.26;
    if (cr(textY, lin(p)) >= MIN + 0.5 && cr(lin(d), lin(p)) >= 3.4) break;     // margin: a coloured plate mixes darker than a grey of its luminance
  }
  return Math.min(0.88, a);
}

// Region stats from a luminance grid (Float32Array w*h, row major) over the box x0,y0,x1,y1 in grid cells.
export function regionStats(grid, w, h, x0, y0, x1, y1) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(w, Math.max(x0 + 1, Math.ceil(x1))); y1 = Math.min(h, Math.max(y0 + 1, Math.ceil(y1)));
  const list = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) list.push(grid[y * w + x]);
  if (!list.length) return { mean: 0, lo: 0, hi: 0 };
  list.sort((p, q) => p - q);
  const n = list.length;
  return { mean: list.reduce((s, v) => s + v, 0) / n, lo: list[Math.floor(n * 0.15)], hi: list[Math.min(n - 1, Math.floor(n * 0.85))] };
}
