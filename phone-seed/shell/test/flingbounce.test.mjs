// #190: edgePull bounces a fling that reaches an end (settings-motion.js), with a fake scroller and clock.
import test from "node:test";
import assert from "node:assert/strict";

let now = 0, frames = [];
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
globalThis.cancelAnimationFrame = () => {};
globalThis.document = { documentElement: { dataset: {}, style: { setProperty() {} } }, hidden: false };
globalThis.matchMedia = () => ({ matches: false });
const { edgePull } = await import("../ui/settings-motion.js");

function scroller(top, height = 3000, client = 800) {
  const ls = {};
  const sc = { scrollTop: top, scrollHeight: height, clientHeight: client, style: { transform: "" },
    addEventListener: (k, f) => { ls[k] = f; } };
  edgePull(sc, sc.hooks || {});
  return { sc, ls };
}
// A fling: lift, then scroll events every 8 ms moving by step px until it hits stop.
function fling(sc, ls, step, stop) {
  ls.pointerup({ pointerId: 1 });
  for (let i = 0; i < 400; i++) {
    now += 8;
    sc.scrollTop = step < 0 ? Math.max(stop, sc.scrollTop + step) : Math.min(stop, sc.scrollTop + step);
    ls.scroll();
    if (sc.scrollTop === stop) break;
  }
}
function offsets(sc) {
  const seen = [];
  while (frames.length) {
    now += 16; frames.shift()();
    const m = /translate3d\(0,(-?[\d.e-]+)px/.exec(sc.style.transform);
    seen.push(m ? Number(m[1]) : 0);
  }
  return seen;
}

test("a fast fling to the top overshoots down and comes back to rest", () => {
  frames = []; now = 1000;
  const { sc, ls } = scroller(600);
  fling(sc, ls, -16, 0);                     // 2000 px/s
  const o = offsets(sc);
  const peak = Math.max(...o);
  assert.ok(peak > 15 && peak < 40, "peak " + peak);
  assert.equal(sc.style.transform, "");
  assert.ok(o.length > 30 && o.length < 60, "frames " + o.length);
});

test("a fling to the bottom overshoots up", () => {
  frames = []; now = 5000;
  const { sc, ls } = scroller(1800);
  fling(sc, ls, 24, 2200);                   // 3000 px/s, end at scrollHeight - clientHeight
  const o = offsets(sc);
  assert.ok(Math.min(...o) < -20, "min " + Math.min(...o));
  assert.equal(sc.style.transform, "");
});

test("a slow arrival, an old lift or a finger down: no bounce", () => {
  frames = []; now = 9000;
  let { sc, ls } = scroller(100);
  fling(sc, ls, -2, 0);                      // 250 px/s, under FLING_MIN
  assert.equal(frames.length, 0);
  ({ sc, ls } = scroller(600));
  ls.pointerup({ pointerId: 1 }); now += 3000;   // past FLING_WATCH_MS
  for (let i = 0; i < 50 && sc.scrollTop > 0; i++) { now += 8; sc.scrollTop = Math.max(0, sc.scrollTop - 16); ls.scroll(); }
  assert.equal(frames.length, 0);
});

test("a finger landing mid-bounce ends it with the scroller in place", () => {
  frames = []; now = 20000;
  const { sc, ls } = scroller(600);
  fling(sc, ls, -16, 0);
  now += 16; frames.shift()();
  assert.notEqual(sc.style.transform, "");
  ls.pointerdown({ isPrimary: true, pointerId: 2, clientX: 10, clientY: 10 });
  now += 16; frames.shift()();
  assert.equal(sc.style.transform, "");
  assert.equal(frames.length, 0);
});
