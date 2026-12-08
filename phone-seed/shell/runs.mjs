// The run registry (pill1 lane, 2026-11-18; design: port/research/agent-ui-2026-11-18/concept1.html, docs/AGENT-USE.md
// "Session pill"): one run object per agent run, whatever started it (the search sheet, the voice assistant, the Agents
// app, an automation), with a state machine that can only end in a terminal state. Every surface reads this one source:
// phone-agentd's session pill (op "session"), the status bar dot (event "run"), GET /api/runs.
//
// Feeds: the modules keep their own APIs and events; this module reads the events they already broadcast (server.mjs
// passes every broadcast to observe()) and agentuse's live pill status (agentuse.onStatus):
//   ask        {type:"ask", turn, state: thinking|answering|using|task|done|error|stopped, status?, asking?, summary?}
//   assistant  {type:"assistant", id, state: listening|thinking|working|speaking|idle, text?, reply?, error?}
//   chat turn  {type:"turn"}, {type:"tool"|"text"|"status"|"error", id}, {type:"done", id, ok, snapshot?, stopped?}
//   agent-use  {type:"agent-use", state: running|paused|stopped|idle, owner, waiting?, steps}
//
// States: listening thinking acting needs paused | done failed stopped (terminal). Transitions are checked (TRANSITIONS);
// a terminal run never changes again. The watchdog (every 5 s while a run is live) ends a run whose owner is gone:
// no event for 45 s and its turn, session or turn scope (phone-turn-<id>.scope) not alive -> failed "Lost track of the
// task" (two checks in a row must say gone; a check that fails or times out says nothing, #37); a question nobody
// answers for 30 minutes -> stopped "No answer, stopped"; any run past 40 minutes -> its work stopped (capRun), failed.
// Persisted to ~/.local/share/phone/runs.json, so a server restart reloads the list: a run whose owner did not survive
// the restart becomes failed there instead of staying "thinking". A run on an agent turn keeps its turn key (turn ids
// are unique across restarts), so the turn server.mjs resumeTurn picks up goes on feeding it and its end ends the run.
//
//   GET  /api/runs                      -> {ok, runs: [...newest first, live and the last ended], top}
//   POST /api/runs/<id>/stop|pause|resume|reply {text}|undo|hide|open|chat|more
//   POST /api/runs/watch {source, on}   a surface that shows its own runs (the Agents app on screen): the pill steps aside
//   event {type:"run", run}             on every change
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { broadcast, readJSON, writeFileAtomic, settings, saveSettings, STATE_DIR, RUN_DIR, apiHeaders, run as runCmd } from "./util.mjs";
import { selfApi } from "./selfapi.mjs";

const FILE = path.join(STATE_DIR, "runs.json");
const SOCK = path.join(RUN_DIR, "phone-agentd.sock");
const LIVE_RUN_FILE = path.join(RUN_DIR, "phone-live-run");   // phone-shell.py StatusBar dot over native apps (#39 P1)
const BASE = process.env.PHONE_API || "http://127.0.0.1:7777";
export const LIVE = new Set(["listening", "thinking", "acting", "needs", "paused"]);
export const TERMINAL = new Set(["done", "failed", "stopped"]);
// From each state, where it may go. Terminal states go nowhere.
export const TRANSITIONS = {
  listening: ["thinking", "acting", "needs", "done", "failed", "stopped"],
  thinking: ["thinking", "acting", "needs", "paused", "done", "failed", "stopped"],
  acting: ["thinking", "acting", "needs", "paused", "done", "failed", "stopped"],
  needs: ["thinking", "acting", "needs", "paused", "done", "failed", "stopped"],
  paused: ["thinking", "acting", "paused", "needs", "done", "failed", "stopped"],
  done: [], failed: [], stopped: [],
};
export const QUIET_MS = 45000;          // no event this long and the owner gone: lost
export const NEEDS_MAX_MS = 30 * 60000; // a question nobody answers
export const RUN_MAX_MS = 40 * 60000;   // the longest anything runs: agentd MAX_RUN_S, the voice brain and a voice task share it
const KEEP_ENDED = 20;                  // ended runs kept for the list and the Agents history

let runs = new Map();                   // id -> run (with private fields starting "_")
let seq = 0;
let deps = { turnAlive: () => false, askAlive: () => false, voiceAlive: () => false, askWatching: () => false, voiceShowing: () => false,
  lastRead: () => null, stopTurn: null, scopeState: null };
const watch = { agents: 0 };
let watchT = null;            // the Agents app on screen until (ms)

const log = (...a) => console.log("runs:", ...a);
const now = () => Date.now();

// ---------------------------------------------------------------- labels: words from actions, never internals
const cap = (s) => String(s || "").replace(/^\s*./, (c) => c.toUpperCase());
const hostOf = (u) => { try { return new URL(/^https?:/.test(u) ? u : "https://" + u).hostname.replace(/^www\./, ""); } catch { return ""; } };
// An agent-use step ("tapped "Wi-Fi"", "typed 12 characters into "Search"", "opened cnn.com", "scrolled down") as the
// pill's end line: past tense, no quotes, never a coordinate or the typed text.
export function actLabel(text) {
  let t = String(text || "").trim();
  if (!t) return "";
  t = t.replace(/\s*\((?:\d+\s*,\s*\d+)\)/g, "").replace(/\s*\(tapped "[^"]*"\)/, "").replace(/ \(scrolled down to find it\)/, "");
  let m;
  if ((m = /^typed \d+ characters?(?: into "([^"]*)")?( and pressed Enter)?/.exec(t))) return m[1] ? `Typed in ${m[1].slice(0, 24)}` : "Typed text";
  if ((m = /^scrolled down looking for/.exec(t))) return "Looked further down";
  t = t.replace(/"([^"]*)"/g, "$1").replace(/\s+/g, " ").trim();
  if (/^(tapped|long-pressed)\s*$/.test(t)) return t === "tapped" ? "Tapped" : "Pressed";
  return cap(t).slice(0, 48);
}
// A chat agent's tool call as a present-tense step. The detail (a command, a path, a URL) is never shown, except a
// web address's site.
export function toolLabel(name, detail = "") {
  const n = String(name || "").toLowerCase().replace(/^mcp__[a-z0-9_-]+?__/, "").replace(/^phone[_-](tools[_-])?/, "").replace(/^phone_/, "");
  const site = hostOf(String(detail || "").match(/https?:\/\/[^\s"')]+/)?.[0] || "");
  const T = {
    bash: "Running a command", shell: "Running a command", exec: "Running a command", read: "Reading files", view: "Reading files",
    glob: "Looking through files", grep: "Searching the files", list: "Looking through files", ls: "Looking through files",
    edit: "Editing files", multiedit: "Editing files", write: "Writing a file", patch: "Editing files", apply_patch: "Editing files",
    todowrite: "Planning the steps", todoread: "Checking the plan", task: "Working on a part of it", agent: "Working on a part of it",
    websearch: "Searching the web", web_search: "Searching the web", webfetch: site ? `Checking ${site}` : "Reading a web page", fetch: site ? `Checking ${site}` : "Reading a web page",
    screen_read: "Reading the screen", screen_look: "Reading the screen", screen_act: "Using the screen", load_tools: "Loading tools", tap: "Tapping", tap_sequence: "Tapping", type_text: "Typing",
    scroll: "Scrolling", swipe: "Swiping", navigate: "Going back", open_app: "Opening the app", open_url: site ? `Opening ${site}` : "Opening a page",
    device_status: "Checking the phone", set_toggle: "Changing a setting", set_level: "Adjusting", timer_set: "Setting a timer",
    alarm_set: "Setting an alarm", weather: "Getting the weather", notifications: "Reading notifications", mod_save: "Making a mod",
    undo_last_change: "Undoing the last change", phone_task: "Starting the task", get_location: "Checking where you are",
  };
  return T[n] || T[n.replace(/^phone_/, "")] || "Working";
}
// Where a screen run works, from the agent's last screen read: the site in the browser, else the app's name.
const APP_NAMES = { "phone.shell": "Home", "home screen": "Home", "org.phone.settings": "Settings", "chromium": "Browser", "phone-browser": "Browser",
  "foot": "Terminal", "kitty": "Terminal", "org.gnome.nautilus": "Files", "waydroid": "Android" };
export function placeOf(r) {
  if (!r) return "";
  if (r.source === "browser" && r.url) return hostOf(r.url) || "Browser";
  const app = String(r.app || "").toLowerCase();
  // the phone's own apps and Settings live in the home window: the page's title names them ("Settings", "Notes")
  if (r.source === "home") { const t = String(r.title || "").replace(/\s+/g, " ").trim(); return t && t.length <= 18 && !/home/i.test(t) ? t : "Home"; }
  if (APP_NAMES[app]) return APP_NAMES[app];
  if (/^waydroid\./.test(app)) return "Android";
  const last = app.split(/[.\-_]/).filter(Boolean).pop() || "";
  return last ? cap(last).slice(0, 18) : "";
}
// The first sentence of an answer, for the folded pill's done line.
export function firstSentence(text, max = 60) {
  const t = String(text || "").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  const s = (m ? m[1] : t);
  return s.length > max ? s.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : s;
}
// Choices in a question ("Which Sam: Sam Park or Sam (work)?", "Should I send it?"): at most four short ones.
export function choicesOf(q) {
  const last = String(q || "").trim().split(/(?<=[.!])\s+/).pop() || "";
  if (!/\?\s*["'”)]*$/.test(last)) return [];
  if (/^(should|shall|do|does|did|can|could|would|will|is|are|want|may)\b/i.test(last) && !/\bor\b/i.test(last)) return ["Yes", "No"];
  const tail = last.replace(/^.*?(:|\bwhich\b[^,:]*?\b(?:is it|do you mean|one)\b,?)\s*/i, "").replace(/\?.*$/, "");
  const parts = tail.split(/,\s*(?:or\s+)?|\s+or\s+/i).map((x) => x.replace(/^(the|a|an)\s+/i, "").trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4 || parts.some((p) => p.split(/\s+/).length > 4 || p.length > 28)) return [];
  return parts.map(cap);
}

// ---------------------------------------------------------------- the runs
function pub(r) {
  const o = {};
  for (const [k, v] of Object.entries(r)) if (!k.startsWith("_")) o[k] = v;
  return o;
}
function create(id, fields) {
  const r = { id, source: "agents", prompt: "", state: "thinking", label: "Thinking", place: "", steps: [], ask: null, result: null,
    thread: null, turn: null, started: now(), ended: null, updated: now(), screen: false, hidden: false, ...fields, _seen: now() };
  runs.set(id, r);
  log(`${id} ${r.source} started: ${r.state}`);
  return r;
}
// Move a run to state s with extra fields. Refused (logged) when the transition is not allowed; a terminal run never moves.
export function move(r, s, extra = {}) {
  if (!r) return false;
  r._seen = now();
  if (s && s !== r.state) {
    if (!(TRANSITIONS[r.state] || []).includes(s)) { log(`${r.id}: ${r.state} -> ${s} refused`); return false; }
    r.state = s;
    if (TERMINAL.has(s)) { r.ended = now(); r._quietUntil = 0; }
    if (s !== "needs") r.ask = null;
  }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) r[k] = v;
  r.updated = now();
  changed(r);
  return true;
}
function addStep(r, label) {
  if (!label || TERMINAL.has(r.state) || /^(Working|Thinking|Starting|Going on)$/.test(label)) return;
  const last = r.steps[r.steps.length - 1];
  if (last && last.label === label) return;
  r.steps.push({ t: now(), label: String(label).slice(0, 60) });
  if (r.steps.length > 12) r.steps.splice(0, r.steps.length - 12);
}
const live = () => [...runs.values()].filter((r) => LIVE.has(r.state));
const byKey = (k) => [...runs.values()].reverse().find((r) => r._key === k);
const liveByKey = (k) => [...runs.values()].reverse().find((r) => r._key === k && LIVE.has(r.state));

// The run the pill shows: needs first, then acting, thinking, then the newest; ended runs only for their result time.
const RANK = { needs: 5, acting: 4, paused: 4, thinking: 3, listening: 2 };
export function order(list) {
  return [...list].sort((a, b) => (RANK[b.state] || 0) - (RANK[a.state] || 0) || b.started - a.started);
}
// Shown by its own surface right now (the open search sheet, the voice overlay, the Agents app on screen): the pill
// steps aside for it, the status bar dot stays.
function elsewhere(r) {
  // the sheet came back with the run's question (ask.mjs): it is the answer field, so the pill keeps to its one line
  if (r.source === "search" && deps.askWatching() && (!r.screen || r.state === "needs")) return true;
  if (r.screen) return false;
  if (r.source === "search") return false;
  if (r.source === "voice") return !r._used;        // the voice overlay shows its own runs; the pill shows those that used the screen
  if (r.source === "agents") return watch.agents > now();
  return false;
}

// Lock-screen & AOD view of a run (#39 Decision 3): generic text ONLY when "Hide notification content" is on;
// short title and place when it is off. Never exposes full prompt, steps, or result body on a locked phone.
export function lockRunView(r, hideContent = false) {
  const st = r.state || "thinking";
  if (hideContent) {
    const label = st === "needs" ? "Needs you · Unlock to answer"
      : st === "paused" ? "Paused"
      : st === "done" ? "Done"
      : st === "failed" ? "Needs attention"
      : st === "stopped" ? "Stopped"
      : "Working";
    const aod = st === "needs" ? "Needs you" : st === "paused" ? "Paused" : "Working";
    return { id: r.id, state: st, place: "", label, aod, started: r.started, ended: r.ended, source: r.source, thread: null };
  }
  const place = String(r.place || "Agent").slice(0, 24);
  const label = String(r.label || (st === "needs" ? "Needs you" : "Working")).slice(0, 60);
  const aod = st === "needs"
    ? (place ? `Needs you · ${place}` : "Needs you")
    : [place, label].filter(Boolean).join(" · ").slice(0, 44);
  return { id: r.id, state: st, place, label, aod, started: r.started, ended: r.ended, source: r.source, thread: r.thread || null };
}
export function lockRuns(list = [...runs.values()], hideContent = !!(settings.ui && settings.ui.hideContent)) {
  return order(list.filter((r) => LIVE.has(r.state))).slice(0, 3).map((r) => lockRunView(r, hideContent));
}

// Runtime flag for phone-shell.py's native status bar dot over apps (same zero-poll pattern as phone-live-activity).
let lastRunFile = null;
function syncRunFile() {
  const l = order(live());
  const next = l.length ? JSON.stringify({ live: l.length, needs: l.some((r) => r.state === "needs"), state: l[0].state }) : "";
  if (next === lastRunFile) return;
  lastRunFile = next;
  try {
    if (next) writeFileAtomic(LIVE_RUN_FILE, next);
    else fs.unlinkSync(LIVE_RUN_FILE);
  } catch { /* no runtime dir or already unlinked */ }
}

// ---------------------------------------------------------------- publish: event, agentd, disk
let pushT = null, saveT = null;
function changed(r) {
  broadcast({ type: "run", run: pub(r) });
  syncRunFile();
  if (!pushT) pushT = setTimeout(() => { pushT = null; pushPill(); }, 60);
  if (!saveT) { saveT = setTimeout(() => { saveT = null; save(); }, 500); saveT.unref?.(); }
  armWatchdog();
}
function save() {
  const list = [...runs.values()];
  const ended = list.filter((r) => TERMINAL.has(r.state)).sort((a, b) => b.ended - a.ended).slice(0, KEEP_ENDED);
  const keep = [...list.filter((r) => LIVE.has(r.state)), ...ended];
  runs = new Map(keep.sort((a, b) => a.started - b.started).map((r) => [r.id, r]));
  try { writeFileAtomic(FILE, JSON.stringify({ seq, runs: keep.map((r) => ({ ...pub(r), _key: r._key, _seen: r._seen, ...(r._text && LIVE.has(r.state) ? { _text: r._text } : {}) })) })); } catch (e) { log("save:", e.message); }
}
// What phone-agentd's pill needs: the runs to show, most urgent first. A finished run stays in the list for its result
// time (agentd folds it itself after 4 s, 6 s with an action, 8 s failed, 3 s stopped).
export function pillRuns(list = [...runs.values()], t = now()) {
  const shown = list.filter((r) => !r.hidden && !elsewhere(r) && (LIVE.has(r.state) || (r.ended && t - r.ended < 20000 && !r._folded)));
  return order(shown).slice(0, 4).map((r) => ({ id: r.id, source: r.source, state: r.state, label: r.label, place: r.place, started: r.started,
    ended: r.ended, screen: r.screen, prompt: String(r.prompt || "").slice(0, 120), steps: r.steps.slice(-4).map((s) => s.label),
    ask: r.ask, result: r.result, n: live().length }));
}
let lastPill = "", pillStates = new Map(), expireT = null;
function pushPill() {
  const list = pillRuns();
  // a finished run leaves the list 20 s after it ended even when nothing else changes (agentd folds it before that)
  clearTimeout(expireT); expireT = null;
  const ends = list.filter((r) => r.ended).map((r) => r.ended + 20000 - now());
  if (ends.length) { expireT = setTimeout(pushPill, Math.max(200, Math.min(...ends) + 50)); expireT.unref?.(); }
  const s = JSON.stringify(list);
  if (s === lastPill) return;
  lastPill = s;
  agentd({ op: "session", runs: list });
  // haptics only at the start, for Needs you and at the end, never per step (owner, 2026-11-18); only for runs the
  // pill shows (the sheet and the voice overlay have their own)
  let h = null;
  const next = new Map();
  for (const r of list) {
    const was = pillStates.get(r.id);
    next.set(r.id, r.state);
    if (was === r.state) continue;
    if (r.state === "needs") h = "notify";
    else if (r.state === "done" && was && !h) h = "success";
    else if (!was && LIVE.has(r.state) && !h) h = "tick";
  }
  pillStates = next;
  if (h && !deps.noHaptics) api("/api/haptic", { pattern: h });
}
function agentd(req, ms = 3000) {
  return new Promise((resolve) => {
    let buf = "", done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); try { c.destroy(); } catch {} } };
    const c = net.createConnection(SOCK, () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", (d) => { buf += d; if (buf.includes("\n")) { try { end(JSON.parse(buf.split("\n")[0])); } catch { end(null); } } });
    c.on("error", () => end(null)); c.on("close", () => end(null));
    c.setTimeout(ms, () => end(null));
  });
}
function api(p, body) { return selfApi(BASE, p, body); }   // with a timeout (selfapi.mjs, #80)

// ---------------------------------------------------------------- watchdog: every live run reaches a terminal state
let wdT = null;
function armWatchdog() {
  if (wdT || !live().length) return;
  wdT = setInterval(watchdog, 5000);
  wdT.unref?.();
}
// Is the run's owner still there: true, false, or null when the check itself failed (systemctl timed out on a busy
// phone): the watchdog never ends a run on a null. A search or voice run that handed its work to an agent turn lives
// as long as that turn does, even after the sheet or the voice session closed.
export async function alive(r) {
  const key = String(r._key || "");
  if (!key.startsWith("old:")) {
    if (r.source === "search" && deps.askAlive(key)) return true;
    if (r.source === "voice" && deps.voiceAlive(key)) return true;
  }
  if (!r.turn) return false;
  if (deps.turnAlive(r.turn)) return true;
  return scopeAlive(r.turn);
}
// The turn's scope, its retries too (server.mjs unitOf: phone-turn-<id>-r<n>.scope). systemctl is-active prints one
// line per unit and exits 3 when none is active; no lines at all means the check did not run.
async function scopeAlive(turn) {
  const units = [`phone-turn-${turn}.scope`, `phone-turn-${turn}-r2.scope`, `phone-turn-${turn}-r3.scope`];
  const q = deps.scopeState ? await deps.scopeState(units) : await runCmd("systemctl", ["--user", "is-active", ...units], { timeout: 3000 }).catch(() => null);
  const lines = String(q?.out || "").split("\n").map((x) => x.trim()).filter(Boolean);
  if (lines.includes("active") || lines.includes("activating")) return true;
  return lines.length ? false : null;
}
export async function watchdog(t = now()) {
  const l = live();
  if (!l.length) { clearInterval(wdT); wdT = null; return; }
  for (const r of l) {
    if (t - r.started > RUN_MAX_MS) { capRun(r); continue; }
    if (r.state === "needs" && r.ask && t - (r.ask.since || r.updated) > NEEDS_MAX_MS) { stopRun(r, "No answer, stopped"); continue; }
    if (t - r._seen < QUIET_MS) continue;
    if (r.state === "paused" || r.state === "needs") continue;     // waiting on the owner, not on the agent
    const a = await alive(r);
    if (a) { r._seen = t; r._gone = 0; continue; }
    if (a === null) { log(`${r.id}: owner check failed, looking again`); continue; }
    // gone twice in a row (5 s apart): a turn between its scope and its retry's, or a voice session handing over, is not lost
    if ((r._gone = (r._gone || 0) + 1) < 2) continue;
    log(`${r.id}: no event for ${Math.round((t - r._seen) / 1000)} s and its owner is gone`);
    move(r, "failed", { label: "Lost track of the task", result: { text: "", actions: ["retry"] } });
  }
}

// ---------------------------------------------------------------- feeds
function askRun(ev) {
  const key = `ask:${ev.turn}`;
  let r = byKey(key);
  const st = ev.state;
  if (!r) {
    if (!["thinking", "answering", "using", "task"].includes(st)) return;
    // the owner's answer to the run's question is a new sheet turn: the same run goes on with it
    const waiting = [...runs.values()].reverse().find((x) => x.source === "search" && x.state === "needs");
    if (waiting) { waiting._key = key; move(waiting, "thinking", { label: "Going on" }); return; }
    r = create(`run_${Date.now().toString(36)}_${++seq}`, { source: "search", prompt: ev.text || "", place: "Search", state: "thinking", label: "Thinking" });
    r._key = key;
    if (st === "thinking" && ev.text) { changed(r); return; }
  }
  // the chat that keeps the conversation arrives just after the answer: a finished run takes it too (its Chat button)
  if (st === "thread" && ev.thread) {
    r.thread = ev.thread;
    if (r.result && !r.result.actions.includes("chat")) r.result = { ...r.result, actions: [...r.result.actions.filter((x) => x !== "more"), "chat", "more"].slice(0, 3) };
    changed(r); return;
  }
  if (TERMINAL.has(r.state)) return;
  if (st === "thinking") {
    const label = ev.status === "Waiting for the AI service" ? "Waiting for the AI" : ev.status || (r.screen ? r.label : "Thinking");
    if (ev.status && ev.status !== "Thinking") addStep(r, ev.status);
    move(r, r.screen ? "acting" : r.state === "needs" ? "thinking" : r.state === "paused" ? "paused" : "thinking", { label, ...(ev.reset ? {} : {}) });
  } else if (st === "answering") move(r, r.state === "paused" ? "paused" : "thinking", { label: r.screen ? r.label : "Writing the answer" });
  else if (st === "using") move(r, "acting", { label: ev.status || "Working", screen: true });
  else if (st === "task") move(r, "acting", { label: "Working on the task", ...(ev.thread ? { thread: ev.thread } : {}), _task: ev.taskId || r._task });
  else if (st === "done") {
    if (ev.asking) { move(r, "needs", { label: firstSentence(lastQuestion(ev.text), 60) || "Waiting for you", ask: { q: lastQuestion(ev.text), choices: choicesOf(ev.text), since: now() } }); return; }
    const text = String(ev.text || "").trim();
    if (/^Stopped waiting/.test(ev.summary || "")) { move(r, "stopped", { label: "No answer, stopped", screen: false, result: { text: "", actions: [] } }); return; }
    const label = ev.summary && ev.summary !== "Done" ? String(ev.summary).replace(/["\u201c\u201d]/g, "") : firstSentence(text) || "Done";
    move(r, "done", { label, place: r.place, screen: false, result: { text: plain(text).slice(0, 600), actions: endActions(r) } });
  } else if (st === "error") move(r, "failed", { label: firstSentence(ev.error || "That didn't work.", 48), screen: false, result: { text: ev.error || "", actions: ["retry"] } });
  else if (st === "stopped") move(r, "stopped", { label: stoppedLine(r), screen: false, result: { text: "", actions: [] } });
}
const plain = (t) => String(t || "").replace(/[`*_#>]+/g, "").replace(/\s+/g, " ").trim();
// The end of a long answer for the done card, starting at a word ("…" in front) instead of mid-word, as
// "s are now mods themselves" did (2026-11-21).
export function tailText(t, max = 600) {
  const s = plain(t);
  if (s.length <= max) return s;
  const cut = s.slice(-(max - 1));
  const sp = cut.search(/\s/);
  return "…" + (sp >= 0 && sp < 40 ? cut.slice(sp + 1) : cut);
}
const lastQuestion = (t) => (String(t || "").trim().split(/(?<=[.!])\s+/).pop() || "").slice(0, 200);
const stoppedLine = (r) => { const n = r.steps.length; return n ? `Stopped after ${n} step${n > 1 ? "s" : ""}` : "Stopped"; };
function endActions(r) {
  const a = [];
  if (r._snapshot && r.turn) a.push("undo");
  if (r._app) a.push("open");
  if (r.thread) a.push("chat");
  if (r.source === "search") a.push("more");
  return a.slice(0, 3);
}

function voiceRun(ev) {
  const key = `voice:${ev.id}`;
  let r = liveByKey(key);
  const st = ev.state;
  if (st === "listening") {
    // the answer to a question the brain asked mid-task: the run waits for it
    if (r && ev.reply) move(r, "needs", { label: firstSentence(ev.reply, 60) || "Waiting for you", ask: { q: String(ev.reply).slice(0, 200), choices: choicesOf(ev.reply), since: now() } });
    return;
  }
  if (st === "thinking" || st === "working") {
    if (!r) {
      if (!ev.text && st === "thinking") return;
      r = create(`run_${Date.now().toString(36)}_${++seq}`, { source: "voice", prompt: ev.text || "", place: "Voice", state: "thinking", label: "Thinking" });
      r._key = key;
    }
    if (ev.text && !r.prompt) r.prompt = ev.text;
    if (st === "working") move(r, "acting", { label: ev.status || "Working on the task" });
    else move(r, r.screen ? "acting" : r.state === "paused" ? "paused" : "thinking", { label: r.screen ? r.label : ev.status || "Thinking" });
    return;
  }
  if (!r) return;
  if (st === "speaking") {
    const text = String(ev.reply || "").trim();
    // the spoken answer ends the request; a follow-up listen that hears something starts a new run
    move(r, "done", { label: firstSentence(text) || "Done", screen: false, result: { text: text.slice(0, 600), actions: endActions(r) } });
  } else if (st === "stopped" && !ev.error) {
    move(r, "stopped", { label: "Stopped", screen: false });
  } else if (st === "stopped" && !/^Still working\b/.test(ev.error)) {
    // the overlay's "Stopped: why" (#88): an error or a timeout ends the run at once, not at the session's close
    move(r, "failed", { label: firstSentence(ev.error, 48), screen: false, result: { text: ev.error, actions: [] } });
  } else if (st === "stopped") {
    move(r, "stopped", { label: "Still working, will notify", screen: false });
  } else if (st === "idle" || st === "done") {
    if (ev.error) move(r, "failed", { label: firstSentence(ev.error, 48), screen: false, result: { text: ev.error, actions: [] } });
    else if (r.state === "needs") move(r, "stopped", { label: "No answer, stopped", screen: false });
    else {
      // a quiet answer after phone use is not spoken: it is the screen run's result (agentuse end hook, useEnded)
      const ans = String(r._answer || "").trim();
      move(r, "done", { label: firstSentence(ans) || (r.steps.length ? r.steps[r.steps.length - 1].label : "") || "Done", screen: false,
        result: { text: ans.slice(0, 600), actions: endActions(r) } });
    }
  }
}

// Agents app turns, and the tasks the search sheet and the voice assistant hand to an agent (announced turns): a task's
// turn feeds the run that started it (its _task), so one request is one run.
function turnRun(ev) {
  if (ev.type === "turn") {
    const t = ev.turn || {};
    const parent = t.announced ? [...runs.values()].reverse().find((r) => LIVE.has(r.state) && (r.source === "search" || r.source === "voice") && !r.turn) : null;
    if (parent) { parent.turn = t.id; parent.thread ||= t.thread; parent._key2 = `turn:${t.id}`; changed(parent); return; }
    const r = create(`run_${Date.now().toString(36)}_${++seq}`, { source: t.announced ? "automation" : "agents", prompt: t.prompt || "", place: agentPlace(t.agent),
      state: "thinking", label: "Thinking", thread: t.thread, turn: t.id });
    r._key = `turn:${t.id}`;
    changed(r);
    return;
  }
  const r = [...runs.values()].reverse().find((x) => x.turn === ev.id && (x._key === `turn:${ev.id}` || x._key2 === `turn:${ev.id}`));
  if (!r || TERMINAL.has(r.state)) return;
  // its own turn, or the task turn of a search or voice run from before a restart (that feed is gone, the turn's end is
  // the run's end now)
  const own = r._key === `turn:${ev.id}` || String(r._key || "").startsWith("old:");
  if (ev.type === "tool") {
    const label = toolLabel(ev.name, ev.detail);
    addStep(r, label);
    const site = /^Checking (\S+)$/.exec(label)?.[1];
    move(r, r.state === "paused" ? "paused" : r.state === "needs" ? "needs" : "acting", { label: r.screen ? r.label : label, ...(site && !r.screen ? { place: site } : {}) });
  } else if (ev.type === "text" && own) {
    const all = (ev.delta ? r._text || "" : (r._text ? r._text + "\n\n" : "")) + String(ev.text || "");
    if (!r._head || r._head.length < 400) r._head = all.slice(0, 400);   // the label's first sentence: _text keeps only the end
    r._text = all.slice(-2000);
    if (!r.screen && r.state === "thinking") move(r, "thinking", { label: "Writing the answer" });
  } else if (ev.type === "status" && own) {
    if (/retry|waiting|reconnect/i.test(String(ev.text || ""))) move(r, r.state, { label: "Waiting for the AI" });
  } else if (ev.type === "error" && own) r._error = String(ev.text || "").slice(0, 200);
  else if (ev.type === "done") {
    // Undo only when the turn changed the owner's files (~/phone is under /home; / always has a few log changes)
    const ch = ev.snapshot && ev.snapshot.changes;
    if (ch && (typeof ch === "number" ? ch > 0 : (ch.home || 0) > 0)) r._snapshot = true;
    if (ev.snapshot && Array.isArray(ev.snapshot.settings) && ev.snapshot.settings.length) r._snapshot = true;   // settings it changed (#61)
    if (ev.snapshot && Array.isArray(ev.snapshot.apps) && ev.snapshot.apps.length) r._snapshot = true;   // apps it made or changed (#75)
    if (!own) { changed(r); return; }       // the task's end reaches its run through the ask or voice feed
    if (ev.stopped) move(r, "stopped", { label: stoppedLine(r), screen: false });
    else if (!ev.ok) move(r, "failed", { label: firstSentence(r._error || "It did not work.", 48), screen: false, result: { text: r._error || "", actions: ["retry", "chat"] } });
    else move(r, "done", { label: firstSentence(r._head || r._text || "") || "Done", screen: false, result: { text: tailText(r._text), actions: endActions(r) } });
  }
}
const AGENT_NAMES = { claude: "Claude", opencode: "OpenCode", openrouter: "OpenRouter", codex: "Codex", antigravity: "Gemini" };
const agentPlace = (a) => AGENT_NAMES[a] || "Agents";

// phone use: which run drives the screen (agentuse's owner key), its pause and its question
function useRun(ev) {
  const owner = String(ev.owner || "");
  let r = null;
  if (owner.startsWith("ask:")) r = byKey(owner);
  else if (owner.startsWith("voice:")) r = liveByKey(owner);
  else if (owner.startsWith("turn:")) r = [...runs.values()].reverse().find((x) => x._key === owner || x._key2 === owner);
  if (!r && (ev.state === "running" || ev.state === "paused")) r = order(live())[0] || null;
  if (!r || TERMINAL.has(r.state)) { useRunId = null; return; }
  useRunId = r.id;
  const read = deps.lastRead();
  const place = placeOf(read) || r.place;
  if (ev.state !== r._useState) { r._useState = ev.state; log(`${r.id}: screen run ${ev.state} (${owner || "no owner"}), place ${place || "-"}`); }
  const acts = (ev.steps || []).filter((s) => s.kind === "act");
  if (acts.length) { const l = actLabel(acts[acts.length - 1].text); if (l) addStep(r, l); }
  if (acts.length) r._app = true;
  if (ev.state === "running" || ev.state === "paused") r._used = true;
  const lastStep = (ev.steps || []).slice(-1)[0];
  if (ev.state === "running" && lastStep && lastStep.kind === "pause" && /locked/i.test(lastStep.text || "")) {
    // a lock other than the power key (the lock button, POST /api/lock): agentuse waits it out with the run "running"
    move(r, "paused", { screen: true, place, label: "Paused while locked" });
  } else if (ev.state === "running") {
    if (ev.waiting) { if (r.state !== "needs") move(r, "needs", { screen: true, place, label: "Waiting for you", ask: r.ask || { q: "", choices: [], since: now() } }); }
    else move(r, "acting", { screen: true, place, ...(r.state === "paused" ? { label: "Going on" } : {}) });
  } else if (ev.state === "paused") {
    const lockP = /locked/i.test(String((ev.steps || []).slice(-1)[0]?.text || ""));
    move(r, "paused", { screen: true, place, label: lockP ? "Paused while locked" : "Paused" });
  } else if (ev.state === "stopped") {
    move(r, "stopped", { label: stoppedLine(r), screen: false });
  } else if (ev.state === "idle") {
    r.screen = false;
    // the run's own end (ask, voice, turn) says done; here only the screen part ended
    if (r.state === "paused") move(r, "acting", { label: "Working" });
    else changed(r);
  }
}
let useRunId = null;
// agentuse's end hook: the screen run ended, with the answer it showed (voice's quiet answers have no other words)
export function useEnded({ owner = "", result = null } = {}) {
  const r = owner.startsWith("voice:") ? liveByKey(owner) : owner ? byKey(owner) : null;
  if (r && result) r._answer = String(result).slice(0, 600);
}
// agentuse's live pill words ("Tapping Display", "Checking the screen") for the run that drives the screen
export function status(text) {
  const r = useRunId && runs.get(useRunId);
  if (!r || TERMINAL.has(r.state) || !text) return;
  const t = String(text);
  if (t === "Waiting for you" || /^Typing "/.test(t) || r.state === "needs") return;
  const label = t === "Checking the screen" ? "Reading the screen" : t;
  const place = placeOf(deps.lastRead()) || r.place;
  if (r.label === label && r.place === place) return;
  r.label = label; r.place = place; r._seen = now(); r.updated = now();
  changed(r);
}

export function observe(ev) {
  if (!ev || typeof ev !== "object") return;
  try {
    if (ev.type === "ask") askRun(ev);
    else if (ev.type === "assistant") voiceRun(ev);
    else if (ev.type === "turn" || ((ev.type === "tool" || ev.type === "text" || ev.type === "status" || ev.type === "error" || ev.type === "done") && ev.id && ev.thread)) turnRun(ev);
    else if (ev.type === "agent-use") useRun(ev);
  } catch (e) { log("feed:", e.message); }
}

// ---------------------------------------------------------------- controls
// The 40-minute cap: the run's work really stops (issue #5bc7920b: the label said "stopped" while the agent turn went
// on). Its screen run, its sheet turn or voice session, and its agent turn, also a search or voice run's task turn.
export function capRun(r) {
  if (!r || TERMINAL.has(r.state)) return;
  log(`${r.id}: past ${RUN_MAX_MS / 60000} minutes, stopping it`);
  if (r.screen || r._used) api("/api/agent-use/stop", { by: `time limit (${RUN_MAX_MS / 60000} min)` });
  const key = String(r._key || "");
  if (r.source === "search" && !key.startsWith("old:")) api("/api/ask/stop", { turn: Number(key.split(":")[1]) || undefined });
  else if (r.source === "voice" && !key.startsWith("old:")) api("/api/assistant/stop", {});
  if (r.turn && deps.stopTurn && deps.turnAlive(r.turn)) deps.stopTurn(r.thread);
  move(r, "failed", { label: "Took too long, stopped", screen: false, result: { text: "", actions: ["retry"] } });
}
function stopRun(r, label) {
  if (!r || TERMINAL.has(r.state)) return;
  if (r.screen || r._used) api("/api/agent-use/stop", {});
  const key = String(r._key || "");
  if (r.source === "search" && !key.startsWith("old:")) api("/api/ask/stop", { turn: Number(key.split(":")[1]) || undefined });
  else if (r.source === "voice" && !key.startsWith("old:")) api("/api/assistant/stop", {});
  // Also stop any delegated background agent turn (search/voice task or Agents turn), matching capRun.
  if (r.turn && deps.stopTurn) deps.stopTurn(r.thread);
  move(r, "stopped", { label: label || stoppedLine(r), screen: false });
}
export async function control(id, verb, b = {}) {
  const r = runs.get(id);
  if (!r) return { ok: false, code: "not-found", error: "no such run" };
  switch (verb) {
    case "stop": stopRun(r); return { ok: true, run: pub(r) };
    case "hide": r.hidden = true; changed(r); return { ok: true };
    case "fold": r._folded = true; changed(r); return { ok: true };
    case "pause": {
      if (!r.screen || r.state !== "acting") return { ok: false, code: "state", error: "only a run that is using the screen can pause" };
      const a = await agentd({ op: "pause" });
      return a?.ok ? { ok: true } : { ok: false, code: "agentd", error: a?.error || "phone-agentd did not answer" };
    }
    // Resume is the owner's finger on the pill (docs/AGENT-USE.md "The owner always wins"): never over HTTP, so an
    // agent cannot resume a run the owner paused.
    case "resume": return { ok: false, code: "owner", error: "Resume is on the pill (the owner's tap); it is not offered over HTTP." };
    case "reply": {
      const text = String(b.text || "").replace(/\s+/g, " ").trim().slice(0, 500);
      if (!text) return { ok: false, code: "text", error: "text" };
      if (r.state !== "needs") return { ok: false, code: "state", error: "the run is not waiting for an answer" };
      // the state moves with the answer's own events (askRun and voiceRun take the waiting run on)
      if (r.source === "search") return api("/api/ask", { text });
      if (r.source === "voice") return api("/api/assistant/ask", { text, continue: true });
      return { ok: false, code: "source", error: "answer in the chat" };
    }
    case "undo": {
      if (!r.turn || !r._snapshot) return { ok: false, code: "none", error: "nothing to undo for this run" };
      const u = await api("/api/undo", { turn: r.turn });
      if (u?.ok) move(r, r.state, { label: "Undone", result: { ...(r.result || {}), actions: (r.result?.actions || []).filter((x) => x !== "undo") } });
      return u || { ok: false, error: "undo failed" };
    }
    case "chat": if (!r.thread) return { ok: false, code: "none", error: "no chat for this run" }; return api("/api/navigate", { view: "app", app: "agents", thread: r.thread });
    case "more": return api("/api/navigate", { view: "ask" });
    case "open": return api("/api/agent-use/front", {});
    case "retry": {
      if (!r.prompt) return { ok: false, code: "none", error: "nothing to retry" };
      if (r.source === "search") return api("/api/ask", { text: r.prompt });
      if (r.source === "voice") return api("/api/assistant/ask", { text: r.prompt, speak: false });
      if (r.source === "agents") return api("/api/chat", { prompt: r.prompt, ...(r.thread ? { thread: r.thread } : {}), background: true });
      return { ok: false, code: "source", error: "send it again in the chat" };
    }
  }
  return { ok: false, code: "verb", error: "unknown action" };
}
// Session Pill placement preference (#39 Decision 4): "Remember where I put it" is off by default.
export function normalizePillPlace(p) {
  if (!Array.isArray(p) || p.length !== 3) return null;
  const kind = p[0];
  if (kind === "free") {
    const x = Number(p[1]), y = Number(p[2]);
    return Number.isFinite(x) && Number.isFinite(y) ? ["free", Math.round(x * 10) / 10, Math.round(y * 10) / 10] : null;
  }
  if (kind === "dock" && (p[1] === "left" || p[1] === "right")) {
    const y = Number(p[2]);
    return Number.isFinite(y) ? ["dock", p[1], Math.round(y * 10) / 10] : null;
  }
  return null;
}
export function pillSettings() {
  const pillRemember = settings.pillRemember === true;
  return { pillRemember, pillPlace: pillRemember ? normalizePillPlace(settings.pillPlace) : null };
}
export function updatePillSettings(b = {}) {
  let dirty = false;
  if (typeof b.pillRemember === "boolean") {
    settings.pillRemember = b.pillRemember;
    if (!b.pillRemember) settings.pillPlace = null;
    dirty = true;
  }
  if ("pillPlace" in b && settings.pillRemember === true) {
    settings.pillPlace = b.pillPlace == null ? null : normalizePillPlace(b.pillPlace);
    dirty = true;
  }
  if (dirty) {
    saveSettings();
    const cur = pillSettings();
    broadcast({ type: "runs-settings", ...cur });
  }
  return pillSettings();
}

// The pill's buttons (agentd sends {"ev":"run", id, action} on its event line; agentuse hands them here)
export function pillAction(ev) {
  const id = String(ev.id || ""), a = String(ev.action || "");
  if (a === "pill-settings") { updatePillSettings(ev); return; }
  if (!runs.has(id)) return;
  log(`pill: ${a} on ${id}`);
  if (a === "reply" && ev.text) control(id, "reply", { text: ev.text });
  else if (a === "reply") { const r = runs.get(id); if (r.source === "search") api("/api/navigate", { view: "ask" }); else if (r.source === "voice") api("/api/assistant/start", {}); }
  else control(id, a).catch(() => {});
}

// ---------------------------------------------------------------- start, routes
export function init(d) {
  deps = { ...deps, ...d };
  const saved = readJSON(FILE, null);
  if (saved?.runs) {
    seq = Number(saved.seq) || 0;
    for (const x of saved.runs) runs.set(x.id, restored(x));
    const l = live();
    if (l.length) log(`${l.length} live run(s) from before the restart; checking their owners`);
    // after the restart settles (resumeTurn takes a moment): runs whose owner did not survive become failed
    setTimeout(() => afterRestart().catch((e) => log("restart check:", e.message)), 6000).unref?.();
  }
}
// A saved run as this server's: sheet and voice keys never match a new event (their numbers start again at 1), so they
// become "old:" (once: a run saved twice stays "old:ask:3", not "old:old:ask:3"). Turn ids are unique across restarts:
// a turn run keeps its key, and a search or voice run's task turn its second key, so the resumed turn feeds them.
export function restored(x) {
  const k = String(x._key || "");
  const _key = !k || k.startsWith("old:") || k.startsWith("turn:") ? k : `old:${k}`;
  return { ...x, _key, _key2: x.turn && !k.startsWith("turn:") ? `turn:${x.turn}` : "", _seen: now(), _gone: 0 };
}
// Runs whose owner is gone after the restart end as interrupted; one whose turn resumeTurn carried on goes on (it
// leaves the screen until the turn's next phone-use step). A failed check leaves the run to the watchdog.
export async function afterRestart() {
  for (const r of live()) {
    const a = await alive(r);
    if (a || a === null) { r._seen = now(); r.screen = false; changed(r); continue; }
    move(r, "failed", { label: "Interrupted: the server restarted", screen: false, result: { text: "", actions: ["retry"] } });
  }
  pushPill();
}
export const list = () => order([...runs.values()]).map(pub);
export async function handle(p, method, b) {
  if (p !== "/api/runs" && !p.startsWith("/api/runs/")) return undefined;
  if (p === "/api/runs" && method === "GET") { const l = pillRuns(); return { ok: true, runs: list(), top: l[0]?.id || null, live: live().length }; }
  if (p === "/api/runs/lock" && method === "GET") {
    const hideContent = !!(settings.ui && settings.ui.hideContent);
    return { ok: true, hideContent, runs: lockRuns([...runs.values()], hideContent) };
  }
  if (p === "/api/runs/settings" && method === "GET") return { ok: true, ...pillSettings() };
  if (method !== "POST") return { ok: false, error: "use POST" };
  b = b || {};
  if (p === "/api/runs/settings") return { ok: true, ...updatePillSettings(b) };
  if (p === "/api/runs/watch") {
    if (b.source === "agents") watch.agents = b.on === true ? now() + 20000 : 0;     // renewed every 10 s while on screen
    lastPill = ""; pushPill();
    clearTimeout(watchT); watchT = setTimeout(() => { lastPill = ""; pushPill(); }, 20500); watchT.unref?.();
    return { ok: true };
  }
  const m = /^\/api\/runs\/([A-Za-z0-9_]{1,60})\/(stop|pause|resume|reply|undo|hide|fold|chat|more|open|retry)$/.exec(p);
  if (!m) return { ok: false, code: "route", error: "unknown route" };
  return control(m[1], m[2], b);
}
// tests
export const _reset = () => { runs = new Map(); seq = 0; lastPill = ""; useRunId = null; lastRunFile = null; syncRunFile(); };
export const _runs = () => runs;
export const _deps = (d) => { deps = { ...deps, ...d }; };
