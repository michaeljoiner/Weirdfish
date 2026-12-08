// The Name step's wake word check (board #341): "Agent", the default, showed "the wake word listener cannot spell"
// on a fresh release image, because the spotter's model is not there yet and the missing file read as a spelling error.
//   node --test shell/test/wakecheck.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBpe, wakeNameCheck } from "../kwstokens.mjs";

const MODEL = [path.join(os.homedir(), ".local/share/phone/assistant/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model"),
  path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../tmp/media/wake122/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01/bpe.model")].find((f) => fs.existsSync(f));
const NAMES = ["Agent", "Computer", "Juniper", "Atlas", "Orion", "Jarvis", "Mary-Jane", "José", "O'Neil"];

test("no model yet (a fresh image): the default and ordinary names pass, unverified", () => {
  for (const n of NAMES) {
    const r = wakeNameCheck(null, n);
    assert.equal(r.usable, true, n + ": " + r.reason);
    assert.equal(r.unverified, true);
    assert.doesNotMatch(String(r.reason || ""), /cannot spell/);
  }
});

test("no model yet: names that cannot work are still refused", () => {
  assert.match(wakeNameCheck(null, "Home").reason, /already listens/);
  assert.match(wakeNameCheck(null, "Bob").reason, /2 or more syllables/);
  assert.match(wakeNameCheck(null, "小明").reason, /A to Z/);
});

test("the real model: the default and ordinary names pass, verified", { skip: !MODEL && "no bpe.model here" }, () => {
  const pieces = loadBpe(MODEL);
  for (const n of NAMES) {
    const r = wakeNameCheck(pieces, n);
    assert.equal(r.usable, true, n + ": " + r.reason);
    assert.equal(r.unverified, false);
  }
});

test("a model that lacks the pieces: cannot spell", () => {
  const r = wakeNameCheck(new Map([["▁", -1], ["H", -1]]), "Agent");
  assert.equal(r.usable, false);
  assert.match(r.reason, /cannot spell “Agent”/);
});
