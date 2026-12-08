// Wake words from text (board #122: the owner names the phone, and "Hey <name>" / "OK <name>" wake it). The keyword
// spotter (sherpa-onnx zipformer KWS, gigaspeech) is open-vocabulary: a keyword is a line of the model's BPE pieces.
// This is sentencepiece's encoder in plain JS, read from the model's own bpe.model, so the phone needs no Python
// package. Checked against sentencepiece on 1143 phrases (shell/test/kwstokens.test.mjs).
import fs from "node:fs";

// ModelProto: field 1 = repeated SentencePiece { 1: piece (string), 2: score (float), 3: type (enum) }
export function loadBpe(file) {
  const b = fs.readFileSync(file);
  const pieces = new Map();
  let i = 0;
  const varint = () => { let x = 0, s = 0, c; do { c = b[i++]; x += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80); return x; };
  while (i < b.length) {
    const key = varint(), field = key >> 3, wire = key & 7;
    if (wire === 2) {
      const len = varint(), end = i + len;
      if (field === 1) {
        let piece = null, score = 0, type = 1;
        while (i < end) {
          const k = varint(), f = k >> 3, w = k & 7;
          if (w === 2) { const l = varint(); if (f === 1) piece = b.toString("utf8", i, i + l); i += l; }
          else if (w === 5) { if (f === 2) score = b.readFloatLE(i); i += 4; }
          else if (w === 0) { const v = varint(); if (f === 3) type = v; }
          else if (w === 1) i += 8;
          else break;
        }
        if (piece !== null && type === 1) pieces.set(piece, score);     // NORMAL pieces only (not <unk>, <blk>)
        i = end;
      } else i = end;
    } else if (wire === 0) varint();
    else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else break;
  }
  return pieces;
}

// A name as the spotter spells it: accents off (José -> JOSE), apostrophes dropped (O'Neil -> ONEIL), hyphens split
// words (Mary-Jane -> MARY JANE), only A to Z left. Whisper's text is matched the same way (assistant-intents.mjs).
export function plainName(text) {
  return String(text || "").normalize("NFD").replace(/\p{M}+/gu, "").replace(/['\u2019]/g, "").replace(/-/g, " ")
    .toUpperCase().replace(/[^A-Z ]+/g, " ").replace(/\s+/g, " ").trim();
}

// Syllables, roughly: vowel groups, a silent final e taken off (Mike 1, Agent 2, Computer 3, Juniper 3). Accents count
// as written: José's é is said (2), so is Zoë's ë (2).
export function syllables(name) {
  let n = 0;
  for (const w0 of String(name || "").normalize("NFC").toLowerCase().split(/[\s-]+/).filter(Boolean)) {
    const w = w0.replace(/([aeiouyàáâãåèéêìíîòóôõùúûäëïöü])([äëïöü])/g, "$1-$2").normalize("NFD").replace(/\p{M}+/gu, "");
    let c = (w.match(/[aeiouy]+/g) || []).length;
    if (c > 1 && /[^aeiouy]e$/.test(w0) && !/[^aeiouy]le$/.test(w0)) c--;
    n += Math.max(1, c);
  }
  return n;
}

// How common a word is in everyday English: its rank in the keyboard's word list (phone-osk, 60 000 words by use,
// port/keyboard/README.md), or Infinity when it is not there. The list is read once, on the first check: the installed
// keyboard's on the phone, the port's copy on the Mac (tests).
const WORDS_FILES = ["/usr/local/lib/phone-osk/data/en.words", new URL("../../keyboard/data/en.words", import.meta.url).pathname];
let ranks = null;
export function wordRank(word) {
  if (!ranks) {
    ranks = new Map();
    const file = WORDS_FILES.find((f) => fs.existsSync(f));
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      for (let i = 0; i < lines.length; i++) { const w = lines[i].split("\t")[0].toLowerCase(); if (w && !ranks.has(w)) ranks.set(w, i + 1); }
    } catch { /* no word list: every word counts as rare */ }
  }
  return ranks.get(String(word).toLowerCase()) ?? Infinity;
}

// Names the phone refuses: words it already reacts to, and the lead words themselves.
export const PHONE_WORDS = new Set(["phone", "home", "back", "settings", "search", "hey", "hi", "ok", "okay", "stop", "cancel", "yes", "no", "help", "undo"]);
// "Hey <word>" said to people every day: allowed, with a warning.
const PEOPLE = new Set(["buddy", "dude", "sweetie", "darling", "mama", "daddy", "mommy", "sweetheart", "babe", "bro", "kiddo", "folks", "mister", "missus"]);
// Other assistants' names: allowed, with a warning (their speakers nearby would answer too).
export const ASSISTANTS = new Set(["siri", "alexa", "google", "cortana", "bixby", "gemini", "jarvis"]);

// What the name means as a wake word (board #122 follow-up, owner 2026-11-18: "the user should be able ... to name their
// agent and they can use that as the word"). -> {error} when it cannot work, else {syllables, bare, warn}: bare = the
// name alone also wakes the phone (3 or more syllables and not an English word at all: a name in the keyboard's list,
// Juniper, fired on 5 of 8 "The juniper bushes need water" clips, 2026-11-18); warn = a sentence when it works
// but may wake the phone by mistake or be missed.
export function nameAdvice(name) {
  const plain = plainName(name), words = plain.toLowerCase().split(" ").filter(Boolean);
  if (!words.length) return { error: "Use letters the wake word listener knows (A to Z)." };
  const last = words[words.length - 1], whole = words.join(" ");
  if (words.length === 1 && PHONE_WORDS.has(last)) return { error: "\u201c" + name + "\u201d is a word the phone already listens for. Pick another name." };
  const syl = syllables(name);
  if (syl < 2) return { error: "Pick a name of 2 or more syllables: short names wake the phone by mistake." };
  const rank = Math.min(...words.map((w) => wordRank(w)));
  let warn = null;
  if (ASSISTANTS.has(last)) warn = "Other assistants answer to \u201c" + name + "\u201d, so a speaker or phone nearby may answer too.";
  else if (PEOPLE.has(whole) || (words.length === 1 && wordRank(last) <= 700)) warn = "People say \u201cHey " + name + "\u201d in everyday talk, so the phone may wake by mistake.";
  else if (syl === 2 && plain.replace(/ /g, "").length <= 4) warn = "Short names are easier to miss. Names of three syllables or more work best.";
  return { syllables: syl, bare: syl >= 3 && rank === Infinity && !ASSISTANTS.has(last), warn };
}

// Boost (:) and threshold (#) per name. Computer keeps the tuning measured for Hey Computer (board #37); Agent, the
// default since 2026-11-18, takes the same (measured 2026-11-18: 95% of Hey Agent clips against 88% at 2.0 / 0.15, and no
// more false accepts; docs/ASSISTANT.md "Name and wake word"); other names start at the model's usual 2.0 and 0.15. The bare name, when it is allowed, is stricter: it is said in sentences more than "Hey <name>" is.
export const TUNING = { COMPUTER: [2.5, 0.08], AGENT: [2.5, 0.08] };
export const BARE_TUNING = [1.5, 0.25];

// The keyword lines for a name: "Hey <name>", "OK <name>", "Okay <name>" (one keyword, three ways to say it), and the
// name alone when nameAdvice says it is distinctive. null when the name cannot be spelled with the model's pieces.
export function nameLines(pieces, name, tuning = null) {
  const n = plainName(name);
  if (!n) return null;
  const [boost, thr] = tuning || TUNING[n] || [2.0, 0.15];
  const tag = n.replace(/ /g, "_");
  const lines = [];
  for (const lead of ["HEY", "OK", "OKAY"]) {
    const t = encode(pieces, `${lead} ${n}`);
    if (!t) return null;
    lines.push(`${t.join(" ")} :${boost} #${thr} @${lead}_${tag}`);
  }
  const adv = nameAdvice(name);
  if (!tuning && !adv.error && adv.bare) lines.push(`${encode(pieces, n).join(" ")} :${BARE_TUNING[0]} #${BARE_TUNING[1]} @${tag}`);
  return lines;
}

// The wake word half of the Name check (assistant.mjs wakeCheck; Settings' Name row and the welcome's Name step), after
// name.mjs checkName. pieces: the spotter's model (loadBpe), or null while it is not on the phone: a fresh release image
// gets the model later (assistant/build.sh), and before #341 a missing file read as "cannot spell" for every name,
// the default "Agent" included. Without the model the spelling is not checked (unverified: true): nameAdvice still
// refuses names with no A to Z letters, words the phone uses and names under 2 syllables.
export function wakeNameCheck(pieces, name) {
  if (pieces && !nameLines(pieces, name)) return { usable: false, reason: `The wake word listener cannot spell \u201c${name}\u201d. Try a name in English letters.` };
  const adv = nameAdvice(name);
  if (adv.error) return { usable: false, reason: adv.error };
  return { usable: true, unverified: !pieces, warn: adv.warn || null, bare: adv.bare, syllables: adv.syllables };
}

// "Hey Juniper" -> ["▁HE", "Y", "▁JU", "N", "I", "PER"]; null when a word cannot be spelled with the model's pieces.
// The model is a sentencepiece unigram model (its file is called bpe.model, but "▁NO" is a piece with no "▁N" or "NO"):
// each word, with "▁" in front, is cut into the pieces whose scores (log probabilities) add up to the most (Viterbi).
export function encode(pieces, text) {
  const out = [];
  let maxLen = 0;
  for (const k of pieces.keys()) maxLen = Math.max(maxLen, k.length);
  for (const w of plainName(text).split(" ").filter(Boolean)) {
    const s = "▁" + w;
    const best = new Array(s.length + 1).fill(-Infinity), from = new Array(s.length + 1).fill(-1);
    best[0] = 0;
    for (let i = 0; i < s.length; i++) {
      if (best[i] === -Infinity) continue;
      for (let j = i + 1; j <= Math.min(s.length, i + maxLen); j++) {
        const sc = pieces.get(s.slice(i, j));
        if (sc !== undefined && best[i] + sc > best[j]) { best[j] = best[i] + sc; from[j] = i; }
      }
    }
    if (best[s.length] === -Infinity) return null;
    const seg = [];
    for (let j = s.length; j > 0; j = from[j]) seg.unshift(s.slice(from[j], j));
    out.push(...seg);
  }
  return out.length ? out : null;
}
