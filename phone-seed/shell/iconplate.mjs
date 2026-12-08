// Uniform app icons: third-party artwork on a squircle-ready plate (docs/ICONS.md).
//
// plated(file, "color" | "mono") -> path of a cached 256 px PNG, or null (mono of a full-bleed icon).
// The PNGs are full-bleed squares; the shell clips every icon (stock or not) with the same CSS
// mask (--ic-radius), so shape, size and corner are identical everywhere.
// Each icon and style is processed once with ImageMagick (and rsvg-convert for SVG), then served
// from ~/.cache/phone-icons. Nothing runs per render. One job at a time, niced.
//
// What the analysis decides (on a 128 px copy of the artwork, 512 px canvas):
//   container  the artwork already is a (rounded) square: opaque core fills >= 84% of its box
//              (GNOME icons, Android icons, photos). Crop the box, stretch to the square, put the
//              rounded corners on a top/bottom gradient taken from the artwork's own edges.
//   logo       anything else (circle logos, glyphs with soft alpha). Trim the transparent padding,
//              scale into the safe zone (66%), centre on a plate: dark when the artwork is light,
//              soft white when it is dark or colourful.
//   mono       logos only: the trimmed artwork as a white silhouette (themed icon style).
//              Containers have none.
//
// Small sources (2026-10-21). An icon under SMALL px (Half-Life's Steam icon is 32 px with 9 colours, and
// Valve ships nothing larger on disk) used to be blown up 16x with Lanczos plus two unsharp passes, which
// left ringing and stair steps that the icon styles then stretched into visible grain. Now:
//   flat art   (a few colours plus their anti-aliasing blends) is redrawn: a Gaussian upscale snapped back
//              to its own palette, which gives smooth, sharp edges. If such an icon is an opaque square
//              with one border colour, that colour becomes the plate and the artwork is placed as a logo,
//              so the icon styles find a real glyph on a plate.
//   other art  is upscaled with Mitchell (no ringing). A Steam game icon (steam_icon_<appid>) of this kind
//              uses the game's library capsule from Steam's local cache instead (a square crop), when
//              there is one.
// An .ico source uses its largest frame.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { HOME } from "./util.mjs";

export const PLATE_DIR = path.join(HOME, ".cache/phone-icons");
const VERSION = "v3";   // v3 (2026-10-21): the small-source path below
const OUT = 256, WORK = 512, A = 128, SAFE = 0.66;
const SMALL = 96;
const STEAM_ART = path.join(HOME, ".local/share/Steam/appcache/librarycache");

const run = (cmd, args, input) => new Promise((resolve, reject) => {
  const p = execFile("nice", ["-n", "10", cmd, ...args], { encoding: "buffer", maxBuffer: 16 << 20, timeout: 20000 },
    (err, out) => err ? reject(err) : resolve(out));
  if (input) p.stdin.end(input); else p.stdin.end();
});

// One magick at a time.
let chain = Promise.resolve();
const queued = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };

const hex = (c) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

// ---- small sources (2026-10-21) --------------------------------------------------
// Frame sizes of a raster file: [[w, h], ...] (an .ico or .icns has several).
async function frames(file) {
  const out = String(await run("magick", ["identify", "-format", "%w %h\n", file])).trim().split("\n");
  return out.map((l) => l.split(" ").map(Number)).filter((f) => f[0] > 0 && f[1] > 0);
}

// Is this small icon flat art: a few colours plus the blends between them (anti-aliasing)? raw: w*h RGBA.
// Returns { pal: [[r,g,b], ...], border: index of the colour that holds the border, or -1 } or null.
// k-means for k = 2 to 5 on the opaque pixels; a pixel fits when it lies close to a palette colour or on the
// line between two (an edge blend). Each palette colour is then the most common exact colour of its cluster,
// so blends do not pull it (Half-Life: black and #ff5500, not a muddy average).
function flatPalette(raw, w, h) {
  const px = [];
  for (let i = 0; i < w * h; i++) if (raw[i * 4 + 3] > 128) px.push([raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2]]);
  if (px.length < 16) return null;
  const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  const seg = (p, a, b) => {      // squared distance from p to the segment a-b
    const v = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], L = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * v[0] + (p[1] - a[1]) * v[1] + (p[2] - a[2]) * v[2]) / L)) : 0;
    return d2(p, [a[0] + v[0] * t, a[1] + v[1] * t, a[2] + v[2] * t]);
  };
  const counts = new Map();
  for (const p of px) { const k = (p[0] << 16) | (p[1] << 8) | p[2]; counts.set(k, (counts.get(k) || 0) + 1); }
  const common = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => [k >> 16, (k >> 8) & 255, k & 255]);
  for (let k = 2; k <= 5; k++) {
    // Farthest-point start from the most common colour, then a few Lloyd rounds.
    let c = [common[0]];
    while (c.length < k) {
      let best = null, bd = -1;
      for (const p of common.slice(0, 256)) { const dd = Math.min(...c.map((q) => d2(p, q))); if (dd > bd) { bd = dd; best = p; } }
      if (!best || bd < 400) break;
      c.push(best);
    }
    let lab = new Array(px.length);
    for (let it = 0; it < 8; it++) {
      const sum = c.map(() => [0, 0, 0, 0]);
      px.forEach((p, i) => { let j = 0, bd = Infinity; c.forEach((q, n) => { const dd = d2(p, q); if (dd < bd) { bd = dd; j = n; } }); lab[i] = j; sum[j][0] += p[0]; sum[j][1] += p[1]; sum[j][2] += p[2]; sum[j][3]++; });
      c = sum.map((s, n) => (s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : c[n]));
    }
    // Snap each centre to its most common exact colour.
    const pal = c.map((q, n) => {
      const m = new Map();
      px.forEach((p, i) => { if (lab[i] === n) { const key = (p[0] << 16) | (p[1] << 8) | p[2]; m.set(key, (m.get(key) || 0) + 1); } });
      const top = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
      return top ? [top[0] >> 16, (top[0] >> 8) & 255, top[0] & 255] : q.map(Math.round);
    });
    let sq = 0, off = 0;
    for (const p of px) {
      let bd = Infinity;
      for (let i = 0; i < pal.length; i++) for (let j = i; j < pal.length; j++) bd = Math.min(bd, seg(p, pal[i], pal[j]));
      sq += bd; if (bd > 30 * 30) off++;
    }
    const rms = Math.sqrt(sq / px.length) / 255;
    if (process.env.ICDEBUG) console.error("flat k=" + k, "rms", rms.toFixed(4), "off", (off / px.length).toFixed(3));
    if (rms < FLAT_RMS && off / px.length < FLAT_OFF) {
      // Border colour: an opaque icon whose outer ring of pixels is mostly one palette colour.
      let border = -1;
      if (px.length === w * h) {
        const tally = new Array(pal.length).fill(0);
        let n = 0;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          if (x > 0 && y > 0 && x < w - 1 && y < h - 1) continue;
          const o = (y * w + x) * 4, p = [raw[o], raw[o + 1], raw[o + 2]];
          let j = 0, bd = Infinity;
          pal.forEach((q, m) => { const dd = d2(p, q); if (dd < bd) { bd = dd; j = m; } });
          tally[j]++; n++;
        }
        const j = tally.indexOf(Math.max(...tally));
        if (tally[j] / n >= 0.8) border = j;
      }
      return { pal, border };
    }
  }
  return null;
}
const FLAT_RMS = 0.03, FLAT_OFF = 0.03;

// A Steam game's library capsule (portrait cover) from Steam's local cache: the largest
// library_600x900*.jpg under librarycache/<appid>/ (newer clients keep each asset in a hashed subfolder).
function steamCapsule(src) {
  const m = /^steam_icon_(\d+)\.png$/.exec(path.basename(src));
  if (!m) return null;
  const dir = path.join(STEAM_ART, m[1]);
  const found = [];
  const look = (d, depth) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < 1) look(f, depth + 1);
      else if (e.isFile() && /^library_600x900(_2x)?\.jpg$/.test(e.name)) found.push(f);
    }
  };
  look(dir, 0);
  found.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  return found[0] || null;
}

const hexOf = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

// Source file to a WORK x WORK RGBA PNG (fit, centred, transparent padding).
// Returns { png, plate }: plate is the colour of an opaque flat icon's border that became transparent (the
// artwork is then plated as a logo on that colour), else null.
async function normalise(src) {
  const ext = path.extname(src).toLowerCase();
  const fit = ["-background", "none", "-alpha", "set", "-filter", "Lanczos", "-resize", WORK + "x" + WORK, "-gravity", "center", "-extent", WORK + "x" + WORK, "png32:-"];
  if (ext === ".svg") {
    const png = await run("rsvg-convert", ["-w", String(WORK), "-h", String(WORK), "-a", src]);
    return { png: await run("magick", ["png:-", ...fit], png), plate: null };
  }
  // The largest frame (an .ico lists 16 px first); of equal sizes the last, which is the deepest in Windows icons.
  let fr = [];
  try { fr = await frames(src); } catch {}
  let idx = 0;
  const ico = ext === ".ico" || ext === ".icns";
  fr.forEach((f, i) => { const a = f[0] * f[1], b = fr[idx][0] * fr[idx][1]; if (a > b || (ico && a === b)) idx = i; });
  const [w, h] = fr[idx] || [0, 0];
  const one = src + "[" + idx + "]";
  if (!w || Math.max(w, h) >= SMALL) return { png: await run("magick", [one, ...fit]), plate: null };

  // Small source.
  const raw = await run("magick", [one, "-alpha", "set", "-depth", "8", "rgba:-"]);
  const flat = raw.length === w * h * 4 ? flatPalette(raw, w, h) : null;
  const k = (2 * WORK) / Math.max(w, h), sw = Math.round(w * k), sh = Math.round(h * k);
  if (flat) {
    // Redraw at 2x WORK: Gaussian upscale (smooth contours, no ringing), snapped to the palette, then the
    // fit step brings it down to WORK with clean anti-aliased edges. Alpha is redrawn the same way.
    const up = ["-filter", "Gaussian", "-define", "filter:blur=1.8", "-resize", sw + "x" + sh + "!"];
    const pal = ["(", ...flat.pal.map((c) => "xc:" + hexOf(c)), "+append", "-write", "mpr:pal", "+delete", ")"];
    const opaque = !Array.from({ length: w * h }, (_, i) => raw[i * 4 + 3]).some((a) => a < 250);
    const plate = opaque && flat.border >= 0 ? hexOf(flat.pal[flat.border]) : null;
    const color = ["(", one, "-alpha", "off", ...up, "+dither", "-remap", "mpr:pal", ...(plate ? ["-fuzz", "2%", "-transparent", plate] : []), ")"];
    const args = opaque ? [...pal, ...color]
      : [...pal, ...color, "(", one, "-alpha", "extract", ...up, "-level", "40%,60%", ")", "-alpha", "off", "-compose", "CopyOpacity", "-composite", "-compose", "Over"];   // reset: -extent composites
    return { png: await run("magick", [...args, ...fit]), plate };
  }
  const cover = steamCapsule(src);
  if (cover) {
    // A square from the cover, a third of the way down the spare height (keeps the logo on most capsules).
    const [cw, ch] = (await frames(cover).catch(() => []))[0] || [0, 0];
    if (cw && ch) {
      const s = Math.min(cw, ch), x = Math.round((cw - s) / 2), y = Math.round((ch - s) / 3);
      return { png: await run("magick", [cover + "[0]", "-crop", `${s}x${s}+${x}+${y}`, "+repage", ...fit]), plate: null };
    }
  }
  return { png: await run("magick", [one, "-alpha", "set", "-filter", "Mitchell", "-resize", sw + "x" + sh + "!", ...fit]), plate: null };
}

// Measure the artwork. Returns the boxes (in WORK px), colours and the decision.
async function analyse(norm) {
  const raw = await run("magick", ["png:-", "-filter", "Triangle", "-resize", A + "x" + A + "!", "-depth", "8", "rgba:-"], norm);
  const at = (x, y) => (y * A + x) * 4;
  const box = (thr) => {
    let x0 = A, y0 = A, x1 = -1, y1 = -1, n = 0;
    for (let y = 0; y < A; y++) for (let x = 0; x < A; x++) {
      if (raw[at(x, y) + 3] > thr) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    return n ? { x0, y0, x1: x1 + 1, y1: y1 + 1, n } : null;
  };
  const any = box(24), core = box(200);
  if (!any || !core) return null;
  const k = WORK / A;
  const scaled = (b) => ({ x: Math.floor(b.x0 * k), y: Math.floor(b.y0 * k), w: Math.ceil((b.x1 - b.x0) * k), h: Math.ceil((b.y1 - b.y0) * k) });
  const cw = core.x1 - core.x0, ch = core.y1 - core.y0;
  const aspect = cw / ch, fill = core.n / (cw * ch);
  const container = aspect > 0.85 && aspect < 1.18 && fill >= 0.84 && cw >= A * 0.5;
  // Mean colour of the opaque pixels in a band of the core box (for the gradient) and overall.
  const band = (ya, yb) => {
    let r = 0, g = 0, b = 0, n = 0;
    const ys = Math.floor(core.y0 + ch * ya), ye = Math.max(ys + 1, Math.floor(core.y0 + ch * yb));
    for (let y = ys; y < ye; y++) for (let x = core.x0; x < core.x1; x++) {
      const i = at(x, y);
      if (raw[i + 3] > 200) { r += raw[i]; g += raw[i + 1]; b += raw[i + 2]; n++; }
    }
    return n ? [r / n, g / n, b / n] : null;
  };
  let mr = 0, mg = 0, mb = 0, mn = 0;
  for (let i = 0; i < raw.length; i += 4) if (raw[i + 3] > 128) { mr += raw[i]; mg += raw[i + 1]; mb += raw[i + 2]; mn++; }
  const mean = mn ? [mr / mn, mg / mn, mb / mn] : [128, 128, 128];
  // The rim of a container: the outer 10% of its box (top and bottom) is the plate colour.
  const top = band(0, 0.1) || mean, bottom = band(0.9, 1) || mean;
  return { container, any: scaled(any), core: scaled(core), mean, top, bottom, fill, aspect };
}

async function render(src, kind) {
  const { png: norm, plate } = await normalise(src);
  const a = await analyse(norm);
  if (!a) return null;
  if (kind === "mono") {
    if (a.container) return null;
    const side = Math.max(a.any.w, a.any.h);
    return run("magick", ["png:-", "-crop", `${a.any.w}x${a.any.h}+${a.any.x}+${a.any.y}`, "+repage", "-background", "none", "-gravity", "center",
      "-extent", side + "x" + side, "-filter", "Lanczos", "-resize", OUT + "x" + OUT, "-fill", "white", "-colorize", "100", "png32:-"], norm);
  }
  if (a.container) {
    const c = a.core;
    return run("magick", ["(", "-size", WORK + "x" + WORK, "gradient:" + hex(a.top) + "-" + hex(a.bottom), ")",
      "(", "png:-", "-crop", `${c.w}x${c.h}+${c.x}+${c.y}`, "+repage", "-filter", "Lanczos", "-resize", WORK + "x" + WORK + "!", ")",
      "-compose", "over", "-composite", "-resize", OUT + "x" + OUT, "-unsharp", "0x0.5+0.5+0.02", "png24:-"], norm);
  }
  const light = lum(a.mean) > 0.72;
  let [p1, p2] = light ? ["#3a3f48", "#1f2227"] : ["#fafbfc", "#e4e7ec"];
  // A small flat icon keeps its own border colour as a flat plate (no gradient: near black, one 8-bit step is a
  // big OKLab step, and icontint.mjs would read the banding as glyph).
  if (plate) [p1, p2] = [plate, plate];
  const b = a.any, art = Math.round(OUT * SAFE);
  return run("magick", ["(", "-size", OUT + "x" + OUT, "gradient:" + p1 + "-" + p2, ")",
    "(", "png:-", "-crop", `${b.w}x${b.h}+${b.x}+${b.y}`, "+repage", "-filter", "Lanczos", "-resize", art + "x" + art, ")",
    "-gravity", "center", "-compose", "over", "-composite", "png24:-"], norm);
}

const inflight = new Map();

// Cached PNG for a source file and style, generating it the first time. null: no such variant.
export function plated(src, kind = "color") {
  let st;
  try { st = fs.statSync(src); } catch { return Promise.resolve(null); }
  const key = crypto.createHash("md5").update([VERSION, src, st.mtimeMs, st.size].join("|")).digest("hex").slice(0, 20);
  const file = path.join(PLATE_DIR, key + "-" + (kind === "mono" ? "mono" : "color") + ".png");
  const none = file + ".none";
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (fs.existsSync(none)) return Promise.resolve(null);
  if (inflight.has(file)) return inflight.get(file);
  const job = queued(async () => {
    fs.mkdirSync(PLATE_DIR, { recursive: true });
    let buf = null;
    try { buf = await render(src, kind); } catch (e) { return null; }       // unreadable image: caller serves the original
    if (!buf) { fs.writeFileSync(none, ""); return null; }
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
    return file;
  }).finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}

// CLI for tests: node iconplate.mjs SRC OUTDIR
if (process.argv[1] && process.argv[1].endsWith("iconplate.mjs") && process.argv[2]) {
  const [, , src, out] = process.argv;
  for (const kind of ["color", "mono"]) {
    const buf = await render(src, kind).catch((e) => { console.error(e.message); return null; });
    if (buf) fs.writeFileSync(path.join(out, path.basename(src).replace(/\.\w+$/, "") + "-" + kind + ".png"), buf);
  }
}
