// Custom wake phrases (board #263): checks, the saved list, keyword lines, the second check, Test it's score, auto-tune.
//   node --test shell/test/wakephrases.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as WP from "../wakephrases.mjs";
import { loadBpe } from "../kwstokens.mjs";

// a tiny model: every letter is a piece, plus the word-start marker
const P = new Map([["▁", -2], ...[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => [c, -3])]);

test("checkPhrase: refusals", () => {
  assert.match(WP.checkPhrase("", P).error, /Type a phrase/);
  assert.match(WP.checkPhrase("Hey 9", P).error, /numbers/);
  assert.match(WP.checkPhrase("Hey Bob", P).error, /3 syllables/);
  assert.match(WP.checkPhrase("okay stop", P).error, /already listens/);
  assert.match(WP.checkPhrase("one two three four five six", P).error, /one to five words/);
  assert.match(WP.checkPhrase("Hey Ünïcødé ok", new Map([["▁", -1], ["H", -1]])).error, /cannot spell/);
  assert.match(WP.checkPhrase("Hey @bc", P).error, /letters only/);
});

test("checkPhrase: tidies the text and warns about false alarms", () => {
  const ok = WP.checkPhrase("  hey   juniper, ", P);
  assert.equal(ok.text, "Hey Juniper");
  assert.equal(ok.syllables, 4);
  assert.equal(WP.checkPhrase("Hey Alexa", P).warn.includes("Other assistants"), true);
  // the warnings that need the keyboard's word list only run where it is (the phone, or the port's copy)
  const common = WP.checkPhrase("Hey there friend", P);
  assert.ok(!common.error);
});

test("defaultTuning: measured names keep theirs, single words are stricter", () => {
  assert.deepEqual(WP.defaultTuning("Hey Computer"), [2.5, 0.08]);
  assert.deepEqual(WP.defaultTuning("OK Agent"), [2.5, 0.08]);
  assert.deepEqual(WP.defaultTuning("Hey Juniper"), [2.0, 0.15]);
  assert.deepEqual(WP.defaultTuning("Ovaltine"), [1.5, 0.25]);
});

test("normalize: null and [] follow the name; dupes dropped; numbers clamped; at most 4", () => {
  assert.deepEqual(WP.normalize(null, P), { list: null });
  assert.deepEqual(WP.normalize([], P), { list: null });
  const r = WP.normalize(["hey juniper", { text: "Hey Juniper" }, { text: "Hey Computer", boost: 9, thr: 0.3, tuned: { at: 5, tries: 3, hits: 3, near: 16, fired: 0 } }], P);
  assert.equal(r.list.length, 2);
  assert.deepEqual(r.list[0], { text: "Hey Juniper", boost: 2, thr: 0.15 });
  assert.deepEqual(r.list[1], { text: "Hey Computer", boost: 2.5, thr: 0.3, tuned: { at: 5, tries: 3, hits: 3, near: 16, fired: 0 } });
  assert.match(WP.normalize(["Hey Juniper", "Hey Computer", "Hey Ovaltine", "Hey Valentina", "Hey Galadriel"], P).error, /Up to 4/);
  assert.equal(WP.normalize(["Hey Bob"], P).text, "Hey Bob");
  assert.match(WP.normalize("Hey Juniper", P).error, /list/);
});

test("phraseLines tag each phrase so a hit names it", () => {
  const { list } = WP.normalize(["Hey Juniper", "Okay Ovaltine"], P);
  const lines = WP.phraseLines(P, list);
  assert.equal(lines[0], "▁ H E Y ▁ J U N I P E R :2 #0.15 @W0_HEY_JUNIPER");
  assert.match(lines[1], /:2 #0\.15 @W1_OKAY_OVALTINE$/);
  assert.equal(WP.tagIndex("W1_OKAY_OVALTINE"), 1);
  assert.equal(WP.tagIndex("HEY_AGENT"), -1);
});

test("heardPhrase: whisper's text must hold the phrase, not just its last word", () => {
  assert.equal(WP.heardPhrase("", "Hey Juniper"), true);                         // nothing heard never rejects
  assert.equal(WP.heardPhrase("Hey Juniper, what time is it?", "Hey Juniper"), true);
  assert.equal(WP.heardPhrase("Hay juniper", "Hey Juniper"), true);
  assert.equal(WP.heardPhrase("okay, juniper", "OK Juniper"), true);
  assert.equal(WP.heardPhrase("The juniper bushes need water.", "Hey Juniper"), false);
  assert.equal(WP.heardPhrase("Wake up little juniper", "Wake Up Juniper"), true);
  assert.equal(WP.heardPhrase("Juniper is here", "Wake Up Juniper"), false);
  assert.equal(WP.heardPhrase("ovaltines", "Ovaltine"), true);
  assert.equal(WP.lastWord("Hey Juniper"), "juniper");
});

test("nearMisses: close but not the phrase, plus everyday talk", () => {
  const n = WP.nearMisses("Hey Juniper");
  assert.ok(n.length >= 8);
  assert.ok(n.some((s) => /the juniper/i.test(s)));
  assert.ok(n.every((s) => !/^hey juniper\b/i.test(s)));
  assert.ok(WP.nearMisses("Ovaltine").length >= 7);
});

test("hasSpeech: quiet audio is not a try", () => {
  const quiet = Buffer.alloc(32000);
  assert.equal(WP.hasSpeech(quiet), false);
  const loud = Buffer.alloc(32000);
  for (let i = 0; i < 16000; i++) loud.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), i * 2);
  assert.equal(WP.hasSpeech(loud), true);
});

// a fake spotter: a clip "passes" a line when its first byte (its loudness, as a stand-in) clears the line's threshold
const fakeSpot = (pcm, lines) => {
  const thr = Number(/#([\d.]+)/.exec(lines[0])[1]), boost = Number(/:([\d.]+)/.exec(lines[0])[1]);
  const marks = [];
  for (let i = 0; i < pcm.length; i++) if (pcm[i] > 0) marks.push(pcm[i] / 100);
  return Promise.resolve(marks.filter((m) => m * boost / 2 >= thr).map(() => "T"));
};
const clip = (score) => { const b = Buffer.alloc(64); b[10] = Math.round(score * 100); return b; };

test("strength: the strictest threshold the try still passes", async () => {
  const ph = { text: "Hey Juniper", boost: 2 };
  assert.deepEqual(await WP.strength(clip(0.4), P, ph, {}, fakeSpot), { thr: 0.35, label: "strong" });
  assert.deepEqual(await WP.strength(clip(0.2), P, ph, {}, fakeSpot), { thr: 0.15, label: "good" });
  assert.deepEqual(await WP.strength(clip(0.09), P, ph, {}, fakeSpot), { thr: 0.08, label: "weak" });
  assert.deepEqual(await WP.strength(clip(0.01), P, ph, {}, fakeSpot), { thr: null, label: "missed" });
});

test("tune: needs 3 tries; passes every try; fewest near misses; middle of those", async () => {
  assert.equal((await WP.tune({ tries: [clip(0.3)], near: [], pieces: P, text: "Hey Juniper", spotFn: fakeSpot })).ok, false);
  // tries score 0.2 to 0.3: thresholds up to boost*0.2/2 pass; near misses at 0.12 fire on the loosest settings
  const r = await WP.tune({ tries: [clip(0.2), clip(0.25), clip(0.3)], near: [clip(0.12)], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.equal(r.ok, true);
  assert.equal(r.hits, 3);
  assert.equal(r.fired, 0);
  assert.ok(r.boost * 0.12 / 2 < r.thr, "the pick does not fire on the near miss");
  assert.ok(r.boost * 0.2 / 2 >= r.thr, "the pick hears the weakest try");
  const none = await WP.tune({ tries: [clip(0.01), clip(0.01), clip(0.01)], near: [], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.equal(none.ok, false);
  assert.match(none.error, /louder/);
  // two of three tries heard at the default, the third at no setting: keep the default and say a try was missed
  const two = await WP.tune({ tries: [clip(0.3), clip(0.3), clip(0.01)], near: [], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.deepEqual([two.ok, two.boost, two.thr, two.missed], [true, 2, 0.15, 1]);
  // a stricter setting has to save at least 2 near-miss wakes: one is noise
  const n1 = await WP.tune({ tries: [clip(0.4), clip(0.4), clip(0.4)], near: [clip(0.16)], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.deepEqual([n1.boost, n1.thr, n1.fired], [2, 0.15, 1]);
  const n2 = await WP.tune({ tries: [clip(0.4), clip(0.4), clip(0.4)], near: [clip(0.16), clip(0.17)], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.equal(n2.fired, 0);
  assert.ok(n2.thr > 0.15);
});

test("tune: keeps the default when it hears every try; loosens only as far as the tries need", async () => {
  // Hey Juniper's default is 2/0.15: tries at 0.3+ pass it, so tune keeps it rather than tightening on 3 tries
  const keep = await WP.tune({ tries: [clip(0.3), clip(0.35), clip(0.4)], near: [], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.deepEqual([keep.boost, keep.thr, keep.kept], [2, 0.15, true]);
  // a weak try at 0.12 misses the default (0.12 < 0.15): the pick is the nearest looser setting that hears it
  const loose = await WP.tune({ tries: [clip(0.12), clip(0.3), clip(0.4)], near: [], pieces: P, text: "Hey Juniper", spotFn: fakeSpot });
  assert.equal(loose.kept, false);
  assert.ok(loose.boost * 0.12 / 2 >= loose.thr, "hears the weak try");
  assert.ok(loose.boost / loose.thr <= 2 / 0.1 + 1e-9, "no looser than it needs: " + loose.boost + "/" + loose.thr);
});

// the real model where it is installed (the phone) or next to the port (the Mac)
const MODEL = [path.join(os.homedir(), ".local/share/phone/assistant/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model"),
  path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../tmp/media/wake122/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model")].find((f) => fs.existsSync(f));
test("the real model spells usual phrases", { skip: !MODEL && "no bpe.model here" }, () => {
  const R = loadBpe(MODEL);
  for (const p of ["Hey Juniper", "OK Computer", "Wake Up Computer", "Hello Atlas"]) assert.ok(!WP.checkPhrase(p, R).error, p);
  const { list } = WP.normalize(["Hey Computer"], R);
  assert.equal(WP.phraseLines(R, list)[0], "▁HE Y ▁COMP U TER :2.5 #0.08 @W0_HEY_COMPUTER");
});
