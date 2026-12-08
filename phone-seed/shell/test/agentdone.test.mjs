// #88: every assistant request and agent turn ends in a Done or "Stopped: why" the owner can see.
// Run: node phone-seed/shell/test/agentdone.test.mjs   (scratch HOME, never talks to the phone)
//   - assistant.mjs outcomeOf/stoppedWhy: which end shows Done, which Stopped, which nothing
//   - runs.mjs: the overlay's done/stopped events end the voice run at once (the status bar dot stops)
//   - notifications.mjs turnNotice: "Done: <ask>" / "Stopped: <why>", none for the owner's Stop
//   - ui/chat.js wrapUp: the wrap-up row of the newest turn
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-agentdone-test-"));
process.env.HOME = home; process.env.XDG_RUNTIME_DIR = home; process.env.PHONE_NO_OCSERVE = "1";
const A = await import("../assistant.mjs");
const R = await import("../runs.mjs");
const N = await import("../notifications.mjs");
const util = await import("../util.mjs");
util.setBroadcast(() => {});

let n = 0;
const ok = (name) => { n++; console.log(`ok   ${name}`); };

// ---- assistant.mjs: the outcome of end() ----
{
  const { outcomeOf, stoppedWhy, STOP_SHOW_MS } = A;
  assert.equal(outcomeOf({ delay: 5000, state: "speaking" }).state, "done", "an answer that lingers ends Done");
  assert.equal(outcomeOf({ delay: 5000, state: "speaking" }).chime, true);
  assert.equal(outcomeOf({ delay: 5000, state: "speaking", chimed: true }).chime, false, "a quiet action's chime is not played twice");
  assert.equal(outcomeOf({ delay: 0, state: "speaking" }), null, "the pill's own answer (no linger): nothing on the overlay");
  assert.equal(outcomeOf({ delay: 0, state: "listening" }), null, "an empty listen or the owner's Stop end silently");
  assert.equal(outcomeOf({}), null);
  const e = outcomeOf({ error: "Voice input is not installed" });
  assert.equal(e.state, "stopped");
  assert.equal(e.why, "Voice input is not installed");
  assert.ok(e.hold >= STOP_SHOW_MS, "a stop is held long enough to read");
  const t = outcomeOf({ outcome: { state: "stopped", why: "It took too long" }, state: "thinking" });
  assert.equal(t.state, "stopped"); assert.equal(t.why, "It took too long"); assert.equal(t.chime, true);
  const w = outcomeOf({ outcome: { state: "stopped", why: "Still working. You'll get a notification when it's done" }, delay: 800 });
  assert.equal(w.hold, STOP_SHOW_MS);
  assert.equal(stoppedWhy("stopped: the agent quit."), "The agent quit");
  assert.equal(stoppedWhy("  network   down!  "), "Network down");
  assert.equal(stoppedWhy(""), "Something went wrong");
  assert.equal(stoppedWhy("Stopped"), "Something went wrong");
  assert.ok(stoppedWhy("x".repeat(400)).length <= 141);
  ok("assistant outcomeOf / stoppedWhy");
}

// ---- runs.mjs: the voice run ends on the overlay's done or stopped, not at the session's close ----
{
  R._reset();
  R.observe({ type: "assistant", id: 41, state: "thinking", text: "turn on night light" });
  R.observe({ type: "assistant", id: 41, state: "working", status: "Working on the task" });
  R.observe({ type: "assistant", id: 41, state: "done", status: "Done" });
  let v = [...R._runs().values()];
  assert.equal(v.length, 1); assert.equal(v[0].state, "done", "done ends the run");
  R.observe({ type: "assistant", id: 41, state: "idle" });
  assert.equal([...R._runs().values()][0].state, "done", "the idle after it changes nothing");

  R._reset();
  R.observe({ type: "assistant", id: 42, state: "thinking", text: "open weather" });
  R.observe({ type: "assistant", id: 42, state: "stopped", error: "It took too long", status: "Stopped: It took too long" });
  v = [...R._runs().values()];
  assert.equal(v[0].state, "failed"); assert.equal(v[0].label, "It took too long");
  assert.ok(!R.LIVE.has(v[0].state), "the status bar dot stops at once");

  R._reset();
  R.observe({ type: "assistant", id: 43, state: "thinking", text: "make me a game" });
  R.observe({ type: "assistant", id: 43, state: "working", status: "Writing files" });
  R.observe({ type: "assistant", id: 43, state: "stopped", error: "Still working. You'll get a notification when it's done" });
  v = [...R._runs().values()];
  assert.equal(v[0].state, "stopped", "the task-wait timeout is not a failure");
  ok("runs: done / stopped end the voice run");
}

// ---- notifications.mjs: the finished turn's notice ----
{
  const { turnNotice } = N;
  assert.deepEqual(turnNotice({ prompt: "make the clock orange", ok: true, files: 2 }),
    { title: "Done: make the clock orange", body: "2 file changes. Tap to see or undo." });
  assert.equal(turnNotice({ prompt: "hi", ok: true }).body, "Tap to see the answer.");
  assert.equal(turnNotice({ ok: true }).title, "Done");
  const long = turnNotice({ prompt: "please build me a tiny pomodoro timer app with a big start button and a ring", ok: true, files: 1 });
  assert.ok(long.title.length <= 66 && long.title.endsWith("…"), long.title);
  assert.ok(long.body.startsWith("please build me"), "the whole ask goes in the body");
  const bad = turnNotice({ prompt: "fix wifi", ok: false, error: { text: "Error: the agent is not signed in.", code: "auth" } });
  assert.equal(bad.title, "Stopped: the agent is not signed in"); assert.equal(bad.body, "fix wifi");
  assert.equal(turnNotice({ prompt: "x", ok: false }).title, "Stopped: it did not finish");
  assert.equal(turnNotice({ prompt: "x", ok: false, stopped: true }), null, "the owner's Stop: no notice");
  assert.equal(turnNotice({ prompt: "x", ok: false, error: { text: "Stopped", code: "stopped" } }), null);
  ok("notifications turnNotice");
}

// ---- ui/chat.js: the wrap-up row ----
{
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../ui/chat.js"), "utf8");
  const a = src.indexOf("// ---------- wrap-up line (#88)"), b = src.indexOf("// ---------- end wrap-up");
  assert.ok(a > 0 && b > a, "wrap-up section found");
  const wrapUp = new Function(src.slice(a, b) + "\nreturn wrapUp;")();
  const steps = (k) => Array.from({ length: k }, () => ({}));
  assert.equal(wrapUp({ ok: null, endedAt: null, steps: [] }, true, ""), null, "a running turn has no wrap-up");
  assert.deepEqual(wrapUp({ ok: true, endedAt: "t", steps: steps(3) }, true, "2 files"), { kind: "ok", label: "Done", parts: ["Done", "3 steps", "2 files changed"] });
  assert.deepEqual(wrapUp({ ok: true, endedAt: "t", steps: steps(1) }, true, "").parts, ["Done", "1 step"]);
  assert.deepEqual(wrapUp({ ok: true, endedAt: "t", steps: [] }, false, "1 setting"), { kind: "", label: "", parts: ["1 setting changed"] }, "older turns keep the plain row");
  assert.equal(wrapUp({ ok: true, endedAt: "t", steps: [] }, false, ""), null);
  assert.equal(wrapUp({ ok: false, endedAt: "t", steps: [], error: { text: "Stopped", code: "stopped" } }, true, "").label, "Stopped");
  const f = wrapUp({ ok: false, endedAt: "t", steps: steps(2), error: { text: "Error: model quota exceeded.", code: "quota" } }, true, "");
  assert.equal(f.kind, "stop"); assert.equal(f.label, "Stopped: model quota exceeded");
  assert.ok(wrapUp({ ok: false, endedAt: "t", steps: [], error: { text: "y ".repeat(80) } }, true, "").label.length <= 70);
  ok("chat wrapUp");
}

console.log(`${n} groups passed`);
process.exit(0);
