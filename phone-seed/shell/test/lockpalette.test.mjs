// Clock tints from the wallpaper (shell/ui/lockpalette.js, board #43). node --test shell/test/lockpalette.test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { paletteOf, rgbToOklch, oklchHex } from "../ui/lockpalette.js";

// n pixels of one colour, as getImageData gives them
const fill = (n, [r, g, b]) => { const a = new Uint8ClampedArray(n * 4); for (let i = 0; i < n; i++) a.set([r, g, b, 255], i * 4); return a; };
const join = (...arrs) => { const out = new Uint8ClampedArray(arrs.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const hue = (hex) => rgbToOklch(parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)).H;
const near = (a, b, tol) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b)) <= tol;

test("OKLCH round trip keeps the colour", () => {
  for (const [r, g, b] of [[200, 40, 40], [20, 120, 220], [250, 200, 90]]) {
    const o = rgbToOklch(r, g, b);
    const hex = oklchHex(o.L, o.C, o.H);
    const back = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    back.forEach((v, i) => assert.ok(Math.abs(v - [r, g, b][i]) <= 2, hex));
  }
});

test("a grey wallpaper gives no tints", () => {
  assert.deepEqual(paletteOf(fill(64, [90, 90, 90])).tints, []);
  assert.deepEqual(paletteOf(new Uint8ClampedArray(0)).tints, []);
});

test("a dark blue and orange wallpaper gives pale tints of both, the bigger first", () => {
  const { tints, bright } = paletteOf(join(fill(400, [20, 40, 110]), fill(150, [210, 110, 30])));
  assert.equal(bright, false);
  assert.ok(tints.length >= 2, String(tints));
  assert.ok(near(hue(tints[0]), rgbToOklch(20, 40, 110).H, 20), "blue first: " + tints);
  assert.ok(near(hue(tints[1]), rgbToOklch(210, 110, 30).H, 20), "then orange: " + tints);
  for (const t of tints.slice(0, 2)) assert.ok(rgbToOklch(...[1, 3, 5].map((i) => parseInt(t.slice(i, i + 2), 16))).L > 0.8, "pale on dark: " + t);
});

test("a bright wallpaper gives deep tints", () => {
  const { tints, bright } = paletteOf(join(fill(500, [250, 245, 235]), fill(200, [240, 200, 120])));
  assert.equal(bright, true);
  assert.ok(tints.length >= 1);
  assert.ok(rgbToOklch(...[1, 3, 5].map((i) => parseInt(tints[0].slice(i, i + 2), 16))).L < 0.5, tints[0]);
});

test("at most max tints, each a #rrggbb", () => {
  const rainbow = join(...[[200, 30, 30], [30, 160, 40], [40, 60, 200], [200, 180, 20], [160, 30, 170], [20, 170, 170], [230, 120, 20]].map((c) => fill(50, c)));
  const { tints } = paletteOf(rainbow, 4);
  assert.equal(tints.length, 4);
  for (const t of tints) assert.match(t, /^#[0-9a-f]{6}$/);
});

test("with the row width, the top of the picture (where the clock is) decides pale or deep", () => {
  // 10 x 10: four light peach rows over six dark plum rows; the whole is dark, the top is light
  const W = 10, top = fill(40, [250, 205, 170]), rest = fill(60, [60, 30, 70]);
  const px = join(top, rest);
  assert.equal(paletteOf(px).bright, false, "whole picture: dark");
  const r = paletteOf(px, 5, { width: W });
  assert.equal(r.bright, true, "top band: light");
  for (const t of r.tints) assert.ok(rgbToOklch(...[1, 3, 5].map((i) => parseInt(t.slice(i, i + 2), 16))).L < 0.5, "deep on a light top: " + t);
});
