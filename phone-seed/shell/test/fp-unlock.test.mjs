// #87: a fingerprint unlock must not flash the screen black (owner 2026-12-07).
//   node --test shell/test/fp-unlock.test.mjs
// fp-dim.js runs as is; fp-ui.js runs on a small DOM stand-in (its capture layer is one div); lock-fp.js and
// fprint.mjs are checked in their source, as they need the lock page and the server around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dimAlpha, layerBackground, HBM, NORMAL_MAX } from "../ui/fp-dim.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, "..", p), "utf8");

// ---- a DOM just big enough for fp-ui.js ----
function el(tag) {
  const cls = new Set();
  return {
    tag, style: {}, dataset: {}, children: [],
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => (on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c) },
    append(...k) { this.children.push(...k); },
    set className(v) { cls.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) cls.add(c); },
    get className() { return [...cls].join(" "); },
  };
}
globalThis.window = { innerWidth: 450, innerHeight: 1005 };
globalThis.document = { getElementById: () => null, createElement: el, head: el("head"), body: el("body") };
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
const fp = await import("../ui/fp-ui.js");
const layer = () => document.body.children.find((c) => c.className.includes("fp-blackout"));
const isOn = () => !!layer() && layer().classList.contains("on");
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const press = () => fp.touch({ clientX: 225, clientY: 909 }, () => {}, null);

test("the dim layer takes back what HBM adds: the screen keeps the owner's brightness", () => {
  for (const pct of [5, 20, 50, 80, 100]) {
    const a = dimAlpha(pct);
    const level = (pct * NORMAL_MAX) / 100;
    const seen = HBM * Math.pow(1 - a, 2.2);
    if (a > 0.3 && a < 0.97) assert.ok(Math.abs(seen - level) / level < 0.01, `${pct}%: ${seen} vs ${level}`);
    assert.ok(a < 1, `${pct}% must not be the opaque blackout`);
  }
  assert.ok(dimAlpha(20) > dimAlpha(80), "a darker screen needs a darker layer");
  assert.equal(dimAlpha(100), 0.3, "never lighter than 0.3 (HBM glare)");
});

test("an unknown level falls back to the old full blackout", () => {
  for (const v of [null, undefined, "", "x", NaN, 0, -4]) assert.equal(dimAlpha(v), 1, String(v));
});

test("the layer keeps the sensor's surroundings black out to the keep-out circle", () => {
  const s = { x: 540, y: 2182, d: 171 };
  const dim = layerBackground("dim", s, 1, 0.5);
  assert.match(dim, /#fff 0 85px/);
  assert.match(dim, /#000 86px 120px/);
  assert.match(dim, /rgba\(0,0,0,0\.5\) 121px/);
  assert.equal(layerBackground("full", s, 1), "radial-gradient(circle 85.5px at 540px 2182px, #fff 0 85px, #000 86px)");
  assert.equal(layerBackground("dim", s, 1, 1), layerBackground("full", s, 1), "alpha 1 is the full blackout");
  assert.equal(layerBackground("spent", s, 1), "#000");
});

test("lit lock screen: a press dims (no opaque black) and the capture's end lifts it", async () => {
  fp.setDimLevel(40);
  const t = await press();
  assert.equal(fp.layerMode(), "dim");
  assert.match(layer().style.background, /rgba\(0,0,0,0\.\d+\)/, "dimmed, not black");
  assert.equal(fp.captureSpent(), false, "a lit capture is not held");
  fp.endCapture();                 // lock-fp.js on `fingerprint-captured`
  assert.equal(isOn(), false);
  t.lift();
});

test("level unknown (Settings, the confirm sheet): the press is the old blackout", async () => {
  fp.setDimLevel(null);
  const t = await press();
  assert.equal(layer().style.background, layerBackground("full", fp.SENSOR, 450 / 1080));
  t.lift();
  assert.equal(isOn(), false);
});

test("always-on wake: black through the match until home shows, never back to the lock face", async () => {
  fp.setDimLevel(40);
  fp.holdBlack(2500);                       // finger on the sensor under the always-on view (#162)
  assert.equal(fp.layerMode(), "full");
  const t = await press();                  // the wake's capture takes it over
  assert.equal(fp.layerMode(), "full", "a held black layer never turns into the dim one");
  assert.equal(fp.captureSpent(), true);    // `fingerprint-captured`: the spot goes, the screen stays black
  assert.equal(layer().style.background, "#000");
  t.lift();                                 // the finger lifts before the match arrives
  assert.equal(isOn(), true, "a lift after the capture keeps the black for the answer");
  assert.equal(fp.holdUntilUnlocked(60), true);   // verify-match
  assert.equal(fp.unlockHeld(), true, "fpStop() in finishUnlock leaves it up");
  await tick(90);
  assert.equal(isOn(), false, "a cap ends it even if the session lock never lets go");
  assert.equal(fp.unlockHeld(), false);
});

test("always-on wake, a miss: the black ends and the lock face shows the miss", async () => {
  fp.holdBlack(2500);
  const t = await press();
  fp.captureSpent();
  fp.endCapture();                          // verify-no-match
  assert.equal(isOn(), false);
  t.lift();
});

test("lock-fp.js wires it: level read on the lit face, held over a match, fpStop leaves the hold", () => {
  const src = read("ui/lock-fp.js");
  assert.match(src, /ctx\.api\("\/api\/brightness"\)\.then\(\(b\) => \{ if \(ctx && !ctx\.aod\(\)\) keepLevel\(b && b\.value\); \}\)/);
  // a fresh lock page (every lock) has the last level before its first read lands: the dark-screen wake's first press
  assert.match(src, /export function initFp\(c\) \{\n  ctx = c;\n  try \{ const v = Number\(localStorage\.getItem\(LEVEL_KEY\)\); if \(v > 0 && v <= 100\) setDimLevel\(v\); \} catch \{\}/);
  assert.match(src, /try \{ localStorage\.setItem\(LEVEL_KEY, String\(n\)\); \} catch \{\}/);
  assert.match(src, /if \(!\(n > 0 && n <= 100\)\) return;/, "a 0 (screen off) or junk level is never kept");
  assert.match(src, /if \(ev\.type === "fingerprint-captured"\) \{ if \(!captureSpent\(\)\) endCapture\(\);/);
  assert.match(src, /if \(!\(ev\.result === "verify-match" && holdUntilUnlocked\(\)\)\) endCapture\(\);/);
  assert.match(src, /export function fpStop\(\) \{\n  if \(!unlockHeld\(\)\) endCapture\(\);/);
});

test("the server puts the owner's level back before it tells the page the frame is taken", () => {
  const src = read("fprint.mjs");
  const restore = src.indexOf("await spot(false);\n      if (sent) broadcast({ type: \"fingerprint-captured\" });");
  assert.ok(restore > 0, "spot(false) comes before the fingerprint-captured broadcast");
});

test("GET /api/brightness stays open on the lock screen", () => {
  const src = read("server.mjs");
  const guard = src.slice(src.indexOf("const LOCK_GUARD"), src.indexOf("const LOCKED ="));
  assert.doesNotMatch(guard, /"\/api\/brightness"/);
});
