// Settings > Battery's plain-language explainer (board #41, shell/ui/battery-explain.js).
//   node --test shell/test/batteryexplain.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { explainBattery, levelAt } from "../ui/battery-explain.js";

const H = 3600 * 1000, now = 1_800_000_000_000;
const hist = (from, to, l0, l1) => {      // a straight drop from l0 to l1, a point every 10 min
  const out = [];
  for (let t = from; t <= to; t += 10 * 60 * 1000) out.push({ t, l: Math.round(l0 + (l1 - l0) * (t - from) / (to - from)), c: 0 });
  return out;
};
const details = (o = {}) => ({ ok: true, level: 64, status: "Discharging", plugged: false, history: hist(now - 4 * H, now, 90, 64), sleep: null, ...o });
const usage = (o = {}) => ({ ok: true, since: now - 4 * H, sinceKind: "unplugged", totalSec: 3000, items: [], ...o });

test("levelAt finds the first point at or after a time, within 30 min", () => {
  const h = [{ t: 1000, l: 80 }, { t: 5000, l: 79 }];
  assert.equal(levelAt(h, 900), 80);
  assert.equal(levelAt(h, 1001), 79);
  assert.equal(levelAt(h, 5000 + 31 * 60 * 1000), null);
});

test("the headline gives the drop and the rate since unplugged", () => {
  const x = explainBattery({ details: details(), usage: usage(), power: { screenTimeout: 60, saver: false } }, now);
  assert.equal(x.head, "Down 26% in 4 h since you unplugged, about 6.5% an hour.");
});

test("no history or a short time: a plain headline", () => {
  assert.equal(explainBattery({ details: details({ history: [] }), usage: usage() }, now).head, "At 64%. Here is what used the battery since you unplugged.");
  assert.equal(explainBattery({ details: details({ plugged: true, status: "Charging" }), usage: usage({ sinceKind: "boot" }) }, now).head,
    "On the charger now. Here is what used the battery since the phone started.");
});

test("kept awake by SSH: the reason, the cost and the tip", () => {
  const sleep = { screenOffNowS: 3 * 3600, asleepS: 600, held: { ssh: 2.5 * 3600, charger: 100 } };
  const x = explainBattery({ details: details({ sleep }), usage: usage() }, now);
  assert.match(x.lines[0], /stayed awake 94% of the time, kept up by a computer connected over SSH \(2 h 30 min\)/);
  assert.match(x.lines[0], /10 to 30 times/);
  assert.ok(x.tips.some((t) => /Close SSH sessions/.test(t)));
});

test("a phone that sleeps gets no tips for it", () => {
  const sleep = { screenOffNowS: 3 * 3600, asleepS: 2.9 * 3600, held: {}, battOff: { pct: 3, s: 3 * 3600 } };
  const x = explainBattery({ details: details({ sleep }), usage: usage(), power: { screenTimeout: 30 } }, now);
  assert.equal(x.lines[0], "With the screen off the phone slept 97% of the time, as it should.");
  assert.equal(x.lines[1], "Screen off on battery it lost about 1.0% an hour, close to the 1% it uses asleep.");
  assert.deepEqual(x.tips, []);
});

test("the top users in plain words, with what the list cannot show", () => {
  const items = [{ name: "Player", kind: "app", sec: 900, share: 34.2 }, { name: "Phone shell", kind: "system", sec: 500, share: 18 },
    { name: "Display and compositor", kind: "system", sec: 200, share: 7.25 }, { name: "Notes", kind: "app", sec: 10, share: 1 }];
  const x = explainBattery({ details: details(), usage: usage({ items }) }, now);
  const l = x.lines.find((s) => /processor/.test(s));
  assert.equal(l, "Most of the processor's work went to Player (34%), the home and lock screens (18%) and drawing the screen (7.3%). " +
    "The lit screen is usually the biggest single cost and is not part of this list.");
  assert.ok(x.tips.some((t) => /^Player used the most/.test(t)));
});

test("battery saver and screen timeout tips only where they apply", () => {
  const low = details({ level: 30, history: hist(now - 2 * H, now, 52, 30) });
  const x = explainBattery({ details: low, usage: usage({ since: now - 2 * H }), power: { saver: false, screenTimeout: 300 } }, now);
  assert.ok(x.tips.some((t) => /Battery saver/.test(t)));
  assert.ok(x.tips.some((t) => /shorter screen timeout/.test(t)));
  const y = explainBattery({ details: low, usage: usage({ since: now - 2 * H }), power: { saver: true, screenTimeout: 30 } }, now);
  assert.deepEqual(y.tips, []);
});

test("no details: nothing to explain", () => {
  assert.equal(explainBattery({ details: null }), null);
  assert.equal(explainBattery({ details: { ok: false } }), null);
});

test("no em dashes in anything it says", () => {
  const sleep = { screenOffNowS: 3 * 3600, asleepS: 600, held: { ssh: 9000, inhibitor: 4000 }, battOff: { pct: 30, s: 3 * 3600 } };
  const items = [{ name: "Player", kind: "app", sec: 900, share: 50 }];
  const x = explainBattery({ details: details({ level: 20, history: hist(now - 2 * H, now, 50, 20), sleep }), usage: usage({ since: now - 2 * H, items }),
    power: { saver: false, screenTimeout: 300 } }, now);
  for (const s of [x.head, ...x.lines, ...x.tips]) assert.ok(!s.includes("—"), s);
});
