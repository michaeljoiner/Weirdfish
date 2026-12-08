// Checks for the back gesture's arm logic (shell/ui/backhint.js backTracker, #187). node --test shell/test/backhint.test.mjs
// phone-shell.py BackEdge.arm_state uses the same numbers; keep them in step.
import test from "node:test";
import assert from "node:assert/strict";
import { BACK, backTracker } from "../ui/backhint.js";

// Feed a swipe as [t ms, inward px] samples at a given speed; returns the last armed state.
const run = (bt, pts, v = 0.3) => { let a = false; for (const [t, x] of pts) a = bt.move(t, x, 0, v); return a; };

test("arms past BACK.ARM once the slow-finger wait is over", () => {
  const bt = backTracker();
  assert.equal(run(bt, [[0, 0], [20, BACK.ARM + 4]], 0), false, "too soon for a slow finger");
  assert.equal(run(bt, [[BACK.ARM_MS_SLOW, BACK.ARM + 6]], 0), true);
  assert.equal(bt.fires(BACK.ARM + 6, 0, 0), true);
});

test("a fast finger arms within ARM_MS_FAST", () => {
  const bt = backTracker();
  assert.equal(run(bt, [[0, 0], [12, 30]], 1.5), true);
});

test("does not arm short of BACK.ARM", () => {
  const bt = backTracker();
  assert.equal(run(bt, [[0, 0], [200, BACK.ARM - 2]], 0), false);
  assert.equal(bt.fires(BACK.ARM - 2, 0, 0.1), false);
});

test("pulling back RETREAT px from the deepest point cancels, even far from the edge", () => {
  const bt = backTracker();
  assert.equal(run(bt, [[0, 0], [150, 160]], 0.5), true);
  assert.equal(run(bt, [[250, 160 - BACK.RETREAT - 1]], 0), false);
  assert.equal(bt.fires(160 - BACK.RETREAT - 1, 0, 0), false, "a lift after the pull back is no Back");
});

test("coming back in REARM px after a cancel arms again", () => {
  const bt = backTracker();
  run(bt, [[0, 0], [150, 160], [250, 100]], 0.5);
  assert.equal(run(bt, [[300, 100 + BACK.REARM + 1]], 0.3), true);
});

test("a quick flick fires without arming; a steep swipe never does", () => {
  const bt = backTracker();
  bt.move(0, 0, 0, 0); bt.move(5, BACK.FLICK_PX + 2, 0, 0);
  assert.equal(bt.fires(BACK.FLICK_PX + 2, 0, BACK.FLICK_V + 0.1), true);
  const st = backTracker();
  assert.equal(run(st, [[0, 0], [200, 60]], 0) && st.move(210, 60, 200, 0), false);
  assert.equal(st.fires(60, 200, 0), false);
});
