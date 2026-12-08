// A turn's output watcher and OpenCode retry watcher (turnwatch.mjs, #80).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startTurnWatch, stopTurnWatch } from "../turnwatch.mjs";

function fakeWatch() {
  const w = new EventEmitter();
  w.closed = false; w.close = () => { w.closed = true; };
  const fn = (dir, opts, cb) => { w.cb = cb; w.dir = dir; return w; };
  return { w, fn };
}

test("inotify path: 5 s check, kicks only for this turn's file", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { w, fn } = fakeWatch();
  let kicks = 0;
  const rt = {};
  startTurnWatch(rt, { dir: "/turns", base: "t1.out", read() {}, kick() { kicks++; }, oc: null, watch: fn });
  assert.equal(w.dir, "/turns");
  w.cb("change", "t1.out"); w.cb("change", "other.out"); w.cb("rename", null);
  assert.equal(kicks, 2);
  assert.equal(rt.ocTimer, null, "no retry watcher for other runners");
  assert.ok(rt.timer);
  stopTurnWatch(rt);
  assert.equal(w.closed, true);
  assert.equal(rt.timer, null);
});

test("a watcher error keeps the OpenCode retry watcher (was dropped before #80)", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { w, fn } = fakeWatch();
  let reads = 0, ocCalls = 0;
  const rt = {};
  startTurnWatch(rt, { dir: "/turns", base: "t1.out", read() { reads++; }, kick() {}, oc: async () => { ocCalls++; }, watch: fn });
  assert.ok(rt.ocTimer, "OpenCode turn arms its retry watcher");
  w.emit("error", new Error("inotify gone"));
  assert.equal(w.closed, true);
  assert.equal(rt.watch, null);
  assert.ok(rt.ocTimer, "retry watcher re-armed after the watcher failed");
  t.mock.timers.tick(5000);
  assert.equal(ocCalls, 1, "retry watcher still runs every 5 s");
  assert.equal(reads, 20, "falls back to a 250 ms poll");
  stopTurnWatch(rt);
  t.mock.timers.tick(10000);
  assert.equal(ocCalls, 1, "stop clears everything");
  assert.equal(reads, 20);
});

test("no inotify at all: 250 ms poll and the retry watcher", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let reads = 0, ocCalls = 0;
  const rt = {};
  startTurnWatch(rt, { dir: "/x", base: "b", read() { reads++; }, kick() {}, oc: async () => { ocCalls++; },
    watch() { throw new Error("ENOSPC"); } });
  t.mock.timers.tick(1000);
  assert.equal(reads, 4);
  t.mock.timers.tick(4000);
  assert.equal(ocCalls, 1);
  stopTurnWatch(rt);
});

test("a rejected retry check does not escape", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const rt = {};
  const { fn } = fakeWatch();
  startTurnWatch(rt, { dir: "/x", base: "b", read() {}, kick() {}, oc: async () => { throw new Error("boom"); }, watch: fn });
  t.mock.timers.tick(5000);
  stopTurnWatch(rt);
});
