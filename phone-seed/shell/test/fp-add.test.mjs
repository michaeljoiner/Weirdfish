// #73: the first tap on Settings > Security > Fingerprints > Add must always do something. Source checks, as the page
// needs the whole Settings app to run:   node --test shell/test/fp-add.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, "..", p), "utf8");
const card = read("ui/settings-fingerprints.js");
const settings = read("ui/settings.js");
const server = read("server.mjs");

test("Add is not disabled just because the reader was not ready at load", () => {
  assert.match(card, /add\.disabled = n >= max \|\| !hasPin;/);
  assert.doesNotMatch(card, /add\.disabled = !fps\.available/);
});

test("a tap with the reader not ready asks again, shows it, and says why if it still is not", () => {
  assert.match(card, /\/api\/fingerprints\?fresh=1/);
  assert.match(card, /Checking the reader…/);
  assert.match(card, /The fingerprint reader is not answering/);
});

test("the server honours fresh=1", () => {
  assert.match(server, /fprint\.list\(\{ fresh: url\.searchParams\.get\("fresh"\) === "1" \}\)/);
});

test("a pad on screen stops older Security loads from wiping it", () => {
  assert.match(settings, /const show = \(pad\) => \{ secGen\+\+;/);
});

test("an enrol start that fails outright says so at once", () => {
  assert.match(card, /catch \(e\) \{ x = \{ ok: false, data: \{ error: "Could not reach the phone's server" \} \}; \}/);
});
