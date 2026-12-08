// node shell/test/bargegate.test.mjs: the barge-in speech gate (board #141 item 1, shell/bargegate.mjs). Real speech
// (the Pocket TTS clips of the endpointing test, if present) fires it in both modes; a cough, knocks, a dropped cup,
// broadband noise and a hum do not, over a quiet room floor.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const M = await import(process.env.BARGEGATE || path.join(HERE, "../bargegate.mjs"));
const R = M.RATE;
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const room = (ms, amp = 0.003) => Float32Array.from({ length: R * ms / 1000 }, () => rnd() * amp);
function run(sig, mode) {
  const s = Int16Array.from(sig, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
  const d = M.createDetector(mode);
  for (let i = 0; i + M.FRAME <= s.length; i += M.FRAME) if (d.feed(s.subarray(i, i + M.FRAME))) return Math.round(i / R * 1000);
  return null;
}
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Float32Array(n); let k = 0; for (const x of a) { o.set(x, k); k += x.length; } return o; };
// noises, each after 400 ms of room tone
const cough = () => { const n = R * 0.3, o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = rnd() * 0.5 * Math.exp(-i / (R * 0.08)); return o; };
const knocks = () => { const o = new Float32Array(R * 1.2); for (const t of [0, 0.25, 0.5, 0.8]) for (let i = 0; i < R * 0.03; i++) o[Math.round(t * R) + i] = rnd() * 0.8 * Math.exp(-i / (R * 0.006)); return o; };
const cup = () => { const n = R * 0.5, o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = (rnd() * 0.4 + 0.3 * Math.sin(2 * Math.PI * 3100 * i / R)) * Math.exp(-i / (R * 0.05)); return o; };
const hiss = () => Float32Array.from({ length: R * 1.5 }, () => rnd() * 0.3);
const fan = () => Float32Array.from({ length: R * 2 }, (_, i) => rnd() * 0.06 + 0.02 * Math.sin(2 * Math.PI * 120 * i / R));
let fails = 0;
const check = (name, sig, want) => {
  for (const mode of ["working", "speaking"]) {
    const at = run(cat(room(400), sig, room(300)), mode);
    const ok = want ? at !== null : at === null;
    if (!ok) fails++;
    console.log(`${ok ? "ok  " : "FAIL"} ${name} (${mode}): ${at === null ? "no barge" : "barge at " + at + " ms"}`);
  }
};
for (const [n, f] of [["cough", cough], ["knocks", knocks], ["dropped cup", cup], ["broadband noise 1.5 s", hiss], ["fan hum", fan]]) check(n, f(), false);
// speech: the endpointing test's clips (24 kHz mono s16 WAV), resampled to 16 kHz, at a normal level
const dir = process.env.SPEECH_DIR || path.join(HERE, "../../../tmp/media/killer1108/pause");
let speech = 0;
for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith(".wav")) : []) {
  const b = fs.readFileSync(path.join(dir, f)), sr = b.readUInt32LE(24), data = b.subarray(44);
  const n = Math.floor(data.length / 2), out = new Float32Array(Math.floor(n * R / sr));
  for (let i = 0; i < out.length; i++) { const x = i * sr / R, j = Math.floor(x), t = x - j; out[i] = ((data.readInt16LE(2 * j) * (1 - t)) + (j + 1 < n ? data.readInt16LE(2 * j + 2) * t : 0)) / 32768 * 0.6; }
  check(`speech ${f}`, out, true); speech++;
}
// the probe's word test: words stop the turn, a lone filler does not
for (const [t, want] of [["stop", true], ["never mind", true], ["open wikipedia instead", true], ["the", false], ["uh", false], ["", false], ["mm hm", true], ["a", false]]) {
  const ok = M.hasWords(t) === want; if (!ok) fails++;
  console.log(`${ok ? "ok  " : "FAIL"} words "${t}": ${M.hasWords(t)}`);
}
// The far-end reference (board #103). A voiced "reply" (harmonics of 140 Hz in syllables) plays on the speaker; what the
// echo canceller leaves of it reaches the microphone 60 ms later at a tenth of the level, which is over the plain gate's
// 0.02 (2026-11-21: the phone barged in on its own replies). With the reference fed, that rest must not fire; the owner
// talking over the reply (another pitch, a normal level) still must.
const voice = (ms, f0, amp, rate = 4) => Float32Array.from({ length: R * ms / 1000 }, (_, i) => {
  const t = i / R, env = Math.max(0, Math.sin(Math.PI * rate * t)) ** 0.5;
  let v = 0; for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
  return v * amp * env * 0.55;
});
const toI16 = (sig) => Int16Array.from(sig, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
function runRef(mic, ref) {
  const m = toI16(mic), r = toI16(ref), d = M.createDetector("speaking");
  for (let i = 0; i + M.FRAME <= m.length; i += M.FRAME) {
    if (i + M.FRAME <= r.length) d.feedRef(r.subarray(i, i + M.FRAME));
    if (d.feed(m.subarray(i, i + M.FRAME))) return { at: Math.round(i / R * 1000), echo: d.echo };
  }
  return { at: null, echo: d.echo };
}
{
  const reply = cat(room(200, 0), voice(4000, 140, 0.7));
  const delay = R * 0.06, echo = new Float32Array(reply.length);
  for (let i = delay; i < reply.length; i++) echo[i] = reply[i - delay] * 0.1;
  const micEcho = cat(room(0)), quiet = room(reply.length * 1000 / R);
  for (let i = 0; i < echo.length; i++) echo[i] += quiet[i];
  void micEcho;
  const plain = run(echo, "speaking");
  const t1 = plain !== null; if (!t1) fails++;
  console.log(`${t1 ? "ok  " : "FAIL"} reply echo, no reference (the old gate): ${plain === null ? "no barge (the case no longer reproduces)" : "barge at " + plain + " ms, as on the phone"}`);
  const withRef = runRef(echo, reply);
  const t2 = withRef.at === null; if (!t2) fails++;
  console.log(`${t2 ? "ok  " : "FAIL"} reply echo with the reference: ${withRef.at === null ? "no barge" : "barge at " + withRef.at + " ms"} (echo ratio ${withRef.echo?.toFixed(3)})`);
  // the owner starts talking 2 s in, over the reply
  const owner = cat(room(2000, 0), voice(1500, 210, 0.25, 3));
  const both = Float32Array.from(echo, (v, i) => v + (owner[i] || 0));
  const barge = runRef(both, reply);
  const t3 = barge.at !== null && barge.at >= 2000; if (!t3) fails++;
  console.log(`${t3 ? "ok  " : "FAIL"} owner over the reply with the reference: ${barge.at === null ? "no barge" : "barge at " + barge.at + " ms"}`);
  // the reference silent (nothing plays): the plain gate, so the owner fires it as before
  const alone = runRef(cat(room(400), voice(1500, 210, 0.25, 3)), new Float32Array(R * 2));
  const t4 = alone.at !== null; if (!t4) fails++;
  console.log(`${t4 ? "ok  " : "FAIL"} owner with a silent reference: ${alone.at === null ? "no barge" : "barge at " + alone.at + " ms"}`);
}
// the probe heard the reply itself: all its words are the reply's, or the start of one
const REPLY = "Slang is informal language, often used by a particular group or subculture, and it was rising fast.";
for (const [t, want] of [["or sub", true], ["was ri", true], ["particular group", true], ["stop", false], ["never mind", false], ["wait stop", false], ["", false], ["slang is", true]]) {
  const ok = M.echoOf(t, REPLY) === want; if (!ok) fails++;
  console.log(`${ok ? "ok  " : "FAIL"} echo "${t}": ${M.echoOf(t, REPLY)}`);
}
console.log(`\nbargegate: ${fails ? fails + " failed" : "all passed"} (${speech} speech clips)`);
process.exit(fails ? 1 : 0);
