// Lock screen editor settings (shell/lockstyle.mjs, board #43). node --test shell/test/lockstyle.test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { WIDGETS, LOCK_KEYS, tintOf, weightOf, widgetsOf, parseTint, parseWeight, parseWidgets, lockKeysIn } from "../lockstyle.mjs";

test("nothing stored reads as the stock look", () => {
  assert.equal(tintOf(undefined), null);
  assert.equal(weightOf(undefined), null);
  assert.deepEqual(widgetsOf(undefined), []);
});

test("stored values read back; junk reads as the default", () => {
  assert.equal(tintOf("wall"), "wall");
  assert.equal(tintOf("#A1B2C3"), "#a1b2c3");
  assert.equal(tintOf("red"), null);
  assert.equal(tintOf("#abc"), null);
  assert.equal(weightOf(437), 440);
  assert.equal(weightOf(50), null);
  assert.equal(weightOf("500"), null);
  assert.deepEqual(widgetsOf(["battery", "rocket", "battery", "date"]), ["battery", "date"]);
  assert.deepEqual(widgetsOf("weather"), []);
});

test("tint changes", () => {
  assert.deepEqual(parseTint("auto"), { value: null });
  assert.deepEqual(parseTint(null), { value: null });
  assert.deepEqual(parseTint("wall"), { value: "wall" });
  assert.deepEqual(parseTint("#FFCC00"), { value: "#ffcc00" });
  assert.match(parseTint("url(x)").error, /lockTint/);
  assert.match(parseTint(12).error, /lockTint/);
});

test("weight changes", () => {
  assert.deepEqual(parseWeight(null), { value: null });
  assert.deepEqual(parseWeight("auto"), { value: null });
  assert.deepEqual(parseWeight(300), { value: 300 });
  assert.deepEqual(parseWeight("650"), { value: 650 });
  assert.match(parseWeight(1000).error, /100 to 900/);
  assert.match(parseWeight("bold").error, /100 to 900/);
});

test("widget row changes keep the owner's order", () => {
  assert.deepEqual(parseWidgets(["alarm", "weather"]), { value: ["alarm", "weather"] });
  assert.deepEqual(parseWidgets([]), { value: [] });
  assert.deepEqual(parseWidgets(null), { value: [] });
  assert.match(parseWidgets(["weather", "weather"]).error, /once/);
  assert.match(parseWidgets(["stocks"]).error, /lockWidgets are/);
  assert.match(parseWidgets([...WIDGETS, "date"]).error, /at most/);
  assert.match(parseWidgets("date").error, /list/);
});

test("which bodies change the lock screen (passcode while locked)", () => {
  for (const k of LOCK_KEYS) assert.equal(lockKeysIn({ [k]: null }), true, k);
  assert.equal(lockKeysIn({ theme: "dark", glass: 40 }), false);
  assert.equal(lockKeysIn({ pin: "1234" }), false);
  assert.equal(lockKeysIn(null), false);
  assert.equal(lockKeysIn({ lockTint: undefined }), false);
});
