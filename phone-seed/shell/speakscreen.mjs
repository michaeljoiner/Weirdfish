// Speak Screen (#193, first step to a screen reader): reads what is on screen aloud with the assistant's voice, as iOS
// does. A two-finger pull from the top (when Settings > Accessibility > Speak Screen is on) or POST /api/speak/start
// takes the screen's text (agentuse.mjs readScreen, the same reader the agents use: home page, browser, native apps
// over AT-SPI, Android), splits it into sentences and speaks them one after another. The overlay's controller
// (ui/speakscreen.js) has back, pause and play, forward, speed (0.75x to 2x) and close.
// Speed is a pitch-keeping time stretch of the audio (tstretch.mjs), so it works for Pocket voices too.
// The assistant comes first: its session stops the reading, which then waits paused. A lock stops it (the overlay's
// controller is not drawn over the lock screen, so there would be no way to stop it).
// A ringing or live call, and a ringing alarm or timer, pause it at once (hold, #196); when the last of them is over
// it goes on by itself at the start of the sentence it was in, as iOS and TalkBack do. A reading the owner had paused
// stays paused.
//   GET  /api/speak                 -> {ok, state, i, n, text, speed, title}
//   POST /api/speak/start           read the screen from the top
//   POST /api/speak/pause | resume | stop
//   POST /api/speak/skip {by: 1|-1} next sentence, or back (to the start of this one when 2 s or more of it has played)
//   POST /api/speak/speed {speed}   0.75, 1, 1.25, 1.5, 1.75 or 2 (kept in the assistant's config as readSpeed)
// Event {type:"speak", state: loading|reading|paused|done|error|idle, i, n, text, speed, title?, error?, held?}
// (held: "call" or "alarm" while one of them holds the reading).
// Idle cost: none. A 250 ms timer runs only while it reads.

import { sentences } from "./assistant-intents.mjs";

export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const MAX_PARTS = 400, MAX_PART = 280, AHEAD_MS = 6000, BACK_RESTART_MS = 2000, RESUME_AFTER_HOLD_MS = 800;
const HOLD_SAYS = { call: "On a call", alarm: "An alarm is ringing" };

export const snapSpeed = (v) => SPEEDS.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a), 1);

// A long sentence (a run-on list, a page without full stops) is cut at a comma, semicolon or space so a skip moves a
// reasonable step and no single request to the voice runs long.
function cut(s) {
  const out = [];
  while (s.length > MAX_PART) {
    let k = Math.max(s.lastIndexOf(", ", MAX_PART), s.lastIndexOf("; ", MAX_PART));
    if (k < MAX_PART / 3) k = s.lastIndexOf(" ", MAX_PART);
    if (k < MAX_PART / 3) k = MAX_PART;
    out.push(s.slice(0, k + 1).trim());
    s = s.slice(k + 1).trim();
  }
  if (s) out.push(s);
  return out;
}

// The screen's elements (top to bottom, as readScreen gives them) -> the pieces to say. Secrets and the shell's
// "(switch)" names (the row's own title, already read) are left out, and so is text repeated from just before.
export function screenParts(elements) {
  const out = [];
  let last = "";
  for (const e of elements || []) {
    if (!e || e.password) continue;
    let t = String(e.text || e.label || "").replace(/\s+/g, " ").trim();
    if (!t || / \(switch\)$/.test(t)) continue;
    if (!/[\p{L}\p{N}]/u.test(t)) continue;       // a glyph or a lone symbol says nothing
    if (t === last) continue;
    last = t;
    for (const s of sentences(t)) for (const p of cut(s)) {
      out.push(p);
      if (out.length >= MAX_PARTS) return out;
    }
  }
  return out;
}

// deps: open({speed}) -> speech (assistant.mjs openSpeech: add(text, {chunk, done}), finish(), result, rate);
//   stopIf(sp) stops that speech when it is still the one playing; read() -> readScreen({speak: true});
//   busy() -> "assistant"|"call"|null; locked() -> bool; emit(ev); speed() and saveSpeed(v); log(line).
export function createReader(deps) {
  let rd = null;      // {parts, i, state, speed, title, gen, sp, starts, playEnd, tick, error, resumeAfter}
  let gen = 0;
  const holds = new Set();   // what holds the reading now: "call", "alarm"
  const held = () => holds.size ? { held: [...holds][0] } : {};

  const state = () => rd ? { state: rd.state, i: rd.i, n: rd.parts.length, text: rd.parts[rd.i] || "", speed: rd.speed,
    ...(rd.title ? { title: rd.title } : {}), ...(rd.error ? { error: rd.error } : {}), ...held() }
    : { state: "idle", i: 0, n: 0, text: "", speed: snapSpeed(deps.speed()), ...held() };
  const emit = () => deps.emit({ type: "speak", ...state() });

  function halt() {
    gen++;
    if (rd) { clearInterval(rd.tick); rd.tick = 0; if (rd.sp) deps.stopIf(rd.sp); rd.sp = null; }
  }
  function fail(error) {
    halt();
    const r = rd = rd || { parts: [], i: 0, speed: snapSpeed(deps.speed()) };
    r.state = "error"; r.error = error;
    emit();
    setTimeout(() => { if (rd === r && r.state === "error") { rd = null; emit(); } }, 3000).unref?.();
    return { ok: false, error };
  }

  async function play(i) {
    halt();
    const g = gen, r = rd;
    r.i = i; r.state = "reading"; r.error = null;
    emit();
    let sp;
    try { sp = await deps.open({ speed: r.speed }); }
    catch (e) { if (g === gen) fail(e.message || "The voice did not start"); return; }
    if (g !== gen) { deps.stopIf(sp); return; }
    r.sp = sp; r.starts = []; r.playEnd = 0;
    let next = i, inflight = 0, finished = false;
    const finish = () => { if (!finished) { finished = true; sp.finish(); } };
    const ms = (bytes) => bytes / 2 / (sp.rate || 24000) * 1000;
    // Audio written for piece j: it starts playing when what was written before it has played (or now, after a gap).
    const wrote = (j, bytes) => {
      const now = Date.now(), s = Math.max(now, r.playEnd);
      if (j != null && r.starts[j] == null) r.starts[j] = s;
      r.playEnd = s + ms(bytes);
    };
    sp.onTail = (bytes) => wrote(null, bytes);
    // One piece with the voice at a time, and only while less than AHEAD_MS of audio is waiting: a pause or a skip
    // then throws away little, and the voice is not busy far ahead of the listener.
    const feed = () => {
      if (g !== gen) return;
      while (!inflight && next < r.parts.length && r.playEnd - Date.now() < AHEAD_MS) {
        const j = next++;
        inflight++;
        sp.add(r.parts[j], { chunk: (b) => wrote(j, b), done: () => { inflight--; feed(); } });
      }
      if (next >= r.parts.length && !inflight) finish();
    };
    r.tick = setInterval(() => {
      if (g !== gen) return;
      if (deps.locked()) { deps.log?.("speak: the phone locked, reading stopped"); stop(); return; }
      feed();
      const now = Date.now();
      let cur = r.i;
      for (let j = r.i + 1; j < r.starts.length; j++) if (r.starts[j] != null && r.starts[j] <= now) cur = j;
      if (cur !== r.i) { r.i = cur; emit(); }
    }, 250);
    r.tick.unref?.();
    feed();
    sp.result.then((res) => {
      if (g !== gen || rd !== r) return;
      clearInterval(r.tick); r.tick = 0; r.sp = null;
      if (res.stopped) { r.state = "paused"; emit(); deps.log?.("speak: another voice took over, paused"); return; }
      if (res.error) { fail(res.error === "no audio output" ? "No audio output" : "The voice stopped"); return; }
      r.i = r.parts.length - 1; r.state = "done";
      emit();
      setTimeout(() => { if (rd === r && r.state === "done") { rd = null; emit(); } }, 1500).unref?.();
    });
  }

  async function start() {
    if (holds.size) { const h = [...holds][0]; return { ok: false, busy: h, error: HOLD_SAYS[h] || "Busy" }; }
    const busy = deps.busy();
    if (busy) return { ok: false, busy, error: busy === "call" ? "On a call" : "The assistant is talking" };
    halt();
    rd = { parts: [], i: 0, state: "loading", speed: snapSpeed(deps.speed()) };
    const r = rd, g = gen;
    emit();
    const t0 = Date.now();
    let s;
    try { s = await deps.read(); } catch (e) { s = { ok: false, error: e.message }; }
    if (rd !== r || g !== gen) return { ok: false, error: "stopped" };
    if (!s || !s.ok) return fail(s?.code === "locked" ? "Unlock the phone first" : s?.code === "screen" ? "The screen is off" : "Couldn't read this screen");
    r.parts = screenParts(s.elements);
    r.title = s.title || s.app || "";
    deps.log?.(`speak: ${r.parts.length} pieces from ${s.source} (${s.elements?.length || 0} elements, read in ${Date.now() - t0} ms)`);
    if (!r.parts.length) return fail("Nothing to read here");
    play(0);
    return { ok: true, ...state() };
  }
  function pause() {
    if (!rd) return { ok: false, ...state() };
    rd.resumeAfter = false;          // the owner's own pause: a hold ending does not undo it
    if (rd.state !== "reading") return { ok: true, ...state() };
    halt();
    rd.state = "paused";
    emit();
    return { ok: true, ...state() };
  }
  function resume() {
    if (!rd || (rd.state !== "paused" && rd.state !== "done")) return { ok: !!rd && rd.state === "reading", ...state() };
    if (holds.size) return { ok: false, busy: [...holds][0], ...state() };
    rd.resumeAfter = false;
    const busy = deps.busy();
    if (busy) return { ok: false, busy, ...state() };
    play(rd.state === "done" ? 0 : rd.i);
    return { ok: true, ...state() };
  }
  function skip(by) {
    if (!rd || !rd.parts.length || rd.state === "loading") return { ok: false, ...state() };
    let to;
    if (by > 0) to = rd.i + 1;
    else {
      const s = rd.starts?.[rd.i];
      to = rd.state === "reading" && s != null && Date.now() - s >= BACK_RESTART_MS ? rd.i : rd.i - 1;
    }
    to = Math.max(0, to);
    if (to >= rd.parts.length) { stop(); return { ok: true, ...state() }; }
    if (rd.state === "reading") play(to);
    else { rd.i = to; if (rd.state === "done") rd.state = "paused"; emit(); }
    return { ok: true, ...state() };
  }
  function speed(v) {
    const s = snapSpeed(Number(v) || 1);
    deps.saveSpeed(s);
    if (!rd) { emit(); return { ok: true, ...state() }; }
    rd.speed = s;
    if (rd.state === "reading") play(rd.i); else emit();
    return { ok: true, ...state() };
  }
  function stop() {
    halt();
    const was = !!rd;
    rd = null;
    if (was) emit();
    return { ok: true, ...state() };
  }

  // A call or an alarm starts (on) or is over (off). Pausing is synchronous: the voice is stopped before this returns.
  function hold(reason, on) {
    if (on ? holds.has(reason) : !holds.has(reason)) return;
    if (on) {
      holds.add(reason);
      if (rd && rd.state === "loading") { deps.log?.(`speak: ${reason}, reading not started`); stop(); return; }
      if (rd && rd.state === "reading") {
        halt();
        rd.state = "paused"; rd.resumeAfter = true;
        deps.log?.(`speak: paused for the ${reason} at piece ${rd.i + 1}/${rd.parts.length}`);
      }
      emit();
      return;
    }
    holds.delete(reason);
    if (holds.size) { emit(); return; }
    const r = rd;
    emit();
    if (!r || !r.resumeAfter || r.state !== "paused") return;
    // a moment for the call's audio route or the alarm's sound to let go, then the sentence it was in, from its start
    setTimeout(() => {
      if (rd !== r || !r.resumeAfter || r.state !== "paused" || holds.size) return;
      r.resumeAfter = false;
      if (deps.locked()) { deps.log?.("speak: the phone is locked after the hold, reading stopped"); stop(); return; }
      if (deps.busy()) return;       // the assistant has the floor: stays paused
      deps.log?.(`speak: resuming at piece ${r.i + 1}/${r.parts.length} after the ${reason}`);
      play(r.i);
    }, RESUME_AFTER_HOLD_MS).unref?.();
  }

  return { state, start, pause, resume, skip, speed, stop, hold, active: () => !!rd && (rd.state === "reading" || rd.state === "loading") };
}
