// Name biasing for the final speech text (issue #1431, 2026-11-17, stt2 lane, port/logs/night/stt2.md).
// Parakeet gets ordinary speech right but mishears names: app names ("open wage rate" for Waydroid), contacts ("text
// rowan maiden" for Rohan Mehta) and phone words ("restart hitmerland"). This pass snaps a near miss to the phone's own
// vocabulary (installed apps, contacts, Settings names, a short list of phone words) by sound and spelling, after the
// recognizer and tidy(). It is pure and costs a few ms; dictation.mjs builds the vocabulary when a turn starts and drops
// it with the speech model, so it costs nothing while idle.
//
// Guards, so normal speech is never mangled:
// - A span made only of common English words (the keyboard's 60k word list, en.words) is changed only right after a
//   cue word ("call", "text", "open", "turn on" ...) and only on a close match; the cue says a name comes next.
// - A span with an uncommon word ("hitmerland", "lindfist") may change anywhere, on a closer match.
// - Short entries (under 4 sounds, "X", "Mom") change only after a cue, and a span that already is a vocabulary word
//   is left alone.
// Exports: buildVocab, correct, phoneKey (tests: shell/test/speechfix.test.mjs).

// Words of the phone itself that the recognizer has no reason to know.
export const PHONE_WORDS = ["Bluetooth", "Wi-Fi", "Wi-Fi calling", "hotspot", "airplane mode", "Do Not Disturb", "Night Light",
  "Battery Saver", "dark mode", "flashlight", "screenshot", "screen recording", "always-on display", "auto-rotate",
  "Control Center", "Waydroid", "Hyprland", "Snapdragon", "Chromium", "Firefox", "Grayscale", "Speak Screen",
  "Reduce Motion", "location services", "Settings", "OnePlus", "Arch Linux", "USB-C", "NFC", "VPN",
  // built-in shell apps that /api/apps does not list: without them "open browser" had nothing to stay as and became
  // "Bazaar" (owner 2026-11-18)
  "Browser", "Mods", "Weirdfish"];

// Cue words: a name usually follows. After a contact cue only a contact may come in; after the others an app or a
// phone word.
const CUES = new Map(Object.entries({
  call: "contact", text: "contact", message: "contact", email: "contact", facetime: "contact", dial: "contact",
  open: "app", launch: "app", start: "app", close: "app", quit: "app", restart: "app",
  enable: "phone", disable: "phone", toggle: "phone",
}));
const SKIP = new Set(["the", "my", "a", "an", "up"]);   // "open the camera", "call my mom"

const LETTERS = /[a-z]/;
// A rough sound key: spelling rules that sound alike collapse, vowels become "a", doubles go. Good enough to see
// "Lindfist" ~ "Lindqvist" and "maiden" ~ "Mehta"; not a pronouncing dictionary.
export function phoneKey(s) {
  let w = String(s).toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w.replace(/^kn/, "n").replace(/^wr/, "r").replace(/^ps/, "s").replace(/^x/, "s").replace(/mb$/, "m")
    .replace(/ph/g, "f").replace(/ck/g, "k").replace(/qu/g, "kw").replace(/q/g, "k").replace(/x/g, "ks")
    .replace(/tch/g, "ch").replace(/sch/g, "sk").replace(/dg/g, "j").replace(/wh/g, "w")
    .replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/z/g, "s").replace(/g(?=[eiy])/g, "j")
    .replace(/th/g, "0").replace(/sh/g, "1").replace(/ch/g, "1").replace(/gh/g, "")
    .replace(/(?<=[aeiou])[wy](?![aeiou])/g, "").replace(/y(?![aeiou])/g, "a").replace(/(?<=[^aeiou0-9])h/g, "")
    .replace(/[aeiou]+/g, "a").replace(/(.)\1+/g, "$1");
  return w;
}

// Sounds that are easy to swap cost half.
const NEAR = new Set(["bp", "pb", "dt", "td", "gk", "kg", "vf", "fv", "sj", "js", "mn", "nm", "lr", "rl", "1s", "s1", "0t", "t0", "0d", "d0", "jg", "gj"]);
function dist(a, b) {
  const m = a.length, n = b.length;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const sub = a[i - 1] === b[j - 1] ? 0 : NEAR.has(a[i - 1] + b[j - 1]) ? 0.5 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + sub);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
const sim = (a, b) => (a && b ? 1 - dist(a, b) / Math.max(a.length, b.length) : 0);

const norm = (s) => String(s).toLowerCase().replace(/[^a-z]/g, "");

// vocab: {apps: [names], contacts: [{name, first?, last?} | name], settings: [labels], words: [extra]}
//   -> [{text, kind, key, letters, n, short}]
export function buildVocab({ apps = [], contacts = [], settings = [], words = PHONE_WORDS, rank = () => Infinity } = {}) {
  const out = new Map();
  const add = (text, kind, part = false) => {
    text = String(text || "").trim();
    if (!text || text.length > 40 || !LETTERS.test(text.toLowerCase()) || /\d/.test(text)) return;
    const letters = norm(text);
    if (!letters || out.has(letters)) return;
    const key = phoneKey(text);
    const plain = text.toLowerCase().split(/[\s-]+/).every((w) => rank(w.replace(/[’']s$/, "")) !== Infinity);
    out.set(letters, { text, kind, key, letters, n: text.split(/[\s-]+/).length, short: key.length < 4, part, plain });
  };
  for (const a of apps) add(a, "app");
  for (const w of words) add(w, "phone");
  // Settings names with an uncommon word ("Grayscale", "Haptics"); "Images" or "Wake with" would only pull ordinary
  // words their way (the ones people say, "Reduce Motion", are in PHONE_WORDS).
  for (const s of settings) if (s.toLowerCase().split(/[\s-]+/).some((w) => rank(w) === Infinity)) add(s, "phone");
  for (const c of contacts) {
    const name = typeof c === "string" ? c : c?.name;
    if (!name || /^[\d\s+()-]+$/.test(name)) continue;
    add(name, "contact");
    const parts = typeof c === "string" || (!c.first && !c.last) ? name.split(/\s+/) : [c.first, c.last];
    if (parts.filter(Boolean).length > 1) for (const p of parts) if (p && p.length >= 3) add(p, "contact", true);
  }
  return [...out.values()];
}

// rank: (word) -> its place in the keyboard's frequency list (en.words, 0 = most used), Infinity when not there
// (loadRank). Without it every word counts as uncommon, so only cue spans change.
// -> {text, changes: [{from, to, score}]}
const TOP = 1000;     // a single word this common ("my", "mom", "check") is never replaced
const EDGE = 200;     // nor does a span start or end on one ("the", "to", "and"), unless the entry does
export function correct(text, vocab, { rank = () => Infinity, minCue = 0.74, minFree = 0.86 } = {}) {
  text = String(text || "");
  if (!vocab?.length || !text) return { text, changes: [] };
  const toks = [];
  for (const m of text.matchAll(/[A-Za-z][A-Za-z'’-]*/g)) toks.push({ w: m[0], s: m.index, e: m.index + m[0].length });
  if (!toks.length) return { text, changes: [] };
  const known = new Set(vocab.map((v) => v.letters));
  // a cue word just before token i (skipping "the", "my")
  const cueBefore = (i) => {
    let j = i - 1;
    while (j >= 0 && SKIP.has(toks[j].w.toLowerCase())) j--;
    if (j < 0) return null;
    // only when nothing but spaces and the skipped words sit between them (no sentence break)
    if (/[.!?;:]/.test(text.slice(toks[j].e, toks[i].s))) return null;
    const w = toks[j].w.toLowerCase();
    if (j >= 1 && /^(turn|switch|go)$/.test(toks[j - 1].w.toLowerCase()) && /^(on|off|to)$/.test(w)) return "phone";
    if (j >= 1 && w === "to" && /^(message|text|email|note|reply|send)$/.test(toks[j - 1].w.toLowerCase())) return "contact";
    return CUES.get(w) || null;
  };
  const cands = [];
  for (let i = 0; i < toks.length; i++) {
    const cue = cueBefore(i);
    for (let m = 1; m <= 4 && i + m <= toks.length; m++) {
      const span = toks.slice(i, i + m);
      // a span never crosses punctuation
      if (m > 1 && /[.,!?;:]/.test(text.slice(span[0].e, span[m - 1].s))) break;
      const words = span.map((t) => t.w);
      const letters = norm(words.join(""));
      if (letters.length < 2) continue;
      if (known.has(letters)) continue;                       // already a vocabulary word
      // a sub-span that is a vocabulary word ("open Spotify now"): leave it to that span
      const key = phoneKey(words.join(""));
      const ranks = words.map((w) => rank(w.toLowerCase().replace(/[’']s$/, "").replace(/’/g, "'")));
      const rare = ranks.filter((r) => r === Infinity).length;
      if (m === 1 && ranks[0] < TOP) continue;
      const lw = words.map((w) => w.toLowerCase());
      for (const v of vocab) {
        if (Math.abs(v.n - m) > 1) continue;
        if (Math.abs(v.key.length - key.length) > Math.max(2, v.key.length * 0.4)) continue;
        // with no cue, only entries the recognizer could not know ("Lindqvist", "Hyprland"): it spells "Camera" or
        // "Share" when it hears them, so an odd word is not one of those
        if ((v.short || v.part || v.plain) && !cue) continue;              // "Demir" alone, with no "call" before it: no
        if (cue && (cue === "contact") !== (v.kind === "contact")) continue;
        const vw = v.text.toLowerCase().split(/[\s-]+/);
        if (ranks[0] < EDGE && vw[0] !== lw[0]) continue;
        if (m > 1 && ranks[m - 1] < EDGE && vw[vw.length - 1] !== lw[m - 1]) continue;
        // only a plural or tense apart ("Notification Settings" vs "Notifications"): the speaker said it
        if (!rare && (v.letters === letters + "s" || letters === v.letters + "s" || letters === v.letters + "d")) continue;
        // a capitalised word that is not a vocabulary entry may be a real name ("Grace"): only after a cue
        const s = Math.max(sim(key, v.key), sim(letters, v.letters) - 0.04);
        let need;
        if (cue) need = rare ? minCue : minCue + 0.08;
        else if (rare) need = minFree;
        else continue;                                        // common words with no cue: never
        if (v.short) need = Math.max(need, 0.85);
        // a real English word heard, and a real English word to swap it for ("browser" -> "Bazaar", 0.83): the
        // recognizer spells common words right, so only a near-exact sound match may replace one with another
        if (!rare && v.plain && m === 1 && v.n === 1) need = Math.max(need, 0.92);
        if (v.part) need += 0.06;                             // one half of a contact's name
        if (m > 1 && !rare && v.n !== m) need += 0.06;        // re-splitting common words needs more
        if (s >= need) cands.push({ i, m, v, s: s + (cue && v.kind === cue ? 0.01 : 0) + (rare ? 0.005 * rare : 0) });
      }
    }
  }
  if (!cands.length) return { text, changes: [] };
  cands.sort((a, b) => b.s - a.s || b.m - a.m);
  const used = new Array(toks.length).fill(false), pick = [];
  for (const c of cands) {
    if (used.slice(c.i, c.i + c.m).some(Boolean)) continue;
    for (let k = c.i; k < c.i + c.m; k++) used[k] = true;
    pick.push(c);
  }
  pick.sort((a, b) => b.i - a.i);
  const changes = [];
  for (const c of pick) {
    const a = toks[c.i].s, b = toks[c.i + c.m - 1].e;
    let rep = c.v.text;
    const orig = text.slice(a, b);
    // keep a possessive the recognizer heard ("Nguyen's office")
    const poss = /[’']s$/i.exec(orig);
    if (poss && !/[’']s$/i.test(rep)) rep += poss[0];
    // a lower-case phone word mid-sentence stays lower case; a name keeps its capitals
    if (c.v.kind === "phone" && rep === rep.toLowerCase() && /^[A-Z]/.test(orig) && a === 0) rep = rep[0].toUpperCase() + rep.slice(1);
    changes.unshift({ from: orig, to: rep, score: Math.round(c.s * 100) / 100 });
    text = text.slice(0, a) + rep + text.slice(b);
  }
  return { text, changes };
}

// The Settings search index (shell/ui/settings-index.js) as plain labels.
export function settingsLabels(src) {
  return [...String(src).matchAll(/\["[^"]*","([^"]+)"/g)].map((m) => m[1]);
}

// en.words ("word<TAB>count" per line, most used first; the keyboard's list) -> (word) -> rank, Infinity if absent
export function loadRank(src) {
  const map = new Map();
  let i = 0;
  for (const l of String(src).split("\n")) { const w = l.split("\t", 1)[0].toLowerCase(); if (w && !map.has(w)) map.set(w, i); i++; }
  return (w) => map.get(w) ?? Infinity;
}
