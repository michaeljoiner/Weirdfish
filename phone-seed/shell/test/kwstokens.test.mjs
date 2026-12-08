// Wake words from the name (board #122): the spotter's tokenizer (kwstokens.mjs) and the keyword lines.
//   node --test shell/test/kwstokens.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode, loadBpe, nameLines, nameAdvice, plainName, syllables } from "../kwstokens.mjs";
import { wakeHeardName } from "../assistant-intents.mjs";

test("Viterbi picks the pieces with the best total score, not the longest first", () => {
  const P = new Map([["▁", -4.6], ["N", -4.2], ["O", -4.7], ["V", -5], ["A", -5], ["▁NO", -6.3], ["▁NOV", -20], ["VA", -15]]);
  assert.deepEqual(encode(P, "nova"), ["▁NO", "V", "A"]);       // -6.3-5-5 beats -20-5 and -6.3-15
  assert.equal(encode(P, "nox"), null);                          // X is not in the model: it cannot be heard
});

// the real model, where it is installed (the phone) or downloaded next to the port (the Mac)
const MODEL = [path.join(os.homedir(), ".local/share/phone/assistant/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model"),
  path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../tmp/media/wake122/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model")].find((f) => fs.existsSync(f));
test("the real model: the same pieces as sentencepiece, and the name's lines", { skip: !MODEL && "no bpe.model here" }, () => {
  const P = loadBpe(MODEL);
  // sentencepiece's own output for these (checked on 1143 phrases, tmp/media/wake122/cmp.mjs)
  assert.deepEqual(encode(P, "HEY COMPUTER"), ["▁HE", "Y", "▁COMP", "U", "TER"]);
  assert.deepEqual(encode(P, "OKAY COMPUTER"), ["▁OKAY", "▁COMP", "U", "TER"]);
  assert.deepEqual(encode(P, "HEY JUNIPER"), ["▁HE", "Y", "▁JU", "N", "I", "PER"]);
  assert.deepEqual(encode(P, "HEY MAXIMILIAN"), ["▁HE", "Y", "▁MA", "X", "IM", "IL", "IAN"]);
  // the default keeps Hey Computer's measured line exactly (board #37: boost 2.5, threshold 0.08)
  assert.deepEqual(nameLines(P, "Computer"), ["▁HE Y ▁COMP U TER :2.5 #0.08 @HEY_COMPUTER", "▁O K ▁COMP U TER :2.5 #0.08 @OK_COMPUTER",
    "▁OKAY ▁COMP U TER :2.5 #0.08 @OKAY_COMPUTER"]);
  assert.equal(nameLines(P, "Juniper")[0], "▁HE Y ▁JU N I PER :2 #0.15 @HEY_JUNIPER");
});

test("the second check hears the name, with Hey or OK", () => {
  assert.equal(wakeHeardName("Computer", "OK computer, what time is it"), true);
  assert.equal(wakeHeardName("Computer", "Hey computers"), true);
  assert.equal(wakeHeardName("Juniper", "hey juniper"), true);
  assert.equal(wakeHeardName("Juniper", "hey jupiter"), false);
  assert.equal(wakeHeardName("Ada Lovelace", "okay lovelace"), true);
});

test("names: accents and apostrophes, syllables, refusals and warnings, the bare name (owner 2026-11-18)", () => {
  assert.equal(plainName("José"), "JOSE");
  assert.equal(plainName("D’Arcy"), "DARCY");
  assert.equal(plainName("Mary-Jane"), "MARY JANE");
  assert.equal(syllables("Agent"), 2); assert.equal(syllables("Computer"), 3); assert.equal(syllables("Juniper"), 3);
  assert.equal(syllables("Mike"), 1); assert.equal(syllables("José"), 2); assert.equal(syllables("Zoë"), 2);
  for (const bad of ["Phone", "Home", "Okay", "Mike"]) assert.ok(nameAdvice(bad).error, "refused: " + bad);
  assert.deepEqual(nameAdvice("Agent"), { syllables: 2, bare: false, warn: null });
  assert.equal(nameAdvice("Computer").bare, false);                  // an everyday word: only with Hey or OK
  assert.equal(nameAdvice("Juniper").bare, false);                   // an English word: only with Hey or OK
  assert.equal(nameAdvice("Valentina").bare, true);                  // not a word at all: the name alone too
  for (const w of ["Buddy", "Siri", "Nova"]) assert.ok(nameAdvice(w).warn, "warned: " + w);
});
test("the real model: Agent's lines, the bare name, an accented name", { skip: !MODEL && "no bpe.model here" }, () => {
  const P = loadBpe(MODEL);
  assert.deepEqual(nameLines(P, "Agent"), ["▁HE Y ▁A G ENT :2.5 #0.08 @HEY_AGENT", "▁O K ▁A G ENT :2.5 #0.08 @OK_AGENT", "▁OKAY ▁A G ENT :2.5 #0.08 @OKAY_AGENT"]);
  assert.equal(nameLines(P, "Juniper").length, 3);
  assert.match(nameLines(P, "Valentina")[3], /:1\.5 #0\.25 @VALENTINA$/);
  assert.equal(nameLines(P, "José")[0], "▁HE Y ▁JO SE :2 #0.15 @HEY_JOSE");
  assert.equal(wakeHeardName("José", "hey jose, what time is it"), true);
  assert.equal(wakeHeardName("D'Arcy", "OK Darcy"), true);
});
test("the second check with lead: an everyday name needs Hey or OK before it", () => {
  assert.equal(wakeHeardName("Agent", "Hey agent, what time is it", { lead: true }), true);
  assert.equal(wakeHeardName("Agent", "Pay agent", { lead: true }), true);
  assert.equal(wakeHeardName("Agent", "The agent called me back", { lead: true }), false);
  assert.equal(wakeHeardName("Computer", "the computer is slow"), true);     // Computer keeps its measured check
});
