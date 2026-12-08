// Voice assistant: wake word or trigger, listen (shell/dictation.mjs), answer with a local intent
// (shell/assistant-intents.mjs) or the owner's default agent, speak the reply with on-device TTS.
// Docs: docs/ASSISTANT.md. Sources and models: port/assistant (phone-voxd around sherpa-onnx).
//   GET  /api/assistant                      -> {ok, available, state, config, voices, phrases, wake, last}
//   POST /api/assistant/start {trigger?}     start listening (power key, pill, Settings)
//   POST /api/assistant/stop                 stop listening or speaking, close the overlay
//   POST /api/assistant/open                 the answer card was tapped (#237): save the turn to its chat if it is not
//                                            there yet, stop, and open that chat in the Agents app -> {ok, thread}
//   POST /api/assistant/ask {text, speak?}   run the brain on typed text (tests, shortcuts)
//   POST /api/assistant/say {text}           speak a text with the current voice
//   announce(text) / ttsWarm() (exports)     Maps spoken directions (POST /api/maps/say, shell/maps.mjs)
//   POST /api/assistant/config {wake?, phrase?, voice?, speed?, agent?, model?, followUp?, phoneUse?, debugLog?, cornerSwipe?}
//   POST /api/assistant/task {request}       start a long task (a full agent turn) -> {ok, taskId, state}
//   GET  /api/assistant/task/<id>[?wait=s]   -> {ok, taskId, state: running|done|error, steps:[{at, kind, text}], reply?}
//   GET  /api/assistant/tasks                -> {ok, tasks:[...]} (the latest 40)
// Event on /api/events: {type:"assistant", state: idle|listening|thinking|working|speaking, text?, reply?,
//   status?, level?, trigger?, error?, intent?, task?} and {type:"assistant-task", taskId, state, step?, reply?}.
//   Nothing records unless a session runs or the wake word mode asks for it (default "auto": while the
//   screen is on or the charger is in).

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { STATE_DIR, broadcast, exists, readJSON, settings, apiHeaders } from "./util.mjs";
import { selfApi } from "./selfapi.mjs";
import { wakeHeard, wakeHeardName, dropWakePhrase, startsWithWake, soundsUnfinished, needsSpeech, endKind, modsDo } from "./assistant-intents.mjs";
import { agentName, checkName, DEFAULT_NAME } from "./name.mjs";            // the phone's name (board #122, ui): the wake word is "Hey <name>" / "OK <name>"
import { loadBpe, nameLines, nameAdvice, wakeNameCheck } from "./kwstokens.mjs";   // the wake word second check
import * as WP from "./wakephrases.mjs";      // custom wake phrases (#263)
import { parse, sayDuration, sayClock, spoken, speakable, speechText, sentences, dropUnsaid, weatherSay, weatherCard, contextLine, toolStatus, brainToolStatus,
  taskPrompt, taskResultMessage, taskResultNote, brainFailSay } from "./assistant-intents.mjs";
import { setHook, prewarm, setPreroll, setDebugText } from "./dictation.mjs";
import * as threads from "./threads.mjs";
import { voiceAsk, voiceSession, voiceNote, voiceDelete, warmOpencode, voiceModelId, voiceWarm, voiceServiceLabel, phoneUseLike, wantsScreen, SCREEN_NOTE } from "./agents.mjs";
import { voiceWeather, geocode } from "./weather.mjs";
import { onUndo } from "./snap.mjs";
import * as ai from "./ai.mjs";            // AI switches and the data ledger (#42, #43)
import * as authConfirm from "./authconfirm.mjs";   // the authenticated Confirm sheet (confirmsheet.mjs wires it)
import { createGate, BRAIN_TAINT } from "./voicegate.mjs";   // untrusted text in the voice brain (board #139 item 2)
import { lastRead, endOwned, readScreen, pausedRun, holdRun, runState as useRun } from "./agentuse.mjs";
import { createDetector, hasWords, echoOf, FRAME as BARGE_FRAME } from "./bargegate.mjs";   // is that the owner talking (board #141 item 1)
import { RUN_MAX_MS } from "./runs.mjs";         // the one cap on a run (#37): a task is followed exactly as long
import { time as fmtTime } from "./timefmt.mjs";   // 12 or 24-hour (#150)
import { stretcher } from "./tstretch.mjs";        // Speak Screen speed (#193): Pocket voices have no speed of their own
import { createReader } from "./speakscreen.mjs";   // Speak Screen (#193): reads the screen aloud with this voice

const DIR = process.env.ASSISTANT_DIR || path.join(STATE_DIR, "assistant");
const MODELS = path.join(DIR, "models");
const VOXD = path.join(DIR, "bin/phone-voxd");
const POCKETD = path.join(DIR, "bin/phone-pocketd");
const CONFIG = path.join(DIR, "config.json");
const BASE = process.env.PHONE_API || "http://127.0.0.1:7777";
const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
// On a locked phone (issue #631) the assistant does what Android's does: the clock, the battery, the weather,
// timers and alarms, the flashlight, Do Not Disturb, volume and brightness. Anything else (the brain and its
// tools, tasks, undo, opening apps, Wi-Fi and Bluetooth) is answered with "unlock first", so nobody holding the
// phone can talk past the PIN. The flag file is the server's lock state (server.mjs LOCK_FLAG).
const LOCK_FLAG = path.join(RUN, "phone-locked");
const phoneLocked = () => exists(LOCK_FLAG);
const LOCKED_KINDS = new Set(["stop", "incomplete", "time", "date", "battery", "weather", "timer", "timer-cancel", "alarm", "level", "mute"]);
// Mods (#285): only turning them off (the stock look, or one by name) works on the lock screen; a "mode" heard for "mod"
// does not, since it may be about something else.
const lockedOk = (it) => !!it && (LOCKED_KINDS.has(it.kind) || (it.kind === "toggle" && (it.what === "flashlight" || it.what === "dnd")) ||
  (it.kind === "mods" && (it.act === "stock" || it.act === "off") && !it.loose));
const TTS_CPUS = "4-7", TTS_THREADS = "4", KWS_CPUS = "0-3";
// Pocket TTS runs best on one thread (no thread sync); the scheduler puts it on the X2 core.
const POCKET_CPUS = "4-7", POCKET_THREADS = "1";
const UNLOAD_MS = 60000;

// Voices with licenses that allow any use (docs/ASSISTANT.md has the sources). Pocket voices are
// Kyutai Pocket TTS (CC BY 4.0) speaking like a 24 kHz reference clip in models/pocket-voices.
const POCKET_DIR = "sherpa-onnx-pocket-tts-int8-2026-01-26";
// Alba runs on Kyutai's english_2026-10 model (#114, port/assistant/tools/pocket-export-2610.py) with
// Kyutai's own alba voice state, at that model's default temperature 0.3 and 3.6 dB quieter to match.
// Rollback: dir POCKET_DIR, ref "alba-mackenna_announcer.wav", gain 1.0, no temp.
const POCKET_2610 = "pocket-tts-english_2026-10";
const VOICES = {
  caro: { name: "Caro", kind: "pocket", dir: POCKET_DIR, ref: "voice-zero_caro_davy.wav", gain: 1.6, license: "Pocket TTS CC BY 4.0, voice CC0 (kyutai/tts-voices voice-zero)" },
  alba: { name: "Alba", kind: "pocket", dir: POCKET_2610, ref: "alba-2610.state", gain: 0.7, temp: 0.3, license: "Pocket TTS CC BY 4.0, voice CC BY 4.0 (Alba Mackenna, kyutai/tts-voices)" },
  peter: { name: "Peter", kind: "pocket", dir: POCKET_DIR, ref: "voice-zero_peter_yearsley.wav", gain: 2.1, license: "Pocket TTS CC BY 4.0, voice CC0 (kyutai/tts-voices voice-zero)" },
  stuart: { name: "Stuart", kind: "pocket", dir: POCKET_DIR, ref: "voice-zero_stuart_bell.wav", gain: 2.8, license: "Pocket TTS CC BY 4.0, voice CC0 (kyutai/tts-voices voice-zero)" },
  // Supertonic 2 (Supertone): preset studio voices, sid picks one. One sentence per call (phone-voxd).
  nova: { name: "Nova", kind: "supertonic", dir: "sherpa-onnx-supertonic-tts-int8-2026-03-06", sid: 0, license: "Supertonic 2, OpenRAIL-M weights, MIT code" },
  milo: { name: "Milo", kind: "supertonic", dir: "sherpa-onnx-supertonic-tts-int8-2026-03-06", sid: 5, license: "Supertonic 2, OpenRAIL-M weights, MIT code" },
  matcha: { name: "Linda (US)", kind: "matcha", dir: "matcha-icefall-en_US-ljspeech", license: "LJSpeech public domain, Matcha-TTS MIT, Vocos MIT" },
  kristin: { name: "Kristin (US)", kind: "piper", dir: "vits-piper-en_US-kristin-medium", license: "LibriVox public domain voice, Piper VITS" },
  norman: { name: "Norman (US)", kind: "piper", dir: "vits-piper-en_US-norman-medium", license: "LibriVox public domain voice, Piper VITS" },
  john: { name: "John (US)", kind: "piper", dir: "vits-piper-en_US-john-medium", license: "LibriVox public domain voice, Piper VITS" },
  cori: { name: "Cori (UK)", kind: "piper", dir: "vits-piper-en_GB-cori-medium", license: "LibriVox public domain voice, Piper VITS" },
};
// Wake phrases as BPE tokens of the gigaspeech keyword model (port/assistant/tools/kws-tokens.py).
// Each line may carry a boost (:score) and a threshold (#t). "Hey Ovaltine" also takes a bare
// "Ovaltine": a real voice saying "Hey, Ovaltine" with a pause missed the two-word form
// (port/assistant/README.md has the numbers).
const PHRASES = {
  hey_ovaltine: { name: "Hey Ovaltine", lines: ["▁HE Y ▁O V AL TI NE :2.0 #0.15 @HEY_OVALTINE", "▁O V AL TI NE :2.0 #0.15 @OVALTINE"] },
  computer: { name: "Computer", lines: ["▁COMP U TER :1.5 #0.2 @COMPUTER"] },
  // Looser since 2026-11 (board #37): boost 2.5, threshold 0.08 hears more in a noisy room (10 dB babble at 4x and 8x
  // the distance: 45 -> 51% and 15 -> 23%) and the whisper check (verifyWake) takes the extra near misses back out.
  hey_computer: { name: "Hey Computer", lines: ["▁HE Y ▁COMP U TER :2.5 #0.08 @HEY_COMPUTER"] },
  hey_phone: { name: "Hey Phone", lines: ["▁HE Y ▁PH ONE :1.5 #0.2 @HEY_PHONE"] },
};
const KWS_MODEL = path.join(MODELS, "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01");
// The named phrase (board #122): "Hey <name>", "OK <name>" and "Okay <name>" as keyword lines made from the name with the
// spotter's own tokenizer (kwstokens.mjs), plus the name alone when it is long and rare (nameAdvice). The setting
// "hey_computer" (the old default) means it too; Computer keeps Hey Computer's measured tuning, Agent (the default since
// 2026-11-18) its own (kwstokens.mjs TUNING). A rename rewrites keywords-active.txt on the phone (applyWake), no Mac step.
// The other phrases stay as they were.
let kwsPieces = null, namePh = null;
function namePhrase() {
  const name = agentName();
  if (namePh && namePh.nameOf === name) return namePh;
  let lines = null;
  try { kwsPieces ||= loadBpe(path.join(KWS_MODEL, "bpe.model")); lines = nameLines(kwsPieces, name); } catch (e) { log("wake: tokenizer:", e.message); }
  if (!lines) { log(`wake: "${name}" cannot be spelled for the spotter; Hey ${DEFAULT_NAME} stays`); lines = nameLines(kwsPieces || new Map(), DEFAULT_NAME) || PHRASES.hey_computer.lines; }
  namePh = { id: "name:" + name, nameOf: name, name: "Hey " + name, lines };
  return namePh;
}
// Settings' Name field (board #122, passcode): can this name be a wake word, and does the owner's voice wake it?
// wake-check (Settings' Name row and the welcome's Name step): ui's checkName first (its sentences as they are), then the
// spotter: the name must spell with its pieces (accents and apostrophes dropped first), and nameAdvice refuses words the
// phone already uses and names under 2 syllables, and warns (usable, with warn) about everyday words, other assistants'
// names and short names. bare: the name alone wakes the phone too. wake-test: one listen on the echo-cancelled Voice
// source, the real listener paused meanwhile so the test never starts a session.
// The spotter's model, or null while it is missing or unreadable (a fresh release image, #341): logged once per reason.
let kwsLoadErr = null;
function kwsModel() {
  if (kwsPieces) return kwsPieces;
  try { kwsPieces = loadBpe(path.join(KWS_MODEL, "bpe.model")); kwsLoadErr = null; }
  catch (e) { if (kwsLoadErr !== e.message) { kwsLoadErr = e.message; log("wake: tokenizer:", e.message); } }
  return kwsPieces;
}
function wakeCheck(raw) {
  const c = checkName(String(raw ?? ""));
  if (c.error) return { ok: true, usable: false, reason: c.error };
  const name = c.name;
  const r = wakeNameCheck(kwsModel(), name);
  if (!r.usable) return { ok: true, usable: false, name, reason: r.reason };
  return { ok: true, usable: true, name, warn: r.warn, bare: r.bare, syllables: r.syllables, unverified: r.unverified, tuned: /^(computer|agent)$/i.test(name),
    wake: [`Hey ${name}`, `OK ${name}`, ...(r.bare ? [name] : [])] };
}
let wakeTesting = null;
async function wakeTest(b) {
  const chk = wakeCheck(b?.name ?? agentName());
  if (!chk.usable) return { ok: false, error: chk.reason };
  if (!kwsPieces) return { ok: false, error: "The wake word listener is not installed yet." };
  if (wakeTesting) return { ok: false, error: "A wake test is already listening." };
  if (session) return { ok: false, error: "Finish the current request first." };
  const secs = Math.max(2, Math.min(15, Number(b?.seconds) || 6));
  const kw = path.join(DIR, "keywords-test.txt");
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(kw, nameLines(kwsPieces, chk.name).join("\n") + "\n");
  const hadWake = !!wake;
  if (hadWake) stopWake();
  wakeTesting = true;
  try {
    return await new Promise((resolve) => {
      const proc = spawn(VOXD, ["kws", KWS_MODEL, kw, "1", "1"], { stdio: ["pipe", "pipe", "ignore"] });
      const mic = spawn("pw-record", ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16", "--latency", "40ms",   // the source live wake listens on (#263: tries must sound like a real wake)
        "-P", "{ node.name = \"phone-wake-test\" }", "-"], { stdio: ["ignore", "pipe", "ignore"] });
      proc.stdin.on("error", () => {});
      mic.stdout.pipe(proc.stdin);
      let done = false, buf = "";
      const finish = (r) => { if (done) return; done = true; try { mic.kill(); } catch {} try { proc.kill(); } catch {} resolve(r); };
      proc.stdout.on("data", (d) => {
        buf += d; let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let o; try { o = JSON.parse(line); } catch { continue; }
          if (o.wake) finish({ ok: true, heard: true, phrase: /^OK/.test(o.wake) ? `OK ${chk.name}` : /^HEY/.test(o.wake) ? `Hey ${chk.name}` : chk.name, at: o.t });
        }
      });
      // a missing pw-record or helper: answer the caller (the "error" handlers below); the two lines copied from startWake
      // that called wakeDied(w, ...) here threw a ReferenceError (no w in this function) and took the server down
      proc.on("error", () => finish({ ok: false, error: "The wake word listener is not installed." }));
      mic.on("error", () => finish({ ok: false, error: "The microphone is not available." }));
      setTimeout(() => finish({ ok: true, heard: false }), secs * 1000).unref();
    });
  } finally {
    wakeTesting = null;
    if (hadWake) applyWake();
  }
}
// Test it and auto-tune for a wake phrase (#263, Settings > Agents > Wake phrases). Test it listens up to `seconds` on the
// echo-cancelled Voice source for the one phrase, with its saved tuning (or boost/thr sent for one not saved yet), keeps
// the try's audio (the last 4 s, only when something was said) for auto-tune, and on a hit scores it: the strictest
// threshold the try still passes (WP.strength). wake-tune: boost and threshold from 3 or more kept tries and the near
// misses (WP.tune), saved into the phrase when it is in the list. Tries live in memory only, per phrase, the last 5.
const wakeTries = new Map();
const spotOpts = () => ({ voxd: VOXD, model: KWS_MODEL, cpus: KWS_CPUS, tmp: RUN });
function phraseOf(b) {
  try { kwsPieces ||= loadBpe(path.join(KWS_MODEL, "bpe.model")); } catch { return { error: "The wake word listener is not installed." }; }
  const c = WP.checkPhrase(b.phrase, kwsPieces);
  if (c.error) return { error: c.error };
  const saved = (cfg.wakePhrases || []).find((p) => p.text.toLowerCase() === c.text.toLowerCase());
  const [b0, t0] = saved ? [saved.boost, saved.thr] : WP.defaultTuning(c.text);
  const n = (v, lo, hi, d) => (Number.isFinite(v) && v >= lo && v <= hi ? v : d);
  return { text: c.text, boost: n(b.boost, 0.5, 4, b0), thr: n(b.thr, 0.02, 0.6, t0), saved: !!saved, warn: c.warn };
}
async function phraseTest(b) {
  const ph = phraseOf(b);
  if (ph.error) return { ok: false, error: ph.error };
  if (wakeTesting) return { ok: false, error: "A wake test is already listening." };
  if (session) return { ok: false, error: "Finish the current request first." };
  const secs = Math.max(2, Math.min(10, Number(b.seconds) || 5));
  const kw = path.join(DIR, "keywords-test.txt");
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(kw, `${WP.phraseLines(kwsPieces, [ph])[0]}\n`);
  const hadWake = !!wake;
  if (hadWake) stopWake();
  wakeTesting = true;
  let r;
  try {
    r = await new Promise((resolve) => {
      const proc = spawn(VOXD, ["kws", KWS_MODEL, kw, "1", "1"], { stdio: ["pipe", "pipe", "ignore"] });
      const mic = spawn("pw-record", ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16", "--latency", "40ms",   // the source live wake listens on (#263: tries must sound like a real wake)
        "-P", "{ node.name = \"phone-wake-test\" }", "-"], { stdio: ["ignore", "pipe", "ignore"] });
      proc.stdin.on("error", () => {});
      const chunks = [];
      mic.stdout.on("data", (d) => { chunks.push(d); try { proc.stdin.write(d); } catch {} });
      let done = false, buf = "";
      const finish = (res) => {
        if (done) return; done = true;
        setTimeout(() => { try { mic.kill(); } catch {} try { proc.kill(); } catch {} resolve({ ...res, pcm: Buffer.concat(chunks) }); }, res.heard ? 300 : 0);   // the phrase's tail
      };
      proc.stdout.on("data", (d) => {
        buf += d; let i;
        while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let o; try { o = JSON.parse(line); } catch { continue; } if (o.wake) finish({ ok: true, heard: true }); }
      });
      proc.on("error", () => finish({ ok: false, error: "The wake word listener is not installed." }));
      mic.on("error", () => finish({ ok: false, error: "The microphone is not available." }));
      setTimeout(() => finish({ ok: true, heard: false }), secs * 1000).unref();
    });
  } finally {
    wakeTesting = null;
    if (hadWake) applyWake();
  }
  const pcm = r.pcm || Buffer.alloc(0);
  delete r.pcm;
  if (!r.ok) return r;
  let clip = pcm.subarray(Math.max(0, pcm.length - 4 * 32000));
  if (clip.length % 2) clip = clip.subarray(1);
  const spoke = WP.hasSpeech(clip);
  const key = ph.text.toLowerCase();
  if (spoke) { const list = wakeTries.get(key) || []; list.push(clip); while (list.length > 5) list.shift(); wakeTries.set(key, list); }
  const out = { ok: true, phrase: ph.text, heard: r.heard, spoke, tries: (wakeTries.get(key) || []).length, boost: ph.boost, thr: ph.thr };
  if (spoke) out.strength = await WP.strength(clip, kwsPieces, ph, spotOpts()).catch(() => null);   // a miss too: how close it came
  return out;
}
let tuning = null;
async function phraseTune(b) {
  const ph = phraseOf(b);
  if (ph.error) return { ok: false, error: ph.error };
  if (tuning) return { ok: false, error: "Already tuning a phrase." };
  if (session) return { ok: false, error: "Finish the current request first." };
  const tries = wakeTries.get(ph.text.toLowerCase()) || [];
  tuning = ph.text;
  try {
    const near = await WP.renderNear(WP.nearMisses(ph.text), { models: MODELS, sherpa: path.join(DIR, "sherpa"), cacheDir: path.join(STATE_DIR, "cache-wake-near") }).catch(() => []);
    const t0 = Date.now();
    const r = await WP.tune({ tries, near, pieces: kwsPieces, text: ph.text, opts: spotOpts() });
    log(`wake: tuned "${ph.text}" in ${Date.now() - t0} ms:`, JSON.stringify(r));
    if (!r.ok) return r;
    const i = (cfg.wakePhrases || []).findIndex((p) => p.text.toLowerCase() === ph.text.toLowerCase());
    if (i >= 0) {
      cfg.wakePhrases[i] = { text: cfg.wakePhrases[i].text, boost: r.boost, thr: r.thr, tuned: { at: Date.now(), tries: r.tries, hits: r.hits, near: r.near, fired: r.fired } };
      saveCfg();
      applyWake();
    }
    return { ...r, phrase: ph.text, saved: i >= 0, warn: [r.missed ? "One of your tries did not wake it at any setting, so it kept the closest one. Test it again if it misses you." : "",
      r.fired ? `It woke on ${r.fired} of the ${r.near} near misses even at the best setting, so it may wake by mistake. A longer phrase or a rarer word helps.` : ""].filter(Boolean).join(" ") || null };
  } finally { tuning = null; }
}
// The owner's own phrases (#263, config wakePhrases) take the place of the name's when there are any. names: every
// phrase, for the second check and for taking the phrase off the start of a request.
let customPh = null;
function customPhrase() {
  const list = Array.isArray(cfg.wakePhrases) && cfg.wakePhrases.length ? cfg.wakePhrases : null;
  if (!list) return null;
  const id = "phrases:" + list.map((p) => `${p.text}:${p.boost}:${p.thr}`).join("|");
  if (customPh && customPh.id === id) return customPh;
  try { kwsPieces ||= loadBpe(path.join(KWS_MODEL, "bpe.model")); } catch (e) { log("wake: tokenizer:", e.message); return null; }
  customPh = { id, name: list[0].text, names: list.map((p) => p.text), lines: WP.phraseLines(kwsPieces, list) };
  return customPh;
}
const activePhrase = () => (cfg.phrase === "name" || cfg.phrase === "hey_computer" ? customPhrase() || namePhrase() : PHRASES[cfg.phrase] && { id: cfg.phrase, ...PHRASES[cfg.phrase] });
const wakeNames = () => { const ph = activePhrase(); return ph?.names || (ph ? [ph.name] : []); };
const WAKE_MODES = ["off", "auto", "charging", "screen", "always"];   // auto: screen on or charging

// phrase "name": "Hey <name>" / "OK <name>" (shell/name.mjs, "Agent" unless renamed); it was "hey_ovaltine" before 2026-11-18
const cfg = Object.assign({ wake: "auto", phrase: "name", voice: "caro", speed: 1.0, agent: null, thread: null, threadAgent: null, followUp: true }, readJSON(CONFIG, {}));
setDebugText(cfg.debugLog === true);     // the last request's audio: kept only with the debug log on (board #139 item 4)
// The old default (Matcha) was saved into config.json with everything else; move to the new
// default once, unless the owner picked a voice in Settings (voicePicked).
if (cfg.voice === "matcha" && !cfg.voicePicked) cfg.voice = "caro";
const saveCfg = () => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 1)); } catch {} };
const voiceOk = (v) => exists(path.join(MODELS, v.dir)) && (v.kind !== "pocket" || (exists(POCKETD) && exists(path.join(MODELS, "pocket-voices", v.ref))));
const voicesHere = () => Object.entries(VOICES).filter(([, v]) => voiceOk(v)).map(([id, v]) => ({ id, name: v.name, engine: { pocket: "Pocket TTS", supertonic: "Supertonic", matcha: "Matcha" }[v.kind] || "Piper" }));
const voiceId = () => (VOICES[cfg.voice] && voiceOk(VOICES[cfg.voice]) ? cfg.voice : voicesHere()[0]?.id);

const emit = (ev) => broadcast({ type: "assistant", ...ev });
const log = (...a) => console.log("assistant:", ...a);
// What the owner said and what the assistant answered stay out of the journal (and so out of bug report bundles) unless
// the debug log is on (POST /api/assistant/config {debugLog:true}; board #139 item 4, the code sweep). Off, each turn's
// record keeps lengths, timings, the route and the tools; the last request's audio is not kept either (dictation.mjs).
const debugText = () => cfg.debugLog === true;
const said = (t, n = 60) => (debugText() ? `"${String(t || "").slice(0, n)}"` : `${String(t || "").length} chars`);
export function journalRecord(rec, debug = debugText()) {
  if (debug) return rec;
  const len = (v) => (v == null ? null : String(v).length);
  const { text, reply, heard, ...rest } = rec;
  return { ...rest, textChars: len(text), replyChars: len(reply),
    ...(heard ? { heard: { why: heard.why, decodeMs: heard.decodeMs, streamChars: len(heard.stream), whisperChars: len(heard.whisper) } } : {}) };
}

function api(p, body) { return selfApi(BASE, p, body); }   // with a timeout (selfapi.mjs, #80)

// Our own event stream (the server's /api/events), used only while a session runs or while the
// wake mode needs charger events. resolves once connected; returns close().
function subscribe(fn) {
  let req = null, closed = false;
  const ready = new Promise((resolve) => {
    const open = () => {
      if (closed) return resolve();
      req = http.get(BASE + "/api/events", { headers: apiHeaders() }, (res) => {
        let buf = "";
        res.setEncoding("utf8");
        resolve();
        res.on("data", (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            for (const line of chunk.split("\n")) if (line.startsWith("data: ")) { try { fn(JSON.parse(line.slice(6))); } catch {} }
          }
        });
        res.on("end", () => { if (!closed) setTimeout(open, 1000).unref(); });
      });
      req.on("error", () => { if (!closed) setTimeout(open, 2000).unref(); else resolve(); });
    };
    open();
  });
  const close = () => { closed = true; try { req?.destroy(); } catch {} };
  return { ready, close };
}

// ---- text to speech: phone-voxd tts, loaded on demand, unloaded 60 s after the last use ----

let tts = null;          // {proc, voice, ready: Promise<{rate}>, reqs: Map, buf, need, needId}
let ttsUnload = null;
let nextId = 1;

function ttsStart() {
  const vid = voiceId();
  if (!vid || !exists(VOXD)) return Promise.reject(new Error("voice not installed (port/assistant/build.sh)"));
  if (tts && tts.voice === vid) return tts.ready;
  ttsStop();
  const v = VOICES[vid];
  const proc = v.kind === "pocket"
    ? spawn("taskset", ["-c", POCKET_CPUS, POCKETD, path.join(MODELS, v.dir), path.join(MODELS, "pocket-voices", v.ref), POCKET_THREADS], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...pocketEnv(v) } })
    : spawn("taskset", ["-c", TTS_CPUS, VOXD, "tts", v.kind, path.join(MODELS, v.dir), TTS_THREADS], { stdio: ["pipe", "pipe", "ignore"] });
  const t = { proc, voice: vid, reqs: new Map(), buf: Buffer.alloc(0), need: 0, needId: 0, rate: 22050 };
  t.ready = new Promise((resolve, reject) => { t.ok = resolve; t.fail = reject; });
  t.ready.catch(() => {});
  proc.stdout.on("data", (d) => {
    t.buf = t.buf.length ? Buffer.concat([t.buf, d]) : d;
    for (;;) {
      if (t.need) {
        if (t.buf.length < t.need) return;
        const pcm = t.buf.subarray(0, t.need); t.buf = t.buf.subarray(t.need); t.need = 0;
        t.reqs.get(t.needId)?.chunk(pcm);
        continue;
      }
      const i = t.buf.indexOf(10);
      if (i < 0) return;
      const line = t.buf.subarray(0, i).toString(); t.buf = t.buf.subarray(i + 1);
      if (line.startsWith("A ")) { const [, id, n] = line.split(" "); t.needId = Number(id); t.need = Number(n); continue; }
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.ready) { t.rate = o.rate; t.load = o; t.ok(o); }
      else if (o.error) t.fail(new Error(o.error));
      else if (o.done) { const r = t.reqs.get(o.done); t.reqs.delete(o.done); r?.done(o); }
    }
  });
  const die = () => { t.fail(new Error("tts helper exited")); for (const r of t.reqs.values()) r.done({ failed: true }); t.reqs.clear(); if (tts === t) tts = null; };
  proc.on("exit", die); proc.on("error", die);
  tts = t;
  return t.ready;
}

// #200: the screen reader (shell/a11y.mjs) runs its own helper with the same voice, so neither cuts the other off.
const pocketEnv = (v) => ({ POCKET_GAIN: String(v.gain || 1), ...(v.temp != null ? { POCKET_TEMP: String(v.temp) } : {}) });
export function ttsSpec() {
  const vid = voiceId();
  if (!vid || !exists(VOXD)) return null;
  const v = VOICES[vid];
  return v.kind === "pocket"
    ? { voice: vid, sid: v.sid || 0, cmd: "taskset", args: ["-c", POCKET_CPUS, POCKETD, path.join(MODELS, v.dir), path.join(MODELS, "pocket-voices", v.ref), POCKET_THREADS], env: pocketEnv(v) }
    : { voice: vid, sid: v.sid || 0, cmd: "taskset", args: ["-c", TTS_CPUS, VOXD, "tts", v.kind, path.join(MODELS, v.dir), TTS_THREADS], env: {} };
}

function ttsStop() {
  clearTimeout(ttsUnload);
  if (!tts) return;
  const t = tts; tts = null;
  try { t.proc.stdin.write("Q\n"); t.proc.stdin.end(); } catch {}
  setTimeout(() => { try { t.proc.kill("SIGKILL"); } catch {} }, 1500).unref();
}
function armTtsUnload() { clearTimeout(ttsUnload); ttsUnload = setTimeout(() => { if (!speaking && !session) ttsStop(); }, UNLOAD_MS); ttsUnload.unref?.(); }

let speaking = null;     // the open speech: {ids, player, t0, first, add, finish, result}

function player(rate, role = "Assistant") {
  return spawn("pw-cat", ["--playback", "--raw", "--rate", String(rate), "--channels", "1", "--format", "s16", "--latency", "40ms", "--media-role", role, "-"], { stdio: ["pipe", "ignore", "ignore"] });
}

// One playback stream for a whole answer: sentences go to the helper in order (it works through
// them one by one) and all their audio into one pw-cat, so the first sentence plays while later
// ones are still being made or have not arrived yet (agent answers stream in).
// ---- barge-in (board #103) ----
// Talking over a reply stops it and the microphone opens for what the owner says next, with no wake word. While an
// assistant reply plays, a monitor reads the echo-cancelled Voice source (the phone's own voice is about 20 dB down
// there) in 20 ms frames: the first 200 ms set the floor; then shell/bargegate.mjs decides whether someone is talking
// (loud, with a pitch, few zero crossings: a cough, a knock, a door or a ringing cup is not), 140 ms of it over a reply,
// 400 ms within 900 ms while it thinks or works (board #141 item 1: a bare loudness gate stopped runs halfway). On by default since 2026-11-08 (owner: "as long as the
// glow is on, it must listen"), also while it thinks or works (setState); bargeIn:false in the config turns it off.
// $XDG_RUNTIME_DIR/phone-barge (a PipeWire target name) switches it on for tests and records from that target.
let barge = null;
function bargeSource() {
  try { const s = fs.readFileSync(path.join(RUN, "phone-barge"), "utf8").trim(); if (s) return s; } catch {}
  // on unless switched off (owner, 2026-11-08: "as long as the glow is on, it must listen"); the echo-cancelled Voice
  // source, so the assistant's own voice and the phone's media do not count as the owner
  return cfg.bargeIn === false ? null : "phone-voice";
}
// The quiet listen behind a barge-in while it works: the request microphone (dictation, client "assistant") runs with no
// state change and nothing on screen. onEvent hands its events to bargeWords(): words make it the follow-up listen.
async function bargeProbe(sess) {
  if (sess.probing) return;
  sess.probing = { at: Date.now() };
  const r = await api("/api/dictation/start", { client: "assistant", silenceMs: SPEECH_END_MS, noSpeechMs: 2500, maxSeconds: 30, partials: true, stream: true });
  if (!r?.ok || r.already) {      // the microphone is someone else's (voice typing): carry on, watch again
    sess.probing = null;
    if (session === sess && (sess.state === "thinking" || sess.state === "working") && !sess.mute) bargeStart(sess, null);
    else if (session === sess && sess.state === "speaking" && speaking) bargeStart(sess, speaking);
  }
}
// A probe's event: true when onEvent should go on and handle it as a normal listen's event.
function bargeWords(sess, ev) {
  if (!sess.probing) return true;
  const text = typeof ev.text === "string" ? ev.text : "";
  // over a reply, words that are all the reply's own are its echo, not the owner (board #103: "or sub", "was ri")
  const echo = text && sess.state === "speaking" && echoOf(text, `${sess.reply || ""} ${speaking?.text || ""}`);
  if (echo && ev.final !== false) log(`barge-in: the probe heard the reply itself ("${text.slice(0, 40)}"), ignored`);
  if (text && hasWords(text) && !echo) {
    log(`barge-in: words while it was ${sess.state} (${Date.now() - sess.probing.at} ms after the voice); ${sess.state === "speaking" ? "speech" : "its turn"} stopped, listening`);
    sess.probing = null;
    sess.bargeAt = Date.now();
    sess.state = "listening";          // before the reply stops: nothing may bring back a working-state watch
    sess.brainAbort?.();
    if (sess.task) sess.task.watch = null;
    if (speaking) stopSpeaking();
    // followUp() without its listen: the microphone is already open
    sess.follows = (sess.follows || 0) + 1;
    sess.reply = ""; sess.source = null; sess.route = null; sess.brainTools = []; sess.taskResult = null; sess.heard = null;
    sess.t = { trigger: Date.now(), listen: Date.now() };
    sess.trigger = "barge";
    sess.state = "listening";
    emit({ state: "listening", id: sess.id, trigger: "barge", text: "" });
    return true;
  }
  if (ev.state === "idle") {          // the probe ended with no words: the turn carries on
    log(`barge-in: no words (${Date.now() - sess.probing.at} ms), carrying on`);
    sess.probing = null;
    if (session === sess && (sess.state === "thinking" || sess.state === "working") && !sess.mute) bargeStart(sess, null);
    else if (session === sess && sess.state === "speaking" && speaking) bargeStart(sess, speaking);
  }
  return false;                        // levels, partial noise, transcribing: not shown while probing
}
function bargeStop() {
  const b = barge; barge = null;
  if (b) try { b.p.kill(); } catch {}
  if (b?.ref) try { b.ref.kill(); } catch {}
}
// Over a reply the gate also hears the far end: the default sink's monitor (what the speaker plays, the phone's own voice
// included), so it can tell the echo the canceller leaves from the owner (bargegate.mjs feedRef, board #103).
function bargeRef(b) {
  let r;
  try { r = spawn("pw-record", ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16", "--latency", "20ms", "-P", "{ stream.capture.sink = true }", "-"], { stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
  let buf = Buffer.alloc(0);
  r.on("error", () => {});
  r.stdout.on("data", (d) => {
    if (barge !== b) return;
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    let off = 0;
    for (; buf.length - off >= BARGE_FRAME * 2; off += BARGE_FRAME * 2) b.det.feedRef(new Int16Array(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + BARGE_FRAME * 2)));
    buf = buf.subarray(off);
  });
  return r;
}
function bargeStart(sess, sp) {
  bargeStop();
  const target = bargeSource();
  if (!target) return;
  const args = ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16", "--latency", "20ms", "--target", target,
    ...(target === "phone-voice" ? [] : ["-P", "{ stream.capture.sink = true }"]), "-"];
  let p;
  try { p = spawn("pw-record", args, { stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  const b = barge = { p, sp, t0: Date.now(), det: createDetector(sp ? "speaking" : "working"), buf: Buffer.alloc(0) };
  if (sp && target === "phone-voice") b.ref = bargeRef(b);
  if (!sp) log(`barge-in watch on while ${sess.state}`);
  p.on("error", () => { if (barge === b) barge = null; });
  p.stdout.on("data", (d) => {
    if (barge !== b) return;
    b.buf = b.buf.length ? Buffer.concat([b.buf, d]) : d;
    let off = 0;
    for (; b.buf.length - off >= BARGE_FRAME * 2; off += BARGE_FRAME * 2) {
      const frame = new Int16Array(b.buf.buffer.slice(b.buf.byteOffset + off, b.buf.byteOffset + off + BARGE_FRAME * 2));
      if (b.det.feed(frame)) {
        const ms = Date.now() - b.t0;
        bargeStop();
        if (session === sess && sess.state === "speaking" && speaking === sp) {
          // over the reply too, only words stop it (2026-11-09: the music of a video the run had started cut two of three
          // replies 6 to 10 s in); the reply plays on while the microphone listens
          log(`barge-in: voice over the reply (${ms} ms into it, echo ratio ${b.det.echo == null ? "no reference" : b.det.echo.toFixed(3)}); listening for words, the reply goes on`);
          bargeProbe(sess);
        } else if (session === sess && !sp && (sess.state === "thinking" || sess.state === "working")) {
          // Someone talking while it works. A run is worth more than a reply, and the sound may be the video the run
          // itself started or people nearby (board #141 item 1: a bare loudness gate stopped runs halfway), so the turn
          // goes on and the request microphone listens quietly: words within a few seconds stop the turn and become the
          // follow-up (bargeProbe), none and it carries on.
          log(`barge-in: voice while it was ${sess.state} (${ms} ms in); listening for words, the turn goes on`);
          bargeProbe(sess);
        } else log(`barge-in: heard the owner but did nothing (state ${session === sess ? sess.state : "other session"}${sp ? ", reply watch" : ""})`);
        return;
      }
    }
    b.buf = b.buf.subarray(off);
  });
}

// sp.add(text) queues text, sp.finish() says no more is coming, sp.result resolves when playback
// ends: {firstMs (open to first audio), gen_ms, audio_ms, cpu_ms, stopped?, error?}.
// o.speed (Speak Screen, #193): the audio is time-stretched to that speed on its way to pw-cat (tstretch.mjs), for
// every voice alike; sp.add(text, {chunk(bytes), done()}) reports each piece of that text's audio as it is written.
async function openSpeech(role, o = {}) {
  stopSpeaking();
  const t0 = Date.now();
  await ttsStart();
  const t = tts;
  const pl = player(t.rate, role);
  const st = o.speed && o.speed !== 1 ? stretcher(t.rate, o.speed) : null;
  const sp = speaking = { ids: [], player: pl, t0, first: 0, pending: 0, closed: false, sum: { gen_ms: 0, audio_ms: 0, cpu_ms: 0 }, firstAt: 0, rate: t.rate, speed: st ? st.speed : 1 };
  let ended = false, drain = null, idle = null;
  // sp.onIdle(): everything queued so far has played and the speech is still open ("Let me check." before a search)
  const idleLater = () => {
    clearTimeout(idle);
    if (ended || sp.closed || sp.pending || !sp.onIdle) return;
    const left = Math.max(0, sp.sum.audio_ms / sp.speed - (sp.first ? Date.now() - sp.first : 0));
    idle = setTimeout(() => { if (!ended && !sp.closed && !sp.pending) sp.onIdle(); }, left + 150);
    idle.unref?.();
  };
  sp.result = new Promise((resolve) => {
    sp.end = (extra) => {
      if (ended) return; ended = true;
      clearTimeout(drain); clearTimeout(idle);
      if (speaking === sp) speaking = null;
      if (barge?.sp === sp) bargeStop();
      for (const id of sp.ids) t.reqs.delete(id);
      armTtsUnload();
      resolve({ firstMs: sp.first ? sp.first - t0 : null, ...sp.sum, ...extra });
    };
  });
  pl.on("exit", () => sp.end());
  pl.on("error", () => sp.end({ error: "no audio output" }));
  if (!role && session) bargeStart(session, sp);
  pl.stdin.on("error", () => {});
  const maybeClose = () => {
    if (!sp.closed || sp.pending || ended) return;
    if (st) { const b = st.flush(); if (b.length) { try { pl.stdin.write(b); } catch {} sp.onTail?.(b.length); } }
    try { pl.stdin.end(); } catch {}
    // pw-cat must drain what is left of the audio by then
    const left = Math.max(0, sp.sum.audio_ms / sp.speed - (sp.first ? Date.now() - sp.first : 0));
    drain = setTimeout(() => { try { pl.kill(); } catch {} sp.end({ timeout: true }); }, left + 2500);
    drain.unref?.();
  };
  sp.add = (text, cb = {}) => {
    text = speechText(String(text || "")).replace(/\s+/g, " ").trim();   // numbers, times, % as words
    sp.text = sp.text ? `${sp.text} ${text}` : String(text || "");   // what it says, for the barge-in echo check
    if (ended || sp.closed || !text) { cb.done?.(); return; }
    clearTimeout(idle);
    const id = nextId++;
    sp.ids.push(id); sp.pending++;
    t.reqs.set(id, {
      chunk(b) {
        if (st) b = st.push(b);
        if (!b.length) return;
        if (!sp.first) sp.first = Date.now();
        try { pl.stdin.write(b); } catch {}
        cb.chunk?.(b.length);
      },
      done(o) {
        if (o.failed) return sp.end({ error: "tts helper gone" });
        sp.pending--;
        cb.done?.();
        for (const k of ["gen_ms", "audio_ms", "cpu_ms"]) sp.sum[k] += o[k] || 0;
        maybeClose();
        idleLater();
      },
    });
    const guard = setTimeout(() => { if (t.reqs.has(id) && !ended) { try { t.proc.stdin.write(`C ${id}\n`); pl.kill(); } catch {} sp.end({ error: "tts timeout" }); } }, 20000);
    guard.unref?.();
    try { t.proc.stdin.write(`S ${id} ${VOICES[t.voice]?.sid || 0} ${o.speed ? 1 : Number(cfg.speed) || 1} ${text}\n`); } catch { sp.end({ error: "tts helper gone" }); }
  };
  sp.finish = () => { sp.closed = true; maybeClose(); };
  return sp;
}

// Speak a whole text; resolves like sp.result.
async function say(text) {
  const sp = await openSpeech();
  sp.add(text);
  sp.finish();
  return sp.result;
}

// ---- Maps spoken directions (POST /api/maps/say) ----
// A navigation prompt plays with the assistant's current voice on the "Navigation" media role. The assistant comes
// first: while a session listens, thinks or speaks, or a call rings or runs, the prompt is dropped (the turn banner
// still shows it). A prompt never cuts another one off: the newest waits for the one playing, and a newer one
// replaces it while it waits (only the latest instruction matters).
let navWaiting = null;   // {text, resolve}
let navOn = false;       // a prompt is loading the voice or playing
const callBusy = () => import("./calls.mjs").then((c) => { const s = c.state(); return !!(s.ringing || s.active); }).catch(() => false);
export async function announce(text) {
  text = String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!text) return { ok: false, error: "text" };
  if (session) return { ok: false, busy: "assistant" };
  if (await callBusy()) return { ok: false, busy: "call" };
  if (speaking && !speaking.nav) return { ok: false, busy: "assistant" };
  if (navOn) {
    if (navWaiting) navWaiting.resolve({ ok: false, replaced: true });
    return new Promise((resolve) => { navWaiting = { text, resolve }; });
  }
  navOn = true;
  let r;
  try {
    const sp = await openSpeech("Navigation");
    sp.nav = true;
    sp.add(text); sp.finish();
    r = await sp.result;
    r = { ok: !r.error && !r.stopped, ...r };
  } catch (e) { r = { ok: false, error: e.message }; }
  navOn = false;
  const w = navWaiting; navWaiting = null;
  if (w) announce(w.text).then(w.resolve);
  return r;
}
// Load the voice now and keep it loaded for another UNLOAD_MS (Maps refreshes this every 30 s while navigating with
// voice on, so a prompt does not wait for the model to load).
export function ttsWarm() {
  return ttsStart().then(() => { armTtsUnload(); return { ok: true }; }, (e) => ({ ok: false, error: e.message }));
}

// ---- Speak Screen (#193, shell/speakscreen.mjs) ----
// Its speech is an ordinary openSpeech on the "Accessibility" role, so the assistant's own speech (any openSpeech)
// stops it; the reader then waits paused. Nothing starts while the assistant runs a session or a call rings or runs.
const reader = createReader({
  open: (o) => openSpeech("Accessibility", o),
  stopIf: (sp) => { if (speaking === sp) stopSpeaking(); },
  read: () => readScreen({ speak: true }),
  busy: () => session ? "assistant" : null,
  locked: phoneLocked,
  emit: broadcast,
  speed: () => Number(cfg.readSpeed) || 1,
  saveSpeed: (v) => { if (cfg.readSpeed !== v) { cfg.readSpeed = v; saveCfg(); } },
  log,
});

// Server events (server.mjs's fan-out): a ringing or live call and a ringing alarm or timer hold Speak Screen; it goes on
// by itself when they are over (#196, speakscreen.mjs hold).
export function observe(ev) {
  if (!ev || (ev.type !== "call" && ev.type !== "alarm")) return;
  try {
    if (ev.type === "call") reader.hold("call", !!(ev.ringing || ev.active));
    else reader.hold("alarm", !!ev.ringing?.items?.length);
  } catch (e) { log(`speak: hold failed: ${e.message}`); }   // never let it break the event stream
}

function stopSpeaking() {
  const sp = speaking;
  if (!sp) return;
  speaking = null;
  const last = sp.ids[sp.ids.length - 1];
  if (last) { try { tts?.proc.stdin.write(`C ${last}\n`); } catch {} }   // cancels that id and all earlier ones
  try { sp.player.kill(); } catch {}
  sp.end?.({ stopped: true });
}

// ---- earcons (generated once: two short soft sine notes) ----

const CHIME_RATE = 22050;
function tone(freqs, ms = 90, amp = 0.16) {
  const n = Math.round(CHIME_RATE * ms / 1000), b = Buffer.alloc(n * 2 * freqs.length);
  freqs.forEach((f, k) => {
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / (n * 0.15)) * Math.exp(-3 * i / n);
      b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * i / CHIME_RATE) * env * amp * 32767), (k * n + i) * 2);
    }
  });
  return b;
}
const EARCONS = { start: tone([880, 1318.5]), end: tone([1046.5, 784], 80, 0.12), done: tone([784, 1174.7], 70, 0.10) };
function earcon(kind) {
  return new Promise((resolve) => {
    const p = player(CHIME_RATE);
    p.on("exit", resolve); p.on("error", resolve);
    p.stdin.on("error", () => {});
    p.stdin.end(EARCONS[kind]);
    setTimeout(resolve, 600).unref();
  });
}
const haptic = (pattern) => api("/api/haptic", { pattern });

// ---- session: listen, think, speak ----

let session = null;
const history = [];      // last 20 latency records

function setState(s, extra = {}) {
  if (!session) return;
  const was = session.state;
  session.state = s;
  // The answer on the card, kept for a tap on it (#237, openInAgents). `open` tells the overlay the card can be tapped.
  if (s === "speaking" && extra.reply) {
    session.shown = { q: String(extra.text || session.text || ""), a: String(extra.reply), intent: extra.intent || "" };
    if (!phoneLocked()) extra = { ...extra, open: true };
  }
  emit({ state: s, id: session.id, ...extra });
  // while it thinks or works it keeps listening for the owner (barge-in, the glow means listening); speaking has its
  // own watch (openSpeech)
  if ((s === "thinking" || s === "working") && !session.mute && (!barge || barge.sp || was !== s)) { if (!barge || barge.sp) bargeStart(session, null); }
  else if (s !== "thinking" && s !== "working" && s !== "speaking" && barge && !barge.sp) bargeStop();
}

async function start(trigger = "button") {
  if (session) {
    // The wake word or the button over an answer, or in the follow-up listen after one, is a new request: it listens
    // in the same session (the microphone is warm) but with a new conversation (owner, 2026-11-08).
    // (a session about to close after a short answer is taken again here: listen() cancels the close, board #141 item 5)
    if (session.state === "speaking") { stopSpeaking(); newConversation(); session.follows = 0; session.t = { trigger: Date.now() }; return listen(session, trigger); }
    if (session.state === "listening" && session.follows) { cancelClose(session); newConversation(); session.follows = 0; session.trigger = trigger; return { ok: true, already: true, state: session.state, fresh: true }; }
    // Waiting on a task: the owner wants to say something else. The task goes on and its result arrives
    // as a notification (stop), and a new session listens.
    if (session.state !== "working") return { ok: true, already: true, state: session.state };
    await stop();
  }
  reader.pause();                    // Speak Screen waits while the assistant has the floor (#193)
  const sess = session = { id: nextId++, state: "starting", trigger, t: { trigger: Date.now() }, sub: null };
  newConversation();
  readCpuAtStart(sess);
  guard(sess);
  emit({ state: "listening", id: sess.id, trigger, text: "" });
  haptic("tap");
  ttsStart().catch(() => {});            // warm the voice while the owner talks
  prewarm(5000);                         // the recognizer loads during the chime
  sess.sub = subscribe((ev) => onEvent(sess, ev));
  // The microphone opens while the chime plays, so words said over it are heard (issue #248).
  // The chime itself gives the recognizer no words, and dictation.mjs drops a sound with no words.
  const chime = earcon("start");
  await sess.sub.ready;
  if (session !== sess) return { ok: false, error: "stopped" };
  const r = await listen(sess, trigger);
  await chime;
  return r;
}

// Streaming speech to text for the assistant (shell/dictation.mjs hook): a clear device command
// ends the turn after a short pause and its streamed text is used as is (no whisper pass); an
// open question keeps the normal pause and goes through whisper (prepared in the pause).
// Endpointing (owner, 2026-11-08: "voice starts acting before I finish talking"): the base pause is SPEECH_END_MS;
// a clear complete device command or a finished question ends a little sooner; text that stops on a filler or on a
// word a sentence cannot end with ("um", "and", "the", "to", a comma) waits HOLD_ON_MS for the rest.
const SPEECH_END_MS = 1300;
const HOLD_ON_MS = 2200;
const QUICK_END_MS = 800;

// Alarms ("for seven ... thirty") and weather ("... tomorrow") often go on after a pause, so they
// keep the normal pause; their streamed text is still used.
const QUICK_KINDS = new Set(["time", "date", "battery", "timer", "timer-cancel", "toggle", "level", "mute", "open", "stop"]);
const complete = (text) => { const it = text && parse(text); return !!it && it.kind !== "incomplete"; };
// A weather question seen in the streamed text warms My Location and its forecast while the owner is still
// talking, and looks up a place heard so far. Besides the answers themselves (kept 15 minutes, places an
// hour) this opens the HTTPS connections early: a new one to Open-Meteo costs the phone 0.9 to 1.4 s.
let weatherWarm = 0;
const warmPlaces = new Set();
const warmWeather = (it) => {
  if (Date.now() - weatherWarm > 60000) { weatherWarm = Date.now(); warmPlaces.clear(); voiceWeather({ maxWaitMs: 1500 }).catch(() => {}); }
  if (it.place && warmPlaces.size < 4 && !warmPlaces.has(it.place)) { warmPlaces.add(it.place); geocode(it.place).catch(() => {}); }
};
// A question for the brain whose speculative whisper text is a finished question (whisper ends it with "?", and
// the streamed text has no punctuation, so only whisper's judgement counts) ends after a shorter pause: about
// 0.2 s sooner to the answer. Statements and change requests keep the normal pause, since they often go on with
// details ("Make me a snake game ... with a high score"); parsed kinds keep their own rule above.
// Whisper often ends a spoken question with a period instead ("What is the capital of Australia.", measured
// 2026-11-20: 2 of 3 brain questions took the 1300 ms pause). A sentence that ends and opens with a question word
// and a verb ("what is", "how far", "who was") is a finished question too; "what I want is" or "how to" are not.
const QUESTION_END_MS = 900;
const QUESTION_OPEN = /^(?:(?:what|who|where|when|which|why)(?:'s|\s+(?:is|are|was|were|do|does|did|can|could|will|would|should|has|have|time|day|year))|how(?:'s|\s+(?:is|are|was|were|do|does|did|can|could|will|would|should|far|long|many|much|old|big|tall|fast|hot|cold)))\b/i;
const finishedQuestion = (text) => {
  const t = text.trim();
  if (t.split(/\s+/).length < 3) return false;
  return /\?$/.test(t) || (/[.!]$/.test(t) && QUESTION_OPEN.test(t));
};
setHook("assistant", { endMs: (text) => {
  text = dropWake(text, session);   // a wake session's text starts with the wake word (pre-roll)
  const it = text && parse(text);
  if (it?.kind === "weather") warmWeather(it);
  const k = endKind(text, it, QUICK_KINDS);       // a known command is done even when it ends on "on", "that" or "like"
  if (k === "hold") return HOLD_ON_MS;
  if (k === "quick") return QUICK_END_MS;
  if (it) return null;
  return text && finishedQuestion(text) ? QUESTION_END_MS : null;
}, accept: (text) => complete(dropWake(freshOnWake(text, session), session)) });

async function listen(sess, trigger, noSpeechMs = 5000) {
  if (barge && !barge.sp) bargeStop();     // the request's own microphone takes over from the working-state watch
  sess.probing = null;                     // and from a barge probe (its dictation is cancelled and started again below)
  cancelClose(sess);                       // a new listen in a session that was closing keeps it (board #141 item 5)
  if (sess.watchdog) armWatchdog(sess);    // a fresh 60 s for each listen (board #141 item 2)
  sess.ended = null; sess.chimed = false; sess.outcome = null;   // a reused session ends with its own Done or Stopped (#88)
  sess.state = "listening";
  sess.text = "";
  sess.t.listen = Date.now();
  emit({ state: "listening", id: sess.id, trigger, text: "", ...(trigger === "reply" && sess.question ? { reply: sess.question, status: "Waiting for your answer" } : {}),
    // a follow-up listen keeps the answer on the card, still tappable, until the owner speaks or the listen ends (#237)
    ...(trigger === "follow-up" && sess.shown?.a ? { keep: true, reply: sess.shown.a, open: !phoneLocked() } : {}) });
  prepareBrain();   // the OpenCode server and a fresh session are ready by the time the question is asked (#247)
  const opts = { client: "assistant", silenceMs: SPEECH_END_MS, noSpeechMs, maxSeconds: 30, partials: true, stream: true,
    ...(trigger === "wake" ? { preroll: "wake" } : {}) };
  let r = await api("/api/dictation/start", opts);
  // the assistant's own earlier listen still holding the microphone (a stop's cancel not landed yet): cancel it and
  // listen; never someone else's (keyboard voice typing). Board #103: a barge-in right after a stop hit this.
  if (r?.already && r.client === "assistant") { await api("/api/dictation/stop", { cancel: true }); r = await api("/api/dictation/start", opts); }
  if (!r?.ok || r.already) { const error = r?.already ? "Voice typing is using the microphone" : r?.error || "Voice input is not installed"; end(sess, error); return { ok: false, error }; }
  return { ok: true, state: "listening", id: sess.id };
}

// This session's phone-use run is going on (running, or paused by the owner or the lock).
function driving(sess) {
  return (useRun.state === "running" || useRun.state === "paused") && (!useRun.owner || useRun.owner === `voice:${sess.id}`);
}
function onEvent(sess, ev) {
  if (session !== sess) return;
  // Locking (power key, idle timeout, AOD) always ends the session, decided here and not in the
  // overlay page, which may be stuck (issue #500).
  // A phone-use run this session drives is the exception: the lock pauses it ("Paused while locked", agentuse.mjs), and the
  // session and its brain wait for the unlock to go on (owner, 2026-11-18).
  if (ev.type === "lock") { if (driving(sess)) { log("phone locked during phone use: the run pauses, the session waits"); return; } log("session ended early: the phone locked"); stop(); return; }
  if (ev.type === "dictation" && ev.client === "assistant") {
    // the listen a typed reply cancelled (POST /api/assistant/ask {continue}) ends with an idle event: not an answer
    if (ev.state === "idle" && sess.typedAt && Date.now() - sess.typedAt < 5000 && sess.state !== "listening") return;
    if (!bargeWords(sess, ev)) return;
    if (ev.state === "listening" && ev.level !== undefined) emit({ state: "listening", id: sess.id, level: ev.level });
    if (ev.state === "listening" && typeof ev.text === "string" && ev.final === false) { sess.text = dropWake(ev.text, sess); emit({ state: "listening", id: sess.id, text: sess.text }); }
    if (ev.state === "transcribing") { sess.t.transcribing = Date.now(); sess.t.speechEnd = Date.now() - (ev.quietMs ?? 700); emit({ state: "thinking", id: sess.id, text: sess.text }); prefetchDevice(); if (ai.on("context")) prefetchHere(); }
    if (ev.state === "idle" && ev.final) {
      sess.t.final = Date.now();
      sess.source = ev.source;
      sess.heard = { stream: ev.streamText ?? null, whisper: ev.whisperText ?? null, decodeMs: ev.decodeMs ?? null,
        why: ev.why ?? null, audioMs: ev.audioMs ?? null, noise: ev.noise ?? null, prerollMs: ev.prerollMs || 0, noiseOnly: ev.noiseOnly || 0 };
      if (ev.error) return end(sess, ev.error);
      const text = dropWake(freshOnWake(ev.text || "", sess), sess);
      if (!text) { earcon("end"); return end(sess); }
      think(sess, text);
    } else if (ev.state === "idle" && ev.error) end(sess, ev.error);
  }
}

// The wake word itself, when the pre-roll caught its tail ("computer, what's the weather"): taken off the start of a
// wake session's text (assistant-intents.mjs dropWakePhrase).
function dropWake(text, sess) { return sess?.trigger === "wake" ? wakeNames().reduce((t, n) => dropWakePhrase(t, n), text) : text; }
// Each "hey computer" starts a new conversation, also when it is said inside a follow-up listen or over the answer
// (owner, 2026-11-08: the assistant kept context from earlier requests). Follow-ups without the wake phrase keep theirs.
// The text alone misses "computer, what's ..." with no "hey" (board #141 item 7): the spotter's hit counts too, when it
// came in this listen or while the quiet probe listened over a working turn (sess.wakeHit, onWake).
const WAKE_HIT_MS = 15000;
export function freshOnWake(text, sess) {
  if (!sess || (sess.trigger !== "follow-up" && sess.trigger !== "barge")) return text;
  const hit = sess.wakeHit && Date.now() - sess.wakeHit < WAKE_HIT_MS;
  if (hit || wakeNames().some((n) => startsWithWake(text, n))) freshRequest(sess, `the wake ${hit ? "word" : "phrase"} in a ${sess.trigger}`);
  return text;
}
function freshRequest(sess, why) {
  log(`brain: ${why}: a new request, new conversation`);
  newConversation();
  cancelClose(sess);
  sess.trigger = "wake"; sess.follows = 0; sess.wakeHit = 0;
}

async function think(sess, text, speakIt = true) {
  sess.text = text;
  sess.firstText ||= text;     // the voice thread's title
  sess.mute = !speakIt;   // /api/assistant/ask {speak:false}: agent answers are not spoken either
  setState("thinking", { text });
  let reply = null;
  // a request of several steps ("open Weather and check today's weather, then start a 2 minute timer") is the brain's:
  // the parser took its first command and dropped the rest (cu lane battery, 2026-11-17)
  // and the answer to a question the brain asked mid-task is the brain's too ("pick up the keys at 5" is the note's
  // text, not an alarm)
  let intent = multiStep(text) || sess.trigger === "reply" ? null : parse(text);
  try {
    if (phoneLocked() && !lockedOk(intent)) { reply = { say: "Unlock the phone first, then ask again." }; intent = { kind: "locked" }; }
    else {
      if (intent) reply = await doIntent(intent);
      if (!reply) intent = null;   // not something the phone answers by itself after all (an unknown app name): the brain decides
      // Cloud answers off (Settings > About > AI features): only what the phone answers by itself (above).
      if (!reply && session === sess && !ai.on("assistant")) reply = { say: ai.offText("assistant") };
      if (!reply && session === sess) reply = (await askBrain(sess, text)) || (await askFallback(sess, text));
    }
  } catch (e) { reply = { say: `Sorry, that did not work. ${e.message}` }; }
  if (session !== sess || !reply) return reply || { say: "" };
  if (intent?.kind === "stop") { earcon("end"); end(sess); return reply; }
  const kind = intent?.kind || "agent";
  if (reply.speech) {   // a brain answer, already being spoken sentence by sentence
    const r = await reply.speech.result.catch((e) => ({ error: e.message }));
    record(sess, r, kind);
  } else {
    sess.t.brain = Date.now();
    if (intent && NOTE_KINDS.has(intent.kind) && sess.trigger !== "text" && reply.say && !phoneLocked()) noteLocal(text, reply.show || reply.say, sess).catch((e) => log("voice chat note:", e.message));
    sess.replyLog = String(reply.show || reply.say || sess.reply || "").replace(/\s+/g, " ").slice(0, 160);
    // an answer the agent's pill shows (sess.onPill: a quiet phone-use answer) is not shown on this overlay too: both
    // showed the same words, one after the other (2026-11-17, "turn on Night Light")
    if ((reply.say || reply.show || reply.card) && !(sess.onPill && !reply.say && !reply.card)) setState("speaking", { text, reply: reply.show || reply.say, intent: kind, card: reply.card });
    if (!speakIt || !reply.say) record(sess, null, kind);   // /api/assistant/ask {speak:false}: brainMs is the whole answer
    if (speakIt && reply.say) {
      try { record(sess, await say(reply.say), kind); }
      catch (e) { log("tts failed:", e.message); if (session === sess) setState("speaking", { text, reply: reply.show || reply.say, status: "Voice unavailable" }); if (!sess.task) { end(sess, null, 3000); return reply; } }
    }
  }
  if (session !== sess) return reply;
  if (sess.task) {   // the brain started a task: stay up with its live steps, then say how it went
    reply.taskId = sess.task.taskId;
    sess.ack = speakable(sess.reply || reply.show || reply.say || "").slice(0, 300);
    if (speakIt) afterTask(sess).catch((e) => { log("task wait:", e.message); end(sess); });
    return reply;
  }
  // An answer after the brain drove the screen ends the session (owner, 2026-11-17: "make sure it stops computer use
  // when it completes what u asked it to do, instead of going back to voice input"): no follow-up listen, the owner
  // stays on the screen the task ended on.
  // A question back in the middle of a phone-use task listens for the answer instead (sess.asking, askBrain).
  if ((reply.speech || reply.quietDone || sess.asking) && !sess.mute && (!droveScreen(sess) || sess.asking) &&
    followUp(sess, sess.asking ? "reply" : "follow-up")) return reply;
  if (session === sess) end(sess, null, sess.onPill ? 0 : lingerMs(sess.shown?.a));
  return reply;
}
// Several steps in one request: "then", "after that", or "and" followed by a second command verb.
export const multiStep = (text) => /\b(then|after that|afterwards)\b/i.test(String(text || "")) ||
  /(,|\band)\s+(then\s+)?(open|start|set|turn|search|tell|go|play|add|make|create|read|find|look|check|send|write|type|tap)\b/i.test(String(text || ""));
const droveScreen = (sess) => (sess.brainTools || []).some((n) => PHONE_USE_TOOL.test(n));
// The brain's answer ends on a question to the owner ("Which song should I search for?"): its last sentence ends in "?".
export const asksOwner = (text) => /\?["'\u201d)\]]*\s*$/.test(String(text || "").trim());

// Follow-up (issue #205): after a spoken agent answer the microphone stays open for a few
// seconds, so "and tomorrow?" needs no wake word; the Voice chat keeps the context (FOLLOW_MS).
// No speech in FOLLOW_LISTEN_MS ends the session as before. At most FOLLOW_MAX turns in a row.
const FOLLOW_LISTEN_MS = 6000, FOLLOW_MAX = 3;   // 6 s (board #103; was 4)
// the answer to a question the brain asked mid-task: more time to think, and it never counts against FOLLOW_MAX
const REPLY_LISTEN_MS = 12000;
function followUp(sess, trigger = "follow-up") {
  if (trigger === "follow-up" && (cfg.followUp === false || (sess.follows || 0) >= FOLLOW_MAX)) return false;
  sess.follows = (sess.follows || 0) + 1;
  sess.lastTools = sess.brainTools?.length ? [...sess.brainTools] : sess.lastTools || null;
  sess.reply = ""; sess.source = null; sess.route = null; sess.brainTools = []; sess.taskResult = null; sess.heard = null;
  sess.t = { trigger: Date.now() };
  sess.trigger = trigger;
  armWatchdog(sess);
  listen(sess, trigger, trigger === "reply" ? REPLY_LISTEN_MS : FOLLOW_LISTEN_MS).catch(() => end(sess));
  return true;
}

function record(sess, r, kind) {
  const t = sess.t;
  const audioAt = r?.firstMs != null ? t.brain + r.firstMs : null;
  const rec = {
    at: t.trigger, listenAt: t.listen || null, finalAt: t.final || null, audioAt, trigger: sess.trigger, kind, source: sess.source || null, voice: tts?.voice || null,
    toListenMs: t.listen ? t.listen - t.trigger : null,
    silenceMs: t.transcribing && t.speechEnd ? t.transcribing - t.speechEnd : null,
    transcribeMs: t.transcribing && t.final ? t.final - t.transcribing : null,
    brainMs: t.final && t.brain ? t.brain - t.final : null,   // agent: until its first full sentence
    ttsFirstMs: r?.firstMs ?? null,
    agentDoneMs: t.agentDone && t.final ? t.agentDone - t.final : null,   // agent: until its whole answer was in
    agentFirstMs: t.agentFirst && t.final ? t.agentFirst - t.final : null,   // agent: until its first word of text
    route: sess.route || null,   // agent: brain (the voice agent) or task (fallback: a full agent turn)
    tools: sess.brainTools?.length ? [...sess.brainTools] : undefined,   // the brain's tool calls
    task: sess.taskResult || undefined,   // kind task: the task whose result this is
    heard: sess.heard || undefined,   // what each recognizer heard: {stream, whisper (null when it did not run), decodeMs}
    text: sess.text || null,
    reply: sess.replyLog || (sess.reply ? String(sess.reply).replace(/\s+/g, " ").slice(0, 160) : undefined),
    // end of speech: the last voiced frame before the silence that ended dictation
    speechEndToAudioMs: t.speechEnd && audioAt ? audioAt - t.speechEnd : null,
  };
  history.push(rec); if (history.length > 20) history.shift();     // in memory only (GET /api/assistant "last")
  log(JSON.stringify(journalRecord(rec)));
}

// Every session ends: a hard cap, and the screen going off (power key, timeout) stops it.
const SESSION_MAX_MS = 60000;
const BRAIN_QUIET_MS = 90000;            // a brain turn with no tool call and no text for this long has stalled
// One brain turn's hard cap: the same 40 minutes as a phone-use run's own (runs.mjs RUN_MAX_MS). It was 15, which cut
// long phone-use tasks halfway (#37, owner 11/08: runs must never stop halfway).
const BRAIN_MAX_MS = 40 * 60 * 1000;
// A phone-use run that acted this recently keeps a quiet brain's session: the model may think or read a page for
// minutes between two steps (agentuse.mjs RUN_QUIET_MAX_MS holds the run itself just as long).
const RUN_QUIET_MAX_MS = 10 * 60 * 1000;
// The session watchdog's verdict when its time is up: true while something still legitimately runs, so it looks again
// in 5 s. A session waiting on a task (afterTask) sets busyUntil; the brain still working (a tool call or text in the
// last BRAIN_QUIET_MS) keeps it, capped at BRAIN_MAX_MS (2026-11-08: a phone-use run was cut halfway); and a reply
// still playing keeps it (board #141 item 2: a long spoken answer was cut mid-sentence at 60 s).
export function watchdogBusy(sess, now = Date.now(), playing = false, run = useRun) {
  if (sess.busyUntil && now < sess.busyUntil) return true;
  // the owner paused the brain's phone-use run (the pill's Pause): its step waits for Resume, so the brain is quiet but
  // not stalled (#1422)
  if (sess.inBrain && pausedRun() && now - (sess.t?.brainStart || now) < BRAIN_MAX_MS) return true;
  if (sess.inBrain && now - (sess.brainActive || 0) < BRAIN_QUIET_MS && now - (sess.t?.brainStart || now) < BRAIN_MAX_MS) return true;
  // the brain's phone-use run is still going (its last step within RUN_QUIET_MAX_MS): quiet, but not stalled (#37)
  if (sess.inBrain && run?.state === "running" && now - (run.last || 0) < RUN_QUIET_MAX_MS && now - (sess.t?.brainStart || now) < BRAIN_MAX_MS) return true;
  return !!playing;
}
// (Re)arms the watchdog: at the session's start and at each new listen (follow-up, barge, a wake word that reuses the
// session); it was armed once, so the second or third follow-up was cut at 60 s from the first request (#141 item 2).
function armWatchdog(sess) {
  clearTimeout(sess.watchdog);
  const fire = () => {
    if (session !== sess) return;
    if (watchdogBusy(sess, Date.now(), sess.state === "speaking" && !!speaking)) { sess.watchdog = setTimeout(fire, 5000); sess.watchdog.unref?.(); return; }
    log(`session ended early: timeout in state ${sess.state}${sess.inBrain ? ` (brain quiet ${Math.round((Date.now() - (sess.brainActive || 0)) / 1000)} s)` : ""}`);
    sess.outcome = { state: "stopped", why: "It took too long" };
    stop();
  };
  sess.watchdog = setTimeout(fire, SESSION_MAX_MS);
  sess.watchdog.unref?.();
}
function guard(sess) {
  armWatchdog(sess);
  holdScreen(sess);
  try {
    // `echo off > phone-screen` truncates, then writes; inotify merges the two events, so read
    // the file a little after the event, not at it.
    sess.screen = fs.watch(RUN, (_e, f) => {
      if (f !== "phone-screen" || session !== sess) return;
      setTimeout(() => {
        if (session !== sess) return;
        let st = "on"; try { st = fs.readFileSync(path.join(RUN, "phone-screen"), "utf8").trim(); } catch {}
        if ((st === "off" || st === "aod") && !driving(sess)) { log(`session ended early: screen ${st}`); stop(); }
      }, 150);
    });
  } catch {}
}

// The screen timeout (shell/idled.py) must not dim and lock the phone while the assistant is on screen,
// listening, thinking, waiting on a task or speaking: a logind "idle" block inhibitor (who=phone-assistant)
// is held for the whole session, as a video player holds one. idled honors every idle inhibitor except the
// agent turns' own (who=phone-shell). The helper is respawned if it dies while the session lives, and its
// errors are logged (it ran with stdio ignored before, so a failure was invisible). Check with
// `systemd-inhibit --list` while the overlay is up.
function holdScreen(sess) {
  const spawnOne = () => {
    if (session !== sess || sess.unguarded) return;
    let p, err = "";
    try {
      p = spawn("systemd-inhibit", ["--what=idle", "--who=phone-assistant", "--why=Voice assistant is on screen", "--mode=block", "sleep", "infinity"],
        { stdio: ["ignore", "ignore", "pipe"], detached: true });
    } catch (e) { log("idle inhibitor:", e.message); return; }
    sess.inhibit = p;
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => log("idle inhibitor:", e.message));
    p.on("exit", (code, sig) => {
      if (sess.inhibit !== p) return;
      sess.inhibit = null;
      if (session !== sess || sess.unguarded) return;
      log(`idle inhibitor exited (${code ?? sig})${err.trim() ? ": " + err.trim().slice(0, 200) : ""}`);
      if ((sess.inhibitRetries = (sess.inhibitRetries || 0) + 1) <= 3) setTimeout(spawnOne, 300).unref();
    });
  };
  userActivity();
  spawnOne();
}
// Talking to the assistant is using the phone: the screen timeout starts over when a session starts and
// ends (shell/idled.py watches phone-activity), so the screen does not go off moments after an answer.
function userActivity() {
  try { fs.writeFileSync(path.join(RUN, "phone-activity"), String(Date.now())); } catch {}
}
function unguard(sess) {
  if (!sess.unguarded) userActivity();
  sess.unguarded = true;
  clearTimeout(sess.watchdog);
  try { sess.screen?.close(); } catch {}
  sess.screen = null;
  const p = sess.inhibit; sess.inhibit = null;
  try { if (p?.pid) process.kill(-p.pid, "SIGTERM"); } catch { try { p?.kill(); } catch {} }
}

// How a session ends on the overlay (#88): "done" (a check, the done earcon and a tick) when an answer was on the card
// and lingers there, "stopped" with the reason (an error, a watchdog or task-wait timeout) held STOP_SHOW_MS so it can be
// read, or nothing: the owner's own Stop, an empty listen and the pill's quiet answers (delay 0) end silently.
export const STOP_SHOW_MS = 2600;
export function outcomeOf({ error = null, delay = 0, state = "", outcome = null, chimed = false } = {}) {
  if (outcome) return { chime: outcome.state === "stopped" || !chimed, ...outcome, why: outcome.why ? stoppedWhy(outcome.why) : undefined,
    hold: Math.max(delay, outcome.state === "stopped" ? STOP_SHOW_MS : 0) };
  if (error) return { state: "stopped", why: stoppedWhy(error), hold: Math.max(delay, STOP_SHOW_MS), chime: true };
  if (delay > 0 && state === "speaking") return { state: "done", hold: delay, chime: !chimed };
  return null;
}
// "Stopped: <why>" in one short line: the raw error without its trailing stop or a doubled "Stopped".
export function stoppedWhy(error) {
  const w = String(error || "").replace(/\s+/g, " ").trim().replace(/^stopped\b\s*[:\-—]?\s*/i, "").replace(/[.!]+$/, "");
  return w ? w.charAt(0).toUpperCase() + w.slice(1, 140) : "Something went wrong";
}

function end(sess, error, delay = 0) {
  if (session !== sess) return;
  const out = sess.ended ? null : outcomeOf({ error, delay, state: sess.state, outcome: sess.outcome, chimed: sess.chimed });
  sess.outcome = null;
  if (out) {
    // The session's state is left alone (a wake word in the linger still reuses it); a stop closes at once as before
    // and the overlay holds the Stopped line itself for out.hold.
    sess.ended = out.state;
    emit({ state: out.state, id: sess.id, hold: out.hold, ...(out.state === "stopped" ? { error: out.why, status: `Stopped: ${out.why}` } : { status: "Done" }) });
    if (out.chime) earcon(out.state === "done" ? "done" : "end");
    haptic(out.state === "done" ? "tick" : "error");
  }
  const close = () => {
    if (session !== sess) return;
    session = null;
    // a run the session held for an answer nobody gave (sess.asking) ends with it; any run it still owns does too
    endOwned(`voice:${sess.id}`, "voice session ended");
    bargeStop();
    if (sess.probing) { sess.probing = null; api("/api/dictation/stop", { cancel: true }); }   // a barge probe's microphone
    unguard(sess);
    sess.sub?.close();
    for (const t of tasks.values()) if (t.watch === sess && t.watched) { t.watched = null; saveTasks(); }   // nobody waits on it now
    emit({ state: "idle", id: sess.id, ...(error ? { error } : {}) });
    armTtsUnload();
  };
  if (error) log("session ended:", error);
  cancelClose(sess);
  if (delay) scheduleClose(sess, close, delay); else close();
}
// A session's delayed close (end(sess, null, 1200) after a short answer, 3000 after a voice failure). It was a bare
// timer: a wake word in that window reused the session, and the timer then closed it, dropping the request while
// dictation kept the microphone (board #141 item 5). Now it is the session's, and start() and listen() cancel it.
export function scheduleClose(sess, fn, delay) { sess.closing = setTimeout(() => { sess.closing = null; fn(); }, delay); sess.closing.unref?.(); }
export function cancelClose(sess) { if (sess?.closing) { clearTimeout(sess.closing); sess.closing = null; } }

async function stop() {
  const sess = session;
  stopSpeaking();
  if (!sess) return { ok: true, idle: true };
  if (sess.state === "listening" || sess.state === "starting" || sess.probing) api("/api/dictation/stop", { cancel: true });
  sess.probing = null;
  sess.brainAbort?.();
  // A task it started keeps running; its result arrives as a notification (finishTask).
  if (sess.task) sess.task.watch = null;
  for (const t of tasks.values()) if (t.watch === sess) { t.watch = null; t.watched = null; saveTasks(); }
  sess.stopWait?.();
  end(sess);
  return { ok: true };
}

// ---- brain: device actions ----

const pad2 = (n) => String(n).padStart(2, "0");

async function doIntent(it) {
  const now = new Date();
  switch (it.kind) {
    case "stop": return { say: "" };
    case "incomplete": return { say: it.say };
    case "time": return { say: `It's ${sayClock(`${pad2(now.getHours())}:${pad2(now.getMinutes())}`)}.`,
      card: { type: "time", big: fmtTime(now), sub: now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) } };
    case "date": return { say: `It's ${now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}.` };
    case "battery": {
      const b = await api("/api/battery");
      if (!b) return { say: "I can't read the battery right now." };
      const st = b.status === "Charging" ? ", charging" : b.status === "Full" ? ", full" : "";
      return { say: `Battery is at ${b.capacity} percent${st}.`, card: { type: "battery", pct: b.capacity, charging: b.status === "Charging", full: b.status === "Full" } };
    }
    case "weather": {
      // A named place is looked up (Open-Meteo geocoding); without one, My Location from what the phone
      // already knows (shell/weather.mjs voiceWeather: no GPS start, Wi-Fi lookup capped at 1.5 s).
      const w = await voiceWeather({ place: it.place, maxWaitMs: 1500 });
      if (w.error === "not found") return { say: `I couldn't find a place called ${it.place}.` };
      if (w.error === "no location") return { say: "I don't know where the phone is. Turn on Location in Settings, or ask about a place by name." };
      if (w.error) return { say: "I can't get the weather right now. The phone may be offline." };
      return { say: weatherSay(w, it, w.units), card: weatherCard(w, w.units) };
    }
    case "timer": {
      const r = await api("/api/alarms/timer", { seconds: it.seconds, label: "Timer" });
      return r && r.ok !== false ? { say: `Timer set for ${sayDuration(it.seconds)}.`, card: { type: "timer", seconds: it.seconds, label: "Timer" } } : { say: "I couldn't set the timer." };
    }
    case "undo": {
      // The newest agent turn that changed files and is not undone yet, as chat.js "Undo last change", but only a
      // recent one: "undo that" is about what just happened. With no task of its own, a voice undo reached back
      // seven hours to an unrelated change (2026-10-22); an older change is named and left to Settings, History.
      const r = await api("/api/changes");
      const t = (r?.turns || []).filter((x) => !x.undone && x.changes && x.changes.root + x.changes.home > 0).pop();
      if (!t) return { say: "There's nothing to undo." };
      const at = Date.parse(t.created || "") || 0;
      if (Date.now() - at > UNDO_RECENT_MS) {
        const what = turnRequest(t.description);
        return { say: `There's no recent change to undo. The last one was ${sayAgo(at)}${what ? `: ${what}` : ""}. Older changes are in Settings, History.` };
      }
      setState("thinking", { status: "Restoring the snapshot from before that change" });
      const u = await api("/api/undo", { turn: t.id });
      if (u?.ok) { undoPending = null; return { say: "Done. I put it back the way it was." }; }
      // Later changes touched the same files (phone-snap refuses without --force): say so and offer "undo anyway",
      // as the History sheet does, instead of a dead end (issue #40fc0471).
      const conflicts = Array.isArray(u?.conflicts) ? u.conflicts : [];
      if (conflicts.length) {
        undoPending = { turn: t.id, at: Date.now() };
        const n = u.conflict_count || conflicts.length;
        return { say: `A later change touched ${n === 1 ? "one of the same files" : `${n} of the same files`}, so I didn't undo it. Say "undo anyway" to put them back too; that also drops the later edits to ${n === 1 ? "it" : "them"}.` };
      }
      return { say: "I couldn't undo that one. It's in Settings, History." };
    }
    case "undo-force": {
      const p = undoPending;
      undoPending = null;
      if (!p || Date.now() - p.at > UNDO_FORCE_MS) return { say: "There's nothing waiting to be undone. Say \"undo\" first." };
      setState("thinking", { status: "Restoring the snapshot from before that change" });
      const u = await api("/api/undo", { turn: p.turn, force: true });
      return u?.ok ? { say: "Done. I put those files back the way they were." } : { say: "I couldn't undo that one. It's in Settings, History." };
    }
    case "timer-cancel": {
      const a = await api("/api/alarms");
      const ts = a?.timers || [];
      for (const x of ts) await api("/api/alarms/timer/cancel", { id: x.id });
      return { say: ts.length ? (ts.length === 1 ? "Timer cancelled." : `${ts.length} timers cancelled.`) : "There's no timer running." };
    }
    case "alarm": {
      const r = await api("/api/alarms", { time: it.time, label: it.label, on: true });
      return r && r.ok !== false ? { say: `Alarm set for ${sayClock(it.time)}.` } : { say: "I couldn't set the alarm." };
    }
    case "toggle": {
      const route = { flashlight: "/api/controls/flashlight", wifi: "/api/wifi/power", bluetooth: "/api/bluetooth/power", dnd: "/api/notifications/dnd" }[it.what];
      const name = { flashlight: "Flashlight", wifi: "Wi-Fi", bluetooth: "Bluetooth", dnd: "Do Not Disturb" }[it.what];
      const r = await api(route, { on: it.on });
      return r && r.ok !== false ? { say: `${name} is ${it.on ? "on" : "off"}.` } : { say: `I couldn't change ${name}.` };
    }
    case "level": {
      const c = await api("/api/controls");
      const cur = it.what === "brightness" ? c?.brightness : c?.volume?.value;
      let v = it.value ?? Math.round((cur ?? 50) + it.step);
      v = Math.max(it.what === "brightness" ? 1 : 0, Math.min(100, v));
      const r = it.what === "brightness" ? await api("/api/brightness", { value: v }) : await api("/api/controls/volume", { value: v });
      if (it.what === "volume") api("/api/hud", { kind: "volume", value: v });
      else api("/api/hud", { kind: "brightness", value: v });
      return r && r.ok !== false ? { say: `${it.what === "brightness" ? "Brightness" : "Volume"} ${v} percent.` } : { say: `I couldn't change the ${it.what}.` };
    }
    case "mute": {
      const r = await api("/api/controls/mute", { on: it.on });
      return r && r.ok !== false ? { say: it.on ? "" : "Sound is on.", show: it.on ? "Muted" : undefined } : { say: "I couldn't do that." };
    }
    case "call": {
      // A number, or a name from the Phone app's favourites and the contacts (no match: the brain decides).
      let number = it.number, name = "";
      if (!number && it.name) {
        const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
        const fav = ((await api("/api/calls/favorites")) || {}).items || [];
        const con = ((await api("/api/calls/contacts")) || {}).items || [];
        const hit = fav.find((f) => norm(f.name) === norm(it.name)) || con.map((c) => ({ name: c.name, number: c.phones[0]?.number }))
          .find((c) => norm(c.name) === norm(it.name) || norm(c.name).split(" ")[0] === norm(it.name));
        if (!hit || !hit.number) return null;
        number = hit.number; name = hit.name;
      }
      const r = await api("/api/calls/dial", { number, name: name || undefined });
      if (r?.code === "locked") return { say: "Unlock the phone first, then ask again." };
      if (!r || r.ok === false) return { say: r?.error ? `I couldn't call. ${r.error}.` : "I couldn't place the call." };
      return { say: `Calling ${name || String(number).replace(/\D/g, "").split("").join(" ")}.` };
    }
    case "mods": return modsDo(it, api, { locked: phoneLocked() });   // shell/assistant-intents.mjs; voice never gives the owner's OK
    case "websearch": {   // #57: the site's results page, in the browser or the site's web app
      const r = await api("/api/open", { url: it.url });
      if (r?.code === "locked") return { say: "Unlock the phone first, then ask again." };
      return r && r.ok !== false ? { say: `Here are the ${it.name} results for ${it.q}.` } : { say: `I couldn't open ${it.name}.` };
    }
    case "open": {
      const want = it.name.replace(/[^a-z0-9 ]/g, "").trim();
      const builtin = { terminal: "terminal", browser: "browser", "web browser": "browser", files: "files", "file manager": "files" };
      const opened = (r, name) => (r?.code === "locked" ? { say: "Unlock the phone first, then ask again." } : r && r.ok !== false ? { say: `Opening ${name}.` } : { say: `I couldn't open ${name}.` });
      if (builtin[want]) return opened(await api("/api/open", { target: builtin[want] }), want);
      if (want === "settings") return opened(await api("/api/navigate", { view: "settings" }), "Settings");
      const apps = (await api("/api/apps")) || [];
      const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
      const hit = apps.find((a) => norm(a.name) === want) || apps.find((a) => norm(a.name).startsWith(want)) ||
        apps.find((a) => norm(a.name).length > 3 && (norm(a.name).includes(want) || want.includes(norm(a.name))));
      if (!hit) return null;   // not an app name ("show me my notifications", "run uname"): the brain decides
      const r = String(hit.id).startsWith("desktop:") ? await api("/api/open", { desktop: hit.id.slice(8) }) : await api("/api/navigate", { view: "app", app: hit.id });
      return opened(r, hit.name);
    }
  }
  return { say: "" };
}

// ---- brain: the voice agent (one planner for everything parse() does not answer) ----
// shell/agents.mjs voiceAsk: the "voice" agent on the resident OpenCode server, with the phone's tools (MCP
// server shell/mcp/phone-tools.mjs), web search and fetch, thinking off. It answers questions, reads the
// phone with the read tools, acts with the act tools, and hands open-ended changes to phone_task, which
// comes back here as a task (below). Each question carries a context line (time and phone state from
// shell/device.mjs), so plain status questions need no tool round trip.

const FOLLOW_MS = 10 * 60 * 1000, FOLLOW_MAX_MSGS = 24;
// Bounded conversation: a fresh voice session after 10 minutes of quiet, 12 exchanges or 40k tokens of
// context, never an old one that grew (one reused OpenCode session reached 118k tokens and 16 to 24 s
// answers, issue #309).
const CONV_MAX_TURNS = 12, CONV_MAX_TOKENS = 40000;
let conv = null;          // {id, session, at, turns, tokens}
let convSeq = 0;
let spare = null;         // a fresh voice session made while the owner talks: {id}
// An undo (by voice or in Settings > History) makes what the brain knows about the phone stale: after one it
// still said "Snake is already on your Apps grid" for an app the undo had removed, and built nothing (2026-10-22).
onUndo((turn) => { if (conv) { retireConv(); log(`brain conversation reset after the undo of ${turn}`); } });
// An ended conversation's OpenCode session is deleted (board #141 item 10: "Voice" sessions were never deleted and piled
// up in OpenCode's store). A few seconds later, so an abort under way lands first.
const RETIRE_DELAY_MS = 5000;
function retireSession(id) { if (id) setTimeout(() => voiceDelete(id), RETIRE_DELAY_MS).unref?.(); }
function retireConv() { const old = conv; conv = null; retireSession(old?.session); }
// Each request (a wake word, the button, a typed question) starts a new conversation; only its own follow-ups
// and the result of a task it started share one. A conversation kept across requests answered from what it had
// done before: asked to build pong after the owner had deleted it, it said pong was already built (2026-10-22).
// One gate for the voice conversation (board #139 item 2, docs/design/untrusted-text.md): taint from screen, web and
// other people's text; outward calls while tainted need the Confirm sheet or, for the milder ones, a spoken yes.
const gate = createGate({
  confirm: (q) => authConfirm.confirm(q),
  screen: () => lastRead(),
});
// Whether the phone itself is playing something (a spoken yes could come from its speaker then): any MPRIS player playing.
function mediaPlaying() {
  return new Promise((resolve) => {
    let out = "";
    try {
      const p = spawn("playerctl", ["-a", "status"], { stdio: ["ignore", "pipe", "ignore"] });
      const t = setTimeout(() => { try { p.kill(); } catch {} resolve(false); }, 700);
      p.stdout.on("data", (d) => { out += d; });
      p.on("error", () => { clearTimeout(t); resolve(false); });
      p.on("close", () => { clearTimeout(t); resolve(/\bPlaying\b/.test(out)); });
    } catch { resolve(false); }
  });
}

function newConversation() {
  if (conv) log("brain: new request, new conversation");
  retireConv();
  if (session) { session.threadId = null; session.firstText = null; }     // a new request: a new voice thread too
}
const convFresh = () => !!conv && Date.now() - conv.at < FOLLOW_MS && conv.turns < CONV_MAX_TURNS && conv.tokens < CONV_MAX_TOKENS;

// At listen start: the server warm and a session ready, so neither is on the path to the first word.
function prepareBrain() {
  warmOpencode(false);
  // the voice too: a cold Pocket TTS took 1.4 s before the first word of a reply (board #103, 2026-11-07); it loads
  // while the owner is still talking
  ttsWarm().catch?.(() => {});
  voiceWarm(cfg.model || null).then((w) => w && log("brain: provider connection warmed")).catch(() => {});
  if (!convFresh() && !spare) { spare = { id: null }; voiceSession().then((id) => { if (id) spare = { id }; else spare = null; }).catch(() => { spare = null; }); }
}

// The phone state for the context line: read while the owner is still talking (the end of speech starts it).
const CONTEXT_SECTIONS = ["os", "cpu", "battery", "network", "audio", "display", "modes", "apps"];
let devSnap = null;       // {at, p}
function prefetchDevice() {
  if (devSnap && Date.now() - devSnap.at < 4000) return devSnap.p;
  const p = import("./device.mjs").then((d) => d.snapshot(CONTEXT_SECTIONS, { timeoutMs: 700 })).catch(() => null);
  devSnap = { at: Date.now(), p };
  return p;
}
// Where the phone is from what is already known (no GPS, no network); the coarse place in the context line.
const cachedHere = () => import("./location.mjs").then((l) => l.here({ cached: true }).then((h) => h || (l.enabled() ? null : { locationOff: true }))).catch(() => null);
// Started with the device read at the end of speech (board #141 item 9: the context line awaited the device, up to
// 800 ms, and only then the place, up to 300 ms).
let hereSnap = null;      // {at, p}
function prefetchHere() {
  if (hereSnap && Date.now() - hereSnap.at < 4000) return hereSnap.p;
  hereSnap = { at: Date.now(), p: cachedHere() };
  return hereSnap.p;
}
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms).unref())]);
// The CPU temperature as the session found it. Read at the context time it showed the heat of our own
// whisper pass, which had just run on every core: "84 C, quite hot" from a phone at 40 C (2026-10-22).
function readCpuAtStart(sess) {
  import("./device.mjs").then((d) => d.snapshot(["cpu"], { timeoutMs: 500 })).then((s) => { if (s?.cpu) sess.cpu0 = s.cpu; }).catch(() => {});
}
function withCpuAtStart(sess, snap) {
  const c = sess.cpu0;
  if (!snap?.cpu || c?.tempC == null) return snap;
  return { ...snap, cpu: { ...snap.cpu, tempC: c.tempC } };
}

// What shows on the Agents page (issue #501): questions go to the Voice chat, quick device commands
// (time, date, battery, timers, alarms, toggles, volume, open an app) do not, as on iOS and Android.
// Brain answers and local answers to questions (weather) are added as a question and answer pair; tasks
// are agent turns in the same chat.
const NOTE_KINDS = new Set(["weather"]);
// One thread per voice session (board #122): the wake word, its follow-ups and any task it starts, titled with the
// first request and marked via "voice" (the Agents list shows a mic); a fresh "hey <name>" inside a session is a new
// request and starts a new thread. Each user message says how it came: via "voice" (said) or "typed" (the overlay's box,
// /api/assistant/ask). Before 2026-11-08 every request of the last 10 minutes went into one "Voice" chat.
async function voiceThread(agent, sess = session) {
  let t = sess?.threadId ? threads.get(sess.threadId) : null;
  if (t && t.agent !== agent) t = null;
  if (t) return t;
  const r = await api("/api/threads", { agent, background: true });
  const id = r?.thread?.id;
  if (!id) return null;
  threads.patch(id, { title: String(sess?.firstText || sess?.text || "Voice").replace(/\s+/g, " ").trim().slice(0, 60) || "Voice", via: "voice" });
  if (sess) sess.threadId = id;
  cfg.thread = id; cfg.threadAgent = agent; saveCfg();
  return threads.get(id);
}
const viaOf = (sess) => (sess?.trigger === "text" ? "typed" : "voice");
async function noteLocal(question, answer, sess = session) {
  const t = await voiceThread(cfg.agent || settings.agent || "claude", sess);
  if (!t || t.running) return;
  const ts = new Date().toISOString();
  threads.addMessage(t.id, { role: "user", text: `[Voice assistant] The owner asked out loud: "${question}"`, ts, via: viaOf(sess) });
  threads.addMessage(t.id, { role: "assistant", text: answer, ts, ok: true, endedAt: ts });
  threads.touch(t);
  threads.refreshLast(t.id);
  threads.saveMessages(t.id, true);
  threads.save();
  broadcast({ type: "thread", thread: threads.publicThread(t) });
  if (sess) sess.notedQ = question;
}

// A tap on the answer card (#237, owner 2026-11-19: "tap that answer and it opens in Agents app so u can read whole
// thing or continue chatting"). What to do with the session as it stands:
//   {error}        nothing to open (no session, no answer on the card, or a locked phone)
//   {wait: true}   the brain is still writing the answer: its chat entry is written when it ends
//   {note: bool}   go; note says the turn is not in the chat yet (quick answers like the time are never saved on their
//                  own, issue #501) and has to be written first. A task's turns are in the chat already.
// How long the answer stays on the card after it was spoken when no follow-up listen comes (it was 1.2 s, too short to
// read or tap: Coordinator, 2026-11-19): 5 s, plus time to read what is past the first 80 characters, 15 s at most.
export function lingerMs(text) { return Math.min(15000, 5000 + Math.max(0, String(text || "").length - 80) * 40); }
export function openPlan(sess, locked = false) {
  if (!sess || !sess.shown || !sess.shown.a) return { error: "There is no answer to open" };
  if (locked) return { error: "Unlock the phone first" };
  if (sess.inBrain) return { wait: true };
  return { note: sess.shown.intent !== "task" && sess.notedQ !== sess.shown.q };
}
async function openInAgents() {
  const sess = session;
  let plan = openPlan(sess, phoneLocked());
  if (plan.wait) {
    // quiet at once; the answer goes on being written, for at most 12 s more
    stopSpeaking();
    for (let i = 0; i < 120 && session === sess && sess.inBrain; i++) await new Promise((r) => setTimeout(r, 100));
    if (session !== sess) return { ok: false, error: "The answer is gone" };
    plan = openPlan(sess, phoneLocked());
    if (plan.wait) return { ok: false, error: "Still answering, try again in a moment" };
  }
  if (plan.error) return { ok: false, error: plan.error };
  // noteLocal runs unawaited after an answer: let a write in flight land (it is a few file writes)
  if (plan.note) { await new Promise((r) => setTimeout(r, 150)); plan = openPlan(sess, phoneLocked()); }
  if (plan.note) await noteLocal(sess.shown.q, sess.shown.a, sess).catch((e) => log("voice chat note:", e.message));
  const thread = sess.threadId;
  if (!thread || !threads.get(thread)) return { ok: false, error: "Could not save this to a chat" };
  if (session === sess) await stop();
  await api("/api/navigate", { view: "app", app: "agents", thread });
  log("answer card: opened in the Agents app");
  return { ok: true, thread };
}

// Speak whole sentences as the answer streams in (at most three), so the first one plays while the
// model is still writing the rest. sess.reply holds the text so far; pump(final) speaks what is complete.
// Quiet runs (owner, 2026-11-08: "talk less; during a phone-use task say nothing"): a finished sentence waits
// HOLD_MS before it is spoken, so text the model writes just before a tool call ("I'll open YouTube.") is dropped with
// the call, not said; once a phone-use tool runs, nothing more is said until the turn ends, and then only the answer
// (the text after the last tool call). Plain answers still stream, HOLD_MS later.
const SPEAK_HOLD_MS = 200;
const PHONE_USE_TOOL = /^phone_(screen_read|screen_look|screen_act|tap|tap_sequence|type_text|scroll|swipe|navigate|open_url|open_app|key)$/;
// tools that act: after one, the turn is quiet like a phone-use run and ends in needsSpeech's choice (chime or words)
const QUIET_TOOL = /^phone_(screen_read|screen_look|screen_act|tap|tap_sequence|type_text|scroll|swipe|navigate|open_url|open_app|key|phone_task|set_toggle|set_level|timer_set|timer_cancel|alarm_set|alarm_delete|media|notes)$/;
function sentenceSpeaker(sess, text) {
  const MAX = 3;
  const st = { n: 0, sp: null, spP: null, queued: [], finished: false, quiet: false, hold: null };
  st.add = (line) => {
    if (sess.mute) return;
    if (!st.spP) {
      sess.t.brain = Date.now();
      setState("speaking", { text, reply: (sess.reply || "").slice(0, 600), intent: "agent" });
      st.spP = openSpeech().then((x) => {
        st.sp = x;
        // board #141 item 7: "Let me check." has played and the brain still works: back to thinking, which brings back the
        // working-state barge watch (setState); the reply watch did nothing while it was not "speaking"
        x.onIdle = () => {
          if (session !== sess || !sess.inBrain || sess.state !== "speaking" || sess.probing) return;
          const last = sess.brainTools?.[sess.brainTools.length - 1];
          setState("thinking", { text, status: last ? brainToolStatus(last) : "Thinking" });
        };
        for (const q of st.queued) x.add(q); st.queued = []; if (st.finished) x.finish(); return x;
      });
      st.spP.catch(() => {});
    } else if (session === sess && sess.state === "thinking") {
      // the answer after "Let me check.": speaking again, with the reply watch
      setState("speaking", { text, reply: (sess.reply || "").slice(0, 600), intent: "agent" });
      if (st.sp && !sess.probing && speaking === st.sp) bargeStart(sess, st.sp);
    }
    if (st.sp) st.sp.add(line); else st.queued.push(line);
  };
  st.pump = (final) => {
    if (session !== sess) return;
    if (!final) {
      // during the turn: nothing in a quiet run; otherwise a finished sentence is said HOLD_MS later, unless a tool
      // call comes first (toolCall drops it)
      if (st.quiet || st.hold) return;
      st.hold = setTimeout(() => { st.hold = null; if (!st.quiet && !st.finished) st.flush(false); }, SPEAK_HOLD_MS);
      st.hold.unref?.();
      return;
    }
    clearTimeout(st.hold); st.hold = null;
    st.flush(true);
  };
  st.flush = (final) => {
    if (session !== sess) return;
    // While streaming, a sentence counts once text follows it ("3." may be "3.5", "7." may be "7.3.0").
    const parts = sentences(speakable(sess.reply || ""), final);
    while (st.n < Math.min(parts.length, MAX)) st.add(parts[st.n++]);
    if (st.spP && !final) emit({ state: "speaking", id: sess.id, text, reply: (sess.reply || "").slice(0, 600) });
    if (final && st.spP) {
      if (parts.length > MAX) st.add("More is in the chat.");
      st.end();
    }
  };
  st.end = () => { st.finished = true; st.sp?.finish(); };
  // A tool call starts: what the model wrote so far and is not spoken yet was it thinking aloud ("This is a
  // change, so it goes to a task."), not the answer. Drop it; the answer is the text after its last tool call.
  st.toolCall = (name) => {
    clearTimeout(st.hold); st.hold = null;
    if (QUIET_TOOL.test(name || "")) st.quiet = true;
    const r = dropUnsaid(sess.reply, sess.mute ? 0 : st.n);   // st.n stays: those sentences are said, the next one is new
    if (sess.mute) st.n = 0;
    sess.reply = r.keep;
    if (r.dropped) sess.dropped = ((sess.dropped || "") + " " + r.dropped).trim();
  };
  return st;
}

// Voice undo acts on a change from the last hour only (the MCP tool undo_last_change uses the same window).
const UNDO_RECENT_MS = 60 * 60 * 1000;
// A refused voice undo (later changes touched the same files) waits this long for "undo anyway".
const UNDO_FORCE_MS = 2 * 60 * 1000;
let undoPending = null;
// The owner's words from a turn's description ("[Voice assistant task] ... asked by voice ...: \"Make me ...\"").
function turnRequest(desc) {
  const d = String(desc || "");
  const q = /"([^"]{3,})"?/.exec(d);
  return (q ? q[1] : d.replace(/^\[[^\]]*\]\s*/, "")).replace(/\s+/g, " ").trim().slice(0, 80);
}
function sayAgo(at) {
  const m = Math.round((Date.now() - at) / 60000);
  if (m < 120) return `${m} minutes ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} hours ago`;
  return `${Math.round(m / 1440)} days ago`;
}

// The brain thinks for a request that looks like phone use when the config says so (useEffort: "low" | "medium"; null
// keeps thinking off for everything). An answer to its own question (sess.asking) goes on with phone use too.
export function useEffort(text, c = cfg) {
  const e = c.useEffort;
  if (!e || !/^(low|medium|high)$/.test(e) || !text) return null;
  return phoneUseLike(text) || session?.trigger === "reply" ? e : null;
}
// One brain turn. push: a message from the server instead of the owner's words (a task result).
async function askBrain(sess, text, push = null) {
  if (!ai.on("assistant")) return null;
  sess.route = "brain";
  sess.reply = "";
  sess.asking = false;
  sess.onPill = false;
  if (!push) setState("thinking", { text, status: "Thinking" });
  if (!convFresh()) { retireConv(); conv = { id: ++convSeq, session: spare?.id || null, at: Date.now(), turns: 0, tokens: 0 }; spare = null; gate.reset(); }
  // this turn's conversation: an answer that comes back after a newer request started one is not written into that
  // one (board #140 item 5: its session id replaced the newer conversation's)
  const myConv = conv;
  // the gate (voicegate.mjs): the owner's own words name what they asked for and can answer a pending question; a task's
  // result is a coding agent's words, which may carry what it read, so it taints
  if (push) gate.taint("task");
  else gate.ownerSaid(text, { mediaPlaying: await mediaPlaying() });
  const say = sentenceSpeaker(sess, text);
  if (push) say.quiet = true;     // a task's result: decided at the end (a chime when it went as asked)
  // Context off (AI features): the time only, no town, battery, network or open apps.
  const ctx = ai.on("context");
  let msg = push;
  if (!push) {
    // both reads at once, each with its own cap
    const [dev, here] = ctx ? await Promise.all([within(prefetchDevice(), 800), within(prefetchHere(), 300)]) : [];
    msg = `${ctx ? contextLine(withCpuAtStart(sess, dev), new Date(), here) : contextLine(null, new Date(), undefined)}${wantsScreen(text) ? " " + SCREEN_NOTE : ""} ${text}`;
  }
  ai.record({ feature: "assistant", service: await voiceServiceLabel(cfg.model || null, cfg.agent || settings.agent || null),
    what: push ? `A task result: "${ai.preview(push)}"` : `Your question: "${ai.preview(text)}"` + (ctx ? ", with the time, your town, battery, network and open apps" : ", with the time"),
    why: push ? "To tell you how a task went" : sess.trigger === "wake" ? "You asked by voice" : `You asked ${agentName()}` });
  let searched = false;
  sess.brainTools = sess.brainTools || [];
  sess.inBrain = true;
  // Phone use (screen_read, tap, type_text ...: shell/agentuse.mjs) runs many steps: each one keeps the session past its
  // 60 s cap for another 45 s, and the brain gets up to 3 minutes instead of 1.
  const USE_TOOLS = PHONE_USE_TOOL;
  sess.t.brainStart = Date.now();
  sess.brainActive = Date.now();
  const ask = voiceAsk({
    text: msg, session: conv.session, model: cfg.model || null, preferred: cfg.agent || settings.agent || null, timeoutMs: BRAIN_MAX_MS, variant: useEffort(push ? "" : text),
    onText: (d) => {
      sess.brainActive = Date.now();
      if (!sess.t.agentFirst && d.trim()) sess.t.agentFirst = Date.now();
      sess.reply = (sess.reply || "") + d; say.pump(false);
    },
    onTool: (name, st) => {
      sess.brainActive = Date.now();
      if (st.status === "running" || st.status === "pending") {
        if (BRAIN_TAINT.has(name)) gate.taint("web");      // a web search's results reach the brain after this
        if (st.status === "pending" || !sess.brainTools.includes(name)) say.toolCall(name);
        if (!sess.brainTools.includes(name)) sess.brainTools.push(name);
        if (USE_TOOLS.test(name)) sess.busyUntil = Date.now() + 45000;
        if (!say.spP) emit({ state: "thinking", id: sess.id, status: brainToolStatus(name) });
        // A web search takes 3 to 5 s: say so instead of sitting silent (once, before any answer).
        if (!searched && !say.spP && /^(websearch|webfetch)$/.test(name)) { searched = true; say.add("Let me check."); }
      }
    },
    // OpenCode retrying the provider (rate limit, overload) or falling back to a signed-in AI
    onStatus: (st) => {
      if (say.spP || session !== sess) return;
      if (st.fallback) emit({ state: "thinking", id: sess.id, status: "Switching AI service" });
      else if (st.retry != null) emit({ state: "thinking", id: sess.id, status: "Waiting for the AI service" });
    },
  });
  sess.brainAbort = () => ask.abort();
  const r = await ask;
  sess.inBrain = false; sess.brainAbort = null;
  // the brain is done or stopped: a phone-use run it drove ends now, not 60 s later (board #140 item 2); a task it
  // started drives its own. A question back to the owner in the middle of a phone-use task keeps the run (the pill says
  // "Waiting for you") and the session listens for the answer, which goes on with the same task (owner, 2026-11-17: "if
  // it asks u a question before proceeding it just stops before u can reply").
  // No run to hold yet (the brain only opened the app, with read, and asked before its first tap: cu battery Q1 set an
  // alarm from the answer, 2026-11-17): it still listens for the answer and goes on with the same conversation.
  sess.asking = !push && !r.stopped && session === sess && !sess.mute && droveScreen(sess) && asksOwner(sess.reply || r.text) &&
    (holdRun(`voice:${sess.id}`) || useRun.state !== "running");
  if (sess.asking) { sess.question = speakable(sess.reply || r.text || "").slice(0, 300); log("brain: asked the owner mid-task, the run waits for the answer"); }
  else {
    // the answer on the pill when it is not spoken (an action done: a chime; or a typed request with speech off); a
    // spoken one shows on the assistant's own overlay while it is said
    const said = speakable(sess.reply || r.text || "");
    const quiet = !push && session === sess && (sess.mute || (say.quiet && !needsSpeech(text, said)));
    // onPill only when a run with a pill was there to show it (open_app and screen reads alone start none)
    const toPill = !!(quiet && droveScreen(sess) && said);
    sess.onPill = endOwned(`voice:${sess.id}`, "voice answer", toPill ? said : null) && toPill;
  }
  sess.t.agentDone = Date.now();
  sess.brainTrace = r.trace || null;
  if (r.session && conv && conv === myConv) { conv.session = r.session; conv.at = Date.now(); conv.turns++; conv.tokens = r.tokens || conv.tokens; }
  else if (r.session && r.session !== conv?.session) retireSession(r.session);      // its conversation ended while it answered
  if (r.stopped || session !== sess) { say.end(); return { say: "" }; }
  let reply = sess.reply || r.text || "";
  log(`brain: ${r.ok ? "ok" : `${r.code || "error"} (${String(r.error || "").slice(0, 120)})`}, first text ${r.ms?.first ?? "-"} ms, done ${r.ms?.total ?? "-"} ms, tools ${(r.tools || []).join(" ") || "none"}, context ${r.tokens || "?"} tokens`);
  if (!r.ok && !reply.trim()) {
    retireConv();   // a broken session is not continued
    say.end();
    // Only a phone without OpenCode hands the question to a task (the owner's default agent answers it). Offline,
    // a dead sign-in or a silent provider is said at once: a task would hit the same wall a minute later. A task's
    // result (push) falls back to the task's own words.
    if (push || r.code === "not-installed") return null;
    const line = brainFailSay(r.code);
    return { say: line, show: line, failed: r.code || "exit" };
  }
  sess.reply = reply;
  // The prompt's task acknowledgement is a sentence that starts "On it". Said without phone_phone_task, it promises
  // work nothing is doing (seen 2026-10-22: "On it, creating hello.txt", no tool call, no task). The brain is asked
  // once, in the same conversation, to start it; if it still does not, the owner hears that it did not start.
  if (!push && !sess.task && !(r.tools || []).includes("phone_phone_task") && /^\s*on it\b/i.test(reply) && session === sess) {
    log("brain: acknowledged a task without starting one, asking it to start it");
    sess.inBrain = true;     // a task started now belongs to this session (POST /api/assistant/task picks the owner by it)
    const fixAsk = voiceAsk({ text: "[Check] Your reply said you are on it, but you did not call phone_phone_task, so nothing was started. " +
      "Call phone_phone_task now with the complete request. Write no text.", session: (conv === myConv && conv?.session) || r.session, model: cfg.model || null,
      onTool: (name) => { if (!sess.brainTools.includes(name)) sess.brainTools.push(name); } });
    sess.brainAbort = () => fixAsk.abort();
    const fix = await fixAsk.catch((e) => ({ ok: false, error: e.message }));
    sess.inBrain = false; sess.brainAbort = null;
    if (fix.session && conv && conv === myConv) { conv.session = fix.session; conv.at = Date.now(); conv.turns++; }
    log(`brain: task check ${sess.task ? `started ${sess.task.taskId}` : `failed (${fix.error || "no task"})`}`);
    if (!sess.task && session === sess) sess.reply = reply = `${reply.trim()} Sorry, it did not start. Please ask again.`;
  }
  // An action or a phone-use task that went as asked: a chime, no words (the result shows on screen). Questions,
  // questions back to the owner and failures are spoken.
  if (say.quiet && !sess.mute && !needsSpeech(push ? (sess.text || "") : text, speakable(reply))) {
    clearTimeout(say.hold); say.end();
    log(`brain: action done, chime instead of words (${said(speakable(reply))})`);
    if (!push && reply.trim()) noteLocal(text, reply, sess).catch((e) => log("voice chat note:", e.message));
    earcon("done"); sess.chimed = true;   // the Done state at the end plays no second chime (#88)
    return { say: "", show: reply.slice(0, 600), quietDone: true };
  }
  say.pump(true);
  if (!push && reply.trim()) noteLocal(text, reply, sess).catch((e) => log("voice chat note:", e.message));
  if (say.spP) return { speech: { result: say.spP.then((x) => x.result) }, show: reply.slice(0, 600) };
  const s2 = spoken(reply);
  return { say: s2.text + (s2.cut ? " More is in the chat." : ""), show: reply.slice(0, 600) };
}

// ---- tasks: open-ended changes as first-class, long-running jobs ----
// POST /api/assistant/task {request} (the MCP tool phone_task) starts one: a full agent turn through
// POST /api/chat (background, snapshot pair, undoable, the owner's default agent) in the Voice chat, with a
// fresh agent session each time so the context stays small. Its progress (tool calls, text, status) is
// kept as steps and broadcast as `assistant-task` events. A voice session whose brain started the task
// stays up with the glowing edge and the live step ("Writing apps/pingpong/index.html") for up to
// TASK_WAIT_MS; when the task ends its result goes back to the brain, which says the outcome in a
// sentence. Dismissed (tap, lock) or past the wait, the task runs on and its result arrives as a
// notification (and in the brain's context, so "undo that" still works).
const TASK_WAIT_MS = 4 * 60 * 1000;       // the overlay waits this long for a task, then hands it to a notification
// A task with no end after this is reported as failed (the turn itself is not killed). The same 40 minutes as the run
// registry's cap (runs.mjs RUN_MAX_MS) and the brain's (BRAIN_MAX_MS): at 30 it reported a long phone-use task failed
// while its run and the pill still showed it working (#37).
export const TASK_FOLLOW_MS = RUN_MAX_MS;
const TASK_LATE = `no result after ${Math.round(TASK_FOLLOW_MS / 60000)} minutes`;
// How long a running task is still followed (after a restart: what is left of its time, at least a minute).
export const taskFollowLeft = (startedAt, now = Date.now()) => Math.max(60000, startedAt + TASK_FOLLOW_MS - now);
const tasks = new Map();                  // taskId -> task
let taskSeq = 0, taskSub = null;
const publicTask = (t) => ({ taskId: t.taskId, state: t.state, request: t.request, steps: t.steps, ...(t.state !== "running" ? { reply: t.reply } : {}),
  ...(t.error ? { error: t.error } : {}), startedAt: new Date(t.startedAt).toISOString(), endedAt: t.endedAt ? new Date(t.endedAt).toISOString() : null,
  thread: t.thread, turn: t.turn });

// Tasks survive a phone-server restart (the agent turn does too, server.mjs resumeTurn): they are kept in
// assistant/tasks.json, and a running one is followed again at start, or finished from its chat if its
// turn ended meanwhile.
const TASKS_FILE = path.join(DIR, "tasks.json");
let tasksSave = null;
function saveTasks() {
  if (tasksSave) return;
  tasksSave = setTimeout(() => {
    tasksSave = null;
    const list = [...tasks.values()].map(({ watch, waiters, timer, ...t }) => ({ ...t, steps: t.steps.slice(-60) }));
    try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(TASKS_FILE + ".tmp", JSON.stringify(list)); fs.renameSync(TASKS_FILE + ".tmp", TASKS_FILE); }
    catch (e) { log("tasks.json:", e.message); }
  }, 1000);
  tasksSave.unref?.();
}
function loadTasks() {
  for (const t of readJSON(TASKS_FILE, [])) {
    if (!t?.taskId || tasks.has(t.taskId)) continue;
    tasks.set(t.taskId, { ...t, watch: null, waiters: new Set() });
  }
  const running = [...tasks.values()].filter((t) => t.state === "running");
  if (!running.length) return;
  ensureTaskSub();
  const watched = running.filter((t) => t.watched).sort((a, b) => b.startedAt - a.startedAt)[0];
  if (watched) resumeWatch(watched);
  // After the server has resumed its turn (resumeTurn): a task whose chat is no longer running ended meanwhile.
  setTimeout(async () => {
    for (const t of running) {
      if (t.state !== "running") continue;
      const th = t.thread ? await api(`/api/threads/${t.thread}`) : null;
      if (!th?.thread?.running) {
        const m = (th?.messages || []).filter((x) => x.role === "assistant" && (!t.turn || x.turn === t.turn)).pop();
        finishTask(t, m && m.ok !== false && !m.error ? "done" : "error", m?.error?.text || (m ? null : "lost while phone-server restarted"));
      } else { t.timer = setTimeout(() => finishTask(t, "error", TASK_LATE), taskFollowLeft(t.startedAt)); t.timer.unref?.(); }
    }
  }, 8000).unref();
}
setTimeout(loadTasks, 3000).unref();

function taskStep(task, kind, text) {
  text = String(text || "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (!text) return;
  const last = task.steps[task.steps.length - 1];
  if (last && last.kind === kind && last.text === text) return;
  task.steps.push({ at: new Date().toISOString(), kind, text });
  if (task.steps.length > 200) task.steps.splice(0, task.steps.length - 200);
  saveTasks();
  broadcast({ type: "assistant-task", taskId: task.taskId, state: task.state, step: { kind, text } });
  if (task.watch && session === task.watch && kind !== "text") emit({ state: "working", id: task.watch.id, status: text, task: task.taskId });
}

// The Voice chat for a task, with a fresh agent session (the chat keeps the history). A chat that is
// still running a turn is left alone; the task gets a new Voice chat.
async function taskThread(agent, owner = null) {
  let t = await voiceThread(agent, owner);
  if (t?.running) { if (owner) owner.threadId = null; cfg.thread = null; saveCfg(); t = await voiceThread(agent, owner); }
  if (!t) return null;
  t.native = { session: null };
  threads.save();
  return t;
}

async function startTask(request, { owner = null, prompt = null } = {}) {
  const task = { taskId: `task-${Date.now().toString(36)}-${++taskSeq}`, request: String(request).trim().slice(0, 4000), state: "running", steps: [], reply: "",
    error: null, startedAt: Date.now(), endedAt: null, thread: null, turn: null, watch: owner, waiters: new Set(),
    conv: conv?.id || null };    // the brain conversation that started it: its result is noted there only (board #140 item 5)
  tasks.set(task.taskId, task);
  for (const [id, t] of tasks) if (tasks.size > 40 && t.state !== "running") tasks.delete(id);
  // watched (kept in tasks.json): the owner is waiting on this task, so resumeWatch brings the wait back if
  // phone-server restarts meanwhile (afterTask refreshes it, the session's end clears it).
  if (owner) { owner.task = task; owner.busyUntil = Date.now() + TASK_WAIT_MS + 60000; task.watched = { until: task.startedAt + TASK_WAIT_MS, text: owner.text || "", ack: "" }; }
  broadcast({ type: "assistant-task", taskId: task.taskId, state: "running", request: task.request });
  taskStep(task, "status", "Starting");
  ensureTaskSub();
  await taskSub.ready;
  const agent = cfg.agent || settings.agent || "claude";
  const th = await taskThread(agent, owner);
  // A task with no voice session behind it (Search Ask's phone_task) made a thread titled just "Voice"; the Agents
  // list showed "Voice: Voice". Name it after the request instead (#49).
  if (th && th.title === "Voice") threads.patch(th.id, { title: task.request.replace(/\s+/g, " ").trim().slice(0, 60) || "Voice" });
  task.thread = th?.id || null;
  // announced: finishTask speaks the result or sends its own notification, so the shell's "Finished" one is left out.
  // On OpenCode a task runs on the assistant's model (Settings > Assistant, haiku by default), not the chat
  // default: the owner is waiting with the overlay up (the ping pong app took 34 s on haiku, 520 s on
  // deepseek-v4.1-flash, issue #554). Other agents use their own default.
  const model = agent === "opencode" ? { model: voiceModelId(cfg.model) } : {};
  const body = th ? { prompt: prompt || taskPrompt(task.request), thread: th.id, background: true, announced: true, ...model }
    : { prompt: prompt || taskPrompt(task.request), agent, fresh: true, background: true, announced: true, ...model };
  const r = await api("/api/chat", body);
  if (!r?.ok) {
    finishTask(task, "error", r?.code === "not-paired" || r?.code === "not-installed" ? `${agent} isn't set up yet` : r?.error || "could not start the agent");
    return task;
  }
  task.thread = (typeof r.thread === "object" ? r.thread?.id : r.thread) || task.thread;
  if (r.turn) task.turn = r.turn;
  // the task's own request in the thread says how the owner asked (board #122: "Said at 6:41")
  if (task.thread && r.turn) {
    const m = threads.messages(task.thread).find((x) => x.turn === r.turn && x.role === "user");
    if (m) { m.via = viaOf(owner); threads.saveMessages(task.thread, true); }
  }
  if (task.thread && task.thread !== cfg.thread) { cfg.thread = task.thread; cfg.threadAgent = agent; saveCfg(); }
  if (r.queued) taskStep(task, "status", "Waiting for the running task");
  saveTasks();
  task.timer = setTimeout(() => finishTask(task, "error", TASK_LATE), TASK_FOLLOW_MS);
  task.timer.unref?.();
  log(`task ${task.taskId} started: ${said(task.request, 80)} (thread ${task.thread}, turn ${task.turn || "queued"})`);
  return task;
}

// One event stream for all running tasks (closed when none runs).
function ensureTaskSub() {
  if (taskSub) return;
  taskSub = subscribe((ev) => {
    for (const task of tasks.values()) {
      if (task.state !== "running" || !task.thread) continue;
      if (ev.type === "turn" && ev.turn?.thread === task.thread && !task.turn) { task.turn = ev.turn.id; taskStep(task, "status", "Working"); continue; }
      if (ev.thread !== task.thread || (task.turn && ev.id && ev.id !== task.turn)) continue;
      if (ev.type === "tool") taskStep(task, "tool", toolStatus(ev.name, ev.detail));
      else if (ev.type === "text") { task.reply = ev.delta ? task.reply + ev.text : (task.reply ? task.reply + "\n\n" : "") + ev.text; taskStep(task, "text", speakable(task.reply).slice(-160)); }
      else if (ev.type === "status") taskStep(task, "status", ev.text);
      else if (ev.type === "error") { task.error = ev.text; taskStep(task, "error", ev.text); }
      else if (ev.type === "done") finishTask(task, ev.ok ? "done" : "error", ev.ok ? null : task.error || (ev.stopped ? "stopped" : "the agent stopped with an error"));
    }
  });
}

async function finishTask(task, state, error = null) {
  if (task.state !== "running") return;
  clearTimeout(task.timer);
  // The whole answer, as the chat saved it (text events may have been deltas).
  if (task.thread) {
    const t = await api(`/api/threads/${task.thread}`);
    const m = (t?.messages || []).filter((x) => x.role === "assistant" && (!task.turn || x.turn === task.turn)).pop();
    if (m?.text) task.reply = m.text;
    if (!error && state === "error" && m?.error?.text) error = m.error.text;
  }
  task.state = state; task.error = error; task.endedAt = Date.now();
  saveTasks();
  taskStep(task, state === "done" ? "done" : "error", state === "done" ? "Done" : error || "Failed");
  broadcast({ type: "assistant-task", taskId: task.taskId, state, reply: task.reply, ...(error ? { error } : {}) });
  log(`task ${task.taskId} ${state} after ${Math.round((task.endedAt - task.startedAt) / 1000)} s${error ? `: ${error}` : ""}`);
  if (![...tasks.values()].some((t) => t.state === "running") && taskSub) { taskSub.close(); taskSub = null; }
  for (const w of task.waiters) w();
  task.waiters.clear();
  if (!(task.watch && session === task.watch)) taskDoneUnwatched(task).catch((e) => log("task notice:", e.message));
}

// Nobody is listening any more: the result goes to the notification center, and into the brain's context.
// A task the owner stopped (Stop in the search sheet, the Agents app or the pill) is no news: no "That didn't work: Stopped"
// notification (issue #1415). A task already being displayed in the open Search sheet sends no duplicate Done notice (#39 P1).
let taskNoticeSuppressor = null;
export function setTaskNoticeSuppressor(fn) { taskNoticeSuppressor = typeof fn === "function" ? fn : null; }
export const stoppedByOwner = (task) => task?.state === "error" && /^stopped\b/i.test(String(task.error || "").trim());
async function taskDoneUnwatched(task) {
  if (stoppedByOwner(task)) { log(`task ${task.taskId}: stopped by the owner, no notification`); return; }
  if (taskNoticeSuppressor && taskNoticeSuppressor(task.taskId)) {
    log(`task ${task.taskId}: shown in open Search sheet, no duplicate notification`);
    if (convFresh() && conv.session && task.conv && task.conv === conv.id) voiceNote(conv.session, taskResultNote(task, "It was shown in the search sheet")).catch(() => {});
    return;
  }
  const s = spoken(task.reply || "", 200).text;
  // "Done" with what it did, or "Stopped: why" (#88)
  const body = task.state === "done" ? s || "Done." : String(task.request || "").replace(/\s+/g, " ").slice(0, 140) || "The details are in the chat.";
  await api("/api/notifications/send", { title: task.state === "done" ? "Done" : `Stopped: ${stoppedWhy(task.error || "it did not finish")}`.slice(0, 90), body, app: "Agents", icon: "audio-input-microphone" });     // the app is Agents; the assistant's name is in the text (#259)
  // only into the conversation that started it, while it lasts; a newer request's conversation never gets it
  if (convFresh() && conv.session && task.conv && task.conv === conv.id) voiceNote(conv.session, taskResultNote(task, "The owner was not listening; it was sent as a notification")).catch(() => {});
}

// phone-server restarted while the owner watched a task: the session comes back in state "working" (the
// overlay shows the live step again) and says the result as if nothing happened. Only within the overlay's
// wait and with the screen on; otherwise the result arrives as a notification (finishTask).
function resumeWatch(task) {
  const w = task.watched;
  task.watched = null;
  let screen = "on"; try { screen = fs.readFileSync(path.join(RUN, "phone-screen"), "utf8").trim() || "on"; } catch {}
  if (session || !w || Date.now() > w.until || screen !== "on") { saveTasks(); return; }
  reader.pause();                    // Speak Screen waits while the assistant has the floor (#193)
  const sess = session = { id: nextId++, state: "working", trigger: "resume", t: { trigger: Date.now() }, sub: null,
    text: w.text, ack: w.ack, task, busyUntil: w.until + 60000 };
  task.watch = sess;
  guard(sess);
  sess.sub = subscribe((ev) => onEvent(sess, ev));
  log(`task ${task.taskId}: watched again after a restart`);
  afterTask(sess).then((went) => { if (!went) end(sess); }).catch((e) => { log("resume:", e.message); end(sess); });
}

// While a voice session waits on its task: state "working", the live step, a heartbeat for the overlay.
function waitForTask(sess, task) {
  return new Promise((resolve) => {
    if (task.state !== "running") return resolve("done");
    sess.state = "working";
    const show = () => { if (session === sess) emit({ state: "working", id: sess.id, text: sess.text, reply: sess.ack || "", status: task.steps.filter((x) => x.kind !== "text").pop()?.text || "Working on it", task: task.taskId }); };
    show();
    const beat = setInterval(show, 15000);
    let cap = null;
    const fin = (why) => { clearInterval(beat); clearTimeout(cap); task.waiters.delete(done); sess.stopWait = null; resolve(why); };
    const done = () => fin("done");
    cap = setTimeout(() => fin("timeout"), Math.max(5000, task.startedAt + TASK_WAIT_MS - Date.now()));
    task.waiters.add(done);
    sess.stopWait = () => fin("stopped");
  });
}

// After the brain's own answer: if it started a task, stay up until the task ends, then let the brain say
// the outcome. Returns true when the session goes on (it ended or listens again otherwise).
async function afterTask(sess) {
  const task = sess.task;
  if (!task || session !== sess) return false;
  sess.task = null;
  // Kept in tasks.json: phone-server may restart while the owner watches (an agent turn that changed shell
  // code restarts it, as AGENTS.md says), and resumeWatch then brings this wait back.
  task.watched = { until: task.startedAt + TASK_WAIT_MS, text: sess.text || "", ack: sess.ack || "" };
  saveTasks();
  const why = await waitForTask(sess, task);
  task.watched = null;
  saveTasks();
  if (session !== sess) return true;
  if (why === "timeout") {
    task.watch = null;
    sess.busyUntil = Date.now() + 30000;
    const r = await say("This is taking a while. I'll send you a notification when it's done.").catch(() => null);
    record(sess, r, "task");
    sess.outcome = { state: "stopped", why: "Still working. You'll get a notification when it's done" };
    end(sess, null, 800);
    return true;
  }
  sess.busyUntil = Date.now() + 60000;
  sess.t = { trigger: Date.now(), final: Date.now() };
  sess.taskResult = task.taskId;
  const s2 = spoken(task.reply || "Done.");
  // The card keeps the owner's own words (sess.text); task.request is the brain's brief to the agent.
  const reply = (!sess.noBrain && await askBrain(sess, sess.text || task.request, taskResultMessage(task))) ||
    { say: task.state === "done" ? s2.text + (s2.cut ? " More is in the chat." : "") : stoppedByOwner(task) ? "Stopped." : "That didn't work. The details are in the chat.", show: (task.reply || "").slice(0, 600) };
  if (session !== sess) return true;
  if (reply.speech) {
    const r = await reply.speech.result.catch((e) => ({ error: e.message }));
    record(sess, r, "task");
  } else if (reply.say && !sess.mute) {
    setState("speaking", { text: sess.text, reply: reply.show || reply.say, intent: "task" });
    sess.t.brain = Date.now();
    record(sess, await say(reply.say).catch(() => null), "task");
  }
  if (session === sess && !sess.mute && followUp(sess)) return true;
  if (session === sess) end(sess, null, lingerMs(sess.shown?.a));
  return true;
}

// The brain is unreachable (OpenCode not installed or signed in, server down): the whole request becomes a
// task for the owner's default agent, which answers questions too.
const FALLBACK_PROMPT = (q) => `[Voice assistant] The owner asked out loud: "${q}"\n` +
  "Your answer is read aloud by text to speech. Answer in one to three short sentences of plain text: no markdown, lists, code, links or emoji. " +
  "If you changed something on the phone, say what you did in one sentence.";
async function askFallback(sess, text) {
  sess.route = "task";
  sess.noBrain = true;
  setState("thinking", { text, status: "Asking " + (cfg.agent || settings.agent || "the agent") });
  await startTask(text, { owner: sess, prompt: FALLBACK_PROMPT(text) });
  return { say: "", fallback: true };
}

// ---- wake word listener ----

let wake = null;         // {proc, started, phrase}
let plugged = null, screenOn = true, wakeSub = null, screenWatch = null, wakeStats = null;
// A listener that dies (the helper crashed, pw-record found no PipeWire yet at boot) is started again after 5, 15,
// then every 60 s; a run of WAKE_HEALTHY_MS resets the count. It used to stay off for good after an early exit, with
// nothing in Settings to say so. wakeRetry: {fails, at (the next try), reason, timer} while one is due.
export const WAKE_BACKOFF_MS = [5000, 15000, 60000];
const WAKE_HEALTHY_MS = 60 * 1000;
export const wakeRetryDelay = (fails) => WAKE_BACKOFF_MS[Math.min(Math.max(fails, 1), WAKE_BACKOFF_MS.length) - 1];
let wakeRetry = null, wakeFails = 0;

function wakeWanted() {
  if (cfg.wake === "always") return true;
  if (cfg.wake === "charging") return plugged === true;
  if (cfg.wake === "screen") return screenOn;
  // Battery saver (bin/power-profile saver writes phone-saver-on) stops "auto" listening on
  // battery: the listener costs about 2 s of CPU a minute plus the microphone path.
  if (cfg.wake === "auto") return (screenOn && !exists(path.join(RUN, "phone-saver-on"))) || plugged === true;
  return false;
}

// A rename (POST /api/name, shell/name.mjs, in this process) saves settings.json: the listener restarts with the new
// name's keyword lines (applyWake sees a new phrase id). A file watch, not an event connection held open all day.
let nameWatch = null;
function watchName() {
  if (nameWatch) return;
  let last = agentName();
  try {
    nameWatch = fs.watch(STATE_DIR, (_e, f) => {
      if (f !== "settings.json") return;
      setTimeout(() => { const n = agentName(); if (n !== last) { last = n; log(`wake: the phone is now called ${n}`); applyWake(); } }, 150);
    });
    nameWatch.unref?.();
  } catch {}
}

function applyWake() {
  watchName();
  // inputs the mode needs: charger events, the screen state file
  if ((cfg.wake === "charging" || cfg.wake === "auto") && !wakeSub) {
    wakeSub = subscribe((ev) => { if (ev.type === "charger") { plugged = !!ev.plugged; applyWake(); } });
    fs.promises.readFile("/sys/class/power_supply/qcom-battmgr-usb/online", "utf8").then((s) => { plugged = s.trim() === "1"; applyWake(); }).catch(() => {});
  } else if (cfg.wake !== "charging" && cfg.wake !== "auto" && wakeSub) { wakeSub.close(); wakeSub = null; }
  if ((cfg.wake === "screen" || cfg.wake === "auto") && !screenWatch) {
    const read = () => { try { screenOn = !["off", "aod"].includes(fs.readFileSync(path.join(RUN, "phone-screen"), "utf8").trim()); } catch { screenOn = true; } };   // AOD is a locked, dark screen: no listening (#500)
    read();
    try { screenWatch = fs.watch(RUN, (_e, f) => { if (f === "phone-screen" || f === "phone-saver-on") setTimeout(() => { read(); applyWake(); }, 150); }); } catch {}
  } else if (cfg.wake !== "screen" && cfg.wake !== "auto" && screenWatch) { screenWatch.close(); screenWatch = null; }
  const want = wakeWanted() && exists(VOXD) && exists(KWS_MODEL) && !!activePhrase();
  if (want && wake && wake.phrase !== activePhrase().id) stopWake();     // a new phrase, or the owner renamed the phone
  if (!want && wakeRetry) { clearTimeout(wakeRetry.timer); wakeRetry = null; }
  if (want && !wake && !wakeRetry) startWake();   // a retry that is due starts it from its own timer
  else if (!want && wake) stopWake();
}

// The listener ended without stopWake: try again after the next backoff step.
function wakeDied(w, reason) {
  if (wake !== w) return;
  wake = null;
  try { process.kill(-w.mic.pid, "SIGTERM"); } catch {}
  try { process.kill(-w.proc.pid, "SIGTERM"); } catch {}
  w.live.clear();
  wakeFails = Date.now() - w.started >= WAKE_HEALTHY_MS ? 1 : wakeFails + 1;
  const ms = wakeRetryDelay(wakeFails);
  log(`wake listener stopped (${reason}) after ${((Date.now() - w.started) / 1000).toFixed(1)} s, try ${wakeFails}: again in ${ms / 1000} s`);
  if (wakeRetry) clearTimeout(wakeRetry.timer);
  wakeRetry = { fails: wakeFails, at: Date.now() + ms, reason, timer: setTimeout(() => { wakeRetry = null; applyWake(); }, ms) };
  wakeRetry.timer.unref?.();
}

function startWake() {
  const ph = activePhrase();
  const kw = path.join(DIR, "keywords-active.txt");
  fs.writeFileSync(kw, ph.lines.join("\n") + "\n");
  // The helper's energy gate runs the model only while there is sound.
  // KWS_CLIP: at each hit the helper writes the last 2.5 s (tmpfs) for the second check below (verifyWake).
  // The audio passes through here (11-07): the last WAKE_RING_MS are kept, so a wake session's request starts with the
  // wake word itself and nothing said right after it is lost while the request's microphone opens (dictation pre-roll).
  // 40 ms buffers (25 small reads a second while the listener runs: screen on or charging). With 200 ms, the wake side
  // had delivered audio only up to about 200 ms before the request microphone's first data when the bridge stopped,
  // so the word right after "computer" lost its start ("what's" -> "it's"; quiet bench WER 16.4% against 5.5% at 40 ms,
  // 2026-11-07, tmp/media/voice/regress/reland/ab).
  const env = { ...process.env, ...(cfg.verifyWake === false ? {} : { KWS_CLIP: WAKE_CLIP }) };
  const proc = spawn("nice", ["-n", "10", "taskset", "-c", KWS_CPUS, VOXD, "kws", KWS_MODEL, kw, "1", "1"], { stdio: ["pipe", "pipe", "ignore"], env, detached: true });
  const mic = spawn("pw-record", ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16", "--latency", "40ms", "-P", "{ node.name = \"phone-wake\" }", "-"],
    { stdio: ["ignore", "pipe", "ignore"], detached: true });
  const w = wake = { proc, mic, started: Date.now(), phrase: ph.id, hits: 0, ring: [], ringBytes: 0, off: 0, live: new Set() };
  proc.stdin.on("error", () => {});
  // a missing pw-record or helper: an "error" event with no listener would throw in the server
  proc.on("error", (e) => wakeDied(w, `listener: ${e.code || e.message}`));
  mic.on("error", (e) => wakeDied(w, `microphone: ${e.code || e.message}`));
  mic.stdout.on("data", (d) => {
    try { proc.stdin.write(d); } catch {}
    const now = Date.now();
    w.ring.push({ at: now, d, o: w.off }); w.ringBytes += d.length; w.off += d.length;   // o: the chunk's byte offset in the stream
    while (w.ring.length && now - w.ring[0].at > WAKE_RING_MS) w.ringBytes -= w.ring.shift().d.length;
    for (const fn of w.live) fn(d);
  });
  mic.on("exit", (code, sig) => { if (wake === w) w.micEnd = sig || `code ${code}`; try { proc.stdin.end(); } catch {} });
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.stats) wakeStats = { ...o, at: Date.now() };
      if (o.wake) { w.hits++; onWake(o); }
    }
  });
  proc.on("exit", (code, sig) => wakeDied(w, w.micEnd ? `the microphone ended (${w.micEnd})` : `exit ${sig || code}`));
  log("wake listener on:", ph.name);
}

function stopWake() {
  if (wakeRetry) { clearTimeout(wakeRetry.timer); wakeRetry = null; }
  const w = wake; wake = null;
  if (!w) return;
  try { process.kill(-w.mic.pid, "SIGTERM"); } catch {}
  try { process.kill(-w.proc.pid, "SIGTERM"); } catch {}
  w.live.clear();
  log("wake listener off");
}

// Dictation's pre-roll for a wake session (dictation.mjs setPreroll): the ring from WAKE_PREROLL_MS before the hit,
// then the live audio until dictation's own microphone delivers. Nothing when the last hit is older than 3 s.
const WAKE_RING_MS = 3000, WAKE_PREROLL_MS = 2000;
let lastHitAt = 0;
setPreroll(() => {
  const w = wake;
  if (!w || Date.now() - lastHitAt > 3000) return null;
  return { pcm: ringPcm(w.ring, lastHitAt - WAKE_PREROLL_MS), live: (fn) => { w.live.add(fn); return () => w.live.delete(fn); } };
});
// The ring's audio from `from` on, starting on a whole sample. A pipe read can end mid-sample (an odd byte count), so a
// chunk may start at an odd offset in the stream: starting there put every sample one byte off, which reads as full-scale
// noise, and the owner's requests came back empty (2026-11-07 20:2x, reverted in ea8cc6f). Exported for the tests.
export function ringPcm(ring, from) {
  const sel = ring.filter((c) => c.at >= from);
  if (!sel.length) return Buffer.alloc(0);
  const pcm = Buffer.concat(sel.map((c) => c.d));
  return sel[0].o % 2 ? pcm.subarray(1) : pcm;
}

function onWake(o = {}) {
  lastHitAt = Date.now();
  const s = session;
  // board #141 item 7: the wake word inside a follow-up or barge-in listen is a new request now (it used to count only
  // when the text began "hey <name>"); while it thinks, the quiet probe may be what hears the request, so the hit is
  // kept for freshOnWake
  if (s?.state === "listening" && (s.trigger === "follow-up" || s.trigger === "barge")) { freshRequest(s, `the wake word in a ${s.trigger} listen`); return; }
  if (s?.state === "thinking") { s.wakeHit = Date.now(); return; }
  if (s?.state === "listening" || s?.state === "starting") return;
  start("wake");
  if (o.clip && session) verifyWake(session, o.clip);
}

// Second check of a wake (board #37, measured 2026-11-04: on 250 near-miss phrases the spotter woke 9 times, mostly on
// "okay computer", "hey computing", "hey commuter"; whisper on the 2.5 s around each wake kept 1 of 9 with a strict rule).
// whisper base.en on the clip the helper wrote, while the chime plays and the microphone opens (330 to 435 ms). A clip
// whisper hears as a known confusable ends the session quietly before anything is said; no text at all (a quiet, far
// voice) never rejects. Off: config verifyWake:false.
const WAKE_CLIP = path.join(RUN, "phone-wake-clip.raw");
let wakeChecks = { checked: 0, rejected: 0, last: null };
async function verifyWake(sess, clip) {
  let pcm;
  try { pcm = fs.readFileSync(clip); } catch { return; }
  const t0 = Date.now();
  const r = await import("./dictation.mjs").then((d) => d.transcribe(pcm)).catch(() => null);
  wakeChecks.checked++;
  const text = (r?.text || "").trim();
  const nm = agentName();
  const ph = activePhrase();
  const ok = ph?.id.startsWith("phrases:") ? ph.names.some((n) => WP.heardPhrase(text, n)) : ph?.id.startsWith("name:") ? wakeHeardName(nm, text, { lead: !/^computer$/i.test(nm) && !nameAdvice(nm).bare }) : wakeHeard(cfg.phrase, text);
  wakeChecks.last = { at: Date.now(), heard: text.slice(0, 60), ok, ms: Date.now() - t0 };
  if (ok) return;
  wakeChecks.rejected++;
  log(`wake: rejected, heard ${said(text)} (${Date.now() - t0} ms)`);
  // Only while nothing was said yet: a real request that started over the check is never cut.
  if (session === sess && (sess.state === "listening" || sess.state === "starting") && !(sess.text || "").trim()) stop();
}

process.on("exit", () => { try { if (wake) { process.kill(-wake.mic.pid, "SIGKILL"); process.kill(-wake.proc.pid, "SIGKILL"); } } catch {} try { tts?.proc.kill("SIGKILL"); } catch {} });
setTimeout(applyWake, 3000).unref();

// ---- routes ----

// When the session going on now began (0: none). Phone use runs only inside a session the owner started (agentuse.mjs).
export function sessionSince() { return session ? session.t.trigger : 0; }
// The phone-use run owner key of the session going on now (agentuse.mjs ownerOf), null when none.
export function sessionKey() { return session ? `voice:${session.id}` : null; }
export function state() {
  return {
    available: exists(VOXD) && !!voiceId(),
    state: session ? session.state : "idle",
    config: { wake: cfg.wake, phrase: cfg.phrase, voice: voiceId() || null, speed: cfg.speed, agent: cfg.agent, model: cfg.model || null, wakePhrases: cfg.wakePhrases || null, followUp: cfg.followUp !== false, bargeIn: cfg.bargeIn !== false, phoneUse: cfg.phoneUse !== false, debugLog: cfg.debugLog === true, cornerSwipe: cfg.cornerSwipe === true, useEffort: cfg.useEffort || null },
    voices: voicesHere(), phrases: [{ id: "name", name: `Hey ${agentName()} or OK ${agentName()}` }, ...Object.entries(PHRASES).filter(([id]) => id !== "hey_computer").map(([id, p]) => ({ id, name: p.name }))],
    name: agentName(), wakeWords: activePhrase()?.names ? activePhrase().names : activePhrase()?.id.startsWith("name:") ? [`Hey ${agentName()}`, `OK ${agentName()}`, ...(nameAdvice(agentName()).bare ? [agentName()] : [])] : [activePhrase()?.name].filter(Boolean), wakeModes: WAKE_MODES,
    wake: { listening: !!wake, plugged, screenOn, since: wake?.started || null, hits: wake?.hits || 0, stats: wakeStats, checks: wakeChecks,
      retry: wakeRetry ? { fails: wakeRetry.fails, inMs: Math.max(0, wakeRetry.at - Date.now()), reason: wakeRetry.reason } : null },
    tts: tts ? { loaded: true, voice: tts.voice, load: tts.load || null } : { loaded: false },
    last: history.slice(-5),
  };
}

export async function handle(p, method, b, url) {
  if (p === "/api/speak" || p.startsWith("/api/speak/")) return speakRoute(p, method, b || {});
  if (!p.startsWith("/api/assistant")) return undefined;
  if (p === "/api/assistant" && method === "GET") return { ok: true, ...state() };
  if (p === "/api/assistant/tasks" && method === "GET") return { ok: true, tasks: [...tasks.values()].map(publicTask).reverse() };
  if (p === "/api/assistant/wake-check" && method === "GET") return wakeCheck(url?.searchParams?.get("name") ?? agentName());
  if (p === "/api/assistant/wake-test" && method === "POST") return b?.phrase !== undefined ? phraseTest(b) : wakeTest(b || {});
  if (p === "/api/assistant/wake-check" && method === "POST") { const c = WP.checkPhrase(b?.phrase, kwsModel()); return c.error ? { ok: true, usable: false, reason: c.error } : { ok: true, usable: true, ...c, tuning: WP.defaultTuning(c.text) }; }
  if (p === "/api/assistant/wake-tune" && method === "POST") return phraseTune(b || {});
  const tm = /^\/api\/assistant\/task\/([A-Za-z0-9_.:-]{1,100})$/.exec(p);
  if (tm && method === "GET") {
    const task = tasks.get(tm[1]);
    if (!task) return { ok: false, error: "no such task (tasks are kept until phone-server restarts)", code: "not-found" };
    // ?wait=s (at most 25): answer when the task ends or s seconds pass, whichever comes first.
    const wait = Math.min(25, Math.max(0, Number(url?.searchParams?.get("wait")) || 0));
    if (wait && task.state === "running") await new Promise((r) => { const t = setTimeout(r, wait * 1000); task.waiters.add(() => { clearTimeout(t); r(); }); });
    return { ok: true, ...publicTask(task) };
  }
  if (method !== "POST") return { ok: false, error: "use POST" };
  if (p === "/api/assistant/task") {
    if (typeof b.request !== "string" || b.request.trim().length < 3) return { ok: false, error: "request: say what to change" };
    // Started by the brain of the session that is thinking right now: that session stays up for it.
    const owner = session && session.inBrain ? session : null;
    const task = await startTask(b.request, { owner });
    return { ok: task.state !== "error", taskId: task.taskId, state: task.state, ...(task.error ? { error: task.error } : {}) };
  }
  if (p === "/api/assistant/start") return start(typeof b.trigger === "string" ? b.trigger.slice(0, 20) : "button");
  if (p === "/api/assistant/stop") return stop();
  if (p === "/api/assistant/open" && method === "POST") return openInAgents();
  if (p === "/api/assistant/wake") { onWake(); return { ok: true }; }
  // the voice MCP's gate (shell/mcp/phone-tools.mjs callTool, voice role): taint before an answer reaches the brain,
  // and ask before an outward call (board #139 item 2)
  if (p === "/api/assistant/taint" && method === "POST") { gate.taint(typeof b?.by === "string" ? b.by.slice(0, 20) : "tool"); return { ok: true, tainted: true }; }
  if (p === "/api/assistant/gate" && method === "POST") {
    if (typeof b?.tool !== "string") return { ok: false, error: "tool" };
    const r = await gate.check(b.tool, b.args && typeof b.args === "object" ? b.args : {});
    if (!r.ok) log(`gate: ${b.tool} needs the owner (${r.code}; tainted by ${gate.tainted()?.by || "-"})`);
    return { ok: true, allow: r.ok, ...(r.ok ? { by: r.by || "clean" } : { code: r.code, question: r.question }) };
  }
  if (p === "/api/assistant/say") {
    if (typeof b.text !== "string" || !b.text.trim()) return { ok: false, error: "text" };
    try { return { ok: true, ...(await say(b.text.slice(0, 2000))) }; } catch (e) { return { ok: false, error: e.message }; }
  }
  if (p === "/api/assistant/ask") {
    if (typeof b.text !== "string" || !b.text.trim()) return { ok: false, error: "text" };
    // continue: typed words answer the session's open listen (the answer to a question the brain asked mid-task, or a
    // follow-up) in the same conversation and run, as if spoken. Without it (or with nothing listening) a typed
    // question is a new request, as before.
    const s0 = session;
    if (b.continue === true && s0 && s0.state === "listening" && (s0.trigger === "reply" || s0.trigger === "follow-up")) {
      s0.typedAt = Date.now();
      s0.state = "thinking";           // before the cancel: its idle event is then not taken for the end of the listen
      await api("/api/dictation/stop", { cancel: true });
      if (session !== s0) return { ok: false, error: "the session ended" };
      const reply = await think(s0, b.text.slice(0, 500), b.speak !== false);
      return { ...askAnswer(s0, b, reply), continued: true };
    }
    if (session) await stop();
    reader.pause();                    // Speak Screen waits while the assistant has the floor (#193)
    const sess = session = { id: nextId++, state: "thinking", trigger: "text", t: { trigger: Date.now(), final: Date.now() }, sub: null };
    newConversation();
    guard(sess);
    sess.sub = subscribe((ev) => onEvent(sess, ev));
    await sess.sub.ready;
    const reply = await think(sess, b.text.slice(0, 500), b.speak !== false);
    if (b.speak === false) { if (sess.task) sess.task.watch = null; end(sess); }
    return askAnswer(sess, b, reply);
  }
  if (p === "/api/assistant/config") {
    if (WAKE_MODES.includes(b.wake)) cfg.wake = b.wake;
    if (b.phrase === "name" || PHRASES[b.phrase]) cfg.phrase = b.phrase;
    if ("wakePhrases" in b) {                       // #263: the owner's own phrases; null or [] goes back to the name's
      try { kwsPieces ||= loadBpe(path.join(KWS_MODEL, "bpe.model")); } catch {}
      const r = WP.normalize(b.wakePhrases, kwsPieces);
      if (r.error) return { ok: false, error: r.error, text: r.text };
      if (r.list) cfg.wakePhrases = r.list; else delete cfg.wakePhrases;
      // tries of phrases still in the list stay; those of removed phrases go
      for (const k of wakeTries.keys()) if ((cfg.wakePhrases || []).every((p) => p.text.toLowerCase() !== k)) wakeTries.delete(k);
    }
    if (VOICES[b.voice] && voiceOk(VOICES[b.voice])) { cfg.voice = b.voice; cfg.voicePicked = true; if (tts && tts.voice !== b.voice) ttsStop(); }
    if (typeof b.followUp === "boolean") cfg.followUp = b.followUp;
    if (typeof b.bargeIn === "boolean") cfg.bargeIn = b.bargeIn;
    if (typeof b.phoneUse === "boolean") cfg.phoneUse = b.phoneUse;
    if (typeof b.cornerSwipe === "boolean") cfg.cornerSwipe = b.cornerSwipe;   // #179: phone-shell.py's CornerSetting reads it from config.json
    if (typeof b.debugLog === "boolean") { cfg.debugLog = b.debugLog; setDebugText(b.debugLog); }   // the brain's screen tools (docs/AGENT-USE.md); off for A/B runs
    if (Number(b.speed) >= 0.7 && Number(b.speed) <= 1.5) cfg.speed = Math.round(Number(b.speed) * 100) / 100;
    if (b.agent === null || (typeof b.agent === "string" && /^[a-z]{2,20}$/.test(b.agent))) cfg.agent = b.agent;
    if (b.model === null || (typeof b.model === "string" && /^[\w./:@-]{1,80}$/.test(b.model))) cfg.model = b.model;
    if (b.useEffort === null || ["low", "medium", "high"].includes(b.useEffort)) cfg.useEffort = b.useEffort;
    saveCfg();
    applyWake();
    return { ok: true, ...state() };
  }
  return undefined;
}

// POST /api/assistant/ask's answer. tools: the brain's tool calls of this request (a question's follow-up listen resets
// the list, so a reply that asks keeps the calls made before it in toolsAll); asking: it asked the owner and listens.
function askAnswer(sess, b, reply) {
  return { ok: true, intent: parse(b.text)?.kind || "agent", reply: reply?.say ?? "", show: reply?.show ?? speakable(sess.reply || "").slice(0, 600), card: reply?.card,
    ...(reply?.taskId ? { taskId: reply.taskId } : {}), tools: sess.brainTools?.length ? sess.brainTools : sess.lastTools || [], asking: !!sess.asking && session === sess,
    // timing for the phone-use bench: ms from the request to the brain's start, then the brain's own trace
    ...(sess.brainTrace ? { trace: { brainAt: (sess.t.brainStart || 0) - (sess.t.trigger || 0), steps: sess.brainTrace } } : {}) };
}

// Speak Screen routes (#193, shell/speakscreen.mjs). A call ringing or running refuses a start.
async function speakRoute(p, method, b) {
  if (p === "/api/speak" && method === "GET") return { ok: true, ...reader.state() };
  if (method !== "POST") return { ok: false, error: "POST" };
  if (p === "/api/speak/start") {
    if (await callBusy()) return { ok: false, busy: "call", error: "On a call" };
    if (!exists(VOXD) || !voiceId()) return { ok: false, error: "No voice installed" };
    return reader.start();
  }
  if (p === "/api/speak/pause") return reader.pause();
  if (p === "/api/speak/resume") return (await callBusy()) ? { ok: false, busy: "call", ...reader.state() } : reader.resume();
  if (p === "/api/speak/toggle") return reader.state().state === "reading" ? reader.pause() : reader.resume();
  if (p === "/api/speak/skip") return reader.skip(Number(b.by) < 0 ? -1 : 1);
  if (p === "/api/speak/speed") return reader.speed(b.speed);
  if (p === "/api/speak/stop") return reader.stop();
  return { ok: false, error: "unknown" };
}

// Ask from search (shell/ask.mjs, docs/ASK.md): the same device intents, lock rule and untrusted-text gate.
export { doIntent, lockedOk, gate as voiceGate };
