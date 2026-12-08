// The lock screen editor's clock style picker (shell/ui/lockpicker.js, board #46): it scrolls freely with momentum,
// comes to rest on the nearest style, chooses the centred or tapped one, and opens on the saved style once without
// moving back to it afterwards (#43's strip snapped back to the first style). A fake clock, frames and DOM.
// node --test shell/test/lockpicker.test.mjs

import test from "node:test";
import assert from "node:assert/strict";

let now = 0, frames = [];
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
globalThis.cancelAnimationFrame = () => { frames = []; };
const { pickerModel, bindPicker, PICK } = await import("../ui/lockpicker.js");

const PITCH = 92, N = 14;

// Drives the model like a finger: down at x, then moves of dx every 8 ms, then the lift. Returns up()'s answer.
function swipe(m, { x = 300, steps = 6, dx = -40, hold = 0 } = {}) {
  m.down(x, now);
  for (let i = 1; i <= steps; i++) { now += 8; m.move(x + dx * i, now); }
  now += hold;
  return m.up(now);
}
// Steps the model's settle at 60 fps until it rests (or 5 s). Returns the offsets it went through.
function settle(m) {
  const seen = [];
  for (let i = 0; i < 300; i++) { now += 16.7; const r = m.step(now); seen.push(r.offset); if (r.done) break; }
  return seen;
}
const atItem = (m) => Math.abs(m.offset / m.pitch - Math.round(m.offset / m.pitch)) < 1e-9;

test("it opens on the saved style, without a settle", () => {
  const hits = [];
  const m = pickerModel({ count: N, pitch: PITCH, index: 9, onSettle: (i) => hits.push(i) });
  assert.equal(m.offset, 9 * PITCH);
  assert.equal(m.centred(), 9);
  assert.equal(m.step(now).done, true);
  assert.deepEqual(hits, []);
});

test("a fling carries on with momentum, past the next style, and comes to rest on one", () => {
  const hits = [];
  const m = pickerModel({ count: N, pitch: PITCH, index: 0, onSettle: (i) => hits.push(i) });
  const r = swipe(m, { dx: -30 });               // 3.75 px/ms to the left: the row moves on to the right
  assert.ok(r.target >= 3, "a fast fling goes several styles on, got " + r.target);
  const seen = settle(m);
  assert.ok(atItem(m), "rests exactly on a style: " + m.offset);
  assert.equal(m.centred(), r.target);
  assert.deepEqual(hits, [r.target], "chooses the style it rests on, once");
  // the regression: it never runs back toward the first style on the way
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1] - 1e-9, "moved back at frame " + i);
});

test("the styles on the right can be reached, and a fling stops at the last one", () => {
  const m = pickerModel({ count: N, pitch: PITCH, index: 0 });
  for (let k = 0; k < 6; k++) { swipe(m, { dx: -45 }); settle(m); }
  assert.equal(m.centred(), N - 1);
  assert.equal(m.offset, (N - 1) * PITCH);
});

test("the settle starts at the finger's speed: no jolt at the lift", () => {
  const m = pickerModel({ count: N, pitch: PITCH, index: 2 });
  const r = swipe(m, { dx: -12 });             // 1.5 px/ms
  const v = 1.5, x0 = m.offset;
  now += 1;
  m.step(now);
  const vSettle = m.offset - x0;               // px in the first ms
  assert.ok(r.target > 2);
  assert.ok(Math.abs(vSettle - v) / v < 0.25 || m.dur === PICK.minDur || m.dur === PICK.maxDur, "settle speed " + vSettle + " vs finger " + v);
});

test("a slow drag that stops snaps to the nearest style", () => {
  const m = pickerModel({ count: N, pitch: PITCH, index: 4 });
  const r = swipe(m, { dx: -10, steps: 6, hold: 200 });      // 60 px left, then held still: no speed left
  assert.equal(m.velocity(now), 0);
  assert.equal(r.target, 5);                    // 4 + 60/92 rounds to 5
  settle(m);
  assert.equal(m.offset, 5 * PITCH);
  const m2 = pickerModel({ count: N, pitch: PITCH, index: 4 });
  assert.equal(swipe(m2, { dx: -5, steps: 6, hold: 200 }).target, 4);   // 30 px: back to where it was
});

test("past either end the row gives a little, then goes back to the end", () => {
  const m = pickerModel({ count: N, pitch: PITCH, index: 0 });
  m.down(100, now);
  now += 8; m.move(110, now);                   // past the tap slop: the row follows from here
  now += 8; m.move(410, now);                   // 300 px past the first style
  assert.ok(m.offset < 0 && m.offset >= -PICK.maxOver, "rubber band: " + m.offset);
  now += 300;
  assert.equal(m.up(now).target, 0);
  settle(m);
  assert.equal(m.offset, 0);
});

test("a touch that does not move is a tap, and moves nothing", () => {
  const hits = [];
  const m = pickerModel({ count: N, pitch: PITCH, index: 3, onSettle: (i) => hits.push(i) });
  m.down(200, now); now += 30; m.move(203, now); now += 40;
  assert.deepEqual(m.up(now), { tap: true });
  assert.equal(m.offset, 3 * PITCH);
  assert.deepEqual(hits, []);
});

test("a touch on a moving row stops it there, on the nearest style, and is not a tap", () => {
  const hits = [];
  const m = pickerModel({ count: N, pitch: PITCH, index: 0, onSettle: (i) => hits.push(i) });
  swipe(m, { dx: -40 });
  for (let i = 0; i < 4; i++) { now += 16.7; m.step(now); }
  const mid = m.offset;
  m.down(300, now); now += 50;
  const r = m.up(now);
  assert.equal(r.caught, true);
  assert.equal(r.tap, undefined);
  settle(m);
  assert.equal(m.centred(), Math.round(mid / PITCH));
  assert.deepEqual(hits, [m.centred()]);
});

// ---- the page side, on a fake DOM ----
function fakeDom(count, index, extra = {}) {
  const ls = {};
  const classes = new Set();
  const view = {
    scrollLeft: 0,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    addEventListener: (k, f) => { (ls[k] = ls[k] || []).push(f); },
    setPointerCapture() {},
  };
  const track = { style: { transform: "" } };
  const items = Array.from({ length: count }, (_, i) => ({ offsetLeft: 150 + i * PITCH, offsetWidth: 84, focus() {}, closest() { return this; } }));
  const fire = (k, e) => { for (const f of ls[k] || []) f({ isPrimary: true, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {}, timeStamp: now, ...e }); };
  const chosen = [];
  const p = bindPicker(view, track, { items: () => items, index, onSelect: (i, how) => chosen.push([i, how]), ...extra });
  const run = () => { for (let k = 0; k < 400 && frames.length; k++) { const fs = frames; frames = []; now += 16.7; for (const f of fs) f(now); } };
  return { view, track, items, fire, chosen, p, run };
}
const tx = (track) => Number(/translate3d\((-?[\d.]+)px/.exec(track.style.transform)[1]);

test("page: opens on the saved style with no animation", () => {
  frames = [];
  const d = fakeDom(N, 7);
  assert.equal(tx(d.track), -7 * PITCH);
  assert.equal(frames.length, 0, "no frames asked for at open");
  assert.deepEqual(d.chosen, []);
});

test("page: a drag sideways flings, rests on a style and chooses it; the click after it is not a tap", () => {
  frames = [];
  const d = fakeDom(N, 0);
  d.fire("pointerdown", { clientX: 300, clientY: 500 });
  for (let i = 1; i <= 6; i++) { now += 8; d.fire("pointermove", { clientX: 300 - 35 * i, clientY: 502 }); }
  assert.ok(d.view.classList.contains("dragging"));
  d.fire("pointerup", { clientX: 90, clientY: 502 });
  d.fire("click", { target: d.items[0] });     // the browser's click after the lift
  d.run();
  assert.equal(d.chosen.length, 1, JSON.stringify(d.chosen));
  const [i, how] = d.chosen[0];
  assert.equal(how, "drag");
  assert.ok(i >= 3);
  assert.equal(tx(d.track), -i * PITCH);
  assert.equal(d.p.index(), i);
});

test("page: a tap on a style chooses it at once and scrolls it to the middle, without choosing again", () => {
  frames = [];
  const d = fakeDom(N, 2);
  d.fire("pointerdown", { clientX: 380, clientY: 500 });
  now += 60;
  d.fire("pointerup", { clientX: 381, clientY: 500 });
  d.fire("click", { target: d.items[4] });
  assert.deepEqual(d.chosen, [[4, "tap"]]);
  d.run();
  assert.equal(tx(d.track), -4 * PITCH);
  assert.deepEqual(d.chosen, [[4, "tap"]], "the scroll to it does not choose a second time");
});

test("page: a change made elsewhere moves the row quietly, but never from under a finger", () => {
  frames = [];
  const d = fakeDom(N, 1);
  d.p.to(6, true);
  d.run();
  assert.equal(tx(d.track), -6 * PITCH);
  assert.deepEqual(d.chosen, []);
  d.fire("pointerdown", { clientX: 300, clientY: 500 });
  d.p.to(2, true);
  assert.equal(frames.length, 0);
  assert.equal(tx(d.track), -6 * PITCH);
});

test("page: a vertical drag is the sheet's scroll, not the row's", () => {
  frames = [];
  const d = fakeDom(N, 5);
  d.fire("pointerdown", { clientX: 300, clientY: 500 });
  for (let i = 1; i <= 5; i++) { now += 8; d.fire("pointermove", { clientX: 302, clientY: 500 - 30 * i }); }
  d.fire("pointercancel", { clientX: 302, clientY: 350 });
  d.run();
  assert.equal(tx(d.track), -5 * PITCH);
  assert.deepEqual(d.chosen, []);
});

test("page: arrow keys step through the styles", () => {
  frames = [];
  const d = fakeDom(N, 5);
  d.fire("keydown", { key: "ArrowRight" });
  d.fire("keydown", { key: "ArrowRight" });
  d.run();
  assert.deepEqual(d.chosen, [[6, "key"], [7, "key"]]);
  assert.equal(tx(d.track), -7 * PITCH);
});

test("page: each style that reaches the middle under a dragging finger is a detent (a haptic tick); none at a tap", () => {
  frames = [];
  const det = [];
  const d = fakeDom(N, 0, { onDetent: (i) => det.push(i) });
  d.fire("pointerdown", { clientX: 400, clientY: 500 });
  for (let i = 1; i <= 10; i++) { now += 16; d.fire("pointermove", { clientX: 400 - 30 * i, clientY: 500 }); }   // 300 px: 3 styles on
  assert.deepEqual(det, [1, 2, 3]);
  now += 200;                                   // held still, then lifted: no fling
  d.fire("pointerup", { clientX: 100, clientY: 500 });
  d.run();
  assert.deepEqual(d.chosen, [[3, "drag"]]);
  d.fire("pointerdown", { clientX: 200, clientY: 500 }); now += 50; d.fire("pointerup", { clientX: 200, clientY: 500 });
  assert.deepEqual(det, [1, 2, 3]);
});
