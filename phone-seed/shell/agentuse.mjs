// Phone use for agents (board #37, docs/AGENT-USE.md): read the screen as a list of elements, act on it like a finger,
// check what changed. Every agent reaches this through the phone-tools MCP server (screen_read, screen_look, tap,
// type_text, scroll, swipe, navigate) or the HTTP routes below; the hands and the visible cursor are phone-agentd
// (shell/agentd.py, socket $XDG_RUNTIME_DIR/phone-agentd.sock).
//
// Perception, merged into one list in panel px (portrait 1080x2412), best source first:
//   home screen and the phone's web apps   the home page's own dump (GET /api/ui-text, app.js uiDump)
//   the browser and Chromium web apps      the browser extension's page snapshot (bg.js "agent" command via bar.py)
//   GTK and other native apps              AT-SPI through phone-agentd ("a11y")
//   Android (Waydroid)                     uiautomator dump inside the container
//   anything                               a screenshot (screen_look) for models that read images
// Element ids (e1, e2 ...) are valid for the snapshot they came from; acting on an id from an older snapshot is
// refused so the agent never taps where something used to be.
//
// Rules, enforced here and in agentd, not left to the model:
//   - nothing while the phone is locked, the screen is not on, or a "Confirm it's you" prompt is up;
//   - the owner's Stop (the pill or the Agents card) ends the run, the pill's Pause holds it (touching the screen never
//     does, owner 2026-11-08), a lock (the power key) pauses it until the unlock (2026-11-18), and every later action
//     answers stopped/paused until the agent says so to the owner;
//   - never types into a password field, never acts on the lock screen or Settings > Security;
//   - risky steps (taps on pay, buy, send, delete, post, call, install ..., taps on controls it cannot read, Enter
//     outside a search or address field) need the owner's finger or passcode on the OS prompt (auth.confirm,
//     fingerprint lane); never the model's word. Without that prompt they are not done;
//   - runs exist only inside a session the owner started (a chat turn, the voice assistant); a pause ends only by the
//     owner's Resume on the pill, a Stop only by a new request from the owner;
//
//   GET  /api/agent-use/screen[?shot=1&all=1]  -> {ok, snap, app, title, url?, source, elements:[...], text, shot?}
//   POST /api/agent-use/act {action, id?|text?|x,y, ...}  -> {ok, did, changed, screen:{...}} | {ok:false, code, error}
//   POST /api/agent-use/end | /stop ;  GET /api/agent-use/state ;  GET /api/agent-use/log   (no begin, no resume over HTTP)
//   POST /api/agent-use/browser {id, snap}   the extension's answer (extension origin, see server.mjs EXT_PATHS)
//   event {type:"agent-use", state: running|paused|stopped|idle, title, step?, steps?}
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { broadcast, run, RUN_DIR, apiHeaders, PHONE_DIR } from "./util.mjs";
import { MONEY } from "./agenttrust.mjs";

const SOCK = path.join(RUN_DIR, "phone-agentd.sock");
const W = 1080, H = 2412;
const RUN_IDLE_MS = 60000;          // a run ends this long after its last action (25 s ended runs while the model thought)
// ... unless the owner's request that drives it (a chat turn, a voice session) is still going: the model may think or
// read a page for minutes between two steps, and a run that ended then gave the screen back to the timeout, which locked
// the phone under the agent (owner, 2026-11-18). That request's end ends the run (endOwned); this caps it.
const RUN_QUIET_MAX_MS = 10 * 60 * 1000;
const LOCK_WAIT_MAX_MS = 5 * 60 * 1000;   // a run waits this long for the owner to unlock, then ends (as agentd's pause)
const MAX_ELEMENTS = 90;
export const CONFIRM_WAIT_MS = 45000;   // the owner's sheet for a risky step (the MCP waits 60 s for the act)

// ownerSince(): when the newest session the owner started began (a running chat turn, a voice or typed assistant
// session), 0 when there is none. Phone use runs only inside one (passcode lane's review, 2026-11-04).
// ownerOf(kind): who an action belongs to, from the caller's kind ("voice" for the voice brain's tools, "turn" for a
// chat turn's): "voice:<session id>" or "turn:<turn id>", null when unknown (board #140 item 2).
let deps = { uiDump: null, isLocked: () => false, barCommand: null, authConfirm: null, authActive: null, navigate: null, onStop: null,
  ownerSince: () => 0, ownerOf: () => null };
let orphanChecked = false;
export function init(d) {
  deps = { ...deps, ...d }; subscribe();   // subscribe here, not at the first run (board #140 item 9)
  // A run agentd still shows belonged to the server that just stopped (a restart mid-run, 2026-11-18 13:58): its turn
  // and screen hold died with it, so the pill and glow must not go on saying "working" for agentd's 90 s orphan wait.
  if (orphanChecked) return;
  orphanChecked = true;
  setTimeout(async () => {
    const st = await agentd({ op: "state" }, 2000);
    if (st && st.ok !== false && st.active && runState.state === "idle") {
      console.log("agent-use: phone-agentd had a run from before this server started: ending it");
      agentd({ op: "end" }, 3000);
    }
  }, 1500).unref?.();
}
// What the last screen read showed (the voice gate asks before typing into a page: voicegate.mjs)
export function lastRead() { return lastSnap && lastSnap.ok ? { source: lastSnap.source, url: lastSnap.url || "", app: lastSnap.app, title: lastSnap.title || "" } : null; }

// ---------------------------------------------------------------- agentd
function agentd(req, ms = 15000) {
  if (req.op === "status") { statusSeq++; for (const f of statusHooks) try { f(req.text); } catch {} }
  return new Promise((resolve) => {
    let buf = "", done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); try { c.destroy(); } catch {} } };
    const c = net.createConnection(SOCK, () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { try { end(JSON.parse(buf.slice(0, i))); } catch { end({ ok: false, code: "bad", error: "bad answer from phone-agentd" }); } } });
    c.on("error", (e) => end({ ok: false, code: "down", error: `phone-agentd is not running (${e.code || e.message}); systemctl --user start phone-agentd` }));
    // a connection closed with no answer (agentd's handler died mid-request): without this the promise never settled
    // and `acting` stayed true, so every later step answered "busy" until phone-server restarted (cu lane, 2026-11-17)
    c.on("close", () => end({ ok: false, code: "down", error: `phone-agentd closed the connection without answering ${req.op}` }));
    c.setTimeout(ms, () => end({ ok: false, code: "timeout", error: `phone-agentd did not answer ${req.op} within ${ms / 1000} s` }));
  });
}
// Events from agentd (Stop, pause, resume): one long connection, opened when the server starts and reopened when it
// drops (agentd restarted, or not up yet), after 2, 5, 15, then every 30 s. It used to open only inside ensureRun, so
// after a server restart in the middle of a run the pill's Stop reached nobody and the turn went on (board #140 item 9).
export const SUB_RETRY_MS = [2000, 5000, 15000, 30000];
let sub = null, subFails = 0, subTimer = null;
function subscribe() {
  if (sub) return;
  clearTimeout(subTimer); subTimer = null;
  const c = net.createConnection(SOCK, () => { subFails = 0; c.write('{"op":"subscribe"}\n'); });
  sub = c;
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.ev === "stopped") {
        // only the owner's own Stop (the pill, the Agents card) or the power key is theirs: that one also ends the chat
        // turn and the voice session (onStop). A limit or a pause nobody answered stops the run only (board #140 items 1, 9)
        const byOwner = ev.by === "owner" || ev.by === "power key";
        // any Stop keeps this turn off the phone (a limit is not stepped past by asking again: 6fa8c06b); a new request is not
        runState.state = "stopped"; runState.stopBy = String(ev.by || "server"); runState.stoppedAt = Date.now();
        step(byOwner ? (ev.by === "power key" ? "Stopped by you (power key)" : "Stopped by you") : `Stopped: ${String(ev.by || "server").slice(0, 60)}`, "stop");
        endRun("stopped");
        wakePaused();
        if (byOwner) try { deps.onStop?.(); } catch {}
      }
      else if (ev.ev === "paused") {
        // the power key during a run locks the phone and pauses the run (agentd, "Paused while locked"); the screen
        // hold goes, so the lock screen times out as usual
        const locked = /locked/i.test(String(ev.why || ""));
        runState.state = "paused"; runState.lockPaused = locked;
        if (locked) holdScreen(false);
        step(locked ? "Paused while locked" : `Paused: ${String(ev.why || "by you").replace(/^The owner /, "you ")}`, "pause"); publish();
      }
      else if (ev.ev === "run") { for (const f of pillHooks) try { f(ev); } catch {} }   // the session pill's buttons (runs.mjs)
      else if (ev.ev === "resumed") {
        const wasLock = runState.lockPaused; runState.lockPaused = false;
        if (runState.state === "paused") runState.state = "running";
        // the hold comes back with the run (a pause longer than RUN_IDLE_MS had dropped it for good)
        if (runState.state === "running") { holdScreen(true); armIdle(); }
        step(wasLock ? "Unlocked: going on" : "Resumed", "resume"); publish(); wakePaused();
        if (wasLock) backToApp();
      }
    }
  });
  const drop = () => {
    if (sub !== c) return;
    sub = null;
    subTimer = setTimeout(subscribe, SUB_RETRY_MS[Math.min(subFails++, SUB_RETRY_MS.length - 1)]);
    subTimer.unref?.();
  };
  c.on("error", drop); c.on("close", drop);
}

// ---------------------------------------------------------------- the run (what the Agents page shows)
// owner: who drives the run (deps.ownerOf), "" when unknown; the latest caller to act owns it, and only its end ends it
export const runState = { state: "idle", title: "", started: 0, last: 0, steps: [], stoppedAt: 0, stopBy: "", by: "", owner: "" };
// The run registry (runs.mjs) hears the pill's live words and the session pill's buttons through these.
const statusHooks = [], pillHooks = [];
export function onStatus(f) { statusHooks.push(f); }
export function onPillAction(f) { pillHooks.push(f); }
let idleTimer = null, inhibit = null;
function publish() {
  broadcast({ type: "agent-use", state: runState.state, title: runState.title, by: runState.by, started: runState.started, owner: runState.owner || "",
    ...(runState.waiting ? { waiting: true } : {}), steps: runState.steps.slice(-12) });
}
function step(text, kind = "act", extra = {}) {
  runState.steps.push({ at: Date.now(), kind, text: String(text).slice(0, 160), ...extra });
  if (runState.steps.length > 60) runState.steps.splice(0, runState.steps.length - 60);
  publish();
}
const PAUSED = { ok: false, code: "paused", error: "Paused: the owner pressed Pause on the pill and has not resumed yet. Do not give up or answer: call the same action again to keep waiting; the owner will Resume or Stop on the pill." };
const LOCK_PAUSED = { ok: false, code: "paused", error: "Paused while locked: the owner locked the phone during the run. Do not give up or answer: call the same action again to keep waiting; the run goes on, in the same app, when they unlock." };
const pausedAnswer = () => runState.lockPaused ? LOCK_PAUSED : PAUSED;
// Pause holds the run (owner, 2026-11-17, issue #1422): an action asked for while the run is paused waits here until
// the owner's Resume (then it runs) or Stop, so the brain's turn stays open instead of answering and ending the run.
// The wait is capped below the phone tools' 60 s request timeout; a longer pause answers "paused" and the brain calls
// again. phone-agentd turns a pause nobody answers into a Stop after 5 minutes.
const PAUSE_WAIT_MS = 50000;
let pauseWaiters = [];
function wakePaused() { const w = pauseWaiters; pauseWaiters = []; for (const f of w) f(); }
function untilNotPaused(ms) {
  if (runState.state !== "paused") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); pauseWaiters = pauseWaiters.filter((x) => x !== done); resolve(); };
    const t = setTimeout(done, ms);
    pauseWaiters.push(done);
  });
}
export const pausedRun = () => runState.state === "paused";
// Only the owner's Stop (the pill, the Agents card) or the power key is "the owner pressed Stop"; a limit (the step cap,
// the 40-minute cap) or a pause nobody answered stopped the run on its own, and the agent said "you pressed Stop" to an
// owner who had not (issue #6fa8c06b).
export const ownerStop = (by) => by === "owner" || by === "power key";
function stoppedAnswer() {
  const tail = "Do nothing more on the screen; say what was done. A new run needs a new request from the owner.";
  return { ok: false, code: "stopped", error: ownerStop(runState.stopBy || "owner") ? `The owner pressed Stop. ${tail}`
    : `The run was stopped (${runState.stopBy}), not by the owner. ${tail}` };
}
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(onIdle, RUN_IDLE_MS);
  idleTimer.unref?.();
}
// No step for a while: a running run ends; a paused one stays paused (only the owner ends a pause), but it no longer
// keeps the screen on (phone-agentd turns a pause nobody answers into a Stop after 5 minutes).
function onIdle() {
  if (runState.state === "paused") { if (!runState.lockPaused) holdScreen(false); return; }
  // the owner's request is still going (the model thinks or reads between steps): the run, its pill and the screen
  // hold stay. A word to agentd keeps its orphan check (90 s without the server) from ending the run under it.
  if (runState.state === "running" && !runState.waiting && runState.owner && (deps.ownerSince() || 0) > 0
      && Date.now() - runState.last < RUN_QUIET_MAX_MS) {
    agentd({ op: "scan" }, 2000);
    armIdle();
    return;
  }
  endRun("idle");
}
async function ensureRun(title, by, ownerKind) {
  runState.last = Date.now();
  const owner = (ownerKind && deps.ownerOf(ownerKind)) || "";
  if (runState.state === "paused") return pausedAnswer();
  if (runState.state === "running") {
    if (owner) runState.owner = owner;
    armIdle();
    // the owner answered the agent's question: the run goes on where it was (the pill leaves "Waiting for you")
    if (runState.waiting) { runState.waiting = false; clearInterval(waitBeat); agentd({ op: "status", text: "Working" }); step("Going on with your answer", "resume"); }
    return null;
  }
  const since = deps.ownerSince() || 0;
  if (!since) return { ok: false, code: "norun", error: "Phone use runs only inside a request from the owner (a chat turn or the voice assistant)." };
  // After a Stop: only a session the owner started after it (a new "hey computer", a new chat turn), at once. The turn
  // or session that was stopped never gets the phone back. A one-minute wait on top kept the owner's next request from
  // using the phone after a Stop (owner, 2026-11-08: "if you stop an agent, it shouldn't prevent a new voice query").
  const afterStop = runState.state === "stopped";
  if (afterStop && since <= runState.stoppedAt) return stoppedAnswer();
  // ownerSince always: agentd compares it with its own Stop time, which survives a restart of this server (this module's
  // "stopped" does not)
  const r = await agentd({ op: "begin", title: title || "Agent", ownerSince: since, ...(afterStop ? { newOwnerRun: true } : {}) });
  if (r.ok === false) {
    if (r.code === "paused") { runState.state = "paused"; publish(); }
    return r;
  }
  Object.assign(runState, { state: "running", title: title || "Agent", by: by || "", owner, started: Date.now(), steps: [], actions: 0, stopBy: "", pointOk: new Set(), searchFields: new Set(), searchQueries: new Set(), appAddr: "", lockPaused: false, lockSince: 0 });
  subscribe();
  holdScreen(true);
  armIdle();
  publish();
  return null;
}
// result: the agent's answer, shown on the pill for a few seconds after the run (agentd op end {result}) instead of a
// notification (owner, 2026-11-17)
export function endRun(why = "done", result = null) {
  clearTimeout(idleTimer);
  const asked = runState.waiting;
  runState.waiting = false; clearInterval(waitBeat);
  runState.lockPaused = false; runState.lockSince = 0;
  holdScreen(false);
  // A "Confirm it's you" sheet the run asked for and nobody answered goes with the run: left up, it blocked every
  // later run's screen reads ("a Confirm it's you prompt is on screen"; bench #102, 2026-11-07).
  try { deps.authCancel?.(); } catch {}
  // The record ends on the outcome, not on the last thing that went wrong (11-07: a run that opened Drudge ended its
  // card and pill on "Not confirmed"; a skipped step stays in the list as a detail).
  if (runState.state === "running") step(asked ? "Ended: no answer to the question" : "Finished", "done");
  else if (runState.state === "paused") step("Ended while paused", "done");
  if (runState.state !== "stopped") runState.state = "idle";
  agentd({ op: "end", ...(result && runState.state !== "stopped" ? { result: String(result).slice(0, 400) } : {}) }, 3000);
  publish();
  wakePaused();
  // who drove it hears that it ended (ask.mjs: a question nobody answered, a Stop on the pill), so a "Waiting for your
  // answer" never outlives its run (owner, 2026-11-18)
  for (const f of endHooks) try { f({ why, owner: runState.owner || "", asked, stopped: runState.state === "stopped", result }); } catch {}
  return { ok: true, why };
}
const endHooks = [];
export function onRunEnd(f) { endHooks.push(f); }
// What the run did, for the "Done" line of whoever drove it: its action steps ("opened cnn.com", "Tapped "Wi-Fi"")
export const runActs = () => runState.steps.filter((s) => s.kind === "act").map((s) => s.text);
// While an agent drives, the screen must not time out and lock under it (the logs' top failure, 2026-11-01/03).
// Same mechanism as the voice assistant's session (assistant.mjs holdScreen): an idle inhibitor, released at the end.
function holdScreen(on) {
  if (on && !inhibit) {
    try {
      inhibit = spawn("systemd-inhibit", ["--what=idle", "--who=phone-agent", "--why=An agent is using the phone", "--mode=block", "sleep", "infinity"],
        { stdio: "ignore", detached: true });
      inhibit.on("exit", () => { inhibit = null; });
      inhibit.on("error", () => { inhibit = null; });
    } catch { inhibit = null; }
    try { fs.writeFileSync(path.join(RUN_DIR, "phone-activity"), String(Date.now())); } catch {}
  } else if (!on && inhibit) {
    // only with a pid: kill() on a spawn that has not failed yet (no pid; systemd-inhibit missing) signalled pid 0,
    // the whole process group (found on the Mac, where the test suite killed itself)
    if (inhibit.pid) try { process.kill(-inhibit.pid, "SIGTERM"); } catch { try { inhibit.kill(); } catch {} }
    inhibit = null;
  }
}

// Locking goes Home (bin/power-key, bin/aod). After an unlock in the middle of a run the app the agent was using comes
// back to the front, so the owner sees the run go on where it was (owner, 2026-11-18: "it was on the home screen").
// runState.appAddr: the last app window a screen read found in front during the run.
async function backToApp() {
  const addr = runState.appAddr;
  if (!/^0x[0-9a-f]+$/i.test(addr || "")) return false;
  const [clients, active] = await Promise.all([hypr("clients"), hypr("activewindow")]);
  if (!Array.isArray(clients) || !clients.some((c) => c.address === addr)) return false;   // the app is gone
  if (active?.address === addr) return true;
  await run(path.join(PHONE_DIR, "bin/hypr"), ["focuswindow", addr], { timeout: 3000 });
  console.log(`agent-use: unlocked mid-run, back to ${addr}`);
  return true;
}
const screenOn = () => { try { return fs.readFileSync(path.join(RUN_DIR, "phone-screen"), "utf8").trim() === "on"; } catch { return true; } };
// A run held by the owner: their Pause, or the phone locked under it. The power key pauses the run in agentd ("Paused
// while locked"); any other lock (the lock button, POST /api/lock) is waited out here. Either way the agent's call waits
// (up to PAUSE_WAIT_MS, below the tools' 60 s request timeout) and the brain is told to call again, so its turn stays
// open; after the unlock the app comes back and the step runs. null: go on.
// For the server's lock guard (server.mjs lockRefuses): an app opened by a run's step (phone_open_app, navigate) while
// the phone is locked waits for the unlock like any other step, instead of failing the run. true: unlocked, go on.
export async function holdForUnlock() {
  if (runState.state !== "running" && !runState.lockPaused) return false;
  return !(await held());
}
async function held() {
  if (runState.state === "paused") {
    await untilNotPaused(deps.pauseWaitMs ?? PAUSE_WAIT_MS);
    if (runState.state === "paused") return pausedAnswer();
    if (runState.state === "stopped") return stoppedAnswer();
    return null;
  }
  if (runState.state !== "running") return null;
  if (!runState.lockSince && !(deps.isLocked() || !screenOn())) return null;
  if (!runState.lockSince) {
    runState.lockSince = Date.now();
    holdScreen(false);
    step("Paused while locked", "pause");
  }
  const until = Date.now() + (deps.pauseWaitMs ?? PAUSE_WAIT_MS);
  while (Date.now() < until && runState.state === "running" && (deps.isLocked() || !screenOn())) await new Promise((r) => setTimeout(r, 400));
  if (runState.state === "stopped") return stoppedAnswer();
  if (runState.state !== "running") return null;
  if (deps.isLocked() || !screenOn()) {
    if (Date.now() - runState.lockSince > LOCK_WAIT_MAX_MS) { step("Still locked: ended", "note"); endRun("locked"); return { ok: false, code: "locked", error: "The phone stayed locked for 5 minutes, so the run ended. Tell the owner where the task got to." }; }
    return { ...LOCK_PAUSED };
  }
  runState.lockSince = 0;
  holdScreen(true); armIdle();
  step("Unlocked: going on", "resume");
  await backToApp();
  await new Promise((r) => setTimeout(r, 400));   // the app's window in front before the step reads or touches it
  return null;
}

// ---------------------------------------------------------------- perception
let snapSeq = 0, lastSnap = null;
const hypr = async (what) => { const r = await run("hyprctl", ["-j", what], { timeout: 1500 }); try { return JSON.parse(r.out); } catch { return null; } };

export function classify(win) {
  const c = String(win?.class || "");
  // The home window's class is "phone.shell" (hypr/hyprland.lua); the dash and org. forms are kept for older shells.
  // On 11-07 "phone.shell" fell through to "native" (AT-SPI, 0 elements): agents could not read Weather or Settings.
  if (!win || !c || /^(org\.)?phone[.-]shell$/.test(c)) return "home";
  if (c.startsWith("waydroid.")) return "android";
  if (/^chrom(e|ium)/i.test(c)) return "browser";
  return "native";
}

// Text of one element for the model: `e7 button "Search" (540,212)` and flags.
export function line(e) {
  const f = [e.editable && "editable", e.focused && "focused", e.checked === true && "on", e.checked === false && "off",
    e.password && "password", e.disabled && "disabled", e.scrollable && "scrollable", e.selected && "selected"].filter(Boolean);
  const txt = e.text ? ` "${e.text}"` : "";
  const val = e.value != null && e.value !== "" && e.value !== e.text ? ` value="${String(e.value).slice(0, 60)}"` : "";
  return `${e.id} ${e.role}${txt}${val} (${Math.round(e.x + e.w / 2)},${Math.round(e.y + e.h / 2)})${f.length ? " [" + f.join(",") + "]" : ""}`;
}

// Keep elements on screen and readable, top to bottom, at most MAX_ELEMENTS (interactive ones win).
// o.max and o.len: Speak Screen (#193) keeps more elements and their whole text.
export function tidy(list, snap = 0, o = {}) {
  const MAX = o.max || MAX_ELEMENTS;
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (!(e.w > 1 && e.h > 1)) continue;
    // a secret field never carries its value into a read (board #139), whichever reader made it: the page walkers name
    // it already; this is the backstop for any that does not (an AT-SPI "password text" role counts too)
    if (e.password || /password/i.test(e.role || "")) { e.password = true; delete e.value; }
    if (e.x + e.w <= 0 || e.y + e.h <= 0 || e.x >= W || e.y >= H) continue;
    e.text = String(e.text || "").replace(/\s+/g, " ").trim().slice(0, o.len || 90);
    if (!e.text && !e.interactive && !e.editable) continue;
    const key = `${e.role}|${e.text}|${Math.round(e.x / 8)}|${Math.round(e.y / 8)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  out.sort((a, b) => (a.y - b.y) || (a.x - b.x));
  // A switch with no name of its own (Settings' rows: "button (920,651) [on]") takes the text on its row, to its left:
  // unnamed, a tap on it asked the owner to confirm, so an agent could not change a setting (2026-11-08 demo rehearsal).
  for (const e of out) {
    if ((e.text || "").trim() || (e.checked !== true && e.checked !== false)) continue;
    const cy = e.y + e.h / 2;
    // the row's texts to its left; a row is a title with a description under it and the switch between them, so the
    // label is the topmost of them above the switch's middle (the title), else the nearest
    const row = out.filter((t) => t !== e && (t.text || "").trim() && t.x + t.w <= e.x + 4 && Math.abs(t.y + t.h / 2 - cy) < 130);
    const above = row.filter((t) => t.y + t.h / 2 <= cy).sort((a, b) => a.y - b.y);
    const pick = above[0] || row.sort((a, b) => Math.abs(a.y + a.h / 2 - cy) - Math.abs(b.y + b.h / 2 - cy))[0];
    if (pick) e.text = `${pick.text.slice(0, 60)} (switch)`;
  }
  let keep = out;
  if (out.length > MAX) {
    const inter = out.filter((e) => e.interactive || e.editable);
    const rest = out.filter((e) => !(e.interactive || e.editable)).slice(0, Math.max(0, MAX - inter.length));
    keep = [...inter.slice(0, MAX), ...rest].sort((a, b) => (a.y - b.y) || (a.x - b.x)).slice(0, MAX);
  }
  // The id carries its snapshot (e5_7 = element 7 of read 5), so an id from an older read can never hit whatever
  // moved into that slot since.
  return keep.map((e, i) => ({ ...e, id: `e${snap % 1000}_${i + 1}` }));
}

async function fromHome() {
  const d = deps.uiDump ? await deps.uiDump() : null;
  if (!d || d.ok === false) return { error: d?.error || "the home screen did not answer" };
  // The dump is in the page's device px (innerWidth x devicePixelRatio). With a text size other than 100%, WebKit's
  // page zoom is in devicePixelRatio too, so that is not the panel: at 115% the page said 1349x3012 for the 1080x2412
  // panel and every tap landed up and left of its target (Files, Calculator; bench #102, 2026-11-07). Scale to the panel.
  // One scale for both axes, from the width (the home window always spans the panel's 1080 px): the height is the
  // window's, not the panel's, and phone-shell shrinks the window above the keyboard (fit_home) while a field has
  // focus. Dividing by that shorter height stretched every y by about 1.65 ("18%" at 1606 for 976, taps on the
  // keyboard's keys; board #58). The window's top stays at the panel's top, so no offset either.
  const kx = d.width > 0 ? W / d.width : 1, ky = kx;
  const items = (d.items || []).map((i) => ({
    role: i.role === "text" ? "text" : i.role, text: i.text, ...(i.label ? { label: i.label } : {}), x: i.x * kx, y: i.y * ky, w: i.w * kx, h: i.h * ky,
    interactive: i.role !== "text", editable: /^(input|textarea|searchbox)$/.test(i.role) || i.role === "textbox", checked: i.on,
    focused: !!i.focused, password: !!i.password,
  }));
  const v = d.view || {};
  return { items, title: v.app ? `app ${v.app}` : v.settings ? "Settings" : `home (${v.page || "apps"})`, locked: !!v.locked };
}

// Browser: the extension measures the page; window position comes from Hyprland.
const browserWaits = new Map();
export function browserResult(b) {
  const done = browserWaits.get(b?.id);
  if (done) { browserWaits.delete(b.id); done(b.snap || null); }
  return { ok: !!done };
}
async function fromBrowser(win, scale) {
  if (!deps.barCommand) return { error: "browser link not available" };
  const id = crypto.randomUUID();       // unguessable: the answer comes back on a token-free path (extension origin)
  const got = new Promise((resolve) => {
    const t = setTimeout(() => { browserWaits.delete(id); resolve(null); }, 2500);
    browserWaits.set(id, (v) => { clearTimeout(t); resolve(v); });
  });
  const sent = await deps.barCommand({ agent: { id, op: "snap" } });
  if (!sent) { browserWaits.delete(id); return { error: "the browser's bar is not running" }; }
  const s = await got;
  if (!s) return { error: "the browser did not answer (page loading, or a chrome:// page the extension cannot read)" };
  // Page CSS px -> logical px (page zoom = dpr / output scale) -> panel px. The page fills the window's bottom part
  // (Chromium draws no toolbar in our popups; any top chrome is window height minus viewport height).
  const zoom = (s.dpr || scale) / scale;
  const vpH = s.vh * zoom;
  const left = win.at[0], top = win.at[1] + Math.max(0, win.size[1] - vpH);
  const items = (s.items || []).map((i) => ({
    ...i, x: (left + i.x * zoom) * scale, y: (top + i.y * zoom) * scale, w: i.w * zoom * scale, h: i.h * zoom * scale,
  }));
  return { items, title: s.title, url: s.url, scrollY: s.scrollY, scrollMax: s.scrollMax };
}

async function fromNative(win, scale) {
  const r = await agentd({ op: "a11y", pid: win.pid }, 6000);
  if (!r.ok) return { error: r.error || "no accessibility tree" };
  const left = win.at[0] * scale, top = win.at[1] * scale;
  const items = (r.items || []).map((i) => ({ ...i, x: left + i.x * scale, y: top + i.y * scale, w: i.w * scale, h: i.h * scale }));
  return { items, title: win.title };
}

async function fromAndroid(win, scale) {
  const r = await run("sudo", ["-n", "waydroid", "shell", "--", "sh", "-c", "uiautomator dump /data/local/tmp/agent-ui.xml >/dev/null 2>&1; cat /data/local/tmp/agent-ui.xml"], { timeout: 9000 });
  if (!r.ok || !r.out.includes("<hierarchy")) return { error: "uiautomator dump failed" + (r.err ? `: ${r.err.slice(0, 120)}` : "") };
  const nodes = [];
  const re = /<node ([^>]*?)\/?>/g;
  let m, root = null;
  while ((m = re.exec(r.out))) {
    const a = {};
    for (const kv of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[kv[1]] = kv[2].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const b = (a.bounds || "").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    if (!root) root = { w: x2, h: y2 };
    const text = a.text || a["content-desc"] || "";
    const clickable = a.clickable === "true" || a["long-clickable"] === "true";
    const editable = /EditText/.test(a.class || "");
    if (!text && !clickable && !editable) continue;
    nodes.push({ role: editable ? "textbox" : clickable ? "button" : "text", text, x: x1, y: y1, w: x2 - x1, h: y2 - y1,
      interactive: clickable, editable, checked: a.checkable === "true" ? a.checked === "true" : undefined,
      password: a.password === "true", scrollable: a.scrollable === "true", focused: a.focused === "true" });
  }
  // Android px -> the window's logical box -> panel px.
  const k = root ? (win.size[0] / root.w) : 1 / scale;
  const items = nodes.map((n) => ({ ...n, x: (win.at[0] + n.x * k) * scale, y: (win.at[1] + n.y * k) * scale, w: n.w * k * scale, h: n.h * k * scale }));
  return { items, title: win.title };
}

// The picture for screen_look is half the panel in each direction (540x1206 on the 1080x2412 panel). grim's -s multiplies
// the logical size (panel / display scale), so a fixed "-s 0.5" gave 270x603 at scale 2 and 225x502 at 2.4 while the tool
// told the model to multiply by 2 (board #140 item 6, measured on the phone 2026-11-15). The scale is display scale / 2,
// and the size and the factor the model is given are read from the JPEG itself.
export const lookScale = (scale) => String(Math.round(((Number(scale) > 0 ? Number(scale) : 2) / 2) * 1000) / 1000);
export function jpegSize(b) {
  if (!b || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1], len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    i += 2 + len;
  }
  return null;
}
async function screenshot(scale, panelWidth) {
  const f = path.join(RUN_DIR, "phone-agent-look.jpg");
  if (deps.authActive?.()) return null;              // never a picture of the "Confirm it's you" sheet
  // the agent's own pill and pointer are hidden for the picture: they covered what the model needed to see (a game's
  // paddle under the pill, 2026-11-09); agentd shows them again after, or by itself after 3 s
  await agentd({ op: "veil", on: true }, 1500).catch(() => null);
  let r;
  try { r = await run("timeout", ["5", "grim", "-t", "jpeg", "-q", "62", "-s", lookScale(scale), f], { timeout: 7000 }); }
  finally { agentd({ op: "veil", on: false }, 1500).catch(() => null); }
  if (deps.authActive?.()) { try { fs.unlinkSync(f); } catch {} return null; }   // a sheet opened meanwhile: thrown away
  if (!r.ok) return null;
  try {
    const b = fs.readFileSync(f); fs.unlinkSync(f);
    const size = jpegSize(b) || { width: 540, height: 1206 };
    // factor: picture px -> panel px (what tap x/y take); 2 when the picture is half the panel
    return { data: b.toString("base64"), mimeType: "image/jpeg", ...size, factor: Math.round(((Number(panelWidth) || 1080) / size.width) * 100) / 100 };
  } catch { return null; }
}

// speak: true (Speak Screen, #193) -> {ok, source, app, title, elements} with up to 400 elements and their whole
// text, and the agent's last read (lastSnap, which its taps check ids against) left alone.
export async function readScreen({ shot = false, speak = false } = {}) {
  if (!speak && (runState.state === "running" || runState.lockPaused)) { const h = await held(); if (h) return h; }
  if (deps.authActive?.()) return { ok: false, code: "auth", error: "A 'Confirm it's you' prompt is on screen; the agent does not read or picture it." };
  if (deps.isLocked()) return { ok: false, code: "locked", error: "The phone is locked. The agent never uses the lock screen; ask the owner to unlock it." };
  const screen = (() => { try { return fs.readFileSync(path.join(RUN_DIR, "phone-screen"), "utf8").trim(); } catch { return "on"; } })();
  if (screen !== "on") return { ok: false, code: "screen", error: `The screen is ${screen}. Ask the owner to wake the phone.` };
  // (no sweep on a read since 2026-11-08: the owner dropped it; the pill says "Checking the screen")
  const [win, mons] = await Promise.all([hypr("activewindow"), hypr("monitors")]);
  const scale = Number(mons?.[0]?.scale) || 2.4;
  const kind = classify(win && win.class ? win : null);
  if (!speak && kind !== "home" && win?.address && (runState.state === "running" || runState.state === "paused")) runState.appAddr = win.address;
  let got;
  if (kind === "home") got = await fromHome();
  else if (kind === "browser") got = await fromBrowser(win, scale);
  else if (kind === "android") got = await fromAndroid(win, scale);
  else got = await fromNative(win, scale);
  if (speak) return { ok: !got.error || !!(got.items || []).length, source: kind, app: kind === "home" ? "home screen" : (win?.class || ""),
    title: got.title || win?.title || "", elements: tidy(got.items || [], 0, { max: 400, len: 2000 }), ...(got.error ? { error: got.error } : {}) };
  // The home page's dump also covers sheets the shell draws over apps; when an app's own reader fails, say so.
  const n = ++snapSeq;
  const elements = tidy(got.items || [], n);
  const snap = { ok: true, snap: n, at: Date.now(), source: kind, app: kind === "home" ? "home screen" : (win?.class || ""),
    title: got.title || win?.title || "", ...(got.url ? { url: got.url } : {}),
    ...(got.scrollMax ? { scroll: `${Math.round((got.scrollY || 0) / Math.max(1, got.scrollMax) * 100)}%` } : {}),
    elements, ...(got.error ? { readError: got.error } : {}) };
  snap.text = [`[${snap.source}] ${snap.app}${snap.title ? " | " + snap.title : ""}${snap.url ? " | " + snap.url : ""}${snap.scroll ? " | scrolled " + snap.scroll : ""}`,
    ...(got.error ? [`(could not read this app's elements: ${got.error}; use screen_look or coordinates)`] : []),
    ...elements.map(line)].join("\n");
  if (shot || (!elements.length && got.error)) { const s = await screenshot(scale, mons?.[0]?.width); if (s) snap.shot = s; }
  lastSnap = snap;
  return snap;
}

// ---------------------------------------------------------------- safety
// Taps that act for the owner (pay, send, delete, allow ...) need the owner's OK. The rule is for controls, not for
// titles (board #139, the code sweep: a search result "Post Malone", a game "Call of Duty" or a link "Order history"
// asked for the passcode and the run stalled): it applies to a button-like control (or a link of at most two words)
// whose short label (five words, 40 characters at most) starts with the risky words, after an optional "Yes," / "OK,".
// post, order and call are nouns and names too, so they count alone or with an action's object ("Post comment",
// "Order now", "Call Mom"), never with a continuation like "of" or "history".
export const RISKY = /^(pay|purchase|buy|checkout|check out|place order|complete (order|purchase|payment)|(proceed|continue) to (checkout|payment)|subscribe|donate|transfer|send( money)?|publish|tweet|reply all|delete|remove|erase|wipe|discard|clear|uninstall|install|factory reset|format|unpair|forget (network|device)|sign (out|in)|log ?(out|in)|dial|agree|accept|allow|approve|authori[sz]e|confirm|submit|share|sell)\b/i;
const NOUNISH = /^(post|order|call)\b/i;
const NOUN_OBJECT = /^(post|order|call)(\s+(now|it|this|all|again|comment|reply|message|photo|video|story|update|tweet|order|payment))?$/i;
const NOT_ACTION = /^\S+\s+(of|history|details|status|tracking|summary|list|log|logs|settings|options|info|center|centre|duty)\b/i;
const BUTTONISH = /^(button|push_button|toggle_button|menuitem|menu_item|check_menu_item|submit|input|summary)$/i;
const NEVER = /\b(passcode|pin code|unlock|fingerprint|security|password manager)\b/i;
export function riskyLabel(text, role = "button") {
  const t = String(text || "").replace(/\s+/g, " ").trim().replace(/^[^\p{L}\p{N}$]+/u, "").replace(/^(yes|ok|okay),?\s+/i, "");
  if (!t || t.length > 40) return false;
  const words = t.split(" ").length;
  const r = String(role || "").replace(/ /g, "_");
  if (!(BUTTONISH.test(r) || (/^(a|link)$/i.test(r) && words <= 2))) return false;
  if (words > 5) return false;
  if (/cookie/i.test(t)) return false;        // a cookie banner's "Accept all cookies" is not the owner's business to OK
  if (NOUNISH.test(t)) return !NOT_ACTION.test(t) && (/^call\b/i.test(t) ? words <= 3 : NOUN_OBJECT.test(t));
  return RISKY.test(t);
}
export function riskOf(target, ctx = {}) {
  const t = `${target?.text || ""} ${target?.value || ""}`.trim();
  if (target?.password) return { never: "This is a password field. The agent never types passwords; ask the owner to type it." };
  if (NEVER.test(t) && /settings/i.test(ctx.title || "")) return { never: "Security settings are the owner's to change by hand." };
  if (riskyLabel(target?.text || target?.value || "", target?.role || "button")) return { risky: `"${t.slice(0, 60)}"` };
  return null;
}

function resolve(a) {
  if (a.id) {
    if (!lastSnap) return { error: "read the screen first (screen_read); element ids come from it" };
    const m = /^e(\d+)_\d+$/.exec(a.id);
    if (m && Number(m[1]) !== lastSnap.snap % 1000) return { error: `${a.id} is from an older screen read (${m[1]}); the screen now is read ${lastSnap.snap % 1000}: use its ids` };
    const e = lastSnap.elements.find((x) => x.id === a.id);
    if (!e) return { error: `no element ${a.id} in the last screen read (ids look like e${lastSnap.snap % 1000}_3)` };
    return { el: e, x: e.x + e.w / 2, y: e.y + e.h / 2 };
  }
  if (a.text) {
    if (!lastSnap) return { error: "read the screen first (screen_read)" };
    const q = String(a.text).toLowerCase().trim();
    const all = lastSnap.elements;
    const hit = all.find((e) => e.text.toLowerCase() === q && (e.interactive || e.editable))
      || all.find((e) => e.text.toLowerCase() === q)
      || all.find((e) => e.text.toLowerCase().includes(q) && (e.interactive || e.editable))
      || all.find((e) => e.text.toLowerCase().includes(q));
    if (!hit) return { error: `nothing on screen reads "${a.text}"` };
    return { el: hit, x: hit.x + hit.w / 2, y: hit.y + hit.h / 2 };
  }
  if (Number.isFinite(a.x) && Number.isFinite(a.y)) {
    if (a.x < 0 || a.x >= W || a.y < 0 || a.y >= H) return { error: `x must be 0..${W - 1} and y 0..${H - 1} (panel px)` };
    const el = lastSnap?.elements.find((e) => a.x >= e.x && a.x <= e.x + e.w && a.y >= e.y && a.y <= e.y + e.h && (e.interactive || e.editable)) || null;
    return { el, x: a.x, y: a.y };
  }
  return { error: "give id (from screen_read), text (what the element says) or x and y (panel px)" };
}

// What changed between two reads, in a line the model can check its step against.
export function diff(a, b) {
  if (!a || !b) return "";
  const out = [];
  if (a.app !== b.app) out.push(`app ${a.app || "?"} -> ${b.app || "?"}`);
  if (a.title !== b.title) out.push(`title "${a.title}" -> "${b.title}"`);
  if ((a.url || "") !== (b.url || "")) out.push(`url -> ${b.url}`);
  if ((a.scroll || "") !== (b.scroll || "")) out.push(`scrolled ${a.scroll || "0%"} -> ${b.scroll || "0%"}`);
  const ta = new Set(a.elements.map((e) => e.text)), tb = new Set(b.elements.map((e) => e.text));
  const added = [...tb].filter((t) => t && !ta.has(t)), gone = [...ta].filter((t) => t && !tb.has(t));
  if (added.length) out.push(`new: ${added.slice(0, 6).map((t) => `"${t.slice(0, 30)}"`).join(", ")}${added.length > 6 ? ` +${added.length - 6}` : ""}`);
  if (gone.length) out.push(`gone: ${gone.length}`);
  const fa = a.elements.find((e) => e.focused), fb = b.elements.find((e) => e.focused);
  if (fb && (!fa || fa.text !== fb.text)) out.push(`focus: "${fb.text}"`);
  return out.join("; ") || "no visible change";
}

// Compact screen text returned after an action (board #140 item 7): keep the header, every interactive/editable
// element (with its fresh snapshot id so the next tap/type works directly), and every non-interactive element whose
// content is new or changed from before. Unchanged static text is omitted; screen_read always returns the full list.
// When there is no prior snapshot, the app changed, or the read failed, return the full text.
const elemSig = (e) => `${e.role}|${e.text || ""}|${e.value ?? ""}|${e.checked ?? ""}|${e.focused ? 1 : 0}|${e.disabled ? 1 : 0}|${e.selected ? 1 : 0}`;
export function compactScreen(before, after) {
  if (!after?.ok) return "";
  if (!before?.ok || before.app !== after.app || after.readError || !after.elements?.length) return after.text;
  const prev = new Set((before.elements || []).map(elemSig));
  const kept = [];
  let omitted = 0;
  for (const e of after.elements) {
    if (e.interactive || e.editable || !prev.has(elemSig(e))) kept.push(line(e));
    else omitted++;
  }
  if (!omitted) return after.text;
  const head = after.text.split("\n", 1)[0];
  return [head, ...kept, `(${omitted} unchanged text ${omitted === 1 ? "line" : "lines"} omitted; call screen_read for full text)`].join("\n");
}

// Wait for the action's effect before the agent decides its next step. Change-aware (2026-11-08, phone-use speed): a
// read every SETTLE_STEP_MS from SETTLE_FIRST_MS after the action; once the screen differs from what the agent saw
// before, it returns as soon as two reads in a row agree. A screen still unchanged after SETTLE_QUIET_MS (a tap on
// something inert) comes back as it is; SETTLE_MAX_MS caps it. Before: 380 ms, then reads 300 ms apart until two
// agreed, 0.7 to 1.6 s after every action (bench #102 base1108: a tap took 2.0 to 2.7 s in all).
export const SETTLE = { first: 160, step: 140, quiet: 900, max: 1600 };
export const SETTLE_ANDROID_MS = 700;      // Android's own window and activity animations are done by then
// Two reads are compared without their element ids: an id carries its read's number (e5_7), so the raw texts of two
// reads never matched and every settle ran to its cap (found 2026-11-08 by timing the reads: 50 ms each, 9 per settle).
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const site = (h) => String(h || "").split(".").slice(-2).join(".");     // en.m.wikipedia.org and en.wikipedia.org alike
export const sameScreen = (t) => String(t || "").replace(/^e\d+_\d+ /gm, "");
// The same, also without the focus mark on anything but a field. A tap on a home icon moves the focus to it at once and
// opens the app or page a few hundred ms later: that focus move counted as the change, the next read agreed, and the
// step came back "focus: Settings" with the home screen still up (screen_look check on the phone, 2026-11-21, #140).
// A field getting the focus is still a change (a tap on a field has no other effect to wait for).
export const contentOf = (t) => sameScreen(t).split("\n").map((l) => /\[[^\]]*editable/.test(l) ? l
  : l.replace(/ \[focused\]$/, "").replace(/\[focused,/, "[").replace(/,focused([,\]])/, "$1")).join("\n");
// arrived(screen): optional, the screen the action must reach before it counts as changed (open_url: the new page's
// host; the browser keeps showing the old page for a moment, and a read of that came back as the result).
export async function settle(before, read = readScreen, S = SETTLE, arrived = null) {
  const t0 = Date.now(), base = before?.ok ? contentOf(before.text) : null;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // once: one read after a fixed wait, for a reader too slow to compare two reads (Android: a uiautomator dump takes
  // seconds, so the loop below only ever got its first read in, taken 160 ms after the action, mid-animation)
  if (S.once) { await wait(S.once); return read(); }
  await wait(S.first);
  let prev = await read();
  while (prev.ok && Date.now() - t0 < S.max) {
    const changed = (base == null || contentOf(prev.text) !== base) && (!arrived || arrived(prev));
    if (!changed && Date.now() - t0 >= S.quiet) return prev;
    await wait(S.step);
    const cur = await read();
    if (!cur.ok) return cur;
    if (changed && arrived && !arrived(cur)) { prev = cur; continue; }
    if (changed && sameScreen(cur.text) === sameScreen(prev.text)) return cur;
    prev = cur;
  }
  return prev;
}

// How agentd types: paste (the default), or key by key in a terminal (ctrl+v is not paste there) and in Android (its
// clipboard is the container's, not the session's).
export function typeMode(snap) {
  if (snap?.source === "android") return "keys";
  if (/(^|\.)(foot|kitty|alacritty|terminal|console|xterm|wezterm)/i.test(snap?.app || "")) return "keys";
  return "paste";
}
// The focused field's text after typing (the same field: the one nearest where it was), or null when unknown.
export function focusedValue(snap, near) {
  const eds = (snap?.elements || []).filter((e) => e.editable);
  const f = eds.find((e) => e.focused) || eds.sort((a, b) => Math.hypot(a.x - near.x, a.y - near.y) - Math.hypot(b.x - near.x, b.y - near.y))[0];
  if (!f) return null;
  const v = f.value != null && f.value !== "" ? f.value : f.text;
  return v == null ? null : String(v);
}
// null when the field holds what was typed (or it cannot be told: no value read, or a read cut short), else a line for
// the brain. Readers cut long values (the browser's at 80 characters), so a value that is a prefix of the typed text
// counts as fine when it is that long.
export function typedCheck(want, got) {
  if (got == null || got === "") return null;
  const n = (t) => String(t).replace(/\s+/g, " ").trim();
  const w = n(want), g = n(got);
  if (!w || g.includes(w)) return null;
  if (g.length >= 60 && w.startsWith(g.replace(/\u2026$/, ""))) return null;
  // a field's own placeholder or label is its text when it is empty: say nothing then
  if (g.length < 3) return null;
  return `the field now reads "${g.slice(0, 120)}", not what was typed: type it again with replace:true before going on`;
}

// An in-page back button in the top left corner: "Back", "<", a chevron, or (the phone's Settings) the name of the page
// above. Only on the home screen's own views and web pages, where the edge gesture means something else.
export function backButton(snap) {
  if (!snap?.ok || !Array.isArray(snap.elements)) return null;
  const top = snap.elements.filter((e) => e.interactive && (e.role === "button" || e.role === "link") && e.y < 330 && e.x < 420 && (e.text || "").trim());
  const want = /^(back|go back|close|done|[‹<←❮]|settings|navigate up)$/i;
  return top.find((e) => want.test(e.text.trim())) || null;
}

// ---------------------------------------------------------------- actions
let acting = false;
// One action, held while the owner has the run paused (see PAUSE_WAIT_MS). A step asked for during the pause runs after
// Resume; a step the pause cut short is not done again (a tap may already have landed): the brain is told to read the
// screen and go on.
export async function act(a = {}) {
  const h = await held();
  if (h) return h;
  const r = await actOnce(a);
  // the phone locked during this very step (POST /api/lock, the lock button): agentd refused the touch as "locked". The
  // run waits for the unlock like any other locked step instead of handing the brain a failure it gives up on
  // (pill1 lane, 2026-11-18: "The phone is locked, so I couldn't open Sound").
  if (r && r.ok === false && (r.code === "locked" || r.code === "screen") && runState.state === "running") {
    const h = await held();
    if (h) return h;
    return { ok: false, code: "resumed", error: "The phone was locked during this step and is unlocked again; the step may not have happened. Read the screen again (phone_screen_read) and go on with the task." };
  }
  if (!r || r.ok !== false || r.code !== "paused") return r;
  const cut = r !== PAUSED && r !== LOCK_PAUSED;
  await untilNotPaused(deps.pauseWaitMs ?? PAUSE_WAIT_MS);
  if (runState.state === "paused") return pausedAnswer();
  if (runState.state === "stopped") return stoppedAnswer();
  if (runState.state !== "running") return r;
  if (cut) return { ok: false, code: "resumed", error: "The owner paused during this step and then pressed Resume; the step may not have happened. Read the screen again (phone_screen_read) and go on with the task." };
  return actOnce(a);
}
async function actOnce(a = {}) {
  if (deps.authActive?.()) return { ok: false, code: "auth", error: "A 'Confirm it's you' prompt is on screen; only the owner answers it. Wait and read the screen again." };
  if (deps.isLocked()) return { ok: false, code: "locked", error: "The phone is locked. Ask the owner to unlock it; the agent never touches the lock screen." };
  if (acting) return { ok: false, code: "busy", error: "one action at a time: wait for the previous one to finish" };
  acting = true;
  const tA = Date.now();
  try {
    const startErr = await ensureRun(a.title, a.by, a.owner);
    if (startErr) return startErr;
    if (runState.state === "paused") return pausedAnswer();
    const before = lastSnap;
    let did = "", req = null, navTo = null, typedField = null, seekNote = "";
    const what = a.action;
    if (what === "tap" || what === "long_press" || what === "type") {
      let t = null;
      if (a.id || a.text || Number.isFinite(a.x)) {
        t = resolve(a);
        // a text target that is not on screen: scroll down to it (at most SEEK_SCROLLS times, stops when the list
        // stops moving), so "tap Display" works in a list where Display is further down
        if (t.error && a.text && !a.id && !a.quick && /nothing on screen reads/.test(t.error)) {
          const found = await seek(a);
          if (found) { t = found; seekNote = ` (scrolled down to find it)`; }
        }
        if (t.error) return { ok: false, code: "target", error: t.error };
      }
      if (what === "type" && !t) t = { el: lastSnap?.elements.find((e) => e.focused && e.editable) || null };
      const risk = riskOf(t?.el, lastSnap || {});
      if (risk?.never) return { ok: false, code: "refused", error: risk.never };
      if (what !== "type") {
        // Unknown targets count as risky: a point on no listed element, or a control with no text (an unlabeled icon).
        // A screen that cannot be read at all (no elements) is unknown too: a checkout page drawn without accessibility
        // looks like a canvas game. One owner confirm lets point taps into that app for the rest of this run.
        const app = lastSnap?.app || "";
        const unreadable = !lastSnap || !lastSnap.elements.length;
        // a text field is never "unknown": tapping one only puts the caret there (Wikipedia's nameless search box asked
        // the owner to confirm, cu lane battery 2026-11-17)
        const unknown = !t?.el || (!(t.el.text || "").trim() && !t.el.editable);
        const vouched = unreadable && runState.pointOk?.has(app);
        const what2 = risk?.risky ? `Tapping ${risk.risky}` : unknown && !vouched ? (unreadable ? "Tapping on a screen the agent cannot read" : "Tapping a control the agent cannot read") : "";
        if (what2) {
          if (!(await confirmed({ money: moneyOnScreen(lastSnap, risk?.risky) }, risk?.risky ? `tap ${risk.risky} in ${app || "the app"}` : unreadable ? `tap by position in ${app || "an app it cannot read"} for this task` : `tap an unlabeled control in ${app || "the app"}`))) return needsOwner(what2);
          if (!risk?.risky && unreadable) (runState.pointOk ||= new Set()).add(app);
        }
      }
      const label = t?.el?.text ? `"${t.el.text.slice(0, 40)}"` : t && Number.isFinite(t.x) ? `(${Math.round(t.x)},${Math.round(t.y)})` : "";
      const shown = pillName(t?.el);       // what the pill says: the visible label, no quotes, no coordinates
      if (what === "type") {
        if (t && Number.isFinite(t.x)) {
          agentd({ op: "status", text: `Tapping ${shown}` });
          const r1 = await drive({ op: "tap", x: t.x, y: t.y });
          if (!r1.ok) return failed(r1);
        }
        if (!a.value) return { ok: false, code: "bad", error: "type needs text to type (value)" };
        // Read the focus again right before typing: never into a password field, never into an unknown field. After a
        // tap, read until a field has the focus (every 100 ms, at most 700 ms) instead of a fixed 350 ms wait.
        let now = await readScreen();
        for (let w = 0; t && Number.isFinite(t.x) && now.ok && !now.elements.some((e) => e.focused && e.editable) && w < 7; w++) {
          await new Promise((r) => setTimeout(r, 100));
          now = await readScreen();
        }
        const field = now.ok ? now.elements.find((e) => e.focused && e.editable) : null;
        if (!now.ok) return { ok: false, code: now.code || "screen", error: now.error };
        // Only into a field the agent can see: an unreadable screen could be a login form.
        if (!field) return { ok: false, code: "target", error: now.elements.length ? "no text field has the focus; tap the field first (screen_read shows [focused])"
          : "this screen cannot be read, so the agent cannot tell what field it would type into; ask the owner to type it" };
        if (field?.password || riskOf(field, now)?.never) return { ok: false, code: "refused", error: "This is a password field. The agent never types passwords; ask the owner to type it." };
        // A search box is known by what it said before: a field that still holds an earlier query reads as that query,
        // so the tapped element's label and the field name asked for count too (Maps kept "coffee near me" and Enter
        // there waited on a confirm nobody answered: 34 s, bench #102)
        const searchy = field && isSearchField(now, field, `${t?.el?.text || ""} ${a.text || ""}`);
        if (a.submit && !searchy && !(await confirmed({ money: moneyOnScreen(now) }, `press Enter in "${(field?.text || "a field").slice(0, 40)}" (it may send or post)`))) {
          return needsOwner("Pressing Enter here");
        }
        // the words on the pill never carry the typed text (it may be private): the field's name, or "Typing"
        // (pill1 lane, 2026-11-18, the label table in concept1.html)
        {
          const nm = String(t?.el?.text || field.text || "").replace(/\s+/g, " ").trim(), v = String(a.value).trim();
          const fname = searchy ? "Search" : nm && nm.length <= 24 && !(v && (nm.includes(v) || v.includes(nm))) ? nm : "";
          agentd({ op: "status", text: fname ? `Typing in ${fname}` : "Typing" });
        }
        // paste by default (agentd: exact, any character, one step); keys where ctrl+v is not paste or the clipboard
        // is not the session's
        req = { op: "type", text: String(a.value), mode: typeMode(now), ...(a.replace ? { replace: true } : {}) };
        typedField = { want: String(a.value), x: field.x, y: field.y, submit: !!a.submit };
        did = `typed ${String(a.value).length} characters${label ? " into " + label : ""}`;
        const r2 = await drive(req, 30000);
        if (!r2.ok) return failed(r2);
        if (a.submit) { const r3 = await drive({ op: "key", name: "Return" }); if (!r3.ok) return failed(r3); did += " and pressed Enter"; }
        if (a.submit && searchy) (runState.searchQueries ||= new Set()).add(String(a.value).trim().toLowerCase());
        req = null;
      } else {
        agentd({ op: "status", text: `${what === "tap" ? "Tapping" : "Pressing"} ${shown}` });
        req = what === "tap" ? { op: "tap", x: t.x, y: t.y } : { op: "press", x: t.x, y: t.y, ms: a.ms || 650 };
        did = `${what === "tap" ? "tapped" : "long-pressed"} ${label}${seekNote}`;
      }
    } else if (what === "scroll") {
      let x = W / 2, y = H * 0.55;
      if (a.id || a.text) { const t = resolve(a); if (t.error) return { ok: false, code: "target", error: t.error }; x = t.x; y = t.y; }
      const dir = ["up", "down", "left", "right"].includes(a.dir) ? a.dir : "down";
      agentd({ op: "status", text: `Scrolling ${dir}` });
      req = { op: "scroll", dir, x, y, amount: a.amount || 0.45 };
      did = `scrolled ${dir}`;
    } else if (what === "swipe") {
      for (const k of ["x1", "y1", "x2", "y2"]) if (!Number.isFinite(a[k])) return { ok: false, code: "bad", error: "swipe needs x1, y1, x2, y2 (panel px)" };
      agentd({ op: "status", text: "Swiping" });
      req = { op: "swipe", x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, ms: a.ms || 320 };
      did = "swiped";
    } else if (what === "navigate") {
      const g = a.to;
      if (!["back", "home", "recents"].includes(g)) return { ok: false, code: "bad", error: "navigate to back, home or recents" };
      agentd({ op: "status", text: g === "back" ? "Going back" : g === "home" ? "Going home" : "Opening recent apps" });
      req = { op: "gesture", name: g };
      did = `went ${g}`;
      // Back on a page with its own back button (the phone's Settings sections: "Settings" at the top left; "Back", a
      // chevron): that button, not the edge gesture, which left Settings for Home (2026-11-08 demo rehearsal: back,
      // back, home, then a tap on "Settings" to get to the list).
      const bb = g === "back" ? backButton(lastSnap) : null;
      if (bb) { req = { op: "tap", x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 }; did = `went back (tapped "${bb.text.slice(0, 30)}")`; }
    } else if (what === "open_url") {
      // A web address goes straight to the browser (its own address bar is phone UI the page read does not list, so
      // a tap there was blind and needed a confirm: the owner's 11-07 "go to drudge" run).
      const u = webUrl(a.url);
      if (!u) return { ok: false, code: "bad", error: "url: give a web address, e.g. drudgereport.com or https://example.com/page" };
      const host = new URL(u).hostname.replace(/^www\./, "");
      agentd({ op: "status", text: `Opening ${host}` });
      const r = await (deps.openUrl || openUrlHere)(u);
      if (!r || r.ok === false) return { ok: false, code: "failed", error: `could not open ${host}${r?.error ? `: ${r.error}` : ""}` };
      did = `opened ${host}`;
      navTo = host;
    } else if (what === "key") {
      if (a.key === "Return") {
        const f = lastSnap?.elements.find((e) => e.focused && e.editable);
        if (!(f && isSearchField(lastSnap, f)) && !(await confirmed({ money: moneyOnScreen(lastSnap) }, "press Enter (it may send or post)"))) return needsOwner("Pressing Enter here");
      }
      req = { op: "key", name: a.key, repeat: a.repeat || 1 };
      did = `pressed ${a.key}`;
    } else {
      return { ok: false, code: "bad", error: "action must be tap, long_press, type, scroll, swipe, navigate, open_url or key" };
    }
    if (req) {
      const r = await drive(req, 20000);
      if (!r.ok) return failed(r);
    }
    // quick: an item inside tap_sequence (a keypad, a calculator): one fast read instead of the full settle (0.7 to 1.6 s);
    // the sequence's last item settles fully (board #102: 11 single taps on a calculator took 37 s)
    if (!a.quick) agentd({ op: "status", text: "Checking the screen" });
    // timing for the step log (2026-11-08, phone-use speed): the action itself, the wait for its effect, and the reads
    const tS = Date.now(), reads = [];
    const timedRead = async () => { const t = Date.now(); const r = await readScreen(); reads.push(Date.now() - t); return r; };
    const after = a.quick ? (await new Promise((r) => setTimeout(r, 180)), await timedRead())
      : navTo ? await settle(before, timedRead, { ...SETTLE, quiet: 2600, max: 3000 },
        (s) => site(hostOf(s.url)) === site(navTo) && (s.url || "") !== (before?.url || ""))
      // a swipe, scroll or gesture ends in a motion (Home's page snap, a list's coast, the shell's back or home): the
      // first read waits for it, or a reading from mid-snap still said "apps 1" and the brain swiped again (bench
      // flaw1108a apps-page: it landed on the App Library)
      : before?.source === "android" ? await settle(before, timedRead, { ...SETTLE, once: SETTLE_ANDROID_MS })
      : /^(swipe|scroll|navigate)$/.test(what) ? await settle(before, timedRead, { ...SETTLE, first: 350 })
      : await settle(before, timedRead);
    const ms = { act: tS - tA, settle: Date.now() - tS, reads };
    let changed = after.ok ? diff(before, after) : "";
    // what the field holds now, against what was typed: a mismatch is said, so the brain fixes it instead of going on
    // with a misspelled search or note (owner, 2026-11-17: "misspells stuff a lot")
    const typed = typedField && !typedField.submit && after.ok ? typedCheck(typedField.want, focusedValue(after, typedField)) : null;
    if (typed) changed = `${typed}; ${changed}`;
    // Home fallback: the gesture can miss inside full-screen apps that take the bottom edge; the shell's own route always works.
    if (what === "navigate" && a.to === "home" && after.ok && after.source !== "home") {
      if (deps.navigate) await deps.navigate({ view: "home" });
    }
    step(did, "act", { changed: changed.slice(0, 120), ms });
    // the pill says what is happening now, in the present tense (owner via Coordinator, 2026-11-08): the step is done,
    // so the model is deciding the next one; the past-tense step ("Tapped "SoundRing"") stays in the log
    agentd({ op: "status", text: "Thinking" });
    // left: the app or page changed under a sequence; tap_sequence stops there rather than tap on a screen it has not read
    const left = !!(a.quick && after.ok && before?.ok && (after.title !== before.title || (after.url || "") !== (before.url || "")));
    return { ok: true, did, changed, ...(left ? { left: true } : {}), screen: after.ok ? { snap: after.snap, text: compactScreen(before, after) } : { error: after.error } };
  } finally {
    acting = false;
  }
}
// Scroll down looking for a text target (tap {text}) that is not on screen. Each scroll is a real one (the owner sees
// it); a list that no longer moves ends the search. Returns resolve()'s answer for the found element, or null.
export const SEEK_SCROLLS = 4;
async function seek(a) {
  if (!lastSnap?.ok || !lastSnap.elements.length) return null;
  for (let i = 0; i < SEEK_SCROLLS; i++) {
    const before = lastSnap;
    agentd({ op: "status", text: `Looking for ${pillValue(a.text)}` });
    const r = await drive({ op: "scroll", dir: "down", x: W / 2, y: H * 0.55, amount: 0.5 }, 20000);
    if (!r.ok) return null;
    const after = await settle(before, readScreen, { ...SETTLE, first: 350 });
    if (!after.ok) return null;
    const t = resolve(a);
    if (!t.error) { step(`scrolled down looking for "${String(a.text).slice(0, 40)}"`, "act"); return t; }
    if (sameScreen(after.text) === sameScreen(before.text)) return null;      // the end of the list
  }
  return null;
}
// One step of the run through phone-agentd. A "norun" answer while this side runs means agentd restarted under the run:
// it gets the run again (one begin) and the step is tried once more. Before, every later step answered norun and
// re-armed the idle timer, so the run never ended or recovered (board #140 item 3). Down (agentd not running) ends the
// run here, so the next step starts a new one.
async function drive(req, ms) {
  const r = await agentd(req, ms);
  if (runState.state !== "running") return r;
  if (r.code === "down") { step("The phone's finger (phone-agentd) is not running", "note"); endRun("agentd down"); return r; }
  if (r.code !== "norun") return r;
  const since = deps.ownerSince() || 0;
  const b = since ? await agentd({ op: "begin", title: runState.title || "Agent", ownerSince: since }) : { ok: false };
  if (b.ok === false) { endRun("agentd restarted"); return b.code ? b : r; }
  console.log(`agent-use: phone-agentd had no run (it restarted); began again for "${runState.title}"`);
  subscribe();                   // its event connection went with it (a live one is kept)
  return agentd(req, ms);
}
function failed(r) {
  if (r.code === "stopped") {
    // agentd's words say whose Stop it was (for stoppedAnswer); either way this turn stays off the phone, so a limit
    // cannot be stepped past by asking again
    if (/owner pressed Stop/.test(String(r.error || ""))) runState.stopBy = "owner"; else runState.stopBy ||= "server";
    runState.state = "stopped"; runState.stoppedAt = Date.now();
    publish();
  }
  if (r.code === "paused") { runState.state = "paused"; publish(); }
  return { ok: false, code: r.code || "failed", error: r.error || "the action failed" };
}
// The OS-wide "Confirm it's you" sheet (shell/authconfirm.mjs, fingerprint lane; docs/SECURITY.md) is the only way a
// risky step goes ahead: the owner's finger or passcode, never the model's word (a page can tell the model anything).
// Until the sheet exists (reason unavailable), with no passcode, or when it is refused, the step is not done.
let lastConfirmNote = "", lastConfirmAsk = "";
export const CONFIRM_SHOW_MS = 600;
export const NOTE_MS = 2500;
// The pill's words for a control (owner via Coordinator, 2026-11-08: "show what a person would read"): its main visible
// label (ui-walk's `label`, the first text in a row like "Sound  Ring"), else its text, without quotes; a point on no
// element is "the screen".
export function pillName(el) {
  const t = String(el?.label || el?.text || "").replace(/\s+/g, " ").trim();
  if (!t) return "the screen";
  return t.length > 32 ? t.slice(0, 31).trimEnd() + "\u2026" : t;
}
export function pillValue(v) {
  const t = String(v ?? "").replace(/\s+/g, " ").trim();
  return t.length > 24 ? t.slice(0, 23).trimEnd() + "\u2026" : t;
}

let statusSeq = 0;           // every pill status sent (agentd op "status"); a timed note only resets a pill nobody changed
// Payments always ask (board #86, docs/SECURITY.md T4): the tapped label, or for an unlabeled control or an Enter, any
// short control on the screen whose label starts with a money word ("Pay", "Place order", "Buy now"). Anything else may
// be answered by the owner's agent trust (agenttrust.mjs) without the sheet.
export function moneyOnScreen(snap, label = "") {
  if (label && MONEY.test(label)) return true;
  return !!snap?.elements?.some((e) => { const t = String(e.text || "").trim(); return t.length <= 40 && MONEY.test(t.split(/\s+/).slice(0, 3).join(" ")); });
}
async function confirmed(opts, reason) {
  lastConfirmNote = "";
  lastConfirmAsk = reason;
  if (!deps.authConfirm) { lastConfirmNote = "unavailable"; return false; }
  step(`Asking you to confirm: ${reason}`, "ask");
  // "Waiting for your OK" only while a sheet is really up: a confirm that answers at once (no sheet yet, no passcode,
  // locked) never shows it, and whatever the answer, the pill moves on (11-07: it stayed after an instant "locked").
  let waiting = false;
  const shown = setTimeout(() => { waiting = true; agentd({ op: "status", text: "Waiting for your OK" }); }, CONFIRM_SHOW_MS);
  let r = null;
  // 45 s, under the tool's 60 s HTTP wait, so an unanswered sheet comes back as needs-the-owner, not a timeout (item 9)
  try { r = await deps.authConfirm({ reason: `Agent wants to ${reason}`.slice(0, 140), app: "agent", by: "agent", timeoutMs: CONFIRM_WAIT_MS,
    ...(opts?.money ? {} : { trust: "apps" }) }); } catch { r = null; }
  clearTimeout(shown);
  if (r?.confirmed === true && r.method === "trust") {
    // the owner's agent trust answered (no sheet): the step list says so in place of "Asking you to confirm"
    const last = runState.steps[runState.steps.length - 1];
    const text = `Allowed without asking (${r.trusted === "grace" ? "you confirmed in the last 15 minutes" : "agent trust is on"}): ${reason}`.slice(0, 160);
    if (last && last.kind === "ask" && last.text.startsWith("Asking you to confirm")) { last.text = text; publish(); } else step(text, "ask");
    return true;
  }
  if (r?.confirmed === true) { step("You confirmed", "ask"); if (waiting) agentd({ op: "status", text: "Confirmed" }); return true; }
  lastConfirmNote = r?.reason || "error";
  const why = lastConfirmNote === "cancel" || lastConfirmNote === "timeout" ? "you did not confirm" : "it needs you, and confirming is not available yet";
  step(`Skipped: ${reason} (${why})`, "ask");
  agentd({ op: "status", text: waiting ? "Not confirmed" : "Skipped a step that needs you" });
  // A note, not a state: unless something newer is said meanwhile, the pill goes back to "Working" (the agent may well
  // finish the task another way).
  const seq = statusSeq;
  setTimeout(() => { if (statusSeq === seq && runState.state === "running") agentd({ op: "status", text: "Working" }); }, NOTE_MS);
  return false;
}
// #57: the answer says that the agent itself asked for the OK, and for what, so the model reports "I needed your OK to
// tap X" instead of calling the phone's own "Confirm it's you" sheet an identity check by a website.
function needsOwner(what) {
  const why = lastConfirmNote;
  const asked = lastConfirmAsk ? ` You (the agent) asked the owner on screen for an OK to ${lastConfirmAsk}; that "Confirm it's you" ` +
    "sheet was your own request, not a sign-in or identity check by the page." : "";
  const tail = why === "cancel" || why === "timeout" ? `The owner did not confirm it${why === "timeout" ? " in time" : ""}. ` +
      "Do not try again unless the owner asks; if you tell the owner, say you needed their OK for that step."
    : "The phone has no secure way to confirm this yet" + (why === "no-passcode" ? " (no passcode is set)" : "") +
      ": stop and tell the owner to do this step themselves.";
  return { ok: false, code: "needs_owner", error: `${what} could pay, send, post, delete or call, so it needs the owner.${asked} ${tail}` };
}
// open_url: http(s) only; a bare "drudgereport.com" becomes https://drudgereport.com.
export function webUrl(v) {
  let s = String(v || "").trim();
  if (!s || /\s/.test(s) || s.length > 2000) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  try { const x = new URL(s); return /^https?:$/.test(x.protocol) && x.hostname.includes(".") ? x.href : null; } catch { return null; }
}
async function openUrlHere(u) {
  try {
    const r = await fetch(`${process.env.PHONE_API || "http://127.0.0.1:7777"}/api/open`, { method: "POST",
      headers: apiHeaders({ "content-type": "application/json" }), body: JSON.stringify({ url: u }), signal: AbortSignal.timeout(15000) });
    return await r.json().catch(() => ({ ok: r.ok }));
  } catch (e) { return { ok: false, error: e.message }; }
}
// A field where Enter only searches or opens an address (safe to submit without the owner).
// "search\w*": a field whose only name is its role "searchbox" (Wikipedia's box: type=search, no label) did not match
// \bsearch\b, so Enter there asked the owner to confirm (2026-11-08 demo rehearsal).
const SEARCHY = /\b(search\w*|find|query|look ?up|go to|address|url|filter|where to)\b/i;
// A search box keeps being one for the rest of the run once it read as one, by app and place on screen: after a first
// search it reads as the query it holds ("coffee near me"), and Enter there waited 25 s on a confirm nobody answered
// (bench #102 base1108, maps-coffee: the brain typed into it a second time).
const fieldKey = (snap, e) => `${snap?.app || ""}|${Math.round((e.x + e.w / 2) / 40)}|${Math.round((e.y + e.h / 2) / 40)}`;
export function isSearchField(snap, e, extra = "") {
  if (!e) return false;
  const k = fieldKey(snap, e);
  // or a nameless field with a Search (Go, Find) button beside it on its row (Wikipedia's box: a "textbox" with no
  // name, the "Search" button to its right)
  const cy = e.y + (e.h || 0) / 2;
  const besideSearch = (snap?.elements || []).some((x) => x !== e && /^(search|go|find)$/i.test((x.text || "").trim()) && Math.abs(x.y + (x.h || 0) / 2 - cy) < 70);
  if (SEARCHY.test(`${e.text} ${e.role} ${extra}`) || besideSearch) { (runState.searchFields ||= new Set()).add(k); return true; }
  // or it holds a query this run searched for already (the box moves once results show, so its place changes too)
  const q = String(e.text || "").trim().toLowerCase();
  return !!runState.searchFields?.has(k) || (!!q && !!runState.searchQueries?.has(q));
}

// ---------------------------------------------------------------- HTTP
export async function serve(req, res, url, { json, body }) {
  const p = url.pathname;
  if (p === "/api/agent-use/screen" && req.method === "GET") {
    const r = await readScreen({ shot: url.searchParams.get("shot") === "1" });
    json(res, r, r.ok === false ? 409 : 200);
    return true;
  }
  if (p === "/api/agent-use/state") { json(res, { ok: true, ...runState, steps: runState.steps.slice(-20), agentd: await agentd({ op: "state" }, 2000) }); return true; }
  if (p === "/api/agent-use/log") { json(res, { ok: true, steps: runState.steps }); return true; }
  if (req.method !== "POST") return false;
  const b = await body(req);
  if (p === "/api/agent-use/act") { const r = await act(b || {}); json(res, r, r.ok === false && r.code === "locked" ? 423 : 200); return true; }
  if (p === "/api/agent-use/end") { json(res, endRun("done")); return true; }
  // the session pill's Open: the app the last run used comes back to the front (runs.mjs)
  if (p === "/api/agent-use/front") { json(res, { ok: await backToApp() }); return true; }
  if (p === "/api/agent-use/stop") {
    // Idempotent: a Stop on a run that is already stopped (a stale card tapped again and again, 2026-11-08) adds no step
    // and stops nothing more, but says the state again so the page that sent it draws the truth.
    const st = await agentd({ op: "state" }, 2000).catch(() => null);
    if (runState.state === "stopped" && !(st && st.active)) { publish(); json(res, { ok: true, already: true, state: "stopped" }); return true; }
    // by: "owner" from the pill and the Agents card (the default); the run registry's 40-minute cap sends its own reason
    const by = typeof b?.by === "string" && b.by.trim() ? b.by.trim().slice(0, 60) : "owner";
    await agentd({ op: "stop", by }, 3000);
    runState.state = "stopped"; runState.stopBy = by; runState.stoppedAt = Date.now();
    step(ownerStop(by) ? "Stopped" : `Stopped: ${by}`, "stop"); endRun("stopped"); json(res, { ok: true }); return true;
  }
  if (p === "/api/agent-use/browser") { json(res, browserResult(b)); return true; }
  return false;
}
// The one who drives the run is done (a chat turn ended, the voice brain answered or was stopped): its run ends with it,
// so the pill, glow, pointer and screen-on hold never linger after it (they stayed 60 s after a voice answer). Only its
// own run: a background chat turn that ends no longer cuts a voice run (board #140 item 2). A run with no known owner
// ends with any of them, as before.
export function endOwned(owner, why = "done", result = null) {
  if (runState.state !== "running" && runState.state !== "paused") return false;
  if (runState.owner && runState.owner !== owner) return false;
  endRun(why, result);
  return true;
}
// The agent asked the owner something mid-task (a question back, needs_owner): the run stays, so the answer continues
// the same task on the same screen (owner, 2026-11-17: "if it asks u a question before proceeding it just stops before u
// can reply"). The pill says "Waiting for you" and the glow holds still; the event carries waiting:true, so the voice
// overlay and the search sheet can show the question. The next step of the same owner (or any owner's step, as before)
// goes on; nothing for WAIT_ANSWER_MS ends the run as usual. Only the run's own owner can hold it.
export const WAIT_ANSWER_MS = 3 * 60 * 1000;
let waitBeat = null;
export function holdRun(owner, ms = WAIT_ANSWER_MS) {
  if (runState.state !== "running") return false;
  if (runState.owner && runState.owner !== owner) return false;
  runState.waiting = true;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(onIdle, ms);
  idleTimer.unref?.();
  agentd({ op: "status", text: "Waiting for you", state: "asking" });
  // phone-agentd ends a run that hears nothing from this server for 90 s (ORPHAN_S): the pill's words are said again
  clearInterval(waitBeat);
  waitBeat = setInterval(() => { if (runState.waiting && runState.state === "running") agentd({ op: "status", text: "Waiting for you", state: "asking" }); else clearInterval(waitBeat); }, 40000);
  waitBeat.unref?.();
  step("Asked you a question", "ask");
  return true;
}
// A held run's new owner (the search sheet's next turn answers the question): the run is handed over
export function adoptRun(from, to) {
  if (runState.state !== "running" || !runState.waiting) return false;
  if (runState.owner && runState.owner !== from) return false;
  runState.owner = to;
  return true;
}
export const waitingRun = () => runState.state === "running" && !!runState.waiting;
// server.mjs, when a chat turn ends
export function turnEnded(turnId) { return endOwned(`turn:${turnId}`, "turn ended"); }
