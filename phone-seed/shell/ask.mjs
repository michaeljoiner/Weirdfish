// Ask from search (docs/ASK.md): the push-up search sheet (shell/ui/search.js) is also where the owner asks a
// question or gives a task, typed or dictated. Routing, cheapest first:
//   1. local search (apps, settings, files, contacts ...): in the page, never here
//   2. a device intent (assistant-intents.mjs parse, run by assistant.mjs doIntent): Wi-Fi, flashlight, timers, open X
//   3. an answer: the voice brain (agents.mjs voiceAsk: the "voice" agent on the resident OpenCode server, its phone
//      tools and web search), streamed into the sheet
//   4. a task: the brain hands open-ended changes to phone_task (assistant.mjs startTask, a full agent turn), and
//      drives apps and the browser itself with the phone-use tools (agentuse.mjs, the agentd overlay shows the run)
// One conversation per sheet: follow-ups keep its OpenCode session; it ends after 10 minutes of quiet, 12 turns or
// 40k tokens, or when the owner starts a new one (POST /api/ask/reset, the sheet does it on a fresh open).
//   GET  /api/ask/parse?q=TEXT      -> {ok, intent: {kind, label, icon} | null}           (no side effects, ~1 ms)
//   POST /api/ask/warm               provider connection and a spare session, while the owner is still typing
//   POST /api/ask {text}             -> {ok, kind: "intent", say, card?, intent} or {ok, kind: "brain", turn, conv}
//   POST /api/ask/stop {turn?}       stop the answer, its phone-use run and its task
//   POST /api/ask/watch {on}         the sheet is open (on) or closed: a turn that ends unwatched sends a notification
//   POST /api/ask/reset              a new conversation
//   GET  /api/ask                    -> {ok, conv, turns: [...]} (the sheet's restore after a close or a reload)
// Event on /api/events: {type: "ask", turn, conv, state: thinking|answering|using|task|done|error|stopped,
//   delta?, text?, status?, taskId?, thread?, error?}. Task steps come as the assistant's own "assistant-task" events.
// Nothing runs while nobody asks: no timers, no streams.

import path from "node:path";
import { PHONE_DIR, STATE_DIR, broadcast, exists, readJSON, settings, apiHeaders, run as runCmd } from "./util.mjs";
import { selfApi } from "./selfapi.mjs";
import { parse, contextLine, brainToolStatus, brainFailSay, speakable, taskResultNote } from "./assistant-intents.mjs";
import { doIntent, lockedOk, voiceGate, asksOwner } from "./assistant.mjs";
import * as assistant from "./assistant.mjs";
import { voiceAsk, voiceSession, voiceDelete, voiceNote, warmOpencode, voiceModelId, voiceWarm, voiceServiceLabel, wantsScreen, SCREEN_NOTE } from "./agents.mjs";
import { BRAIN_TAINT } from "./voicegate.mjs";
import { endOwned, holdRun, onRunEnd, runActs } from "./agentuse.mjs";
import * as threads from "./threads.mjs";
import * as ai from "./ai.mjs";
import { agentName } from "./name.mjs";

const BASE = process.env.PHONE_API || "http://127.0.0.1:7777";
const HYPR = path.join(PHONE_DIR, "bin/hypr");
const ASK_MAX_MS = 40 * 60 * 1000;      // shared 40-min cap with runs.mjs, assistant.mjs, and agentd.py
const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const LOCK_FLAG = path.join(RUN, "phone-locked");
const CONFIG = path.join(STATE_DIR, "assistant", "config.json");
const locked = () => exists(LOCK_FLAG);
const log = (...a) => console.log("ask:", ...a);
const emit = (ev) => broadcast({ type: "ask", ...ev });
function api(p, body) { return selfApi(BASE, p, body); }   // with a timeout (selfapi.mjs, #80)
const cfg = () => readJSON(CONFIG, {});

// The sheet's answers are read, not heard: the voice agent is told so in front of each question (its own prompt is
// written for speech). The context line is the voice assistant's (time, coarse place, phone state).
const TYPED = "[Typed in the search bar. Your reply is shown as text in a small sheet, not spoken: answer first, at most a short " +
  "paragraph, plain text; a short list is fine when it helps. Same rules as always for tools, tasks and phone use.]";

// ---- what an intent looks like as a row in the sheet ----
const ON = (on) => (on ? "on" : "off");
function label(it) {
  switch (it.kind) {
    case "toggle": return { flashlight: "Flashlight", wifi: "Wi-Fi", bluetooth: "Bluetooth", dnd: "Do Not Disturb" }[it.what] ? `Turn ${ON(it.on)} ${{ flashlight: "the flashlight", wifi: "Wi-Fi", bluetooth: "Bluetooth", dnd: "Do Not Disturb" }[it.what]}` : null;
    case "level": return it.value != null ? `Set ${it.what} to ${it.value}%` : `${it.step > 0 ? "Raise" : "Lower"} the ${it.what}`;
    case "mute": return it.on ? "Mute" : "Unmute";
    case "timer": { const m = Math.floor(it.seconds / 60), s = it.seconds % 60; return `Timer for ${m ? `${m} min` : ""}${m && s ? " " : ""}${s ? `${s} s` : ""}`; }
    case "timer-cancel": return "Cancel timers";
    case "alarm": return `Alarm at ${it.time}`;
    case "open": return `Open ${it.name.replace(/\b\w/g, (c) => c.toUpperCase())}`;
    case "call": return `Call ${it.name || it.number}`;
    case "websearch": return `Search ${it.name} for "${it.q}"`;
    case "time": return "The time";
    case "date": return "Today's date";
    case "battery": return "Battery level";
    case "weather": return it.place ? `Weather in ${it.place}` : "Weather";
    case "undo": return "Undo the last change";
    default: return null;
  }
}
const ICON = { toggle: "toggle", level: "level", mute: "level", timer: "timer", "timer-cancel": "timer", alarm: "timer", open: "open", websearch: "open", call: "call",
  time: "info", date: "info", battery: "info", weather: "info", undo: "undo" };
export function intentRow(text) {
  if (assistant.multiStep(text)) return null;
  const it = parse(String(text || "").slice(0, 300));
  if (!it || it.kind === "stop" || it.kind === "incomplete" || it.kind === "undo-force") return null;
  const l = label(it);
  return l ? { kind: it.kind, what: it.what || null, label: l, icon: ICON[it.kind] || "info" } : null;
}

// ---- the conversation ----
const FOLLOW_MS = 10 * 60 * 1000, MAX_TURNS = 12, MAX_TOKENS = 40000;
let conv = null;          // {id, session, at, turns: [{id, q, a, state, status, taskId, thread, error, at}], tokens, thread}
let convSeq = 0, turnSeq = 0, spare = null, watching = false;
let live = null;          // the brain turn in flight: {turn, abort, since}
const fresh = () => !!conv && Date.now() - conv.at < FOLLOW_MS && conv.turns.length < MAX_TURNS && conv.tokens < MAX_TOKENS;
function retire() {
  const old = conv; conv = null;
  if (old?.session) setTimeout(() => voiceDelete(old.session), 5000).unref?.();
}
function newConv() {
  retire();
  conv = { id: ++convSeq, session: spare?.id || null, at: Date.now(), turns: [], tokens: 0, thread: null };
  spare = null;
  voiceGate.reset();        // a new conversation starts clean (docs/design/untrusted-text.md)
  return conv;
}
const pub = (t) => ({ id: t.id, q: t.q, a: t.a, state: t.state, status: t.status || "", summary: t.summary || "", kind: t.kind, taskId: t.taskId || null, thread: t.thread || null, asking: !!t.asking,
  error: t.error || null, steps: t.steps || [], at: t.at });

// For server.mjs (agentuse ownerOf/ownerSince): the brain's phone-use calls come from the MCP's voice role, and belong
// to this turn while one is in flight.
export const ownerKey = () => (live ? `ask:${live.turn.id}` : null);
// For the run registry (runs.mjs): the sheet is open (it shows its own runs), and whether a turn ("ask:<id>") is still
// going (in flight, waiting for the owner's answer, or following its task)
export const sheetOpen = () => watching;
export const watchingTask = (taskId) => !!(watching && taskId && conv?.turns.some((t) => t.taskId === taskId));
export function turnAlive(key) {
  const id = Number(String(key || "").split(":")[1]);
  if (live && live.turn.id === id) return true;
  const t = conv?.turns.find((x) => x.id === id);
  return !!t && (t.asking || t.state === "task");
}
export const since = () => (live ? live.since : 0);

function warm() {
  if (!ai.on("assistant")) return;
  warmOpencode(false);
  voiceWarm(cfg().model || null).catch(() => {});
  if (!fresh() && !spare) { spare = { id: null }; voiceSession().then((id) => { spare = id ? { id } : null; }).catch(() => { spare = null; }); }
}

// The phone state for the context line, both reads capped (assistant.mjs does the same at the end of speech).
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms).unref())]);
async function context() {
  if (!ai.on("context")) return contextLine(null, new Date(), undefined);
  const dev = import("./device.mjs").then((d) => d.snapshot(["os", "cpu", "battery", "network", "audio", "display", "modes", "apps"], { timeoutMs: 700 })).catch(() => null);
  const here = import("./location.mjs").then((l) => l.here({ cached: true }).then((h) => h || (l.enabled() ? null : { locationOff: true }))).catch(() => null);
  const [d, h] = await Promise.all([within(dev, 800), within(here, 300)]);
  return contextLine(d, new Date(), h);
}

// The Agents app thread that holds this conversation's questions and answers ("Open in Agents").
async function noteThread(c, q, a) {
  const agent = cfg().agent || settings.agent || "claude";
  let t = c.thread ? threads.get(c.thread) : null;
  if (!t) {
    const r = await api("/api/threads", { agent, background: true });
    const id = r?.thread?.id;
    if (!id) return null;
    threads.patch(id, { title: String(q).replace(/\s+/g, " ").trim().slice(0, 60) || "Search" });
    c.thread = id;
    t = threads.get(id);
  }
  if (!t || t.running) return t?.id || null;
  const ts = new Date().toISOString();
  threads.addMessage(t.id, { role: "user", text: `[Asked in search] ${q}`, ts, via: "typed" });
  threads.addMessage(t.id, { role: "assistant", text: a, ts, ok: true, endedAt: ts });
  threads.touch(t);
  threads.refreshLast(t.id);
  threads.saveMessages(t.id, true);
  threads.save();
  broadcast({ type: "thread", thread: threads.publicThread(t) });
  return t.id;
}

async function notifyUnwatched(turn) {
  if (watching || turn.shown || turn.asking) return;       // shown on the agent's pill, or the sheet came back with it
  const body = turn.state === "done" ? speakable(turn.a || "Done.").slice(0, 200) : turn.state === "error" ? turn.error || "That didn't work." : "";
  if (!body) return;
  const nav = turn.thread ? { view: "app", app: "agents", thread: turn.thread } : { view: "ask" };
  await api("/api/notifications/send", { title: agentName(), body, app: "Agents", icon: "system-search", navigate: nav });
}

const USE_TOOL = /^phone_(screen_read|screen_look|screen_act|tap|tap_sequence|type_text|scroll|swipe|navigate|open_url|key)$/;
const TASK_ID = /task-[a-z0-9]+-\d+/;

async function ask(text) {
  if (!fresh()) newConv();
  const c = conv;
  c.at = Date.now();
  const turn = { id: ++turnSeq, q: text, a: "", state: "thinking", status: "Thinking", kind: "answer", at: Date.now(), steps: [] };
  for (const t of c.turns) t.asking = false;      // this turn is the answer (or a new question): nothing waits any more
  c.turns.push(turn);
  if (c.turns.length > MAX_TURNS) c.turns.shift();
  if (live) stop();          // one answer at a time: a new question replaces the one in flight
  const me = live = { turn, since: Date.now(), abort: null, conv: c };
  voiceGate.ownerSaid(text);
  emit({ turn: turn.id, conv: c.id, state: "thinking", text, status: "Thinking" });
  // the answer to a question the brain asked mid-task (holdRun below): the app it was using comes back to the front and
  // the sheet steps aside again, so the brain goes on where it was
  const back = c.waitWin && Date.now() - c.waitWin.at < 5 * 60000 ? c.waitWin : null;
  c.waitWin = null;
  if (back) {
    turn.kind = "use"; me.answer = true; me.heldBy = back.owner || null;
    emit({ turn: turn.id, conv: c.id, state: "using", status: "Going on" });
    // Hyprland 0.56 Lua config: use bin/hypr focuswindow (classic `hyprctl dispatch focuswindow` fails)
    if (back.address) await runCmd(HYPR, ["focuswindow", back.address], { timeout: 2000 }).catch(() => null);
  }
  run(c, turn, me, text).catch((e) => { log("turn failed:", e.message); finish(c, turn, me, "error", e.message); });
  return { ok: true, kind: "brain", turn: turn.id, conv: c.id };
}

let flushT = null, pending = "";
function pushText(turn, conv, delta) {
  pending += delta;
  if (flushT) return;
  // deltas are batched to one event per 60 ms: a fast answer is 100+ deltas
  flushT = setTimeout(() => { flushT = null; const d = pending; pending = ""; if (d) emit({ turn: turn.id, conv: conv.id, state: "answering", delta: d }); }, 60);
}
function flushText(turn, conv) {
  clearTimeout(flushT); flushT = null;
  const d = pending; pending = "";
  if (d) emit({ turn: turn.id, conv: conv.id, state: "answering", delta: d });
}

async function run(c, turn, me, text) {
  const msg = `${await context()}${wantsScreen(text) ? " " + SCREEN_NOTE : ""} ${TYPED}${me.answer ? " [This is the owner's answer to the question you just asked. The screen is as you left it: go on with the same task.]" : ""}\n${text}`;
  if (live !== me) return;
  const model = cfg().model || null;
  const preferred = cfg().agent || settings.agent || null;
  ai.record({ feature: "assistant", service: await voiceServiceLabel(model, preferred),
    what: `Your question: "${ai.preview(text)}"` + (ai.on("context") ? ", with the time, your town, battery, network and open apps" : ", with the time"),
    why: "You asked in search" });
  let used = false;
  const call = voiceAsk({
    text: msg, session: c.session, model, preferred, timeoutMs: ASK_MAX_MS, variant: assistant.useEffort(me.answer ? "open the app" : text, cfg()),
    onText: (d) => {
      if (live !== me) return;
      turn.a += d;
      if (turn.state !== "answering") { turn.state = "answering"; }
      pushText(turn, c, d);
    },
    onTool: (name, st) => {
      if (live !== me) return;
      // a screen run pauses while locked and goes on after the unlock (owner, 2026-11-18; agentuse held() waits it out);
      // an answer that does not use the screen still stops, as before
      if (locked() && turn.kind !== "use") { log("the phone locked: stopping the answer"); stop(); return; }
      if (st.status === "running" || st.status === "pending") {
        if (BRAIN_TAINT.has(name)) voiceGate.taint("web");
        // text before a tool call was the model thinking aloud (assistant.mjs dropUnsaid): the answer is what comes after
        if (turn.a) { turn.a = ""; flushText(turn, c); emit({ turn: turn.id, conv: c.id, state: "thinking", reset: true }); }
        turn.status = brainToolStatus(name);
        turn.steps.push(turn.status);
        if (turn.steps.length > 30) turn.steps.shift();
        if (USE_TOOL.test(name) || name === "phone_open_app") {
          turn.kind = "use";
          if (!used) { used = true; emit({ turn: turn.id, conv: c.id, state: "using", status: turn.status }); }
          else emit({ turn: turn.id, conv: c.id, state: "thinking", status: turn.status });
        } else emit({ turn: turn.id, conv: c.id, state: "thinking", status: turn.status });
      }
      if (name === "phone_phone_task" && st.status === "completed") {
        const m = TASK_ID.exec(typeof st.output === "string" ? st.output : JSON.stringify(st.output || ""));
        if (m && !turn.taskId) { turn.taskId = m[0]; turn.kind = "task"; followTask(c, turn); }
      }
    },
    onStatus: (s) => {
      if (live !== me) return;
      if (s.fallback) emit({ turn: turn.id, conv: c.id, state: "thinking", status: "Switching AI service" });
      else if (s.retry != null) emit({ turn: turn.id, conv: c.id, state: "thinking", status: "Waiting for the AI service" });
    },
  });
  me.abort = () => call.abort();
  const r = await call;
  flushText(turn, c);
  if (r.session && conv === c) { c.session = r.session; c.tokens = r.tokens || c.tokens; }
  else if (r.session && r.session !== c.session) setTimeout(() => voiceDelete(r.session), 5000).unref?.();
  log(`turn ${turn.id}: ${r.ok ? "ok" : `${r.code || "error"}${r.error ? ` (${String(r.error).slice(0, 120)})` : ""}`}, first text ${r.ms?.first ?? "-"} ms, done ${r.ms?.total ?? "-"} ms, tools ${(r.tools || []).join(" ") || "none"}`);
  if (live !== me) return;
  if (r.stopped) return finish(c, turn, me, "stopped");
  if (!r.ok && !turn.a.trim()) {
    if (conv === c) retire();     // a broken session is not continued
    return finish(c, turn, me, "error", brainFailSay(r.code));
  }
  if (!turn.a.trim() && r.text) turn.a = r.text;
  // A question back in the middle of a phone-use run (owner, 2026-11-17): the run waits ("Waiting for you" on the pill),
  // the sheet comes back with the question, and the owner's reply (the next turn) goes on with the same task.
  if (turn.kind === "use" && !turn.taskId && asksOwner(turn.a) && holdRun(`ask:${turn.id}`)) {
    turn.asking = true;
    const w = await runCmd("hyprctl", ["-j", "activewindow"], { timeout: 1500 }).catch(() => null);
    let win = {}; try { win = JSON.parse(w?.out || "{}") || {}; } catch {}
    // the phone's own apps (Notes, Clock, Settings ...) live in the home window: the sheet opens over them as they are
    // (navigating home would close the app and its half-done state); another app's window goes behind Home and comes
    // back with the answer
    const own = !win.class || /^(org\.)?phone[.-]shell$/.test(win.class);
    c.waitWin = { address: !own && /^0x[0-9a-f]+$/.test(win.address || "") ? win.address : null, at: Date.now(), owner: `ask:${turn.id}` };
    if (!own) await api("/api/navigate", { view: "home" });
    log(`turn ${turn.id}: asked the owner mid-task; the run waits, the sheet shows the question`);
  }
  finish(c, turn, me, turn.taskId ? "task" : "done");
}

const DID = { "Changing a setting": "Changed a setting", Adjusting: "Adjusted", "Setting a timer": "Timer set", "Cancelling the timer": "Timer cancelled",
  "Setting an alarm": "Alarm set", "Undoing the last change": "Undid the last change", "Opening the app": "Opened the app", "Taking a screenshot": "Took a screenshot" };
function finish(c, turn, me, state, error = null) {
  if (live === me) live = null;
  // the phone-use run it drove ends with it, and its answer shows on the pill for a few seconds instead of a
  // notification (owner, 2026-11-17)
  // The finished line (owner, 2026-11-18: a run that opened cnn.com still read "Thinking" in the sheet): what the run did,
  // from its own action steps ("Opened cnn.com"), else "Done". Read before endOwned, which may start a new run's list.
  if (turn.kind === "use" && state === "done") {
    const acts = runActs();
    const last = acts.length ? acts[acts.length - 1].replace(/^./, (x) => x.toUpperCase()) : "";
    turn.summary = last ? (acts.length > 1 ? `${last} (${acts.length} steps)` : last).slice(0, 80) : "Done";
  } else if (state === "done" && !turn.taskId && !turn.asking) {
    // a change made with the brain's own tools (a toggle, a timer): its line too; a plain answer needs none
    const did = turn.steps.map((x) => DID[x]).filter(Boolean);
    if (did.length) turn.summary = did[did.length - 1];
  }
  const pill = state === "done" && turn.kind === "use" ? speakable(turn.a || "") : state === "error" && turn.kind === "use" ? (error || "That didn't work.") : null;
  const held = turn.asking && state === "done";
  if (state !== "done") turn.asking = false;
  const card = !held ? endOwned(`ask:${turn.id}`, "ask answer", pill) : false;
  // the answer to a question was taken care of without a screen step ("No, leave it"): the run held for it ends too,
  // or it kept "Waiting for you" (pill and glow) for the 3 minute limit (pill1 lane, 2026-11-18)
  if (!held && me.heldBy) endOwned(me.heldBy, "answered", pill);
  if (card && pill) turn.shown = true;
  turn.state = state;
  if (error) turn.error = error;
  emit({ turn: turn.id, conv: c.id, state, text: turn.a, ...(error ? { error } : {}), ...(turn.taskId ? { taskId: turn.taskId } : {}), ...(turn.summary ? { summary: turn.summary } : {}),
    ...(state === "done" ? { asking: !!turn.asking } : {}) });
  const noted = state === "done" && turn.a.trim()
    ? noteThread(c, turn.q, turn.a).then((id) => { if (id) { turn.thread = turn.thread || id; emit({ turn: turn.id, conv: c.id, state: "thread", thread: id }); } }).catch((e) => log("thread note:", e.message))
    : Promise.resolve();
  if (state === "done" || state === "error") noted.then(() => notifyUnwatched(turn)).catch(() => {});
}

// A task the brain started: its steps reach the sheet as assistant-task events; here it waits for the end (the
// assistant's own long poll), then tells the conversation and the sheet. The task's own notification is
// assistant.mjs's (it runs unwatched by the voice overlay).
async function followTask(c, turn) {
  const p = "/api/assistant/task/" + turn.taskId;
  emit({ turn: turn.id, conv: c.id, state: "task", taskId: turn.taskId });
  const first = await assistant.handle(p, "GET", null, new URL(BASE + p)).catch(() => null);
  if (first?.thread) { turn.thread = first.thread; emit({ turn: turn.id, conv: c.id, state: "task", taskId: turn.taskId, thread: first.thread }); }
  for (let i = 0; i < 80; i++) {          // 80 x 25 s: the task's own 30 minute cap
    const t = await assistant.handle(p, "GET", null, new URL(BASE + p + "?wait=25")).catch(() => null);
    if (!t?.ok) return;
    if (t.thread && !turn.thread) { turn.thread = t.thread; emit({ turn: turn.id, conv: c.id, state: "task", taskId: turn.taskId, thread: t.thread }); }
    if (t.state === "running") continue;
    if (turn.state === "stopped") return;          // the owner's Stop: the task's "Stopped" error is no news
    turn.state = t.state === "done" ? "done" : "error";
    turn.a = [turn.a.trim(), speakable(t.reply || "").trim()].filter(Boolean).join("\n\n") || (t.state === "done" ? "Done." : "");
    if (t.state !== "done") turn.error = t.error || "It did not work.";
    else turn.summary = "Done";
    emit({ turn: turn.id, conv: c.id, state: turn.state, text: turn.a, taskId: turn.taskId, thread: turn.thread, asking: false, ...(turn.summary ? { summary: turn.summary } : {}), ...(turn.error ? { error: turn.error } : {}) });
    if (conv === c && c.session) voiceNote(c.session, taskResultNote(t, "It was shown in the search sheet")).catch(() => {});
    return;
  }
}

function stop(turnId = null) {
  const me = live;
  let any = false;
  if (me && (!turnId || me.turn.id === turnId)) { any = true; me.abort?.(); finish(me.conv, me.turn, me, "stopped"); }
  // a run held for the answer to its question ends too
  if (conv) for (const t of conv.turns) {
    if (!t.asking) continue;
    t.asking = false; t.state = "stopped"; any = true;
    emit({ turn: t.id, conv: conv.id, state: "stopped", asking: false });
    endOwned(`ask:${t.id}`, "ask stopped");
  }
  if (conv) conv.waitWin = null;
  // a task it started: stop its agent turn (server.mjs stopTurn through POST /api/stop {thread})
  const turns = conv ? conv.turns : [];
  for (const t of turns) {
    if ((!turnId || t.id === turnId) && t.taskId && t.state === "task") {
      any = true;
      api(`/api/assistant/task/${t.taskId}`).then((r) => { if (r?.thread && r.state === "running") api("/api/stop", { thread: r.thread }); });
      t.state = "stopped";
      emit({ turn: t.id, conv: conv.id, state: "stopped", taskId: t.taskId });
    }
  }
  return any;
}
// The agentd pill's Stop and the power key (server.mjs agentUse onStop).
export function stopAll() { return stop(); }

// A run held for the owner's answer ended without one (agentuse WAIT_ANSWER_MS, a Stop, the pause timeout): the turn
// stops waiting, so the sheet never keeps "Waiting for your answer" for a run that is gone (owner, 2026-11-18).
onRunEnd(({ owner, stopped }) => {
  if (!conv || !owner.startsWith("ask:")) return;
  const t = conv.turns.find((x) => `ask:${x.id}` === owner);
  if (!t || !t.asking) return;
  t.asking = false;
  conv.waitWin = null;
  if (stopped) t.state = "stopped";
  else t.summary = "Stopped waiting for an answer";
  log(`turn ${t.id}: the run ended with the question unanswered`);
  emit({ turn: t.id, conv: conv.id, state: t.state, text: t.a, asking: false, ...(t.summary ? { summary: t.summary } : {}) });
});

export async function handle(p, method, b, url) {
  if (p !== "/api/ask" && !p.startsWith("/api/ask/")) return undefined;
  if (p === "/api/ask/parse") return { ok: true, intent: intentRow(url?.searchParams?.get("q") || "") };
  if (p === "/api/ask" && method === "GET") return { ok: true, conv: fresh() ? conv.id : null, running: !!live, turns: fresh() ? conv.turns.map(pub) : [] };
  if (method !== "POST") return { ok: false, error: "use POST" };
  b = b || {};
  if (p === "/api/ask/warm") { warm(); return { ok: true }; }
  if (p === "/api/ask/watch") { watching = b.on === true; return { ok: true }; }
  if (p === "/api/ask/reset") { if (!live) retire(); return { ok: true }; }
  if (p === "/api/ask/stop") return { ok: true, stopped: stop(Number(b.turn) || null) };
  if (p === "/api/ask") {
    const text = typeof b.text === "string" ? b.text.replace(/\s+/g, " ").trim().slice(0, 1000) : "";
    if (!text) return { ok: false, error: "text" };
    // several steps, or the answer to a question the brain asked mid-task: the brain's (assistant.mjs)
    const it = assistant.multiStep(text) || (conv?.waitWin && Date.now() - conv.waitWin.at < 5 * 60000) ? null : parse(text);
    // Locked: the sheet cannot be open, but an API caller can: what the voice assistant does on a locked phone, no more.
    if (locked() && !(it && lockedOk(it))) return { ok: false, code: "locked", say: "Unlock the phone first." };
    if (it && it.kind === "incomplete") return { ok: true, kind: "intent", intent: it.kind, say: it.say };
    if (it && it.kind !== "stop") {
      const t0 = Date.now();
      const r = await doIntent(it).catch((e) => ({ say: `That did not work. ${e.message}` }));
      if (r) { log(`intent ${it.kind} in ${Date.now() - t0} ms`); return { ok: true, kind: "intent", intent: it.kind, say: r.say || r.show || "Done.", card: r.card || null }; }
      // not an app name after all ("open my notifications"): the brain decides
    }
    if (it && it.kind === "stop") { stop(); return { ok: true, kind: "intent", intent: "stop", say: "" }; }
    if (!ai.on("assistant")) return { ok: false, code: "ai-off", say: ai.offText("assistant") };
    return ask(text);
  }
  return undefined;
}
