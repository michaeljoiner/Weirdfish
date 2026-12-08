// Custom wake phrases (board #263, owner 2026-11-21: "let the user change wake words, not just Computer"). The spotter
// (sherpa-onnx zipformer KWS) is open vocabulary, so any phrase it can spell can wake the phone. Up to MAX phrases, each
// with its own boost and threshold, saved in assistant config.json as wakePhrases: [{text, boost, thr, tuned?}]. No
// list (the default) means the name's phrases, "Hey <name>" and "OK <name>" (assistant.mjs namePhrase, board #122).
//   checkPhrase   can this be a wake phrase: refusals and false-alarm warnings
//   normalize     the list POST /api/assistant/config {wakePhrases} saves
//   phraseLines   keywords.txt lines, tag W<i>_<WORDS> so a hit says which phrase it was
//   heardPhrase   whisper's second check of a hit (assistant.mjs verifyWake)
//   strength      Test it's score: the strictest threshold the owner's try still passes
//   tune          auto-tune: boost and threshold from the owner's tries and near misses made with the phone's own voices
// The spotter runs as the same helper the listener uses (phone-voxd kws), fed recorded audio instead of the microphone.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { encode, plainName, syllables, wordRank, PHONE_WORDS, ASSISTANTS, TUNING, BARE_TUNING } from "./kwstokens.mjs";

export const MAX = 4;
export const DEFAULT_TUNING = [2.0, 0.15];
const LEADS = new Set(["HEY", "OK", "OKAY", "HI"]);
const COMMON = 2000;          // a word ranked this high in the keyboard's list is everyday talk

// -> {error} or {text, syllables, warn}. The text is tidied (spaces, a capital on each word) as the owner will see it.
export function checkPhrase(raw, pieces) {
  if (typeof raw !== "string") return { error: "Type a phrase." };
  const s = raw.normalize("NFC").replace(/[\s,.!?]+/g, " ").trim();
  if (!s) return { error: "Type a phrase." };
  if (s.length > 32) return { error: "Keep it to 32 letters or fewer." };
  if (/\d/.test(s)) return { error: "Use words, not numbers (say “seven”, not 7)." };
  const words = s.split(" ");
  if (words.length > 5) return { error: "Use one to five words." };
  for (const w of words) if (!/^\p{L}[\p{L}'’-]*$/u.test(w)) return { error: "Use letters only." };
  const text = words.map((w) => w[0].toLocaleUpperCase() + w.slice(1)).join(" ");
  const plain = plainName(text);
  if (!plain || (pieces && !encode(pieces, plain))) return { error: `The wake word listener cannot spell “${text}”. Try English letters.` };
  const pw = plain.toLowerCase().split(" ");
  if (pw.every((w) => PHONE_WORDS.has(w))) return { error: `“${text}” is made of words the phone already listens for. Add a name or another word.` };
  const syl = syllables(text);
  if (syl < 3) return { error: "Use 3 syllables or more (like “Hey Juniper”): short phrases wake the phone by mistake." };
  const content = pw.filter((w) => !LEADS.has(w.toUpperCase()));
  let warn = null;
  if (content.some((w) => ASSISTANTS.has(w))) warn = "Other assistants answer to this, so a speaker or phone nearby may answer too.";
  else if (!content.length || content.every((w) => wordRank(w) <= COMMON)) warn = "Every word in it is common, so everyday talk may wake the phone. A name or an unusual word works better.";
  else if (syl === 3) warn = "Short phrases are easier to miss and to trigger. Four syllables or more work best.";
  return { text, syllables: syl, warn };
}

// The boost and threshold a phrase starts with: Hey/OK Computer and Agent keep the measured tuning (kwstokens TUNING),
// a single word is stricter (said inside sentences more often), anything else the model's usual 2.0 / 0.15.
export function defaultTuning(text) {
  const w = plainName(text).split(" ");
  if (w.length === 2 && LEADS.has(w[0]) && TUNING[w[1]]) return TUNING[w[1]];
  if (w.length === 1) return TUNING[w[0]] ? [1.5, 0.2] : BARE_TUNING;
  return DEFAULT_TUNING;
}

const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 100) / 100 : null);
// The saved list: strings or {text, boost?, thr?, tuned?}. null or [] -> null (follow the name). -> {list} or {error}.
export function normalize(list, pieces) {
  if (list === null || (Array.isArray(list) && !list.length)) return { list: null };
  if (!Array.isArray(list)) return { error: "wakePhrases must be a list." };
  if (list.length > MAX) return { error: `Up to ${MAX} wake phrases.` };
  const out = [], seen = new Set();
  for (const item of list) {
    const raw = typeof item === "string" ? item : item?.text;
    const c = checkPhrase(raw, pieces);
    if (c.error) return { error: c.error, text: raw };
    const key = plainName(c.text);
    if (seen.has(key)) continue;
    seen.add(key);
    const [b0, t0] = defaultTuning(c.text);
    const e = { text: c.text, boost: num(item?.boost, 0.5, 4) ?? b0, thr: num(item?.thr, 0.02, 0.6) ?? t0 };
    const t = item?.tuned;
    if (t && typeof t === "object" && Number.isFinite(t.at)) e.tuned = { at: t.at, tries: t.tries | 0, hits: t.hits | 0, near: t.near | 0, fired: t.fired | 0 };
    out.push(e);
  }
  return { list: out };
}

const tagOf = (i, text) => `W${i}_${plainName(text).replace(/ /g, "_")}`;
export function phraseLines(pieces, list) {
  return list.map((p, i) => `${encode(pieces, p.text).join(" ")} :${p.boost} #${p.thr} @${tagOf(i, p.text)}`);
}
// "W1_HEY_JUNIPER" -> 1; anything else -> -1
export const tagIndex = (tag) => { const m = /^W(\d)_/.exec(String(tag || "")); return m ? Number(m[1]) : -1; };

// Whisper's text of the 2.5 s around a hit (verifyWake). The phrase's last word must be there (a plural too); a phrase of
// two words or more also needs one of its other words, or a usual mishearing of a lead word, before it within 3 words,
// so "the juniper bushes" is not "Hey Juniper". Nothing heard never rejects (a far, quiet voice).
const LEAD_HEARD = "hey|hay|hei|hi|pay|a|eh|ok|okay|o k|k";
const words = (s) => String(s || "").normalize("NFD").replace(/\p{M}+/gu, "").replace(/['’]/g, "").replace(/-/g, " ")
  .toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter(Boolean);
export function heardPhrase(text, phrase) {
  const t = words(text).join(" ");
  if (!t) return true;
  const w = words(phrase);
  if (!w.length) return true;
  const last = w[w.length - 1];
  if (w.length === 1) return new RegExp(`\\b${last}s?\\b`).test(t);
  const before = [...new Set(w.slice(0, -1).flatMap((x) => (LEADS.has(x.toUpperCase()) ? LEAD_HEARD.split("|") : [x])))].join("|");
  return new RegExp(`\\b(?:${before})\\s+(?:[a-z]+\\s+){0,2}${last}s?\\b`).test(t);
}
// The phrase at the start of a request's text: "Hey Juniper, what's the time" (dropWakePhrase / startsWithWake take the
// last word, which these phrases share with names).
export const lastWord = (phrase) => { const w = words(phrase); return w.length ? w[w.length - 1] : ""; };

// Sentences close to the phrase that must not wake the phone, said by the phone's own voices for auto-tune: the last
// word without the lead, the lead without the last word, a clipped last word, a near rhyme, and everyday talk.
export function nearMisses(text) {
  const w = String(text).trim().split(/\s+/), last = w[w.length - 1], first = w[0], rest = w.slice(1).join(" ");
  const lower = (s) => s.toLowerCase();
  const out = [];
  if (w.length > 1) {
    out.push(`I think the ${lower(rest)} is over there.`, `${first} there, how are you doing?`, `${first}, wait for me.`);
    out.push(`${first} ${last.length > 4 ? last.slice(0, Math.ceil(last.length * 0.6)) : last + "ing"}, I mean.`);
  } else {
    out.push(`The ${lower(last)} was on the table this morning.`, `I read about ${lower(last)} yesterday.`, `${last.length > 4 ? last.slice(0, Math.ceil(last.length * 0.6)) : last + "ing"} is hard to say.`);
  }
  out.push(`${w.length > 1 ? first + " " : ""}${last.replace(/^[^aeiou]+/i, "B")}, nice to meet you.`);
  out.push("Hey, can you pass me the salt?", "Okay, let's go then.", "What time is the meeting tomorrow?", "Turn left at the next light.");
  return out;
}

// ---- running the spotter on recorded audio

// opts: {voxd, model, cpus}. Feeds pcm (16 kHz s16le mono) with half a second of silence after it; -> the hits' tags in order.
export function spot(pcm, lines, opts) {
  return new Promise((resolve) => {
    const kw = path.join(opts.tmp || "/tmp", `wake-spot-${process.pid}-${crypto.randomBytes(4).toString("hex")}.txt`);
    fs.writeFileSync(kw, lines.join("\n") + "\n");
    const p = spawn("nice", ["-n", "10", "taskset", "-c", opts.cpus || "0-3", opts.voxd, "kws", opts.model, kw, "1", "0"], { stdio: ["pipe", "pipe", "ignore"] });
    const hits = [];
    let buf = "", done = false;
    const end = () => { if (done) return; done = true; fs.rm(kw, { force: true }, () => {}); resolve(hits); };
    p.stdout.on("data", (d) => {
      buf += d; let i;
      while ((i = buf.indexOf("\n")) >= 0) { let o; try { o = JSON.parse(buf.slice(0, i)); } catch { o = null; } buf = buf.slice(i + 1); if (o?.wake) hits.push(o.wake); }
    });
    p.on("error", end);
    p.on("exit", end);
    p.stdin.on("error", () => {});
    p.stdin.end(Buffer.concat([pcm, Buffer.alloc(16000)]));
    setTimeout(() => { try { p.kill(); } catch {} end(); }, 60000).unref();
  });
}

export const STRENGTHS = [0.5, 0.35, 0.25, 0.15, 0.08];
// Test it's score: the strictest threshold (of STRENGTHS) at which the try still wakes the phone with the phrase's boost.
// -> {thr, label}: 0.35 or above "strong", 0.15 or above "good", lower "weak", null "missed".
export async function strength(pcm, pieces, phrase, opts, spotFn = spot) {
  const toks = encode(pieces, phrase.text).join(" ");
  const res = await Promise.all(STRENGTHS.map((t) => spotFn(pcm, [`${toks} :${phrase.boost} #${t} @T`], opts).then((h) => h.length > 0)));
  const i = res.indexOf(true);
  const thr = i < 0 ? null : STRENGTHS[i];
  return { thr, label: thr === null ? "missed" : thr >= 0.35 ? "strong" : thr >= 0.15 ? "good" : "weak" };
}

// Speech in a recording, roughly: any 100 ms window louder than a quiet room (a try where nothing was said is not kept).
export function hasSpeech(pcm, floor = 0.01) {
  const n = 1600;
  for (let o = 0; o + n * 2 <= pcm.length; o += n * 2) {
    let s = 0;
    for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(o + i * 2) / 32768; s += v * v; }
    if (Math.sqrt(s / n) > floor) return true;
  }
  return false;
}

// The near misses as audio: two of the phone's Piper voices (one woman, one man), cached per sentence in cacheDir.
// opts: {models, sherpa, cacheDir}. -> [pcm]
export async function renderNear(sentences, opts) {
  fs.mkdirSync(opts.cacheDir, { recursive: true });
  const voices = ["vits-piper-en_US-kristin-medium", "vits-piper-en_US-norman-medium"].filter((v) => fs.existsSync(path.join(opts.models, v)));
  const out = [];
  for (const s of sentences) for (const v of voices) {
    const f = path.join(opts.cacheDir, crypto.createHash("sha1").update(v + "\n" + s).digest("hex").slice(0, 16) + ".raw");
    if (!fs.existsSync(f)) {
      const d = path.join(opts.models, v), wav = f + ".wav";
      const model = fs.readdirSync(d).find((x) => x.endsWith(".onnx"));
      const ok = await run("taskset", ["-c", "4-7", path.join(opts.sherpa, "bin/sherpa-onnx-offline-tts"), "--num-threads=2", `--vits-model=${path.join(d, model)}`,
        `--vits-tokens=${path.join(d, "tokens.txt")}`, `--vits-data-dir=${path.join(d, "espeak-ng-data")}`, `--output-filename=${wav}`, s],
        { LD_LIBRARY_PATH: path.join(opts.sherpa, "lib") })
        && await run("ffmpeg", ["-nostdin", "-v", "error", "-i", wav, "-ar", "16000", "-ac", "1", "-f", "s16le", "-y", f]);
      fs.rm(wav, { force: true }, () => {});
      if (!ok) continue;
    }
    try { out.push(fs.readFileSync(f)); } catch {}
  }
  return out;
}
function run(cmd, args, env = {}) {
  return new Promise((res) => {
    const p = spawn(cmd, args, { stdio: "ignore", env: { ...process.env, ...env } });
    p.on("error", () => res(false));
    p.on("exit", (c) => res(c === 0));
  });
}

// Auto-tune: settings on a path from the phrase's default (see inside), the owner's tries first (a setting must wake on all
// of them, or all but one of 5 or more), then the near misses (fed as one stream, each wake counted) at the settings that
// pass. The pick: the fewest near-miss wakes, then the least change from the default.
// -> {ok, boost, thr, tries, hits, near, fired, kept} or {ok: false, error}
export const BOOSTS = [1.5, 2.0, 2.5, 3.0], THRESHOLDS = [0.35, 0.25, 0.15, 0.1, 0.08];
const SIL = Buffer.alloc(16000 * 2);       // 1 s between clips fed as one stream
export async function tune({ tries, near, pieces, text, opts, spotFn = spot, parallel = 3 }) {
  if (!tries || tries.length < 3) return { ok: false, error: "Say the phrase with Test it 3 times first." };
  const toks = encode(pieces, text).join(" ");
  const need = tries.length >= 5 ? tries.length - 1 : tries.length;
  // A path from the default, not a grid (2026-11-21, 3 tries against 75 clips per phrase: picking the middle of the
  // passing settings took Hey Computer from 2.5/0.08, 63 of 75 heard, to 1.5/0.35, 51; boost over threshold as a
  // looseness measure picked 3/0.25, 41: a higher boost reshapes the search, so it is not simply looser). First the
  // default, then lower thresholds at its boost, then higher boosts from its threshold down: the first setting there that
  // hears the tries moves least. Stricter thresholds at the default boost come after, and win only on fewer near misses.
  const [db, dt] = defaultTuning(text);
  const down = (b) => [dt, ...THRESHOLDS.filter((t) => t < dt)].map((t) => ({ b, t }));
  const loosen = [db, ...BOOSTS.filter((b) => b > db)].flatMap(down);
  const tighten = THRESHOLDS.filter((t) => t > dt).sort((a, z) => a - z).map((t) => ({ b: db, t }));
  const path = [...loosen, ...tighten];
  const count = async (clips, g) => {
    // one helper per clip keeps the attribution exact; clips are short (3 to 4 s)
    const r = await Promise.all(clips.map((c) => spotFn(Buffer.concat([SIL, c]), [`${toks} :${g.b} #${g.t} @T`], opts)));
    return r.filter((h) => h.length > 0).length;
  };
  const pool = async (items, fn) => { const out = new Array(items.length); let k = 0; await Promise.all(Array.from({ length: parallel }, async () => { while (k < items.length) { const i = k++; out[i] = await fn(items[i]); } })); return out; };
  const hits = await pool(path, (g) => count(tries, g));
  path.forEach((g, i) => { g.hits = hits[i]; });
  // The spotter is not monotonic: a stricter threshold can hear a try a looser one missed, but it then misses many more
  // (Hey Computer at 2.5/0.25: 49 of 75 against 63 at 2.5/0.08). So when nothing on the loosening path hears every
  // try, all but one will do there, and a stricter setting is only taken for fewer near-miss wakes.
  let missed = 0, loose = loosen.filter((g) => g.hits >= need).slice(0, 6);
  if (!loose.length && need > 1) { missed = 1; loose = loosen.filter((g) => g.hits >= need - 1).slice(0, 6); }
  if (!loose.length) return { ok: false, error: "None of the settings heard your tries. Say it a little louder and closer, then Test it again.", tries: tries.length, best: Math.max(0, ...hits) };
  const tight = tighten.filter((g) => g.hits >= need);
  const cand = [...loose, ...tight];
  const stream = near.length ? Buffer.concat(near.flatMap((c) => [SIL, c])) : null;
  const fired = stream ? await pool(cand, (g) => spotFn(stream, [`${toks} :${g.b} #${g.t} @T`], opts).then((h) => h.length)) : cand.map(() => 0);
  cand.forEach((g, i) => { g.fired = fired[i]; });
  let best = loose.find((g) => g.fired === Math.min(...loose.map((x) => x.fired)));   // the first on the path with the fewest
  // one near-miss wake in about 18 is noise: Hey Computer's default fired on 1 and the stricter 2.5/0.25 on none, at a
  // cost of 14 in 75 real ones (the default came from 104 near misses and 78 clips on 2026-11-18)
  const calmer = tight.filter((g) => g.fired <= best.fired - 2);
  if (calmer.length) best = calmer.find((g) => g.fired === Math.min(...calmer.map((x) => x.fired)));
  return { ok: true, boost: best.b, thr: best.t, tries: tries.length, hits: best.hits, near: near.length, fired: best.fired, kept: best.b === db && best.t === dt, missed };
}
