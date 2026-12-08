// Plain-node checks for Maps spoken directions (apps/maps/voice.js): distances in words, road names, and which
// prompt is said when along a drive, a walk, a reroute and an arrival.
// Run: node phone-seed/shell/test/mapsvoice.test.mjs   (no framework, no phone needed)

import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { distWords, roadSpeech, phrase, Planner } = require("../../apps/maps/voice.js");

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 60).join("\n     ")}`); }
}

const FT = 0.3048, MI = 1609.344;
test("distances in feet and miles", () => {
  assert.equal(distWords(500 * FT, true), "500 feet");
  assert.equal(distWords(160, true), "500 feet");
  assert.equal(distWords(30, true), "100 feet");
  assert.equal(distWords(5, true), "50 feet");
  assert.equal(distWords(0.25 * MI, true), "a quarter mile");
  assert.equal(distWords(0.5 * MI, true), "half a mile");
  assert.equal(distWords(0.8 * MI, true), "three quarters of a mile");
  assert.equal(distWords(1.1 * MI, true), "1 mile");
  assert.equal(distWords(2.6 * MI, true), "2.5 miles");
  assert.equal(distWords(3 * MI, true), "3 miles");
  assert.equal(distWords(14.4 * MI, true), "14 miles");
});
test("distances in metres and kilometres", () => {
  assert.equal(distWords(48, false), "50 meters");
  assert.equal(distWords(330, false), "300 meters");
  assert.equal(distWords(800, false), "800 meters");
  assert.equal(distWords(1100, false), "1 kilometer");
  assert.equal(distWords(1600, false), "1.5 kilometers");
  assert.equal(distWords(12400, false), "12 kilometers");
});
test("road names said in full", () => {
  assert.equal(roadSpeech("Turn right onto Main St"), "Turn right onto Main Street");
  assert.equal(roadSpeech("Take the exit toward I-80 E"), "Take the exit toward Interstate eighty East");
  assert.equal(roadSpeech("Merge onto US 101 N"), "Merge onto U S one oh one North");
  assert.equal(roadSpeech("Continue on CA 113"), "Continue on California one thirteen");
  assert.equal(roadSpeech("Turn left onto I-880"), "Turn left onto Interstate eight eighty");
  assert.equal(roadSpeech("Turn left onto Main Blvd N"), "Turn left onto Main Boulevard North");
  assert.equal(roadSpeech("Turn left onto Washington Street"), "Turn left onto Washington Street");
  assert.equal(roadSpeech("Head north on Dr. Martin Luther King Jr. Way"), "Head north on Dr. Martin Luther King Jr. Way");
});
test("arrival side", () => {
  assert.equal(phrase({ type: "arrive", modifier: "right", text: "x" }), "your destination is on the right");
  assert.equal(phrase({ type: "arrive", modifier: "", text: "x" }), "your destination is ahead");
});

// A drive: depart, a long stretch at 13 m/s (30 mph), a right turn, a left 60 m after it, a long fast road, arrive.
const drive = [
  { type: "depart", text: "Head north on Oak Street", road: "Oak Street", distance: 900, duration: 70 },
  { type: "turn", modifier: "right", text: "Turn right onto Main Street", road: "Main Street", distance: 60, duration: 8 },
  { type: "turn", modifier: "left", text: "Turn left onto Elm Road", road: "Elm Road", distance: 8000, duration: 320 },
  { type: "turn", modifier: "right", text: "Turn right onto Pine Avenue", road: "Pine Avenue", distance: 400, duration: 35 },
  { type: "arrive", modifier: "right", text: "Arrive, the destination is on your right", road: "", distance: 0, duration: 0 },
];
// Drive the route in 5 m ticks and collect what is said, with the distance to the next turn when it was said.
function run(steps, mode, imperial, startAt = 0) {
  const p = new Planner({ mode, imperial, destName: "Joe's Cafe, 12 Pine Avenue" });
  const at = [0]; for (let i = 1; i < steps.length; i++) at.push(at[i - 1] + steps[i - 1].distance);
  const total = at[at.length - 1];
  const said = [];
  said.push([p.start(steps, at[1] - startAt), Math.round(at[1] - startAt)]);
  for (let x = startAt + 5; x <= total + 5; x += 5) {
    let ni = at.findIndex((a, i) => i > 0 && a > x); if (ni < 0) ni = steps.length - 1;
    const toNext = Math.max(0, at[ni] - x);
    const t = p.update({ steps, ni, toNext, arrived: total - x < 30 });
    if (t) said.push([t, Math.round(toNext)]);
  }
  return said;
}
test("drive: what is said and when", () => {
  const s = run(drive, "driving", true);
  const texts = s.map((x) => x[0]);
  assert.deepEqual(texts, [
    "Head north on Oak Street.",
    "In half a mile, turn right onto Main Street.",
    "In 500 feet, turn right onto Main Street, then turn left onto Elm Road.",
    "Turn right onto Main Street, then turn left onto Elm Road.",
    "Turn left onto Elm Road.",
    "Continue on Elm Road for 5 miles.",
    "In 1 mile, turn right onto Pine Avenue.",        // after a fast road (25 m/s) the prompts come earlier
    "In 1,000 feet, turn right onto Pine Avenue.",
    "Turn right onto Pine Avenue.",
    "In 400 feet, your destination is on the right.",
    "You have arrived at Joe's Cafe.",
  ], JSON.stringify(s, null, 1));
  const near = s.find((x) => x[0].startsWith("In 500 feet, turn right onto Main"));
  assert.ok(near[1] <= 160 && near[1] >= 140, "near prompt at about 12 s out: " + near[1]);
});
test("drive: nothing is said twice", () => {
  const texts = run(drive, "driving", true).map((x) => x[0]);
  assert.equal(new Set(texts).size, texts.length);
});
test("drive: a fix that jumps past several prompts says only the closest", () => {
  const p = new Planner({ mode: "driving", imperial: true });
  p.start(drive, 900);
  assert.equal(p.update({ steps: drive, ni: 1, toNext: 40 }), "Turn right onto Main Street, then turn left onto Elm Road.");
  assert.equal(p.update({ steps: drive, ni: 1, toNext: 20 }), null);
});
test("start close to the first turn joins it", () => {
  assert.equal(new Planner({ mode: "driving", imperial: true }).start(drive, 100), "Head north on Oak Street, then turn right onto Main Street.");
});
test("metric drive uses metres", () => {
  const texts = run(drive, "driving", false).map((x) => x[0]);
  assert.ok(texts.includes("In 800 meters, turn right onto Main Street."), texts.join(" | "));
  assert.ok(texts.includes("In 1.5 kilometers, turn right onto Pine Avenue."), texts.join(" | "));
  assert.ok(texts.includes("Continue on Elm Road for 8 kilometers."), texts.join(" | "));
});
test("walk: short prompts, no far ones for short blocks", () => {
  const walk = [
    { type: "depart", text: "Head east on 1st Street", road: "1st Street", distance: 200, duration: 150 },
    { type: "turn", modifier: "left", text: "Turn left onto B Street", road: "B Street", distance: 120, duration: 90 },
    { type: "arrive", modifier: "left", text: "Arrive, the destination is on your left", road: "", distance: 0, duration: 0 },
  ];
  const texts = run(walk, "walking", true).map((x) => x[0]);
  assert.deepEqual(texts, ["Head east on 1st Street.", "In 150 feet, turn left onto B Street.", "Turn left onto B Street.", "In 150 feet, your destination is on the left.", "You have arrived at Joe's Cafe."], texts.join(" | "));
});
test("reroute names the next turn", () => {
  const p = new Planner({ mode: "driving", imperial: true });
  p.start(drive, 900);
  const r = [{ type: "depart", text: "Head south on Oak Street", distance: 300, duration: 25 }, drive[3], drive[4]];
  assert.equal(p.rerouted(r, 300), "New route. In 1,000 feet, turn right onto Pine Avenue.");
  assert.equal(p.update({ steps: r, ni: 1, toNext: 290 }), null);
  assert.equal(p.update({ steps: r, ni: 1, toNext: 140 }), "In 500 feet, turn right onto Pine Avenue.");
});
test("highway speed: the far prompt comes at a mile", () => {
  const hw = [
    { type: "depart", text: "Head west on US 101 N", road: "US 101 N", distance: 12000, duration: 400 },
    { type: "off ramp", modifier: "right", text: "Take the exit on the right toward CA 113", road: "CA 113", distance: 2000, duration: 120 },
    { type: "arrive", modifier: "", text: "Arrive at your destination", road: "", distance: 0, duration: 0 },
  ];
  const s = run(hw, "driving", true);
  const far = s.find((x) => x[0].startsWith("In 1 mile"));
  assert.ok(far, s.map((x) => x[0]).join(" | "));
  assert.equal(far[0], "In 1 mile, take the exit on the right toward California one thirteen.");
  assert.equal(s[0][0], "Head west on U S one oh one North.");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
