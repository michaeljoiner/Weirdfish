// speechfix.mjs: name biasing of the final speech text (issue #1431). Made-up names only.
// Run: node shell/test/speechfix.test.mjs   (no phone needed; uses port/keyboard/data/en.words when present)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildVocab, correct, loadRank, phoneKey } from "../speechfix.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const wordsFile = [path.join(here, "../../../keyboard/data/en.words"), "/usr/local/lib/phone-osk/data/en.words"].find((f) => fs.existsSync(f));
const rank = wordsFile ? loadRank(fs.readFileSync(wordsFile, "utf8"))
  : ((top) => (w) => (top.has(w) ? 0 : Infinity))(new Set("the to a my and in on of i'll call you when get home from store mom says weather is perfect for picnic text open check".split(" ")));
const vocab = buildVocab({
  apps: ["Half-Life", "Focus Timer", "Image Viewer", "Steam", "Notes", "Photos", "YT Music"],
  contacts: ["Mom", "Tobias Lindqvist", "Anneliese Vogel", "Rohan Mehta", "Mei Ling Zhou", "Yusuf Demir"],
  rank,
});
const fix = (t) => correct(t, vocab, { rank }).text;
// near misses that change
assert.equal(fix("Call Tobias Lindfist"), "Call Tobias Lindqvist");
assert.equal(fix("Message analyst Vogel that I'm running late."), "Message Anneliese Vogel that I'm running late.");
assert.equal(fix("Text Rohanmater I'm outside."), "Text Rohan Mehta I'm outside.");
assert.equal(fix("Open half lathe"), "Open Half-Life");
assert.equal(fix("Restart Hypolend."), "Restart Hyprland.");
assert.equal(fix("Check the snaprigan temperature."), "Check the Snapdragon temperature.");
assert.equal(fix("Check the snack dragon temperature."), "Check the snack dragon temperature.");   // common words, no cue
assert.equal(fix("Turn on grey scale."), "Turn on Grayscale.");
// ordinary speech that must not change
for (const t of ["I'll call you when I get home from the store.", "My mom says the weather is perfect for a picnic.",
  "The kernel of corn got stuck in my teeth.", "Open Gmail and check my inbox.", "Send a message to Rohan Mehta saying hi.",
  "Turn on the always on display.", "Open Notification Settings.", "Open Image Dimer." /* no cue before Dimer: Demir is a contact half */,
  "The steam from the kettle fogged up the window.", "The role of the placenta is to nourish the foetus.", "Set your phasers on stun.",
  "I have a lot of money in my savings account.", "The blossoms will be out in a few days.", "Please send the photos from the weekend."])
  assert.equal(fix(t), t.replace("Open Image Dimer.", "Open Image Viewer."), t);
assert.equal(phoneKey("Lindqvist"), phoneKey("Lindkvist"));
assert.equal(correct("Open Hypolend", vocab, { rank }).changes[0].to, "Hyprland");
console.log("speechfix ok");
