// node shell/test/runs.test.mjs: the run registry (shell/runs.mjs, pill1 lane): feeds, checked transitions, labels,
// the pill's order and the watchdog. HOME points at a scratch dir so runs.json never touches real state.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "runs-test-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
const R = await import("../runs.mjs");
const util = await import("../util.mjs");
const events = [];
util.setBroadcast((ev) => events.push(ev));

// labels: never coordinates, quotes or typed text
assert.equal(R.actLabel('tapped "Wi-Fi"'), "Tapped Wi-Fi");
assert.equal(R.actLabel("tapped (812,1404)"), "Tapped");
assert.equal(R.actLabel('typed 12 characters into "Search" and pressed Enter'), "Typed in Search");
assert.equal(R.actLabel("typed 5 characters"), "Typed text");
assert.equal(R.actLabel("opened cnn.com"), "Opened cnn.com");
assert.equal(R.actLabel('went back (tapped "Settings")'), "Went back");
assert.equal(R.toolLabel("Bash", "cd /home/user/phone && ls"), "Running a command");
assert.equal(R.toolLabel("webfetch", "https://www.cnn.com/world"), "Checking cnn.com");
assert.equal(R.toolLabel("mcp__phone__phone_tap"), "Tapping");
assert.equal(R.toolLabel("something_new"), "Working");
assert.equal(R.placeOf({ source: "browser", url: "https://en.m.wikipedia.org/wiki/X" }), "en.m.wikipedia.org");
assert.equal(R.placeOf({ source: "home", app: "home screen" }), "Home");
assert.equal(R.placeOf({ source: "native", app: "org.gnome.Nautilus" }), "Files");
assert.equal(R.firstSentence("Mars has two moons. Phobos and Deimos."), "Mars has two moons.");
// the done card's tail of a long answer starts at a word, with "…" in front (#299)
assert.equal(R.tailText("short answer"), "short answer");
{ const t = R.tailText("x" + "word ".repeat(200), 100); assert.ok(t.startsWith("…word "), t.slice(0, 12)); assert.ok(t.length <= 100); }
assert.deepEqual(R.choicesOf("Two contacts match. Which Sam should get it: Sam Park or Sam (work)?"), ["Sam Park", "Sam (work)"]);
assert.deepEqual(R.choicesOf("Should I send it?"), ["Yes", "No"]);
assert.deepEqual(R.choicesOf("What should the note say?"), []);

// transitions: terminal states never move
R._reset();
R._deps({ askAlive: () => true, askWatching: () => false });
R.observe({ type: "ask", turn: 1, conv: 1, state: "thinking", text: "go to cnn.com", status: "Thinking" });
let r = [...R._runs().values()][0];
assert.equal(r.source, "search");
assert.equal(r.state, "thinking");
assert.equal(r.prompt, "go to cnn.com");
R.observe({ type: "ask", turn: 1, conv: 1, state: "using", status: "Opening the app" });
assert.equal(r.state, "acting");
assert.equal(r.screen, true);
R.observe({ type: "agent-use", state: "running", owner: "ask:1", steps: [{ kind: "act", text: "opened cnn.com" }] });
R.status("Opening cnn.com");
assert.equal(r.label, "Opening cnn.com");
R.status('Typing "secret words"');
assert.equal(r.label, "Opening cnn.com", "typed text never becomes a label");
R.observe({ type: "agent-use", state: "idle", owner: "ask:1", steps: [] });
R.observe({ type: "ask", turn: 1, conv: 1, state: "done", text: "CNN's home page is open.", summary: "Opened cnn.com" });
assert.equal(r.state, "done");
assert.equal(r.label, "Opened cnn.com");
assert.ok(r.result.actions.includes("more"));
assert.equal(R.move(r, "acting"), false);
assert.equal(r.state, "done");
R.observe({ type: "ask", turn: 1, conv: 1, state: "thinking", status: "late event" });
assert.equal(r.state, "done", "a late event does not revive a finished run");
assert.ok(events.some((e) => e.type === "run" && e.run.state === "done"));

// a question back: needs, choices, then the answer goes on in the same run
R.observe({ type: "ask", turn: 2, conv: 1, state: "thinking", text: "text Sam I'm late" });
const r2 = [...R._runs().values()].find((x) => x.prompt === "text Sam I'm late");
R.observe({ type: "ask", turn: 2, conv: 1, state: "using", status: "Opening the app" });
R.observe({ type: "ask", turn: 2, conv: 1, state: "done", asking: true, text: "Two contacts match. Which Sam should get it: Sam Park or Sam (work)?" });
assert.equal(r2.state, "needs");
assert.deepEqual(r2.ask.choices, ["Sam Park", "Sam (work)"]);
// the pill shows the one that needs you first
R.observe({ type: "turn", turn: { id: "t9", thread: "th1", agent: "claude", prompt: "build a tip calculator" } });
const pill = R.pillRuns();
assert.equal(pill[0].id, r2.id);
assert.equal(pill.length, 3);   // the finished one stays for its result time
const r3 = [...R._runs().values()].find((x) => x.turn === "t9");
assert.equal(r3.source, "agents");
assert.equal(r3.place, "Claude");
R.observe({ type: "tool", id: "t9", thread: "th1", name: "Bash", detail: "npm test" });
assert.equal(r3.label, "Running a command");
R.observe({ type: "text", id: "t9", thread: "th1", text: "Built Tip Calc. ", delta: true });
R.observe({ type: "done", id: "t9", thread: "th1", ok: true, snapshot: { changes: { root: 2, home: 3 } } });
assert.equal(r3.state, "done");
assert.equal(r3.label, "Built Tip Calc.");
assert.ok(r3.result.actions.includes("undo") && r3.result.actions.includes("chat"));

// the sheet shows its own runs: the pill steps aside while it is open
R._deps({ askWatching: () => true });
assert.equal(R.pillRuns().some((x) => x.id === r2.id), false);
R._deps({ askWatching: () => false });

// the owner's answer (a new sheet turn) goes on in the same run
R.observe({ type: "ask", turn: 3, conv: 1, state: "thinking", text: "Sam Park" });
assert.equal(r2.state, "thinking");
assert.equal(r2._key, "ask:3");
// watchdog: a run whose owner is gone ends failed; one waiting on the owner does not
R.observe({ type: "ask", turn: 4, conv: 1, state: "thinking", text: "how many moons does mars have" });
const r4 = [...R._runs().values()].find((x) => x.prompt.startsWith("how many"));
R.observe({ type: "ask", turn: 3, conv: 1, state: "done", asking: true, text: "Should I send it?" });
assert.equal(r2.state, "needs");
assert.deepEqual(r2.ask.choices, ["Yes", "No"]);
R._deps({ askAlive: (k) => k !== "ask:4" });
await R.watchdog(Date.now() + R.QUIET_MS + 1000);
assert.equal(r4.state, "thinking", "one check that says gone is not enough (#37)");
await R.watchdog(Date.now() + R.QUIET_MS + 6000);
assert.equal(r4.state, "failed");
assert.equal(r4.label, "Lost track of the task");
assert.equal(r2.state, "needs");
await R.watchdog(Date.now() + R.NEEDS_MAX_MS + 1000);
assert.equal(r2.state, "stopped");

// voice: a spoken answer ends the run; a new request in the same session is a new run
R._reset();
R.observe({ type: "assistant", id: 7, state: "listening", text: "" });
assert.equal(R._runs().size, 0);
R.observe({ type: "assistant", id: 7, state: "thinking", text: "what's the weather" });
R.observe({ type: "assistant", id: 7, state: "speaking", reply: "It's 52 and cloudy." });
R.observe({ type: "assistant", id: 7, state: "thinking", text: "and tomorrow?" });
R.observe({ type: "assistant", id: 7, state: "idle" });
const v = [...R._runs().values()];
assert.equal(v.length, 2);
assert.equal(v[0].state, "done");
assert.equal(v[0].label, "It's 52 and cloudy.");
assert.equal(v[1].state, "done");
// a voice run shows on the pill only while it drives the screen
assert.equal(R.pillRuns().length, 0);

// routes
const g = await R.handle("/api/runs", "GET");
assert.equal(g.ok, true);
assert.equal(g.runs.length, 2);
assert.equal((await R.handle("/api/runs/nope/stop", "POST", {})).code, "not-found");
assert.equal((await R.handle(`/api/runs/${v[0].id}/resume`, "POST", {})).code, "owner");
assert.equal(await R.handle("/api/other", "GET"), undefined);

// #37 "Lost track" false positives: a scope check that fails says nothing, a retry's scope counts, gone twice to fail,
// and a voice or search run lives as long as the agent turn it handed its task to
{
  R._reset();
  let scope = { out: "" };
  const asked = [];
  R._deps({ turnAlive: () => false, voiceAlive: () => false, askAlive: () => false, noHaptics: true,
    scopeState: async (units) => { asked.push(units); return scope; } });
  R.observe({ type: "turn", turn: { id: "t20261121-100000-1", thread: "th1", agent: "opencode", prompt: "clean up my downloads" } });
  const tr = [...R._runs().values()][0];
  R.observe({ type: "tool", id: "t20261121-100000-1", thread: "th1", name: "bash", detail: "ls" });
  const later = (s) => Date.now() + R.QUIET_MS + s * 1000;
  for (const s of [1, 6, 11]) await R.watchdog(later(s));
  assert.equal(tr.state, "acting", "systemctl timed out (no output): never lost");
  assert.ok(asked[0].includes("phone-turn-t20261121-100000-1-r2.scope"), "the retry's scope is asked too");
  scope = { out: "inactive\nactive\ninactive", code: 0 };
  await R.watchdog(later(16));
  assert.equal(tr.state, "acting", "the turn's retry scope is active");
  scope = { out: "inactive\ninactive\ninactive", code: 3 };
  tr._seen = Date.now();
  await R.watchdog(later(21));
  assert.equal(tr.state, "acting", "gone once: looks again");
  scope = { out: "" };
  await R.watchdog(later(26));
  assert.equal(tr.state, "acting", "a failed check in between does not count as gone");
  scope = { out: "inactive\ninactive\ninactive", code: 3 };
  await R.watchdog(later(31));
  assert.equal(tr.state, "failed");
  assert.equal(tr.label, "Lost track of the task");

  // a voice request that became a task: the session closed (dismissed), the task's turn goes on
  R._reset();
  let turnUp = true;
  R._deps({ turnAlive: (id) => turnUp && id === "t20261121-100500-2", voiceAlive: () => false, scopeState: async () => ({ out: "inactive" }) });
  R.observe({ type: "assistant", id: 3, state: "thinking", text: "make me a pomodoro app" });
  R.observe({ type: "assistant", id: 3, state: "working", status: "Working on the task" });
  R.observe({ type: "turn", turn: { id: "t20261121-100500-2", thread: "th2", agent: "opencode", prompt: "make me a pomodoro app", announced: true } });
  const vr = [...R._runs().values()][0];
  assert.equal(vr.turn, "t20261121-100500-2");
  for (const s of [1, 6, 11]) await R.watchdog(later(s));
  assert.equal(vr.state, "acting", "the voice session is gone but its task's turn runs");
  turnUp = false; vr._seen = Date.now();
  for (const s of [16, 21]) await R.watchdog(later(s));
  assert.equal(vr.state, "failed", "turn and session both gone");
  console.log("ok   watchdog: failed checks, retry scopes and task turns are not lost (#37)");
}

// #37 a phone-server restart while resumeTurn carries the agent turn on: the run is not "Interrupted", the resumed
// turn's steps and end reach it
{
  R._reset();
  const saved = { seq: 9, runs: [
    { id: "run_a", source: "agents", prompt: "fix the clock app", state: "acting", label: "Editing files", place: "OpenCode", steps: [],
      turn: "t20261121-110000-1", thread: "th1", started: Date.now() - 120000, updated: Date.now(), _key: "turn:t20261121-110000-1", _seen: 0,
      _text: "Looking at the clock app." },
    { id: "run_b", source: "voice", prompt: "book a table", state: "acting", label: "Working on the task", place: "Voice", steps: [],
      turn: "t20261121-105500-3", thread: "th2", started: Date.now() - 300000, updated: Date.now(), _key: "voice:4", _seen: 0 },
    { id: "run_c", source: "search", prompt: "what's on my screen", state: "thinking", label: "Thinking", place: "Search", steps: [],
      turn: null, started: Date.now() - 20000, updated: Date.now(), _key: "old:ask:7", _seen: 0 },
    { id: "run_d", source: "agents", prompt: "rename the wallpaper", state: "acting", label: "Editing files", place: "Claude", steps: [],
      turn: "t20261121-110100-2", thread: "th3", started: Date.now() - 60000, updated: Date.now(), _key: "turn:t20261121-110100-2", _seen: 0 },
  ] };
  fs.writeFileSync(path.join(util.STATE_DIR, "runs.json"), JSON.stringify(saved));
  R.init({ turnAlive: (id) => id === "t20261121-110000-1", askAlive: () => false, voiceAlive: () => false, noHaptics: true,
    scopeState: async (units) => ({ out: units[0].includes("105500-3") ? "active\ninactive\ninactive" : "inactive\ninactive\ninactive" }) });
  const [a, b, c, d] = ["run_a", "run_b", "run_c", "run_d"].map((id) => R._runs().get(id));
  assert.equal(a._key, "turn:t20261121-110000-1", "a turn key survives the restart");
  assert.equal(b._key, "old:voice:4");
  assert.equal(b._key2, "turn:t20261121-105500-3", "a voice run's task turn stays linked");
  assert.equal(c._key, "old:ask:7", "never old:old:");
  // run_d's turn ended during the restart: resumeTurn finds its scope gone and finishes it before the check
  R.observe({ type: "done", id: "t20261121-110100-2", thread: "th3", ok: true, snapshot: null });
  assert.equal(d.state, "done", "the resumed turn's end ends the run");
  await R.afterRestart();
  assert.equal(a.state, "acting", "resumeTurn carries the turn on: not interrupted");
  assert.equal(b.state, "acting", "its task turn's scope is alive: not interrupted");
  assert.equal(c.state, "failed");
  assert.equal(c.label, "Interrupted: the server restarted");
  assert.equal(d.state, "done", "a run that ended is left as it is");
  R.observe({ type: "tool", id: "t20261121-110000-1", thread: "th1", name: "edit", detail: "apps/clock/app.js" });
  assert.equal(a.label, "Editing files");
  assert.equal(a.steps.slice(-1)[0].label, "Editing files", "the resumed turn's step reaches the run");
  R.observe({ type: "text", id: "t20261121-110000-1", thread: "th1", text: "Fixed the clock app." });
  R.observe({ type: "done", id: "t20261121-110000-1", thread: "th1", ok: true, snapshot: { changes: { home: 2 } } });
  assert.equal(a.state, "done");
  assert.equal(a.label, "Looking at the clock app.", "the label starts from the text kept across the restart");
  assert.ok(a.result.actions.includes("undo"));
  R.observe({ type: "text", id: "t20261121-105500-3", thread: "th2", text: "Booked a table for two at 7." });
  R.observe({ type: "done", id: "t20261121-105500-3", thread: "th2", ok: true, snapshot: null });
  assert.equal(b.state, "done", "with its voice session gone, the task turn's end is the voice run's end");
  assert.equal(b.label, "Booked a table for two at 7.");
  assert.deepEqual(R.restored({ _key: "old:old:ask:3" })._key, "old:old:ask:3", "an old key is left as it is");
  assert.equal(R.restored({ _key: "" })._key, "");
  console.log("ok   restart: resumed turns keep their runs, ended ones end them, gone owners are interrupted (#37)");
}
// issue #5bc7920b: the 40-minute cap stops the work, not only the label
{
  R._reset();
  const stopped = [];
  const up = new Set(["t20261121-120000-1", "t20261121-120500-2"]);
  R._deps({ turnAlive: (id) => up.has(id), voiceAlive: () => true, askAlive: () => true, noHaptics: true,
    stopTurn: (thread) => stopped.push(thread), scopeState: async () => ({ out: "active" }) });
  R.observe({ type: "turn", turn: { id: "t20261121-120000-1", thread: "th7", agent: "claude", prompt: "port the game" } });
  R.observe({ type: "assistant", id: 9, state: "thinking", text: "plan my week" });
  R.observe({ type: "assistant", id: 9, state: "working", status: "Working on the task" });
  R.observe({ type: "turn", turn: { id: "t20261121-120500-2", thread: "th8", agent: "opencode", prompt: "plan my week", announced: true } });
  R.observe({ type: "turn", turn: { id: "t20261121-121000-3", thread: "th9", agent: "codex", prompt: "tidy notes" } });
  const [ga, gv, gc] = [...R._runs().values()];
  await R.watchdog(Date.now() + R.RUN_MAX_MS - 60000);
  assert.deepEqual(stopped, [], "under the cap nothing stops");
  assert.equal(ga.state, "thinking");
  await R.watchdog(Date.now() + R.RUN_MAX_MS + 1000);
  assert.deepEqual(stopped, ["th7", "th8"], "the chat turn and the voice run's task turn are stopped");
  for (const x of [ga, gv, gc]) { assert.equal(x.state, "failed"); assert.equal(x.label, "Took too long, stopped"); }
  assert.ok(!stopped.includes("th9"), "a turn that is not running is not stopped again");
  R.observe({ type: "done", id: "t20261121-120000-1", thread: "th7", ok: false, stopped: true });
  assert.equal(ga.state, "failed", "the stopped turn's end does not change the verdict");
  console.log("ok   the 40-minute cap stops the run's turn (5bc7920b)");
}
// stopping a voice run that handed its work to a task turn stops that underlying turn too
{
  R._reset();
  const stopped = [];
  R._deps({ turnAlive: () => true, voiceAlive: () => true, askAlive: () => false, noHaptics: true,
    stopTurn: (thread) => stopped.push(thread), scopeState: async () => ({ out: "active" }) });
  R.observe({ type: "assistant", id: 12, state: "thinking", text: "build a calculator" });
  R.observe({ type: "assistant", id: 12, state: "working", status: "Working on the task" });
  R.observe({ type: "turn", turn: { id: "t20261121-122000-1", thread: "th12", agent: "opencode", prompt: "build a calculator", announced: true } });
  const vr = [...R._runs().values()][0];
  const res = await R.control(vr.id, "stop");
  assert.equal(res.ok, true);
  assert.equal(vr.state, "stopped");
  assert.deepEqual(stopped, ["th12"], "stopping a delegated voice run stops its task turn");
  console.log("ok   stopRun stops delegated voice/search task turns");
}
// #39 Decision 3 + Phase 5/6: lock-screen privacy pill, AOD text, native status-bar dot file, and ask dedupe wiring
{
  R._reset();
  const liveFile = path.join(home, "phone-live-run");
  assert.equal(fs.existsSync(liveFile), false, "no live-run file when idle");

  R.observe({ type: "turn", turn: { id: "t20261121-130000-1", thread: "th_lock", agent: "claude", prompt: "fix private budget spreadsheet" } });
  R.observe({ type: "tool", id: "t20261121-130000-1", thread: "th_lock", name: "edit", detail: "budget.csv" });
  const liveRun = [...R._runs().values()][0];
  assert.equal(fs.existsSync(liveFile), true, "live-run file written for phone-shell.py dot");
  assert.deepEqual(JSON.parse(fs.readFileSync(liveFile, "utf8")), { live: 1, needs: false, state: "acting" });

  // hideContent = false (default): short title + place shown, prompt never leaked
  util.settings.ui = { ...(util.settings.ui || {}), hideContent: false };
  const pubLock = await R.handle("/api/runs/lock", "GET");
  assert.equal(pubLock.ok, true);
  assert.equal(pubLock.hideContent, false);
  assert.equal(pubLock.runs.length, 1);
  assert.equal(pubLock.runs[0].place, "Claude");
  assert.equal(pubLock.runs[0].label, "Editing files");
  assert.equal(pubLock.runs[0].aod, "Claude · Editing files");
  assert.equal(pubLock.runs[0].thread, "th_lock");
  assert.equal("prompt" in pubLock.runs[0], false, "lock-screen view never exposes full prompt");

  // hideContent = true: generic text ONLY, no place, no thread
  util.settings.ui.hideContent = true;
  const privLock = await R.handle("/api/runs/lock", "GET");
  assert.equal(privLock.ok, true);
  assert.equal(privLock.hideContent, true);
  assert.equal(privLock.runs[0].place, "");
  assert.equal(privLock.runs[0].label, "Working");
  assert.equal(privLock.runs[0].aod, "Working");
  assert.equal(privLock.runs[0].thread, null);

  // needs state: updates live-run file and generic/visible lock copy
  R.observe({ type: "ask", turn: 20, conv: 1, state: "thinking", text: "text Alex" });
  R.observe({ type: "ask", turn: 20, conv: 1, state: "done", asking: true, text: "Which Alex: Alex A or Alex B?" });
  assert.deepEqual(JSON.parse(fs.readFileSync(liveFile, "utf8")), { live: 2, needs: true, state: "needs" });
  const privNeeds = R.lockRunView([...R._runs().values()].find((x) => x.state === "needs"), true);
  assert.equal(privNeeds.label, "Needs you · Unlock to answer");
  assert.equal(privNeeds.aod, "Needs you");
  const pubNeeds = R.lockRunView([...R._runs().values()].find((x) => x.state === "needs"), false);
  assert.ok(pubNeeds.aod.startsWith("Needs you"));

  // ending all live runs unlinks the native status-bar dot file
  R.observe({ type: "done", id: "t20261121-130000-1", thread: "th_lock", ok: true, snapshot: null });
  await R.control([...R._runs().values()].find((x) => x.state === "needs").id, "stop");
  assert.equal(fs.existsSync(liveFile), false, "live-run file removed when all runs finish");
  util.settings.ui.hideContent = false;

  // wiring checks across lock UI, phone-shell.py, ask/assistant dedupe
  const shellDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const lockHtml = fs.readFileSync(path.join(shellDir, "ui", "lock.html"), "utf8");
  const lockJs = fs.readFileSync(path.join(shellDir, "ui", "lock.js"), "utf8");
  const pyShell = fs.readFileSync(path.join(shellDir, "phone-shell.py"), "utf8");
  const serverJs = fs.readFileSync(path.join(shellDir, "server.mjs"), "utf8");
  const askUi = fs.readFileSync(path.join(shellDir, "ui", "ask.js"), "utf8");
  assert.ok(lockHtml.includes('id="aod-run"'), "AOD run line in lock.html");
  assert.ok(lockJs.includes("/api/runs/lock") && lockJs.includes("renderAodRun"), "lock.js polls /api/runs/lock and updates AOD");
  assert.ok(pyShell.includes("phone-live-run") && pyShell.includes("sbar-run"), "phone-shell.py watches phone-live-run for status bar dot");
  assert.ok(serverJs.includes("setTaskNoticeSuppressor") && serverJs.includes("ask.watchingTask"), "server.mjs suppresses duplicate task notifications when Search watches");
  assert.ok(askUi.includes('ev.type === "run"'), "ui/ask.js listens to run events to retire stale search state");
  console.log("ok   lock-screen privacy pill, AOD line, status-bar dot file, and ask dedupe (#39)");

  // #39 Decision 4: "Remember where I put it" setting (off by default) + Settings UI wiring
  const s0 = await R.handle("/api/runs/settings", "GET");
  assert.equal(s0.ok, true);
  assert.equal(s0.pillRemember, false, "Remember where I put it is off by default");
  assert.equal(s0.pillPlace, null);
  // place ignored while pillRemember is false
  const s1 = await R.handle("/api/runs/settings", "POST", { pillPlace: ["free", 10, 220] });
  assert.equal(s1.pillRemember, false);
  assert.equal(s1.pillPlace, null);
  // turning on saves valid placement, and agentd pill-settings event updates it too
  const s2 = await R.handle("/api/runs/settings", "POST", { pillRemember: true, pillPlace: ["free", 12, 240] });
  assert.equal(s2.pillRemember, true);
  assert.deepEqual(s2.pillPlace, ["free", 12, 240]);
  R.pillAction({ action: "pill-settings", pillPlace: ["dock", "right", 190] });
  assert.deepEqual((await R.handle("/api/runs/settings", "GET")).pillPlace, ["dock", "right", 190]);
  // turning back off clears saved placement
  const s3 = await R.handle("/api/runs/settings", "POST", { pillRemember: false });
  assert.equal(s3.pillRemember, false);
  assert.equal(s3.pillPlace, null);
  const settingsAssistant = fs.readFileSync(path.join(shellDir, "ui", "settings-assistant.js"), "utf8");
  const settingsIndex = fs.readFileSync(path.join(shellDir, "ui", "settings-index.js"), "utf8");
  assert.ok(settingsAssistant.includes("Remember where I put it") && settingsAssistant.includes("/api/runs/settings"),
    "settings-assistant.js exposes Remember where I put it toggle");
  assert.ok(settingsIndex.includes("Remember where I put it"), "settings-index.js indexes Remember where I put it");
  console.log("ok   Remember where I put it setting defaults off and persists when enabled (#39)");
}
fs.rmSync(home, { recursive: true, force: true });
console.log("runs.test: ok");
process.exit(0);
