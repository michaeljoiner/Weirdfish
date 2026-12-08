// Offline voice typing: record from the Voice source on request, stop on silence, transcribe with Parakeet
// (phone-sttd, sherpa-onnx) or whisper.cpp (phone-whisperd), return the text. Docs: docs/VOICE.md.
//   GET  /api/dictation                 -> {ok, state, loaded, model, models, text}
//   POST /api/dictation/start {silenceMs?, maxSeconds?, partials?, client?}   start listening
//   POST /api/dictation/stop {cancel?}  stop recording and wait for the final text -> {ok, text}
//   POST /api/dictation/config {model}  choose a model (the file must exist)
//   POST /api/dictation/prewarm {ms?}   load the streaming recognizer now, for a start within ms
// With {stream:true} a streaming recognizer (phone-voxd asr, sherpa-onnx) also hears the audio as
// it comes: live partial text without whisper passes, and a client hook (setHook) can end the
// utterance sooner or take the streamed text as final, skipping whisper.
// Events on /api/events: {type:"dictation", state: loading|listening|transcribing|idle,
//   text?, final?, level?, error?, client?}. Never records without a start call. No network.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { STATE_DIR, HOME, RUN_DIR, ROOT, broadcast, exists, apiHeaders } from "./util.mjs";
import { buildVocab, correct, settingsLabels, loadRank } from "./speechfix.mjs";

const RATE = 16000;
const FRAME = 320;                          // 20 ms
const VOICE_DIR = process.env.DICTATION_DIR || path.join(STATE_DIR, "voice");
const CONFIG = path.join(VOICE_DIR, "config.json");
const IDLE_UNLOAD_MS = Number(process.env.DICTATION_UNLOAD_MS) || 60000;
// SM8475: 4-6 are A710, 7 is the X2. The final model runs on 4-6 and the streaming recognizer alone on 7 (2026-11-17):
// sharing 4-7, a final pass (its decode threads spin on every core) starved the one-thread recognizer, which then ran
// 1 to 1.7 s behind the audio, gave no words for short commands, and the turn waited the 1.5 s no-words grace: end of
// speech to text 3.4 s instead of 0.9 s on 4 of 14 short clips. Parakeet on 3 threads: 249 ms median instead of 216.
const BIG_CORES = process.env.DICTATION_CPUS || "4-6";
const ASR_CPUS = process.env.DICTATION_ASR_CPUS || "7";
const THREADS = Number(process.env.DICTATION_THREADS) || 3;
// Streaming recognizer: the assistant's helper binary and a streaming transducer model.
const ASR_DIR = path.join(STATE_DIR, "assistant");
const ASR_BIN = path.join(ASR_DIR, "bin/phone-voxd");
const ASR_MODELS = ["sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8", "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17"];
const asrModel = () => { if (process.env.DICTATION_ASR_MODEL) return process.env.DICTATION_ASR_MODEL; for (const m of ASR_MODELS) { const d = path.join(ASR_DIR, "models", m); if (exists(d)) return d; } return null; };
const ASR_THREADS = process.env.DICTATION_ASR_THREADS || "1";
const SPEC_MS = 240;      // after this much silence, transcribe what we have (whisper) in case speech is over
// Noise that never goes quiet (a TV, music, a fan) kept "voice" true and a turn ran to its 15 s cap, then whisper got
// 15 s of mostly noise (the owner's "hey computer barely hears me", 2026-11-07). With the streaming recognizer the end
// is also decided by words: when no new words came for STALL_MS while the sound goes on, the turn ends at the last
// words; and sound with no words at all for NOWORDS_MS is noise, not speech (listening goes on, then gives up).
export const STALL_MS = 1500, NOWORDS_MS = 3000;
// The words right after the wake word: a request said without a pause ("hey computer what's the weather") started
// before this microphone opened and lost its first words. The assistant registers a pre-roll source (setPreroll): the
// wake listener's own audio from just before the wake word, then its live audio until this microphone delivers. The
// recognizers hear the whole "hey computer, what's ..." and assistant.mjs takes the wake phrase off the text.
let prerollSource = null;   // () => {pcm: Buffer, live?: (fn(chunk)) => unsubscribe} | null
export function setPreroll(fn) { prerollSource = fn; }
// The last assistant request's audio (tmpfs, overwritten by the next one, gone at a reboot), for diagnosing mishearing.
const LAST_REQUEST = path.join(RUN_DIR, "phone-last-request.raw");
// The last assistant request's audio and the retry's words are kept only with the assistant's debug log on (board #139
// item 4: Settings says audio is never saved); assistant.mjs sets it from its config at start and on change.
let debugText = false;
export function setDebugText(on) {
  debugText = !!on;
  if (!debugText) try { fs.unlinkSync(LAST_REQUEST); } catch {}
}
const hooks = new Map();  // client -> {stream, endMs(text) -> ms|null, accept(text) -> bool}
export function setHook(client, hook) { if (hook) hooks.set(client, hook); else hooks.delete(client); }
const HELPERS = [process.env.DICTATION_HELPER, path.join(VOICE_DIR, "bin/phone-whisperd"), "/usr/local/bin/phone-whisperd"].filter(Boolean);

// The final text's model (2026-11-17, stt lane, port/logs/night/stt.md): NVIDIA Parakeet TDT 0.6B v2 (int8, sherpa-onnx,
// helper phone-sttd) when it is installed, else whisper base.en. On 372 test clips (62 phone requests, 2 voices, quiet,
// pink noise, babble) Parakeet made fewer errors than whisper base.en, most of all in babble, and decodes in less time;
// it also writes punctuation and capitals. A model is a ggml file (whisper, phone-whisperd) or a sherpa-onnx folder
// (phone-sttd); both helpers speak the same protocol. The wake word's second check (assistant.mjs) keeps whisper
// base.en (`transcribe`): its confusable list was measured on whisper's text.
const PARAKEET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";
const WHISPER_DEFAULT = "base.en-q8_0";
const modelFile = (m) => path.join(VOICE_DIR, "models", `ggml-${m}.bin`);
const modelDir = (m) => path.join(VOICE_DIR, "models", m);
const isSherpa = (m) => /^sherpa-onnx-/.test(m) && exists(path.join(modelDir(m), "tokens.txt"));
const modelOk = (m) => isSherpa(m) || exists(modelFile(m));
let model = isSherpa(PARAKEET) ? PARAKEET : WHISPER_DEFAULT;
try { const c = JSON.parse(fs.readFileSync(CONFIG, "utf8")); if (/^[\w.-]+$/.test(c.model || "") && modelOk(c.model)) model = c.model; } catch {}

const listModels = () => { try { return fs.readdirSync(path.join(VOICE_DIR, "models")).map((f) => (/^ggml-(.+)\.bin$/.exec(f) || [])[1] || (isSherpa(f) ? f : null)).filter((m) => m && !/silero/.test(m)); } catch { return []; } };

// A helper for a model: {key, bin, args, env}. DICTATION_MODEL (a file or folder path) overrides the final model.
const STTD = [process.env.DICTATION_STTD, path.join(VOICE_DIR, "bin/phone-sttd")].filter(Boolean);
function specFor(m) {
  const over = m === model ? process.env.DICTATION_MODEL : null;
  const sherpa = over ? !/\.bin$/.test(over) : isSherpa(m);
  if (sherpa) return { key: "final", bin: STTD.find(exists), model: over || modelDir(m), sherpa: true };
  return { key: m === model ? "final" : "whisper", bin: HELPERS.find(exists), model: over || modelFile(m), sherpa: false };
}

// How a session gets its text (board #77). A release image bakes only the assistant's streaming recognizer
// (assistant/bin/phone-voxd + a streaming model, build-rootfs.sh #347); the final-text helpers (voice/bin/phone-sttd,
// phone-whisperd) come from port/voice/build.sh and exist only where someone built them. Without one, every assistant
// listen used to fail at once ("voice helper not installed") and the corner swipe looked like it did nothing. A
// streaming session now runs on the streaming recognizer's text alone; only a session with neither fails.
export function voicePlan(stream) {
  const spec = specFor(model);
  if (spec.bin && exists(spec.model)) return { mode: "full" };
  if (stream && asrModel() && exists(ASR_BIN)) return { mode: "stream-only" };
  if (!spec.bin) return { mode: "none", error: "voice helper not installed (port/voice/build.sh)" };
  return { mode: "none", error: `model file missing: ${path.basename(spec.model)}` };
}

// ---- helper processes (a model stays loaded for IDLE_UNLOAD_MS after the last use) ----

const helpers = new Map();   // key ("final" | "whisper") -> {proc, ready: Promise, pending: Map, buf}
let unloadTimer = null;
let nextId = 1;

function startHelper(spec = specFor(model)) {
  const old = helpers.get(spec.key);
  if (old) return old.ready;
  const bin = spec.bin;
  if (!bin) return Promise.reject(new Error("voice helper not installed (port/voice/build.sh)"));
  const mf = spec.model;
  if (!exists(mf)) return Promise.reject(new Error(`model file missing: ${path.basename(mf)}`));
  const args = [mf, String(THREADS)];
  let cmd = bin;
  if (process.platform === "linux" && exists("/usr/bin/taskset")) { cmd = "/usr/bin/taskset"; args.unshift("-c", BIG_CORES, bin); }
  const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
  const h = { proc, pending: new Map(), buf: "", ready: null, key: spec.key, sherpa: spec.sherpa };
  h.ready = new Promise((resolve, reject) => { h.onReady = resolve; h.onFail = reject; });
  h.ready.catch(() => {});
  proc.stdout.on("data", (d) => {
    h.buf += d;
    let i;
    while ((i = h.buf.indexOf("\n")) >= 0) {
      const line = h.buf.slice(0, i); h.buf = h.buf.slice(i + 1);
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.ready) h.onReady(o);
      else if (o.error) h.onFail(new Error(o.error));
      else if (h.pending.has(o.id)) { h.pending.get(o.id)(o); h.pending.delete(o.id); }
    }
  });
  const die = () => {
    h.onFail(new Error("voice helper exited"));
    for (const f of h.pending.values()) f({ text: "", ms: 0, failed: true });
    h.pending.clear();
    if (helpers.get(h.key) === h) helpers.delete(h.key);
  };
  proc.on("exit", die);
  proc.on("error", die);
  proc.stdin.on("error", () => {});
  helpers.set(spec.key, h);
  return h.ready;
}

function stopHelper() {
  clearTimeout(unloadTimer); unloadTimer = null;
  fixer = null;
  for (const h of helpers.values()) {
    try { h.proc.stdin.write("Q\n"); h.proc.stdin.end(); } catch {}
    setTimeout(() => { try { h.proc.kill("SIGKILL"); } catch {} }, 1500).unref();
  }
  helpers.clear();
}

// A whisper pass that loops ("build build build ...") runs to whisper's token limit: tens of seconds of
// four big cores on a hot phone, and every later request waits behind it. Once its answer is no longer
// wanted the helper is killed outright (it reads no input while decoding) and loads again on next use.
function killHelper(why) {
  const h = helpers.get("final");
  if (!h) return;
  helpers.delete("final");
  console.log(`dictation: speech-to-text helper killed (${why})`);
  try { h.proc.kill("SIGKILL"); } catch {}
}

// Parakeet holds about 1 GB while loaded (whisper base.en 131 MB), so it goes after 30 s: enough for follow-ups and a
// few voice typing turns in a row, short enough not to sit on memory (a load is 2.5 to 4.4 s, run while you talk).
function armUnload() {
  clearTimeout(unloadTimer);
  unloadTimer = setTimeout(() => { if (!session) stopHelper(); }, isSherpa(model) ? Math.min(IDLE_UNLOAD_MS, 30000) : IDLE_UNLOAD_MS);
  unloadTimer.unref?.();
}

// Whisper's encoder context (audio_ctx) for a clip. phone-whisperd sizes it to the clip by default
// (50 per second plus 64, at least 128), which makes short clips fast but is what makes whisper loop:
// measured 2026-10-22 on 12 TTS clips of 1.8 to 4.5 s through the helper, the default looped on
// "Turn off do not disturb" (220 words), cut "Cancel the timer" to "cancel" and heard "Disturge"; at 384
// all 12 were word for word right, at 330 to 435 ms instead of 150 to 230 (base.en q8_0, 4 big cores).
// That still fits in the speculative pass (it starts after 240 ms of silence, the turn ends at 700).
// Longer clips (over 6.4 s) get the helper's own size, which is larger. phone-sttd ignores it.
export const MIN_AUDIO_CTX = 384;
export const audioCtx = (samples) => (samples / RATE * 50 + 64 >= MIN_AUDIO_CTX ? 0 : MIN_AUDIO_CTX);

function request(spec, pcm) {
  return startHelper(spec).then(() => new Promise((resolve) => {
    const id = nextId++;
    const h = helpers.get(spec.key);
    if (!h) return resolve({ text: "", ms: 0, failed: true });
    h.pending.set(id, resolve);
    try { h.proc.stdin.write(`T ${id} ${pcm.length / 2} ${audioCtx(pcm.length / 2)}\n`); h.proc.stdin.write(pcm); }
    catch { h.pending.delete(id); resolve({ text: "", ms: 0, failed: true }); }
  }));
}

// The final text: 16 kHz mono int16 samples (Buffer) -> {text, ms}, with the configured model.
function transcribeFinal(pcm) { return request(specFor(model), pcm).then((r) => (r.text ? { ...r, text: tidy(r.text) } : r)); }

// Whisper base.en (or the configured whisper model): the wake word's second check (assistant.mjs) reads whisper's text.
export function transcribe(pcm) {
  return request(isSherpa(model) ? specFor(WHISPER_DEFAULT) : specFor(model), pcm);
}

// ---- name biasing (issue #1431, shell/speechfix.mjs) ----
// The final text's near misses snap to the phone's own words: installed apps, contacts, Settings names, phone words.
// The vocabulary is built when a turn starts (apps and contacts over the API, the keyboard's word list from disk),
// kept 5 minutes for the next turns, and dropped with the speech model, so nothing is held while idle.
// Off with DICTATION_FIX=0 or {"fix": false} in voice/config.json. DICTATION_VOCAB=FILE ({apps, contacts}) replaces
// the API lists (tests: port/voice/test/stt-vocab.json).
const WORDS_FILES = [process.env.DICTATION_WORDS, "/usr/local/lib/phone-osk/data/en.words", path.join(ROOT, "../keyboard/data/en.words")].filter(Boolean);
const fixOn = () => { if (process.env.DICTATION_FIX === "0") return false; try { return JSON.parse(fs.readFileSync(CONFIG, "utf8")).fix !== false; } catch { return true; } };
let fixer = null;         // {vocab, rank, at} | null
let fixLoading = null;
function loadFixer() {
  if (!fixOn()) return null;
  if (fixer && Date.now() - fixer.at < 300000) return null;
  if (fixLoading) return fixLoading;
  const base = process.env.PHONE_API || "http://127.0.0.1:7777";
  const get = (p) => fetch(base + p, { headers: apiHeaders(), signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
  fixLoading = (async () => {
    let apps = [], contacts = [];
    if (process.env.DICTATION_VOCAB) {
      try { ({ apps = [], contacts = [] } = JSON.parse(fs.readFileSync(process.env.DICTATION_VOCAB, "utf8"))); } catch {}
    } else {
      const [a, c] = await Promise.all([get("/api/apps"), get("/api/contacts")]);
      apps = (Array.isArray(a) ? a : []).map((x) => x?.name).filter((n) => typeof n === "string");
      contacts = (Array.isArray(c?.items) ? c.items : []).map((x) => ({ name: x.name, first: x.first, last: x.last }));
    }
    let rank = fixer?.rank;
    if (!rank) for (const f of WORDS_FILES) { try { rank = loadRank(await fs.promises.readFile(f, "utf8")); break; } catch {} }
    let settings = [];
    try { settings = settingsLabels(await fs.promises.readFile(path.join(ROOT, "shell/ui/settings-index.js"), "utf8")); } catch {}
    rank = rank || (() => Infinity);
    fixer = { vocab: buildVocab({ apps, contacts, settings, rank }), rank, at: Date.now() };
  })().catch((e) => console.error(`dictation: vocabulary failed: ${e.message}`)).finally(() => { fixLoading = null; });
  return fixLoading;
}
// -> {text, fixes}; fixes counts the words changed (names are logged only with the assistant's debug log on).
function fixText(text) {
  if (!text || !fixer || !fixOn()) return { text, fixes: 0 };
  const r = correct(text, fixer.vocab, { rank: fixer.rank });
  if (r.changes.length && debugText) console.log(`dictation: fixed ${JSON.stringify(r.changes)}`);
  return { text: r.text, fixes: r.changes.length };
}

// ---- recording session ----

let session = null;
let lastText = "";

// Record from the echo-cancelled voice source (PipeWire "phone-voice", /etc/pipewire/pipewire.conf.d/
// 60-phone-voice.conf): it removes what the speaker plays (about 20 dB, so the assistant's own voice or music
// does not end up in the transcript) and costs nothing while nobody records. When the node is missing,
// WirePlumber links the stream to the default source instead (checked 2026-11-01 with an unknown target:
// linked to the Mic, real audio). DICTATION_TARGET="" always uses the default source.
const TARGET = process.env.DICTATION_TARGET ?? "phone-voice";
const SOURCES = () => {
  if (process.env.DICTATION_SOURCE_CMD) return [["sh", ["-c", process.env.DICTATION_SOURCE_CMD]]];
  return [
    // --raw: without it pw-record writes a container to the pipe, a Sun AU header and big-endian samples, which read
    // as full-scale noise here; every request and voice typing came back empty or invented (2026-11-07, see headerKind).
    ["pw-record", [...(TARGET ? ["--target", TARGET] : []), "--rate", String(RATE), "--channels", "1", "--format", "s16", "--latency", "20ms", "--raw", "-"]],
    ["parec", ["--format=s16le", `--rate=${RATE}`, "--channels=1", "--latency-msec=20"]],
  ];
};

function emit(ev) { broadcast({ type: "dictation", ...ev }); }

function notify(on) {
  // A visible sign that the microphone is open (the keyboard shows its own mic state too).
  const base = process.env.PHONE_API || "http://127.0.0.1:7777";
  const post = (p, b) => fetch(base + p, { method: "POST", headers: apiHeaders({ "content-type": "application/json" }), body: JSON.stringify(b), signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => null);
  if (on) {
    post("/api/notifications/send", { title: "Listening", body: "Voice typing is using the microphone", app: "Dictation", tag: "dictation", urgency: "low", resident: true, silent: true, icon: "audio-input-microphone" })
      .then((r) => { if (session && r?.id) session.nid = r.id; else if (r?.id) post("/api/notifications/close", { id: r.id }); });
  } else if (session?.nid) post("/api/notifications/close", { id: session.nid });
}

function rms(buf, off) {
  let s = 0;
  for (let i = 0; i < FRAME; i++) { const v = buf.readInt16LE(off + i * 2); s += v * v; }
  return Math.sqrt(s / FRAME) / 32768;
}

async function start(b) {
  if (session) return { ok: true, already: true, state: session.state, client: session.opts?.client || null };
  const sess = session = {
    state: "loading", opts: {
      silenceMs: clamp(b.silenceMs, 400, 4000, 1100),
      maxSeconds: clamp(b.maxSeconds, 2, 60, 30),
      noSpeechMs: clamp(b.noSpeechMs, 1000, 15000, 7000),
      partials: b.partials !== false,
      client: typeof b.client === "string" ? b.client.slice(0, 40) : undefined,
      stream: b.stream === true,
    },
    chunks: [], bytes: 0, carry: Buffer.alloc(0), frames: 0,
    speechStart: -1, lastVoice: -1, run: 0, noise: 0.0015, pendingFinal: null,
    partialBusy: false, partialAt: 0, ended: false, proc: null, nid: null, srcIdx: 0,
    asr: null, streamText: "", endMs: null, spec: null, t0: Date.now(),
  };
  sess.hook = hooks.get(sess.opts.client) || null;
  if (sess.opts.stream) startAsr(sess);
  loadFixer();
  if (b.preroll === "wake" && sess.opts.client === "assistant" && prerollSource) {
    try {
      const p = prerollSource();
      if (p?.pcm?.length) {
        pushFrames(sess, p.pcm);
        sess.prerollMs = Math.round(p.pcm.length / 2 / RATE * 1000);
        // until this microphone's first audio, the wake listener's live audio fills the gap
        if (p.live) sess.bridge = p.live((chunk) => { if (session === sess && !sess.ended && !sess.gotData) { pushFrames(sess, chunk); sess.prerollMs += Math.round(chunk.length / 2 / RATE * 1000); } });
      }
    } catch {}
  }
  clearTimeout(unloadTimer);
  emit({ state: "loading", client: sess.opts.client });
  notify(true);
  // Load the model while the microphone is already recording, so the first words are not lost. With no final-text
  // helper installed, a streaming session runs on the streaming recognizer alone (voicePlan, board #77).
  const plan = voicePlan(!!sess.asr);
  sess.streamOnly = plan.mode === "stream-only";
  if (sess.streamOnly) console.error("dictation: no final-text helper installed; using the streaming recognizer's text");
  const ready = sess.streamOnly ? Promise.resolve() : startHelper();
  ready.catch((e) => fail(sess, e.message));
  if (!openSource(sess)) return { ok: false, error: "no audio source" };
  sess.state = "listening";
  // the failure is handled just above; this branch must not leave a second, unhandled rejection (journal, #77)
  ready.then(() => { if (session === sess && !sess.ended) emit({ state: "listening", client: sess.opts.client }); }, () => {});
  emit({ state: "listening", client: sess.opts.client });
  return { ok: true, state: "listening" };
}

// ---- streaming recognizer (one process per session, exits at the end of input) ----

// A recognizer process loads its model in 0.8 to 1.1 s. POST /api/dictation/prewarm (the keyboard
// calls it when it shows) starts one that waits, blocked on its input (no CPU), for a session to
// take it; it is killed if nobody does within the given time (default 30 s, at most 60 s).
let spare = null;   // {a, timer}

function spawnAsr() {
  const model = asrModel();
  if (!model || !exists(ASR_BIN)) return null;
  let proc;
  // Blank penalty 1.5: the model emits its first word about 0.13 s sooner (0.99 -> 0.86 s after speech starts,
  // 16 clips) with the same words (issue #254). Older phone-voxd builds ignore it.
  const env = { ...process.env, VOXD_ASR_BLANK: process.env.DICTATION_ASR_BLANK || "1.5" };
  try { proc = spawn("/usr/bin/taskset", ["-c", ASR_CPUS, ASR_BIN, "asr", model, ASR_THREADS], { stdio: ["pipe", "pipe", "ignore"], env }); } catch { return null; }
  const a = { proc, buf: "", final: null, ready: false, sess: null };
  a.done = new Promise((resolve) => { a.resolve = resolve; });
  proc.stdin.on("error", () => {});
  proc.stdout.on("data", (d) => {
    a.buf += d;
    let i;
    while ((i = a.buf.indexOf("\n")) >= 0) {
      const line = a.buf.slice(0, i); a.buf = a.buf.slice(i + 1);
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.ready) { a.ready = true; a.loadMs = o.load_ms; a.readyAt = Date.now(); }
      else if (typeof o.at === "number") a.at = o.at;
      else if (typeof o.partial === "string") { a.at = o.t; if (a.sess) onStream(a.sess, o.partial.trim()); }
      else if (typeof o.final === "string") { a.final = o; a.resolve(o); }
    }
  });
  const gone = () => { a.resolve(a.final || null); if (spare?.a === a) { clearTimeout(spare.timer); spare = null; } };
  proc.on("exit", gone); proc.on("error", gone);
  return a;
}

export function prewarm(ms) {
  if (spare) { clearTimeout(spare.timer); }
  else { const a = spawnAsr(); if (!a) return false; spare = { a }; }
  const sp = spare;
  sp.timer = setTimeout(() => { if (spare === sp) { spare = null; try { sp.a.proc.kill(); } catch {} } }, ms);
  sp.timer.unref?.();
  return true;
}

function startAsr(sess) {
  let a = null;
  if (spare && spare.a.proc.exitCode === null) { a = spare.a; clearTimeout(spare.timer); }
  spare = null;
  a = a || spawnAsr();
  if (!a) return;
  a.sess = sess;
  sess.asr = a;
}

function onStream(sess, text) {
  if (session !== sess || sess.ended || !text || text === sess.streamText) return;
  sess.streamText = text;
  sess.textFrame = sess.frames;
  sess.endMs = sess.hook?.endMs ? sess.hook.endMs(text) : null;
  if (sess.opts.partials) emit({ state: "listening", text, final: false, stream: true, client: sess.opts.client });
}

// End of input: the recognizer flushes and prints its final text (about 20 to 80 ms).
async function endAsr(sess) {
  const a = sess.asr;
  if (!a) return null;
  try { a.proc.stdin.end(); } catch {}
  const t = setTimeout(() => { try { a.proc.kill(); } catch {} }, 600);
  const o = await a.done;
  clearTimeout(t);
  return o;
}

function clamp(v, lo, hi, d) { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; }

function openSource(sess) {
  const srcs = SOURCES();
  if (sess.srcIdx >= srcs.length) { fail(sess, "microphone not available"); return false; }
  const [cmd, args] = srcs[sess.srcIdx];
  let proc;
  try { proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] }); } catch { sess.srcIdx++; return openSource(sess); }
  sess.proc = proc; sess.gotData = false; sess.header = process.env.DICTATION_SOURCE_CMD ? false : null;
  proc.on("error", () => { if (session === sess && !sess.gotData) { sess.srcIdx++; openSource(sess); } });
  proc.on("exit", () => {
    if (session !== sess || sess.ended) return;
    if (!sess.gotData) { sess.srcIdx++; openSource(sess); } else finish(sess, "source");
  });
  proc.stdout.on("data", (d) => feed(sess, d, proc));
  return true;
}

// A container header at the start of a recorder's output: "wav" (little-endian PCM after 44 bytes), "au", "aiff",
// "flac", "ogg" (not PCM we can read as s16le), or null for raw audio. Exported for the tests.
export function headerKind(d) {
  const m = d.length >= 4 ? d.toString("latin1", 0, 4) : "";
  return m === "RIFF" ? "wav" : m === ".snd" || m === "dns." ? "au" : m === "FORM" ? "aiff" : m === "fLaC" ? "flac" : m === "OggS" ? "ogg" : null;
}

function feed(sess, d, proc) {
  if (session !== sess || sess.ended || (proc && proc !== sess.proc)) return;
  if (sess.header === null) {
    sess.header = true;
    const kind = headerKind(d);
    if (kind === "wav" && d.length >= 44) d = d.subarray(44);
    else if (kind) {
      // Never read a container as raw samples (byte-swapped noise, invented transcripts): the next source instead.
      console.error(`dictation: THE MICROPHONE RECORDER SENT A ${kind.toUpperCase()} HEADER, NOT RAW PCM; trying the next source`);
      sess.gotData = false;
      try { sess.proc?.kill(); } catch {}
      return;
    }
  }
  // this microphone's first audio: the wake bridge stops, and a partial sample the pre-roll left is dropped
  if (!sess.gotData && sess.bridge) { try { sess.bridge(); } catch {} sess.bridge = null; }
  if (!sess.gotData) { sess.carry = evenCarry(sess.carry); sess.micFrom = sess.chunks.length; }
  sess.gotData = true;
  pushFrames(sess, d);
}

// A partial sample left by the pre-roll (the wake stream's pipe reads can end on an odd byte) is dropped before this
// microphone's audio follows, or every later sample is one byte off (full-scale noise, empty transcripts; 2026-11-07).
export function evenCarry(carry) { return carry.length % 2 ? carry.subarray(0, carry.length - 1) : carry; }

function pushFrames(sess, d) {
  let buf = sess.carry.length ? Buffer.concat([sess.carry, d]) : d;
  let off = 0;
  while (buf.length - off >= FRAME * 2) {
    frame(sess, buf, off);
    const fr = Buffer.from(buf.subarray(off, off + FRAME * 2));
    sess.chunks.push(fr);
    if (sess.asr && !sess.ended) { try { sess.asr.proc.stdin.write(fr); } catch {} }
    off += FRAME * 2;
  }
  sess.carry = Buffer.from(buf.subarray(off));
}

function frame(sess, buf, off) {
  const o = sess.opts, n = sess.frames++;
  const e = rms(buf, off);
  // Speech must be about 10 dB over the running noise floor. The absolute floor was 0.012 when
  // the mic gain (ADC1 Volume) was 0; at 16 a quiet room reads about 0.002 RMS and speech from
  // the speaker 0.006 (2026-10-16), so 0.012 never let speech through.
  const thr = Math.max(sess.noise * 3.2, 0.004);
  const voiced = e > thr;
  if (!voiced) sess.noise = sess.noise * 0.98 + Math.min(e, 0.05) * 0.02;
  if (n % 10 === 0) emit({ state: "listening", level: Math.min(1, e * 12), client: o.client });
  sess.run = voiced ? sess.run + 1 : 0;
  if (voiced) {
    // sound coming back after a pause (200 ms or more): the words-stopped clock starts again from here
    if (sess.lastVoice >= 0 && n - sess.lastVoice > 10) sess.resumed = n;
    sess.lastVoice = n;
    if (sess.speechStart < 0 && sess.run >= 4) sess.speechStart = Math.max(0, n - 4 - 15);   // 300 ms pre-roll
  }
  const ms = (x) => x * 20;
  if (sess.speechStart >= 0) {
    const quiet = ms(n - sess.lastVoice);
    if (sess.asr?.ready && voiced) {
      // The sound goes on but the words stopped: end at the last words (the recognizer runs about 0.3 s behind).
      // Counted from the later of the last new words and the end of the last pause: after "Open YouTube and", a pause,
      // then "search for ...", the first sound after the pause came before its words (the recognizer is behind) and
      // the turn ended on "Open YouTube and" (2026-11-08 pause test).
      if (sess.streamText && sess.textFrame != null && ms(n - Math.max(sess.textFrame, sess.resumed ?? -1)) >= STALL_MS && ms(n - sess.speechStart) > 2000) {
        sess.lastVoice = Math.min(sess.lastVoice, sess.textFrame + 10);
        return finish(sess, "words stopped");
      }
      // Sound with no words for a while: noise. Forget it and keep listening (no-speech ends the session later).
      if (!sess.streamText && ms(n - sess.speechStart) >= NOWORDS_MS && (sess.asr.at || 0) >= n * 0.02 - 0.6) {
        sess.speechStart = -1; sess.lastVoice = -1; sess.spec = null; sess.noiseOnly = (sess.noiseOnly || 0) + 1;
        return;
      }
    }
    // A client hook may ask for a shorter (or longer) silence once the text looks complete. The
    // streamed text can be wrong where whisper is right ("once the bantery level"), so a finished
    // speculative whisper pass counts too (issue #248: ends those turns at about 0.45 s, not 0.7).
    const sr = sess.spec?.r;
    const specEnd = sr && !sr.failed && sess.hook?.endMs ? sess.hook.endMs(clean(sr.text)) : null;
    const need = sess.endMs ?? specEnd ?? o.silenceMs;
    if (quiet >= need) {
      // With the streaming recognizer, a sound that gave no words (a click, the chime's echo, a
      // cough) is not an utterance: once the recognizer has decoded past it with no text, forget
      // it and keep listening. While it is still catching up (it loads in about 1 s), wait.
      if (sess.asr && !sess.streamText && sess.asr.proc.exitCode === null) {
        const endS = (sess.lastVoice + 1) * 0.02;
        if (sess.asr.ready && (sess.asr.at || 0) >= endS + 0.15) { sess.speechStart = -1; sess.lastVoice = -1; sess.spec = null; return; }
        if (quiet < need + 1500) return;
      }
      return finish(sess, "silence");
    }
    if (sess.asr) {
      // Speculative pass: in a pause, start whisper on what was said; if the pause turns out to
      // be the end, the text is ready (or nearly) when the silence window closes.
      if (quiet >= SPEC_MS && !sess.spec && helpers.has("final") && !sess.hook?.accept?.(sess.streamText)) {
        const pcm = utterance(sess);
        if (pcm && pcm.length > RATE * 2 * 0.25) {
          const spec = sess.spec = { last: sess.lastVoice, p: transcribeFinal(pcm) };
          spec.p.then((r) => { spec.r = r; }, () => {});
        }
      }
      if (sess.spec && sess.spec.last !== sess.lastVoice) sess.spec = null;   // speech went on
    } else if (o.partials && !sess.partialBusy && ms(n - sess.partialAt) >= 900 && helpers.get("final")?.proc.exitCode === null) partial(sess);
  } else if (ms(n) >= o.noSpeechMs) return finish(sess, "no-speech");
  if (ms(n) >= o.maxSeconds * 1000) finish(sess, "max");
}

function utterance(sess) {
  if (sess.speechStart < 0) return null;
  const end = Math.min(sess.chunks.length, sess.lastVoice + 1 + 15);   // 300 ms of tail
  return Buffer.concat(sess.chunks.slice(sess.speechStart, end));
}

function partial(sess) {
  const pcm = utterance(sess);
  sess.partialAt = sess.frames;
  if (!pcm || pcm.length < RATE * 2 * 0.6) return;
  sess.partialBusy = true;
  transcribeFinal(pcm).then((r) => {
    sess.partialBusy = false;
    if (session === sess && !sess.ended && !sess.final && r.text && !r.failed) emit({ state: "listening", text: clean(r.text), final: false, client: sess.opts.client });
  }).catch(() => { sess.partialBusy = false; });
}

const WHISPER_MAX_MS = 8000;
// A whisper result that loops (one word four or more times in a row) or runs far longer than what the
// streaming recognizer heard.
function degenerate(text, streamText) {
  const w = String(text || "").toLowerCase().match(/[a-z0-9']+/g) || [];
  for (let i = 3; i < w.length; i++) if (w[i] === w[i - 1] && w[i] === w[i - 2] && w[i] === w[i - 3]) return true;
  const sw = String(streamText || "").match(/\S+/g) || [];
  return !w.length || (sw.length >= 2 && w.length > sw.length * 3 + 6);
}

// Text normalisation on the final text (both engines): Parakeet writes British forms ("per cent", "6.45am", "at
// 9.15"); a spoken web address ("reddit dot com slash r slash linux") becomes one. Exported for the tests.
const DIGIT = { zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
export function tidy(t) {
  return String(t)
    // a phone number read digit by digit ("five oh three five zero one three two"): four or more digit words
    .replace(/\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)[ -]){3,}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/gi,
      (m) => m.toLowerCase().split(/[ -]/).map((w) => DIGIT[w]).join(""))
    .replace(/([a-z])\$(\d)/gi, "$1 $$$2")
    .replace(/\bper cent\b/gi, "percent")
    .replace(/\b(\d{1,2})[.:](\d{2}) ?([ap])\.? ?m\b\.?/gi, (_, h, m, a) => `${h}:${m} ${a.toUpperCase()}M`)
    .replace(/\b(\d{1,2}) ?([ap])\.m\.(?=\s|$)/gi, (_, h, a) => `${h} ${a.toUpperCase()}M`)
    .replace(/\b(\d{1,2}) ?([ap])m\b/gi, (_, h, a) => `${h} ${a.toUpperCase()}M`)
    .replace(/\b(at|by|until|till|from|around|before|after) (\d{1,2})\.(\d{2})\b(?![.\d%])/gi, "$1 $2:$3")
    .replace(/\b([a-z0-9-]+) dot (com|org|net|io|dev|app|co|edu|gov|tv|me)\b/gi, (_, a, b) => `${a}.${b}`.toLowerCase())
    .replace(/(\.(?:com|org|net|io|dev|app|co|edu|gov|tv|me))((?: slash [\w-]+)+)/gi, (_, d, rest) => d + rest.replace(/ slash /gi, "/"));
}

function clean(t) {
  return t.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();   // drop [BLANK_AUDIO], (music)
}

function fail(sess, error) {
  if (session !== sess) return;
  sess.ended = true;
  try { sess.proc?.kill(); } catch {}
  try { sess.asr?.proc.kill(); } catch {}
  emit({ state: "idle", error, client: sess.opts.client });
  notify(false);
  session = null;
  armUnload();
  sess.resolve?.({ ok: false, error });
  sess.result = { ok: false, error };
}

// End recording and transcribe what was said.
function finish(sess, why, cancel = false) {
  if (session !== sess || sess.ended) return sess?.donePromise;
  sess.ended = true; sess.why = why; sess.endAt = Math.round(sess.frames * 0.02 * 100) / 100;
  if (sess.bridge) { try { sess.bridge(); } catch {} sess.bridge = null; }
  try { sess.proc?.kill(); } catch {}
  notify(false);
  const quietMs = sess.speechStart >= 0 ? (sess.frames - 1 - sess.lastVoice) * 20 : null;   // speech ended this long ago
  const pcm = cancel ? null : (utterance(sess) || (why === "stop" && sess.speechStart < 0 && sess.chunks.length > 25 ? Buffer.concat(sess.chunks) : null));
  const client = sess.opts.client;
  sess.donePromise = (async () => {
    let text = "", error, source = "whisper", streamText = "", whisperText = null;
    if (pcm && pcm.length > RATE * 2 * 0.25) {
      emit({ state: "transcribing", client, quietMs });
      sess.state = "transcribing";
      const t0 = Date.now();
      if (sess.asr) { const f = await endAsr(sess); streamText = (f?.final || sess.streamText || "").trim(); }
      if (streamText && sess.hook?.accept?.(streamText)) { text = streamText; source = "stream"; }
      else if (sess.streamOnly) { text = clean(streamText); source = "stream-only"; }
      else {
        // Reuse the speculative pass when no speech came after it.
        const spec = sess.spec && sess.spec.last === sess.lastVoice ? sess.spec.p : null;
        if (spec) source = "whisper-spec";
        // whisper can hang or loop on one word ("build build build ..."): after WHISPER_MAX_MS, or for such
        // a result, the streamed text (when there is one) is used instead.
        const late = new Promise((resolve) => setTimeout(() => resolve({ late: true }), WHISPER_MAX_MS).unref());
        try {
          const r = await Promise.race([spec || transcribeFinal(pcm), late]);
          if (r.late) { killHelper("no answer after 8 s"); if (streamText) { text = streamText; source = "stream-late"; } else error = "transcription timed out"; }
          else if (r.failed) error = "transcription failed";
          else { text = clean(r.text); whisperText = text; }
        } catch (e) { error = e.message; }
        if (streamText && source.startsWith("whisper") && degenerate(text, streamText)) { text = streamText; source = "stream-fix"; }

      }
      sess.decodeMs = Date.now() - t0;
      // Guard (2026-11-07): a wake request with a pre-roll that comes back empty is transcribed again from this
      // microphone's audio alone, what the request heard before the pre-roll existed, and logged loudly.
      if (!error && !text.trim() && !sess.streamOnly && sess.prerollMs > 0 && sess.micFrom != null) {
        const mic = Buffer.concat(sess.chunks.slice(sess.micFrom));
        let retry = "";
        if (mic.length > RATE * 2 * 0.25) {
          const r = await Promise.race([transcribeFinal(mic), new Promise((resolve) => setTimeout(() => resolve({ late: true }), WHISPER_MAX_MS).unref())]).catch(() => ({ failed: true }));
          if (r.late) killHelper("no answer after 8 s"); else if (!r.failed) retry = clean(r.text);
        }
        console.error(`dictation: PRE-ROLL REQUEST CAME BACK EMPTY (${Math.round(pcm.length / 2 / RATE * 1000)} ms, pre-roll ${sess.prerollMs} ms); microphone-only retry: ${debugText ? JSON.stringify(retry.slice(0, 80)) : retry.length + " chars"}`);
        if (retry) { text = retry; source = "mic-retry"; }
      }
    } else if (sess.asr) endAsr(sess);
    if (fixLoading) await Promise.race([fixLoading, new Promise((r) => setTimeout(r, 300).unref())]);
    const fx = fixText(text); text = fx.text;
    if (session === sess) session = null;
    lastText = text;
    const audioMs = pcm ? Math.round(pcm.length / 2 / RATE * 1000) : 0;
    if (client === "assistant" && pcm && debugText) { try { fs.writeFileSync(LAST_REQUEST, pcm, { mode: 0o600 }); } catch {} }
    emit({ state: "idle", text, final: true, why, error, client, source, audioMs, fixes: fx.fixes, noise: Math.round(sess.noise * 1e5) / 1e5, prerollMs: sess.prerollMs || 0, noiseOnly: sess.noiseOnly || 0,
      ...(sess.asr ? { streamText, whisperText, decodeMs: sess.decodeMs,
        // the streaming recognizer: its load, when it was ready after the start, how far it had decoded at the end (s)
        asr: { loadMs: sess.asr.loadMs ?? null, readyMs: sess.asr.readyAt ? sess.asr.readyAt - sess.t0 : null, at: sess.asr.at ?? null, endAt: sess.endAt ?? null } } : {}) });
    armUnload();
    return error ? { ok: false, error, text } : { ok: true, text, why };
  })();
  return sess.donePromise;
}

async function stop(b) {
  const sess = session;
  if (!sess) return { ok: true, text: "", idle: true };
  if (sess.ended) return sess.donePromise || { ok: true, text: "" };
  return finish(sess, b.cancel ? "cancel" : "stop", !!b.cancel);
}

export function state() {
  const sp = specFor(model);
  return { available: !!sp.bin && exists(sp.model), state: session ? session.state : "idle", loaded: helpers.has("final"), model, models: listModels(), text: lastText };
}

export async function handle(p, method, b) {
  if (!p.startsWith("/api/dictation")) return undefined;
  if (p === "/api/dictation" && method === "GET") return { ok: true, ...state() };
  if (method !== "POST") return { ok: false, error: "use POST" };
  if (p === "/api/dictation/start") return start(b);
  if (p === "/api/dictation/stop") return stop(b);
  if (p === "/api/dictation/prewarm") return { ok: prewarm(clamp(b.ms, 1000, 60000, 30000)) };
  if (p === "/api/dictation/config") {
    if (!/^[\w.-]+$/.test(b.model || "") || !modelOk(b.model)) return { ok: false, error: "unknown model" };
    if (session) return { ok: false, error: "busy" };
    model = b.model; stopHelper();
    try { fs.mkdirSync(VOICE_DIR, { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify({ model })); } catch {}
    return { ok: true, ...state() };
  }
  return undefined;
}

process.on("exit", () => { for (const h of helpers.values()) try { h.proc.kill("SIGKILL"); } catch {} try { spare?.a.proc.kill("SIGKILL"); } catch {} });
