// The voice session's timers (board #141 items 2, 5, 6 and 7). Run: node shell/test/assistantsession.test.mjs
//   2: the 60 s watchdog looks again while a task runs, the brain works or a reply still plays (a long answer was cut);
//   5: a session's delayed close is the session's, so a new listen in it cancels the close (a wake word right after a
//      short answer used to be dropped by the old timer).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-asess-test-"));
process.env.HOME = home; process.env.XDG_RUNTIME_DIR = home; process.env.PHONE_NO_OCSERVE = "1";
const A = await import("../assistant.mjs");
const now = 1_000_000;
// 2: the verdict
assert.equal(A.watchdogBusy({ t: {} }, now, false), false, "nothing running: it may end");
assert.equal(A.watchdogBusy({ t: {} }, now, true), true, "a reply still playing keeps it");
assert.equal(A.watchdogBusy({ t: {}, busyUntil: now + 1 }, now), true, "waiting on a task");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 30000 }, inBrain: true, brainActive: now - 2000 }, now), true, "the brain is working");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 30000 }, inBrain: true, brainActive: now - 200000 }, now), false, "the brain went quiet");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 16 * 60000 }, inBrain: true, brainActive: now - 1000 }, now), true, "16 min: a long phone-use task goes on (#37)");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 41 * 60000 }, inBrain: true, brainActive: now - 1000 }, now), false, "past the turn's hard cap");
const run = (last) => ({ state: "running", last });
assert.equal(A.watchdogBusy({ t: { brainStart: now - 300000 }, inBrain: true, brainActive: now - 200000 }, now, false, run(now - 150000)), true, "quiet brain, live phone-use run: it stays (#37)");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 900000 }, inBrain: true, brainActive: now - 800000 }, now, false, run(now - 11 * 60000)), false, "a run quiet past 10 min: it may end");
assert.equal(A.watchdogBusy({ t: { brainStart: now - 300000 }, inBrain: true, brainActive: now - 200000 }, now, false, { state: "idle", last: now }), false, "no run: the quiet rule as before");
console.log("ok   the watchdog's verdict");
// #37: one cap for a run. A voice task is followed as long as the run registry, the brain and agentd's screen run
// allow (it was 30 min, so a long phone-use task was reported failed while the pill still showed it working).
{
  const R = await import("../runs.mjs");
  assert.equal(A.TASK_FOLLOW_MS, R.RUN_MAX_MS);
  assert.equal(A.TASK_FOLLOW_MS, 40 * 60000);
  const py = fs.readFileSync(new URL("../agentd.py", import.meta.url), "utf8");
  assert.equal(Number(/^MAX_RUN_S = (\d+)/m.exec(py)?.[1]) * 1000, R.RUN_MAX_MS, "agentd's screen run has the same cap");
  assert.equal(A.taskFollowLeft(now - 35 * 60000, now), 5 * 60000, "after a restart: what is left of the 40 minutes");
  assert.equal(A.taskFollowLeft(now - 45 * 60000, now), 60000, "past it: a minute to find the end in the chat");
  console.log("ok   a voice task is followed for the same 40 minutes as its run");
}
// 5: the close is the session's and can be taken back
const sess = {};
let closed = 0;
A.scheduleClose(sess, () => closed++, 40);
A.cancelClose(sess);
await new Promise((r) => setTimeout(r, 80));
assert.equal(closed, 0, "a cancelled close never runs");
A.scheduleClose(sess, () => closed++, 20);
await new Promise((r) => setTimeout(r, 60));
assert.equal(closed, 1, "an untouched close runs");
assert.equal(sess.closing, null);
A.cancelClose(null); A.cancelClose({});       // harmless on a session with none
console.log("ok   a delayed close belongs to its session and a new listen cancels it");
// item 7: the wake word inside a follow-up or barge-in listen starts a new request, also without "hey" in the text
{
  const f = { trigger: "follow-up", follows: 2 };
  A.freshOnWake("what's the time", f);
  assert.deepEqual([f.trigger, f.follows], ["follow-up", 2], "plain follow-up words keep the conversation");
  f.wakeHit = Date.now();
  A.freshOnWake("computer what's the time", f);
  assert.deepEqual([f.trigger, f.follows, f.wakeHit], ["wake", 0, 0], "a spotter hit in this listen makes it new");
  const b = { trigger: "barge", follows: 1, wakeHit: Date.now() - 20000 };
  A.freshOnWake("and tomorrow", b);
  assert.equal(b.trigger, "barge", "an old hit does not count");
  const w = { trigger: "wake", follows: 0, wakeHit: Date.now() };
  A.freshOnWake("what's the time", w);
  assert.equal(w.trigger, "wake");
  console.log("ok   a wake word in a follow-up or barge-in listen is a new request");
}
// item 6: a stopped wake listener comes back after 5, 15, then every 60 s
assert.deepEqual([1, 2, 3, 4, 9].map(A.wakeRetryDelay), [5000, 15000, 60000, 60000, 60000]);
assert.equal(A.wakeRetryDelay(0), 5000);
console.log("ok   the wake listener's restart backoff is 5, 15, then 60 s");
// cu lane 2026-11-17: a question back mid-task keeps the run and listens; phone-use requests may think, questions not;
// a task the owner stopped sends no "That didn't work" (issue #1415)
assert.equal(A.asksOwner("Which song should I search for?"), true);
assert.equal(A.asksOwner("What should the note say?\""), true);
assert.equal(A.asksOwner("Done, the timer is set."), false);
assert.equal(A.useEffort("open YouTube in the browser and search for lofi", { useEffort: "low" }), "low");
assert.equal(A.useEffort("go to drudgereport.com", { useEffort: "low" }), "low");
assert.equal(A.useEffort("what is the capital of France", { useEffort: "low" }), null);
assert.equal(A.useEffort("open YouTube in the browser", {}), null);
assert.equal(A.stoppedByOwner({ state: "error", error: "Stopped" }), true);
assert.equal(A.stoppedByOwner({ state: "error", error: "the agent stopped with an error" }), false);
assert.equal(A.multiStep("Open the Weather app and check today's weather, then open the Clock app and start a 2 minute timer."), true);
assert.equal(A.multiStep("Open the Weather app and tell me today's high"), true);
assert.equal(A.multiStep("turn on wifi and bluetooth"), false);
assert.equal(A.multiStep("set a timer for 5 minutes"), false);
console.log("ok   questions back, thinking for phone use, no notice for a stopped task, several steps go to the brain");
// #237: a tap on the answer card. What the session allows.
{
  assert.equal(A.lingerMs("It's ten past three."), 5000, "a short answer stays 5 s");
  assert.ok(A.lingerMs("x".repeat(200)) > 9000 && A.lingerMs("x".repeat(5000)) === 15000 && A.lingerMs(undefined) === 5000, "a long one longer, 15 s at most");
  assert.ok(A.openPlan(null).error, "no session: nothing to open");
  assert.ok(A.openPlan({ shown: null }).error, "no answer on the card yet");
  const s = { shown: { q: "what time is it", a: "It's 3:40.", intent: "time" } };
  assert.ok(A.openPlan(s, true).error, "a locked phone opens nothing");
  assert.deepEqual(A.openPlan(s), { note: true }, "a quick answer is not in the chat: write it first");
  s.notedQ = "what time is it";
  assert.deepEqual(A.openPlan(s), { note: false }, "already written for this question");
  s.shown = { q: "and tomorrow", a: "Rain.", intent: "weather" };
  assert.deepEqual(A.openPlan(s), { note: true }, "a follow-up is a new pair");
  s.inBrain = true;
  assert.deepEqual(A.openPlan(s), { wait: true }, "the brain is still writing");
  assert.deepEqual(A.openPlan({ shown: { q: "make an app", a: "Done.", intent: "task" } }), { note: false }, "a task's turns are in the chat already");
  console.log("ok   the answer card's tap: what to do with the session");
}
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
