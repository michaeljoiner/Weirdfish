// Clock tints taken from the wallpaper (board #43, the lock screen editor's Colour row; lockTint "wall" uses the first).
// Pure: pixels in, "#rrggbb" out, no DOM, so node tests it (shell/test/lockpalette.test.mjs).
//
// The wallpaper's colours are binned by hue in OKLCH (12 bins of 30 degrees, each pixel weighted by its chroma, greys
// left out); the strongest bins become tints at a lightness that reads on that wallpaper: light pastel on a dark or mid
// wallpaper (the lock's text is white there), deep on a bright one. The chroma is kept modest, as iOS's lock tints,
// so a tinted clock still looks like type and not a sticker. A grey wallpaper gives no tints (the editor then offers
// only the stock white and the theme's accent).

const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const gam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

export function rgbToOklch(r, g, b) {
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(a, bb);
  let H = (Math.atan2(bb, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H };
}

// OKLCH to sRGB [0..1] each, or null when out of gamut.
function oklchToRgb(L, C, H) {
  const h = (H * Math.PI) / 180, a = C * Math.cos(h), b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  if (rgb.some((v) => v < -0.0005 || v > 1.0005)) return null;
  return rgb.map((v) => Math.min(1, Math.max(0, gam(v))));
}

// The colour at L and H with the most chroma up to C that sRGB can show.
export function oklchHex(L, C, H) {
  for (let c = C; c >= 0; c -= 0.005) {
    const rgb = oklchToRgb(L, c, H);
    if (rgb) return "#" + rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
  }
  const v = Math.round(gam(Math.min(1, Math.max(0, L ** 3))) * 255).toString(16).padStart(2, "0");
  return "#" + v + v + v;
}

// px: RGBA bytes (a canvas's getImageData().data, any size). Returns {tints: ["#rrggbb", ...] strongest first (up to
// max), bright: the wallpaper is light where the clock sits (the tints are deep then)}. With o.width (pixels per row)
// "where the clock sits" is the top 40% of the picture, else the whole of it.
export function paletteOf(px, max = 5, o = {}) {
  const bins = Array.from({ length: 12 }, () => ({ w: 0, x: 0, y: 0, c: 0 }));
  const width = o.width > 0 ? o.width : 0, rows = width ? Math.floor(px.length / 4 / width) : 0;
  let n = 0, sumL = 0, nTop = 0, sumTop = 0;
  for (let i = 0; i + 3 < px.length; i += 4) {
    if (px[i + 3] < 128) continue;
    const o = rgbToOklch(px[i], px[i + 1], px[i + 2]);
    n++; sumL += o.L;
    if (width && Math.floor(i / 4 / width) < rows * 0.4) { nTop++; sumTop += o.L; }
    if (o.C < 0.035 || o.L < 0.12 || o.L > 0.97) continue;          // greys, near black and near white say nothing
    const bin = bins[Math.floor(o.H / 30) % 12], w = o.C;
    bin.w += w; bin.c += o.C * w;
    bin.x += Math.cos((o.H * Math.PI) / 180) * w; bin.y += Math.sin((o.H * Math.PI) / 180) * w;
  }
  const bright = nTop > 0 ? sumTop / nTop > 0.66 : n > 0 && sumL / n > 0.72;
  const total = bins.reduce((s, b) => s + b.w, 0);
  if (!n || total / n < 0.004) return { tints: [], bright };       // a grey or near-grey wallpaper
  const ranked = bins.filter((b) => b.w > total * 0.04).sort((a, b) => b.w - a.w);
  const tints = [], hues = [];
  for (const b of ranked) {
    let H = (Math.atan2(b.y, b.x) * 180) / Math.PI;
    if (H < 0) H += 360;
    if (hues.some((h) => Math.min(Math.abs(h - H), 360 - Math.abs(h - H)) < 24)) continue;
    hues.push(H);
    const meanC = b.c / b.w;
    const C = Math.min(0.13, Math.max(0.06, meanC * 0.9));
    tints.push(bright ? oklchHex(0.42, C, H) : oklchHex(0.87, C * 0.75, H));
    if (tints.length >= max) break;
  }
  // One more look at the strongest hue, the other way (a pale tint has a richer sibling, a deep one a paler), so a
  // single-colour wallpaper still offers a choice.
  if (tints.length && tints.length < max) {
    const H = hues[0];
    tints.push(bright ? oklchHex(0.3, 0.09, H) : oklchHex(0.78, 0.14, H));
  }
  return { tints, bright };
}
