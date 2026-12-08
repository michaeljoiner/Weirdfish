// Lock screen corner shortcuts (shell/lockcorners.mjs, board #42). node --test shell/test/lockcorners.test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { CORNER_ACTIONS, cornersOf, mergeCorners } from "../lockcorners.mjs";

test("both corners start empty", () => {
  assert.deepEqual(cornersOf(undefined), { left: null, right: null });
  assert.deepEqual(cornersOf(null), { left: null, right: null });
  assert.deepEqual(cornersOf("camera"), { left: null, right: null });
});

test("a stored action reads back, an unknown one reads as empty", () => {
  assert.deepEqual(cornersOf({ left: "flashlight", right: "camera" }), { left: "flashlight", right: "camera" });
  assert.deepEqual(cornersOf({ left: "rocket", right: "voice", extra: 1 }), { left: null, right: "voice" });
});

test("a change keeps the side it leaves out", () => {
  const r = mergeCorners({ left: "flashlight", right: null }, { right: "camera" });
  assert.deepEqual(r, { value: { left: "flashlight", right: "camera" } });
});

test("null or an empty string removes a shortcut", () => {
  assert.deepEqual(mergeCorners({ left: "flashlight", right: "camera" }, { left: null }).value, { left: null, right: "camera" });
  assert.deepEqual(mergeCorners({ left: "flashlight", right: "camera" }, { right: "" }).value, { left: "flashlight", right: null });
});

test("bad changes are refused with a reason", () => {
  assert.match(mergeCorners({}, { left: "rocket" }).error, /left is one of/);
  assert.match(mergeCorners({}, { middle: "camera" }).error, /sides are left and right/);
  assert.match(mergeCorners({}, ["camera"]).error, /lockCorners is/);
  assert.match(mergeCorners({}, "camera").error, /lockCorners is/);
});

test("every action has a name the lock knows", () => {
  assert.deepEqual(CORNER_ACTIONS, ["flashlight", "camera", "voice"]);
});
