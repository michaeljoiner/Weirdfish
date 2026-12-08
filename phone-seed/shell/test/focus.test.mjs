// Checks for Focus (shell/focus.mjs, board #76). node --test shell/test/focus.test.mjs
// The clock, the notifyd call and the contact lookup are stand-ins; HOME is a temporary folder (settings.json).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "focus-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const F = await import("../focus.mjs");
let now = new Date(2026, 10, 9, 21, 0).getTime();        // a Monday, 9 pm
const dnd = [];
const BOOK = { "+15550102020": { id: "c1", favorite: true }, "+15550107788": { id: "c2", favorite: false } };
F.init({ rpc: async (cmd, a) => { dnd.push(a.on); return { ok: true }; }, now: () => now, lookup: (n) => BOOK[n] || null });
const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime();
const post = (p, b) => F.handle(p, "POST", b);

test("the four modes and their defaults", async () => {
  const s = await F.handle("/api/focus", "GET", {});
  assert.deepEqual(s.modes.map((m) => m.id), ["dnd", "sleep", "work", "personal"]);
  assert.equal(s.active, null);
  assert.equal(s.modes.find((m) => m.id === "sleep").calls, "favorites");
  assert.equal(F.callAllowed("+15550107788"), null);           // no Focus: Do Not Disturb's own rule applies
});

test("on and off drive Do Not Disturb; callers follow 'calls from'", async () => {
  dnd.length = 0;
  let r = await post("/api/focus", { on: "work" });
  assert.equal(r.active, "work"); assert.deepEqual(dnd, [true]);
  assert.equal(F.callAllowed("+15550107788"), true);           // work: everyone
  await post("/api/focus/mode", { id: "work", calls: "people", people: ["c2"] });
  assert.equal(F.callAllowed("+15550107788"), true);
  assert.equal(F.callAllowed("+15550102020"), false);          // a favorite, but not chosen
  await post("/api/focus/mode", { id: "work", calls: "favorites" });
  assert.equal(F.callAllowed("+15550102020"), true);
  assert.equal(F.callAllowed("+19999999999"), false);
  assert.equal((await post("/api/focus/mode", { id: "work", calls: "vip" })).ok, false);
  assert.equal((await post("/api/focus", { on: "gaming" })).ok, false);
  r = await post("/api/focus", { on: null });
  assert.equal(r.active, null); assert.deepEqual(dnd, [true, false]);
});

test("a timed Focus ends by itself", async () => {
  now = at(9, 21);
  await post("/api/focus", { on: "personal", minutes: 60 });
  now = at(9, 21, 59); await F.tick(); assert.equal(F.state().active, "personal");
  now = at(9, 22, 1); await F.tick(); assert.equal(F.state().active, null);
});

test("a schedule across midnight starts and ends it; a manual off holds until the window ends", async () => {
  await post("/api/focus/mode", { id: "sleep", schedule: { on: true, start: "22:30", end: "06:30", days: [1, 2, 3, 4, 5] } });
  const { windowAt } = F._test, sleep = () => F.state().modes.find((m) => m.id === "sleep");
  assert.equal(windowAt(sleep(), at(9, 22)), null);
  assert.deepEqual(windowAt(sleep(), at(10, 2)), [at(9, 22, 30), at(10, 6, 30)]);   // Monday night into Tuesday
  assert.equal(windowAt(sleep(), at(8, 23)), null);                               // Sunday is not on the list
  now = at(9, 22, 31); await F.tick();
  assert.equal(F.state().active, "sleep"); assert.equal(F.state().auto, true);
  await post("/api/focus", { on: null });                                          // the owner turns it off at 22:40
  now = at(9, 23); await F.tick(); assert.equal(F.state().active, null);          // stays off tonight
  now = at(10, 6, 31); await F.tick(); assert.equal(F.state().active, null);
  now = at(10, 22, 31); await F.tick(); assert.equal(F.state().active, "sleep");  // the next night it comes back
  now = at(11, 6, 31); await F.tick(); assert.equal(F.state().active, null);       // and ends at 6:30
});

test("Do Not Disturb going off (the control center) ends a Focus", async () => {
  now = at(12, 12);
  await post("/api/focus", { on: "dnd" });
  F.onDnd(false);
  assert.equal(F.state().active, null);
  assert.equal((await post("/api/focus/mode", { id: "sleep", schedule: { start: "25:00" } })).ok, false);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

// #184: repeat callers and messages from allowed people.
test("repeat callers: a second call from one number within 3 min rings, under Do Not Disturb or any Focus", async () => {
  await post("/api/focus", { on: null });
  F._test.recent.clear();
  const n = "+15550109999";                                      // not a contact
  assert.equal(F.callAllowed(n, "a"), null);                     // the first call: DND's own rule (quiet)
  F.noteCall(n, "a");
  assert.equal(F.callAllowed(n, "a"), null, "the same call checked again is still the first");
  now += 2 * 60000;
  assert.equal(F.callAllowed(n, "b"), true, "a second call 2 min later rings");
  await post("/api/focus", { on: "sleep" });
  assert.equal(F.callAllowed(n, "b"), true, "through a Focus too");
  F.noteCall(n, "b");
  now += 4 * 60000;
  assert.equal(F.callAllowed(n, "c"), false, "4 min after the last call: not a repeat (sleep lets favorites only)");
  F.noteCall("1 (555) 010-9999", "d");                          // the same number written another way
  now += 30000;
  assert.equal(F.callAllowed("+15550109999", "e"), true);
});

test("repeat callers: the setting turns it off and sets the minutes", async () => {
  F._test.recent.clear();
  let r = await post("/api/focus/repeat", { on: false });
  assert.deepEqual(r.repeat, { on: false, minutes: 3 });
  F.noteCall("+15550101111", "x"); now += 60000;
  assert.equal(F.callAllowed("+15550101111", "y"), false);       // sleep is still on: favorites only
  r = await post("/api/focus/repeat", { on: true, minutes: 15 });
  assert.deepEqual(r.repeat, { on: true, minutes: 15 });
  now += 10 * 60000;
  assert.equal(F.callAllowed("+15550101111", "y"), true);
  assert.equal((await post("/api/focus/repeat", { minutes: 30 })).ok, false);
  assert.deepEqual((await F.handle("/api/focus", "GET", {})).repeat, { on: true, minutes: 15 });
  await post("/api/focus/repeat", { minutes: 3 });
});

test("messages: only the active Focus's people get through", async () => {
  await post("/api/focus", { on: null });
  assert.equal(F.messageAllowed("+15550107788"), false, "no Focus on");
  await post("/api/focus/mode", { id: "personal", people: ["c2"] });
  await post("/api/focus", { on: "personal" });
  assert.equal(F.messageAllowed("+15550107788"), true);
  assert.equal(F.messageAllowed("+15550102020"), false, "a favorite who is not in the list");
  assert.equal(F.messageAllowed("+15550100000"), false, "not a contact");
  assert.equal(F.messageAllowed(""), false);
  await post("/api/focus", { on: null });
});
