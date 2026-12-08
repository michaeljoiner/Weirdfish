// node shell/test/labels.test.mjs: plateTint (ui/labels.js), the frosted widget plate's tint (issue #910).
import assert from "node:assert/strict";
import { plateTint, cr, labelStyle, labelStyles } from "../ui/labels.js";
const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const gam = (y) => (y <= 0.0031308 ? y * 12.92 : 1.055 * Math.pow(y, 1 / 2.4) - 0.055);
const hex = (h) => { const n = parseInt(h, 16), f = (v) => lin(v / 255); return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255); };
const reg = (m, spread = 0.05) => ({ mean: m, lo: Math.max(0, m - spread), hi: Math.min(1, m + spread) });
const plate = (r, a, s, light) => lin(gam(light ? (r.mean + r.hi) / 2 : (r.mean + r.lo) / 2) * (1 - a) + gam(s) * a);
const darkText = hex("111111"), lightText = hex("f2e9e4"), darkSurf = hex("2b221c"), lightSurf = hex("f4f1ee");
// A dark wallpaper keeps the old look (0.30).
assert.equal(plateTint(reg(0.03), lightText, darkSurf), 0.30);
// Brighter wallpapers need more tint, never less, and the text reaches 4.5:1 whenever the cap allows it.
let last = 0;
for (const m of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
  const r = reg(m), a = plateTint(r, lightText, darkSurf);
  assert.ok(a >= last - 1e-9, "monotonic at " + m);
  last = a;
  if (a < 0.88) assert.ok(cr(lightText, plate(r, a, darkSurf, true)) >= 4.5, "4.5:1 at " + m);
}
// A light theme (dark text, light surface) over a dark wallpaper lightens the plate.
const a = plateTint(reg(0.04), darkText, lightSurf);
assert.ok(a > 0.30 && cr(darkText, plate(reg(0.04), a, lightSurf, false)) >= 4.5);
// labelStyle, Pixel's rule (owner 2026-11-08): dark text only bare, white with a dark shadow otherwise, never a light glow.
const busy = { mean: 0.45, lo: 0.004, hi: 0.92 }, light = reg(0.8), dark = reg(0.02), mid = reg(0.25, 0.2);
assert.deepEqual([labelStyle(light).color, labelStyle(light).shadow], ["#111111", "none"]);
for (const r of [dark, busy, mid]) {
  const st = labelStyle(r);
  assert.equal(st.color, "#ffffff", "white on " + JSON.stringify(r));
  assert.ok(!/255,255,255/.test(st.shadow), "no light glow");
}
assert.ok(/0\.85/.test(labelStyle(busy).shadow), "the heaviest shadow on a busy region");
console.log("labels.test: ok");

// labelStyles (owner, 8.2 walk): every Home name in one colour. The New York Times on a bright patch of a mixed
// wallpaper was black while every other name was white.
{
  const dark = reg(0.02), bright = reg(0.6);
  const mixed = labelStyles([dark, dark, bright, dark]);
  assert.deepEqual([...new Set(mixed.map((s) => s.color))], ["#ffffff"], "a mixed wallpaper: all names white");
  assert.ok(mixed[2].worst >= 4.5 - 1e-9 || /0\.85/.test(mixed[2].shadow), "the bright one keeps its contrast through a heavier shadow");
  assert.notEqual(mixed[2].shadow, mixed[0].shadow, "each name keeps the shadow its own region needs");
  const allLight = labelStyles([bright, reg(0.7), reg(0.55)]);
  assert.deepEqual([...new Set(allLight.map((s) => s.color))], ["#111111"], "a light wallpaper everywhere: all names dark, bare");
  assert.deepEqual(labelStyles([]), []);
}
console.log("labelStyles ok");
