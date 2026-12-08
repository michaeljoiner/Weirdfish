// Frosted glass notification cards on the lock screen that stay readable on any wallpaper (issue #849, the
// owner's "Glass, but it must work for ANY background with proper contrast"). The look follows the OS glass level
// (Settings > Appearance > Glass, /api/appearance "glass"): more glass = clearer and blurrier cards. Under that, each
// card gets the least tint that keeps its text at WCAG 4.5:1 against the worst part of the wallpaper behind it (its
// darkest 15% for dark text on white glass, its brightest 15% for white text on dark glass, mixed with the mean since
// the blur spreads it). The clock and the lines with it are judged at 3:1 (large) and 4.5:1 with no box behind them
// (the owner, 2026-11-05: "No solid backgrounds. Handle contrast like Android/iOS do"): see solveLock below.
//
// wallGrid(img or {color}, dim, vw, vh) -> luminance grid of the wallpaper as drawn (background-size: cover, centred).
// fitCards(cards, grid, glass) and solveLock/applyFit write CSS variables; nothing runs while the screen is still.

const GW = 36, GH = 80;                 // grid cells over the viewport (portrait)
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const gam = (y) => (y <= 0.0031308 ? y * 12.92 : 1.055 * Math.pow(y, 1 / 2.4) - 0.055);
export const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const cr = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
// Blend in gamma space (what the compositor does with an alpha plate over a picture), back to luminance.
const over = (bgY, plateY, a) => lin(255 * (gam(bgY) * (1 - a) + gam(plateY) * a));

// The grid keeps, per cell, the mean and also the darkest and brightest pixel at one sample per CSS pixel (the owner,
// 2026-11-04: "not good on the stripes or checkerboard"): an averaged cell hid single bright stars and thin stripes,
// and the worst case under the glyphs is what decides. One full-size read per wallpaper change (vw x vh samples).
const LIN = new Float32Array(256).map((_, i) => lin(i));
// OKLab (Ottosson), for the wallpaper's tint: Material You and iOS take the clock's colour from the wallpaper.
function oklab(r, g, b) {
  r = LIN[r]; g = LIN[g]; b = LIN[b];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b),
    s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
    .map((v) => Math.round(255 * gam(Math.min(1, Math.max(0, v)))));
}
export function wallGrid(src, dim, vw, vh) {
  const n = GW * GH, grid = new Float32Array(n), gmin = new Float32Array(n), gmax = new Float32Array(n);
  if (!src || src.color != null) {
    const y = (src && src.color != null ? src.color : 0.02) * (1 - (dim || 0));
    grid.fill(y); gmin.fill(y); gmax.fill(y);
    return { grid, gmin, gmax, w: GW, h: GH, vw, vh };
  }
  const FW = Math.max(GW, Math.round(vw)), FH = Math.max(GH, Math.round(vh));
  const c = document.createElement("canvas");
  c.width = FW; c.height = FH;
  const g = c.getContext("2d", { willReadFrequently: true });
  // cover: scale so the image fills the viewport, centred
  const s = Math.max(FW / src.naturalWidth, FH / src.naturalHeight);
  const dw = src.naturalWidth * s, dh = src.naturalHeight * s;
  g.drawImage(src, (FW - dw) / 2, (FH - dh) / 2, dw, dh);
  const px = g.getImageData(0, 0, FW, FH).data;
  gmin.fill(1); gmax.fill(0);
  const sum = new Float64Array(n), cnt = new Uint32Array(n);
  let ta = 0, tb = 0, tc = 0, tn = 0;
  for (let y = 0; y < FH; y++) {
    const row = Math.min(GH - 1, Math.floor((y * GH) / FH)) * GW;
    for (let x = 0; x < FW; x++) {
      const i = (y * FW + x) * 4, k = row + Math.min(GW - 1, Math.floor((x * GW) / FW));
      const v = 0.2126 * LIN[px[i]] + 0.7152 * LIN[px[i + 1]] + 0.0722 * LIN[px[i + 2]];
      sum[k] += v; cnt[k]++;
      if (v < gmin[k]) gmin[k] = v;
      if (v > gmax[k]) gmax[k] = v;
      if (!(x & 3) && !(y & 3)) {                  // the tint: chroma-weighted mean hue (OKLab), 1 in 16 pixels
        const o = oklab(px[i], px[i + 1], px[i + 2]), c = Math.hypot(o[1], o[2]);
        ta += o[1] * c; tb += o[2] * c; tc += c; tn++;
      }
    }
  }
  for (let k = 0; k < n; k++) {
    grid[k] = cnt[k] ? sum[k] / cnt[k] : 0;
    if (dim) { grid[k] = over(grid[k], 0, dim); gmin[k] = over(gmin[k], 0, dim); gmax[k] = over(gmax[k], 0, dim); }
  }
  const tint = tn && tc ? { a: ta / tc, b: tb / tc, c: tc / tn } : null;
  const half = halfPx(px, FW, FH, dim);
  // id: the wallpaper as drawn, for the veil level kept across lock screens (lock.js veilHint)
  let h = 0;
  for (let k = 0; k < n; k++) h = (h * 31 + Math.round(grid[k] * 4095) + Math.round(gmax[k] * 255)) | 0;
  return { grid, gmin, gmax, w: GW, h: GH, vw, vh, px: half.px, fw: half.w, fh: half.h, tint, id: FW + "x" + FH + ":" + (h >>> 0).toString(36) };
}
// The pixels the veil works on: the wallpaper as drawn (the owner's dim included: the veil blurs what is on screen),
// at half the CSS size each way (#130, #169: the veil at one sample per CSS px cost about 1 s of main thread on the
// phone at a lock start on a busy wallpaper, under the first swipe). The veil is soft and its canvas is stretched to
// the viewport, so the quarter of the samples does not show; the grid's own min and max stay at full size.
function halfPx(px, FW, FH, dim) {
  const w = Math.ceil(FW / 2), h = Math.ceil(FH / 2), o = new Uint8ClampedArray(w * h * 4), k = 1 - (dim || 0);
  for (let y = 0; y < h; y++) {
    const y0 = 2 * y, y1 = Math.min(FH - 1, y0 + 1);
    for (let x = 0; x < w; x++) {
      const x0 = 2 * x, x1 = Math.min(FW - 1, x0 + 1), a = (y0 * FW + x0) * 4, b = (y0 * FW + x1) * 4, c = (y1 * FW + x0) * 4, d = (y1 * FW + x1) * 4, j = (y * w + x) * 4;
      o[j] = (px[a] + px[b] + px[c] + px[d]) * 0.25 * k;
      o[j + 1] = (px[a + 1] + px[b + 1] + px[c + 1] + px[d + 1]) * 0.25 * k;
      o[j + 2] = (px[a + 2] + px[b + 2] + px[c + 2] + px[d + 2]) * 0.25 * k;
      o[j + 3] = 255;
    }
  }
  return { px: o, w, h };
}

function region(W, r, q = 0.05) {
  const x0 = Math.max(0, Math.floor((r.left / W.vw) * W.w)), x1 = Math.min(W.w, Math.ceil((r.right / W.vw) * W.w));
  const y0 = Math.max(0, Math.floor((r.top / W.vh) * W.h)), y1 = Math.min(W.h, Math.ceil((r.bottom / W.vh) * W.h));
  const v = [];
  let mn = 1, mx = 0;
  for (let y = y0; y < Math.max(y1, y0 + 1); y++) for (let x = x0; x < Math.max(x1, x0 + 1); x++) {
    const k = y * W.w + x;
    v.push(W.grid[k]);
    if (W.gmin[k] < mn) mn = W.gmin[k];
    if (W.gmax[k] > mx) mx = W.gmax[k];
  }
  v.sort((a, b) => a - b);
  const n = v.length || 1;
  // min and max are the true darkest and brightest pixels under the box; lo and hi the cells' means (5% and 95%)
  return { mean: v.reduce((s, x) => s + x, 0) / n, lo: v[Math.floor(n * q)] || 0, hi: v[Math.min(n - 1, Math.floor(n * (1 - q)))] || 0, min: v.length ? mn : 0, max: v.length ? mx : 0 };
}

// The glass level (0 to 100) sets the look: how clear (base tint) and how blurred. 0 is solid cards, no blur.
export function glassLook(level) {
  const k = Math.max(0, Math.min(100, Number(level) || 0)) / 100;
  if (!k) return { base: 0.96, blur: 0, sat: 1 };       // glass off: solid cards
  return { base: 0.46 - 0.30 * k, blur: Math.round(6 + 22 * k), sat: 1 + 0.5 * k };
}

const WHITE = 1, INK = lin(0x16), SMOKE = lin(0x12);
// One card: either white glass with ink text or smoked glass with white text, whichever needs less tint; the tint is
// the least (from the glass level's base up) at which the text, and its dimmer second line (88%), reach 4.5:1 against
// the worst 5% of the wallpaper behind the card (the blur is not counted on: a busy picture with big shapes, a checker
// or stripes, keeps its extremes through a 20 px blur). Measured on renders, docs/SECURITY.md has nothing to do here:
// port/tmp/passcode/lookpass/contrast.json.
function need(worst, plate, text, base) {
  for (let a = base; a <= 1.0001; a += 0.02) {
    const p = over(worst, plate, a);
    // min and max are true pixels now (wallGrid), so only a small margin: antialiasing and the phone's 2.4x pixels
    if (cr(text, p) >= 4.9 && cr(over(p, text, 0.88), p) >= 4.7) return a;
  }
  return null;
}
export function cardFit(reg, look, force) {
  // A busy picture (a checker, stripes, a high-contrast photo) shows through clear glass as a pattern behind the text
  // even when the contrast holds: the tint goes up until what is left of it is calm (the spread between the darkest
  // and brightest 5% times what the tint lets through stays under 0.16 in display units), and the blur goes up too.
  const busy = Math.max(0, gam(reg.hi) - gam(reg.lo));
  const calm = busy > 0.16 ? 1 - 0.16 / busy : 0;
  const base = Math.max(look.base, calm);
  const aLight = need(reg.min, WHITE, INK, base);     // white glass: the darkest pixel is the risk
  const aDark = need(reg.max, SMOKE, WHITE, base);    // smoked glass: the brightest one is
  let darkText;
  if (force != null) darkText = force === "light" ? aLight != null || aDark == null : !(aDark != null || aLight == null);
  else if (aLight == null && aDark == null) darkText = gam(reg.mean) > 0.5;
  else if (aLight == null) darkText = false;
  else if (aDark == null) darkText = true;
  else darkText = aLight < aDark || (aLight === aDark && gam(reg.mean) > 0.5);
  const a = Math.min(1, (darkText ? aLight : aDark) ?? 1);
  const plate = darkText ? WHITE : SMOKE, text = darkText ? INK : WHITE;
  const p = over(darkText ? reg.min : reg.max, plate, a);
  const contrast = cr(text, p);
  return { darkText, a, contrast, shadow: contrast < 4.5, busy };
}

export function fitCards(cards, W, level) {
  const look = glassLook(level);
  const out = [];
  const regs = cards.map((c) => { const r = c.getBoundingClientRect(); return r.width ? region(W, r) : null; });
  // one family for all the cards (white glass or smoked) when both work for each: a white card under a dark one read
  // as two looks (round 4, where the veil fades out between two cards); the one that needs less tint at its worst card
  let force = null;
  const fits = regs.map((g) => g && cardFit(g, look));
  if (fits.some((f) => f && f.darkText) && fits.some((f) => f && !f.darkText)) {
    const worst = (fam) => Math.max(...regs.map((g) => (g ? cardFit(g, look, fam) : null)).filter(Boolean).map((f) => (f.contrast >= 4.5 ? f.a : 9)));
    const wl = worst("light"), wd = worst("dark");
    if (Math.min(wl, wd) < 9) force = wl <= wd ? "light" : "dark";
  }
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    if (!regs[i]) continue;
    const f = cardFit(regs[i], look, force);
    c.style.setProperty("--ln-bg", f.darkText ? `rgba(255,255,255,${f.a.toFixed(2)})` : `rgba(18,18,18,${f.a.toFixed(2)})`);
    c.style.setProperty("--ln-fg", f.darkText ? "#161616" : "#ffffff");
    c.style.setProperty("--ln-fg2", f.darkText ? "rgba(22,22,22,0.88)" : "rgba(255,255,255,0.88)");
    c.style.setProperty("--ln-blur", (look.blur ? look.blur + Math.round(16 * Math.min(1, f.busy)) : 0) + "px");
    c.style.setProperty("--ln-sat", String(look.sat));
    c.classList.toggle("ln-dark", !f.darkText);
    c.classList.toggle("ln-shadow", f.shadow);
    c.dataset.contrast = f.contrast.toFixed(2);
    out.push(f);
  }
  return out;
}

// Text straight on the wallpaper: the clock (large, 3:1), the date, weather, status bar, charge line and hint (4.5:1),
// judged on the WORST pixel under each box (a checker or thin stripes put black and white under every stroke). No box
// behind any of it (the owner, 2026-11-05: "No solid backgrounds. Handle contrast like Android/iOS do instead of just
// adding a big blobby bg"). The ways the phones do it, in the order used here:
//  1. The colour comes from the wallpaper: light or dark by the worst pixel, as a soft tint of the wallpaper's own hue
//     (Material You's clock, iOS's adaptive clock) when that tint reads as well as plain white or ink, else plain.
//  2. A soft, wide, low-opacity shadow that follows the letterforms (text-shadow; drop-shadow for the status icons,
//     the outline style and the analog hands), dark under light text, a faint glow under dark text. Its strength is
//     the least that reaches the target; it is modelled here as darkening (or lifting) the worst pixel by `k * s`
//     (k: how much of the shadow lands next to a stroke; measured on renders, port/tmp/passcode/lookpass/g4).
//  3. Where 1 and 2 cannot reach the target (busy patterns, bright highlights), a veil: the wallpaper itself, blurred
//     and dimmed, full width, from the screen edge down past the text and fading out (iOS's top vignette), never a
//     shape around text. Drawn once into a canvas (no per-frame blur on the GPU). veil() below.
//  4. Heavier weights for the thin styles where the wallpaper is busy (.fit-heavy, clocks.css).
// solveLock() decides without touching the page; applyFit() writes the CSS variables.

const MARGIN = 1.08;                   // the true worst pixel is known (wallGrid); a little for antialiasing
const SMAX = 0.55, GMAX = 0.4;         // the strongest shadow and glow allowed ("low-opacity")
const K = { clock: 0.3, text: 0.2, icons: 0 };   // share of the shadow's opacity that lands on the pixels next to a stroke
// (icons: the status bar's shadow is a drop-shadow filter; not counted on, so colour and the veil carry it alone)

// The wallpaper's tint as a light colour (for light text) or a dark one, or null for a grey wallpaper.
export function tintOf(W, light) {
  const t = W && W.tint;
  if (!t || t.c < 0.025) return null;
  const h = Math.atan2(t.b, t.a), c = light ? Math.min(0.045, 0.3 * t.c + 0.01) : Math.min(0.06, 0.4 * t.c + 0.012);
  const rgb = fromOklab(light ? 0.955 : 0.3, c * Math.cos(h), c * Math.sin(h));
  return { css: "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join(""), y: lum(rgb[0], rgb[1], rgb[2]) };
}
const PLAIN = { light: { css: "#ffffff", y: 1 }, dark: { css: "#161616", y: INK } };

// One line of text in one family (light text with a dark shadow, or dark text with a light glow): the least shadow
// that reaches min against the worst pixel, preferring the wallpaper's tint at the same strength.
function solveOne(reg, min, kind, light, W, noTint) {
  // a light glow lifts mid tones next to a thin stroke less than a dark shadow darkens them (measured, round 4)
  const k = (K[kind] ?? K.text) * (light ? 1 : 0.5), need = min * MARGIN;
  const busy = gam(reg.max) - gam(reg.min);
  const cols = [noTint ? null : tintOf(W, light), PLAIN[light ? "light" : "dark"]].filter(Boolean);
  const s0 = light ? (busy > 0.05 ? 0.18 : 0.1) : (busy > 0.05 ? 0.1 : 0);
  const top = light ? SMAX : GMAX;
  for (let s = s0; s <= top + 1e-6; s += 0.025) {
    const worst = light ? over(reg.max, 0, k * s) : over(reg.min, 1, k * s);
    for (const c of cols) {
      const got = cr(c.y, worst);
      if (got >= need) return { ok: true, light, color: c.css, tint: c !== PLAIN[light ? "light" : "dark"], s, contrast: got, busy };
    }
  }
  const worst = light ? over(reg.max, 0, k * top) : over(reg.min, 1, k * top);
  return { ok: false, light, color: PLAIN[light ? "light" : "dark"].css, tint: false, s: top, contrast: cr(light ? 1 : INK, worst), busy };
}

// items: [{ el, min, kind: "clock"|"text", group }]. Each group (the clock block, the status bar, ...) gets one family
// for all its lines (a dark clock under a white date read as two looks at once). Returns { ok, fits: [{ item, ...}] }.
export function solveLock(items, W) {
  const byGroup = new Map();
  for (const it of items) {
    const r = it.el.getBoundingClientRect();
    if (!r.width) continue;
    // 4 px round the box: the pixels just outside the outer strokes are what those strokes are seen against
    const reg = region(W, { left: r.left - 4, top: r.top - 4, right: r.right + 4, bottom: r.bottom + 4 }, 0);
    if (!byGroup.has(it.group)) byGroup.set(it.group, []);
    byGroup.get(it.group).push({ it, r, reg });
  }
  const fits = [];
  let ok = true;
  for (const lines of byGroup.values()) {
    const solve = (light, noTint) => lines.map((l) => ({ ...solveOne(l.reg, l.it.min, l.it.kind, light, W, noTint), item: l.it, rect: l.r }));
    const score = (f) => (f.every((x) => x.ok) ? 0 : 10 + f.filter((x) => !x.ok).length) + Math.max(...f.map((x) => x.s));
    const L = solve(true), D = solve(false);
    // light wins ties: white with a shadow is the phones' default look on photos
    let pick = score(L) <= score(D) ? L : D;
    // one colour per group: the tint only if every line can have it
    if (pick.some((x) => x.tint) && !pick.every((x) => x.tint)) pick = solve(pick[0].light, true);
    if (!pick.every((x) => x.ok)) ok = false;
    fits.push(...pick);
  }
  return { ok, fits };
}

// Where the veil has to reach: when a line in the upper part of the screen fails, from the top edge past EVERY line
// there (a fade running through the clock puts light and dark under one line); the same from the bottom edge for the
// lower part (the low layout's clock, the charge line). Returns [{ edge, reach }] in px.
// list: the notification cards' box ({top, bottom}, CSS px) or null. A band whose fade reaches the list runs on past
// it: the cards blur what is behind them anyway, and a veil fading out between two cards showed the sharp wallpaper
// in the gaps (the hero layout with three cards and a smaller clock, issue #1077).
export function veilBands(fits, vh, list) {
  const top = (f) => (f.rect.top + f.rect.bottom) / 2 < vh * 0.55;
  const out = [], feather = Math.round(vh * 0.16);
  for (const [edge, side] of [["top", fits.filter(top)], ["bottom", fits.filter((f) => !top(f))]]) {
    if (!side.some((f) => !f.ok)) continue;
    out.push({ edge, reach: edge === "top" ? Math.max(...side.map((f) => f.rect.bottom)) + 14 : vh - Math.min(...side.map((f) => f.rect.top)) + 14 });
  }
  if (list && list.bottom > list.top) for (const b of out) {
    if (b.edge === "top" && b.reach + feather > list.top && b.reach < list.bottom + 14) b.reach = list.bottom + 14;
    if (b.edge === "bottom" && vh - b.reach - feather < list.bottom && vh - b.reach > list.top - 14) b.reach = vh - list.top + 14;
  }
  return out;
}
// How close a solution comes: the worst line's contrast over its target (>= MARGIN when every line passes).
export const solveScore = (sol) => Math.min(...sol.fits.map((f) => f.contrast / f.item.min));

// Gentlest first. A dark veil (dim) for light text, a light one (lift) for dark text, as the phones do: a mid-grey
// wallpaper under dark text wants lifting, not darkening. edge: extra dim in the status bar strip at the very top
// (iOS's top fade is darkest at the edge). Blur calms a pattern so less dim is needed.
export const VEIL_LEVELS = [{ blur: 0, dim: 0.16, edge: 0.12 }, { blur: 0, lift: 0.16 }, { blur: 0, dim: 0.26, edge: 0.15 }, { blur: 0, lift: 0.26 },
  { blur: 10, dim: 0.22, edge: 0.15 }, { blur: 10, lift: 0.22 }, { blur: 18, dim: 0.26, edge: 0.18 }, { blur: 18, lift: 0.3 },
  { blur: 28, dim: 0.3, edge: 0.2 }, { blur: 40, dim: 0.34, edge: 0.22 }, { blur: 54, dim: 0.4, edge: 0.25 }];
// The depth layout never blurs: its subject is drawn over the clock unblurred, with the same dim (lock.js setDepthVeil).
export const DIM_LEVELS = [{ blur: 0, dim: 0.16, edge: 0.12 }, { blur: 0, lift: 0.16 }, { blur: 0, dim: 0.26, edge: 0.15 }, { blur: 0, lift: 0.26 },
  { blur: 0, dim: 0.34, edge: 0.2 }, { blur: 0, dim: 0.42, edge: 0.25 }];
export const levelName = (l) => `${l.blur}/${l.dim || 0}/${l.lift || 0}/${l.edge || 0}`;
// The status bar strip: full extra dim above 56 px, none below 140 px (CSS px), only with a top band.
const edgeAt = (y) => (y <= 56 ? 1 : y >= 140 ? 0 : (t => t * t * (3 - 2 * t))(1 - (y - 56) / 84));
function rowMix(v, y) {
  const top = v.bands.some((b) => b.edge === "top");
  return { d: (v.level.dim || 0) + (top ? (v.level.edge || 0) * edgeAt(y) : 0), l: v.level.lift || 0 };
}
// The veil as a CSS gradient for a layer over it (the depth subject, which is drawn over the clock); linear where the
// canvas is smooth, close enough in the fade, and the fitted text sits where it is solid. The edge strip is left out:
// the subject does not reach the status bar.
export function veilGradient(W) {
  const v = W.veil;
  if (!v) return "";
  const lift = v.level.lift || 0, k = lift || v.level.dim || 0, rgb = lift ? "255,255,255" : "0,0,0";
  const c = (a) => `rgba(${rgb},${(a * k).toFixed(3)})`;
  return v.bands.map((b) => `linear-gradient(to ${b.edge === "top" ? "bottom" : "top"}, ${c(1)} 0px, ${c(1)} ${Math.round(b.reach)}px, ${c(0)} ${Math.round(b.reach + v.feather)}px)`).join(", ");
}

// The veil's opacity at row y: 1 inside the band, then a smooth fall to 0 over `feather` px.
function veilAlpha(bands, y, vh, feather) {
  let a = 0;
  for (const b of bands) {
    const d = b.edge === "top" ? y - b.reach : (vh - y) - b.reach;
    const t = d <= 0 ? 1 : d >= feather ? 0 : 1 - d / feather;
    a = Math.max(a, t * t * (3 - 2 * t));
  }
  return a;
}

// Three box passes, about a Gaussian of sigma s (CSS px), on one 8-bit channel of an RGBA buffer (gamma space, as the
// compositor blends). In place into `out` (Float32Array w*h).
function blurChannel(px, ch, w, h, s, out) {
  const n = 3, wIdeal = Math.sqrt((12 * s * s) / n + 1);
  let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
  const m = Math.round((12 * s * s - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  const sizes = [0, 1, 2].map((i) => (i < m ? wl : wl + 2));
  let a = new Float32Array(w * h), b = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) a[i] = px[i * 4 + ch];
  const pass = (src, dst, r, horiz) => {
    const len = horiz ? w : h, lines = horiz ? h : w, st = horiz ? 1 : w, ls = horiz ? w : 1, iarr = 1 / (r + r + 1);
    for (let L = 0; L < lines; L++) {
      const o = L * ls;
      const first = src[o];
      let acc = (r + 1) * first;
      for (let j = 0; j < r; j++) acc += src[o + Math.min(j, len - 1) * st];
      for (let j = 0; j < len; j++) {
        acc += src[o + Math.min(j + r, len - 1) * st] - (j - r - 1 >= 0 ? src[o + (j - r - 1) * st] : first);
        dst[o + j * st] = acc * iarr;
      }
    }
  };
  for (const sz of sizes) { const r = (sz - 1) / 2; pass(a, b, r, true); pass(b, a, r, false); }
  out.set(a);
}
function blurred(W, s) {
  W._blur = W._blur || {};
  if (W._blur[s]) return W._blur[s];
  const { fw, fh } = W, o = [0, 1, 2].map(() => new Float32Array(fw * fh));
  for (let ch = 0; ch < 3; ch++) blurChannel(W.px, ch, fw, fh, (s * fw) / W.vw, o[ch]);   // s is CSS px, px is smaller
  return (W._blur[s] = o);
}

// The wallpaper as drawn with the veil over it, as a new grid (only the veiled rows are recomputed). The veil's own
// pixels (paintVeil): the wallpaper, blurred or not, mixed toward black (d) or white (l) per row; alpha the band. A
// colour wallpaper (no pixels) gets a plain black or white veil.
export function veil(W, bands, level) {
  // kept on the base wallpaper per bands and level: a list that grows by a card often leaves the bands as they were
  const ck = bands.map((b) => b.edge + Math.round(b.reach)).join(",") + "|" + levelName(level);
  W._veils = W._veils || new Map();
  const hit = W._veils.get(ck);
  if (hit) return hit;
  const res = veilSolve(W, bands, level);
  if (W._veils.size >= 32) W._veils.delete(W._veils.keys().next().value);
  W._veils.set(ck, res);
  return res;
}
function veilSolve(W, bands, level) {
  const vh = W.vh, feather = Math.round(vh * 0.16);
  const out = { ...W, grid: W.grid.slice(), gmin: W.gmin.slice(), gmax: W.gmax.slice(), veil: { bands, level, feather }, _veils: null };
  if (!W.px) {
    for (let cy = 0; cy < W.h; cy++) {
      const y = ((cy + 0.5) * vh) / W.h, a = veilAlpha(bands, y, vh, feather);
      if (!a) continue;
      const { d, l } = rowMix(out.veil, y), to = l ? 1 : 0, k = a * (l || d);
      for (let cx = 0; cx < W.w; cx++) { const q = cy * W.w + cx; out.grid[q] = over(W.grid[q], to, k); out.gmin[q] = over(W.gmin[q], to, k); out.gmax[q] = over(W.gmax[q], to, k); }
    }
    return out;
  }
  const { fw, fh, px } = W, sy = fh / vh;
  const B = level.blur ? blurred(W, level.blur) : null;
  const rows = new Float32Array(fh);
  for (let y = 0; y < fh; y++) rows[y] = veilAlpha(bands, y / sy, vh, feather);
  const n = W.w * W.h, sum = new Float64Array(n), cnt = new Uint32Array(n), touched = new Uint8Array(W.h);
  for (let y = 0; y < fh; y++) if (rows[y] > 0) touched[Math.min(W.h - 1, Math.floor((y * W.h) / fh))] = 1;
  for (let cy = 0; cy < W.h; cy++) if (touched[cy]) for (let cx = 0; cx < W.w; cx++) { const k = cy * W.w + cx; out.gmin[k] = 1; out.gmax[k] = 0; }
  for (let y = 0; y < fh; y++) {
    const cy = Math.min(W.h - 1, Math.floor((y * W.h) / fh));
    if (!touched[cy]) continue;
    const a = rows[y], row = cy * W.w, { d, l } = rowMix(out.veil, y / sy), keep = 1 - d - l, add = 255 * l;
    for (let x = 0; x < fw; x++) {
      const i = y * fw + x, j = i * 4, k = row + Math.min(W.w - 1, Math.floor((x * W.w) / fw));
      const vr = (B ? B[0][i] : px[j]) * keep + add, vg = (B ? B[1][i] : px[j + 1]) * keep + add, vb = (B ? B[2][i] : px[j + 2]) * keep + add;
      const r = px[j] * (1 - a) + vr * a, g = px[j + 1] * (1 - a) + vg * a, bb = px[j + 2] * (1 - a) + vb * a;
      const v = 0.2126 * LIN[(r + 0.5) | 0] + 0.7152 * LIN[(g + 0.5) | 0] + 0.0722 * LIN[(bb + 0.5) | 0];   // the table, not pow()
      sum[k] += v; cnt[k]++;
      if (v < out.gmin[k]) out.gmin[k] = v;
      if (v > out.gmax[k]) out.gmax[k] = v;
    }
  }
  for (let k = 0; k < n; k++) if (cnt[k]) out.grid[k] = sum[k] / cnt[k];
  // A lone bright star or a 1 px stripe is still there where the veil is thin (and everywhere without blur), and the
  // half-size pixels averaged it away: bound each veiled cell with its full-size darkest and brightest pixel, veiled at
  // the cell's lightest mix (pessimistic, never optimistic). Without blur the veil is a plain dim or lift; with blur,
  // the cell's own half-size extremes stand in for the blurred layer.
  for (let cy = 0; cy < W.h; cy++) if (touched[cy]) {
    let k0 = 1, k1 = 0, to = 0;
    for (let y = Math.floor((cy * fh) / W.h); y < Math.min(fh, Math.ceil(((cy + 1) * fh) / W.h)); y++) {
      const { d, l } = rowMix(out.veil, y / sy), k = B ? rows[y] : rows[y] * (l || d);
      to = l ? 1 : 0; if (k < k0) k0 = k; if (k > k1) k1 = k;
    }
    for (let cx = 0; cx < W.w; cx++) {
      const q = cy * W.w + cx, lo = B ? out.gmin[q] : to, hi = B ? out.gmax[q] : to;
      out.gmin[q] = Math.min(out.gmin[q], over(W.gmin[q], lo, k0), over(W.gmin[q], lo, k1));
      out.gmax[q] = Math.max(out.gmax[q], over(W.gmax[q], hi, k0), over(W.gmax[q], hi, k1));
    }
  }
  return out;
}

// Paint the veil into a canvas the size of the viewport (CSS px; it is soft, so the panel's 2.4x adds nothing).
export function paintVeil(canvas, W) {
  const v = W.veil;
  if (!v) { canvas.width = canvas.height = 1; canvas.hidden = true; return; }
  const fw = W.fw || Math.round(W.vw), fh = W.fh || Math.round(W.vh), vh = W.vh, sy = fh / vh;
  canvas.width = fw; canvas.height = fh; canvas.hidden = false;
  const g = canvas.getContext("2d");
  const img = g.createImageData(fw, fh), dd = img.data;
  const B = W.px && v.level.blur ? blurred(W, v.level.blur) : null, px = W.px;
  for (let y = 0; y < fh; y++) {
    const a = veilAlpha(v.bands, y / sy, vh, v.feather);
    if (!a) continue;
    const { d, l } = rowMix(v, y / sy), keep = 1 - d - l, add = 255 * l;
    for (let x = 0; x < fw; x++) {
      const i = y * fw + x, j = i * 4;
      if (px) {
        dd[j] = (B ? B[0][i] : px[j]) * keep + add; dd[j + 1] = (B ? B[1][i] : px[j + 1]) * keep + add; dd[j + 2] = (B ? B[2][i] : px[j + 2]) * keep + add;
        dd[j + 3] = 255 * a;
      } else { dd[j] = dd[j + 1] = dd[j + 2] = l ? 255 : 0; dd[j + 3] = 255 * a * (l || d); }
    }
  }
  g.putImageData(img, 0, 0);
}

// Write one solved line to the page: colour, shadow (text-shadow and a drop-shadow filter for icons and outlines),
// .fit-heavy where the wallpaper under it is busy.
export function applyFit(f) {
  const el = f.item.el, s = Math.max(f.s, f.item.kind === "icons" && f.light ? 0.25 : 0), big = f.item.kind === "clock";
  const rgb = f.light ? "0,0,0" : "255,255,255";
  const a1 = (f.light ? 0.85 : 0.7) * s, a2 = (f.light ? 0.75 : 0.6) * s;
  // tight (edge) and wide (body) layers, in em so they scale with each line's own size
  const ts = s ? (big ? `0 0 0.035em rgba(${rgb},${a1.toFixed(3)}), 0 0.01em 0.28em rgba(${rgb},${a2.toFixed(3)})`
    : `0 0 0.1em rgba(${rgb},${a1.toFixed(3)}), 0 0.04em 0.55em rgba(${rgb},${a2.toFixed(3)})`) : "none";
  const ds = s ? (big ? `drop-shadow(0 0 0.025em rgba(${rgb},${a1.toFixed(3)})) drop-shadow(0 0 0.14em rgba(${rgb},${a2.toFixed(3)}))`
    : `drop-shadow(0 0 0.07em rgba(${rgb},${a1.toFixed(3)})) drop-shadow(0 0.02em 0.3em rgba(${rgb},${a2.toFixed(3)}))`) : "none";
  el.style.setProperty("--fit-fg", f.color);
  el.style.setProperty("--fit-shadow", ts);
  el.style.setProperty("--fit-drop", ds);
  el.classList.toggle("fit-heavy", f.busy > 0.45 || s > 0.35);
  el.classList.toggle("fit-tint", !!f.tint);
  el.dataset.contrast = f.contrast.toFixed(2);
  el.dataset.fitShadow = s.toFixed(3);
  return f;
}
