// Checks for Bedtime, the upcoming alarm and timer presets (shell/alarms.mjs, board #78). node --test
// shell/test/bedtime.test.mjs. HOME is a temporary folder; phone-alarmd and phone-notifyd are not running (the module
// copes: its routes still save and answer).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bed-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const A = await import("../alarms.mjs");
const F = await import("../focus.mjs");
const post = (p, b) => A.handle(p, "POST", b);
const STATE = path.join(process.env.HOME, ".local/share/phone");

test("Bedtime: a hidden wake alarm on the mornings after the chosen nights, the Sleep Focus on the same window", async () => {
  const r = await post("/api/alarms/bedtime", { on: true, sleep: "23:30", wake: "06:45", days: [0, 1, 2, 3, 4], remind: 15 });
  assert.equal(r.ok, true);
  assert.ok(!r.alarms.some((a) => a.id === "bedtime"));                // not in the list
  assert.equal(r.bedtime.on, true); assert.equal(r.bedtime.alarm.time, "06:45");
  assert.deepEqual(r.bedtime.alarm.days, [1, 2, 3, 4, 5]);            // Sunday to Thursday nights: Monday to Friday mornings
  const saved = JSON.parse(fs.readFileSync(path.join(STATE, "alarms.json"), "utf8"));
  assert.equal(saved.alarms.find((a) => a.id === "bedtime").label, "Wake up");
  await new Promise((ok) => setTimeout(ok, 50));
  const sleep = F.state().modes.find((m) => m.id === "sleep").schedule;
  assert.deepEqual(sleep, { on: true, start: "23:30", end: "06:45", days: [0, 1, 2, 3, 4] });
  await new Promise((ok) => setTimeout(ok, 120));
  const w = JSON.parse(fs.readFileSync(path.join(STATE, "wakeups.json"), "utf8")).wakeups.filter((x) => x.id.startsWith("bedtime:"));
  assert.equal(w.length, 1);
  const sleepAt = Number(w[0].id.split(":")[1]);
  assert.equal(new Date(sleepAt).getHours() * 60 + new Date(sleepAt).getMinutes(), 23 * 60 + 30);
  assert.equal(w[0].at, sleepAt - 15 * 60000);
  assert.equal((await post("/api/alarms/bedtime", { sleep: "25:00" })).ok, false);
  assert.equal((await post("/api/alarms/bedtime", { remind: 20 })).ok, false);
  assert.equal((await post("/api/alarms/delete", { id: "bedtime" })).ok, false);
  const off = await post("/api/alarms/bedtime", { on: false });
  assert.equal(off.bedtime.alarm.on, false);
  assert.equal(F.state().modes.find((m) => m.id === "sleep").schedule.on, false);
});

test("a sleep time after midnight wakes the same day", () => {
  const { wakeDays, bedtime } = A._test;
  assert.deepEqual(wakeDays(bedtime({ bedtime: { sleep: "00:30", wake: "08:00", days: [6] } })), [6]);
  assert.deepEqual(wakeDays(bedtime({ bedtime: { sleep: "22:00", wake: "06:00", days: [6] } })), [0]);
});

test("the next ring: skipped repeats and past one-off alarms are passed over", () => {
  const { nextRing } = A._test;
  const now = new Date(2026, 10, 9, 6, 0).getTime();                     // Monday 6:00
  const mon7 = new Date(2026, 10, 9, 7, 0).getTime(), tue7 = new Date(2026, 10, 10, 7, 0).getTime();
  const d = { alarms: [{ id: "a", time: "07:00", days: [1, 2], on: true }, { id: "b", time: "05:00", days: [], on: true, at: now - 3600000 }] };
  assert.deepEqual([nextRing(d, now).a.id, nextRing(d, now).at], ["a", mon7]);
  d.alarms[0].skipUntil = mon7;
  assert.equal(nextRing(d, now).at, tue7);
  d.alarms.push({ id: "c", time: "06:30", days: [], on: true, at: new Date(2026, 10, 9, 6, 30).getTime() });
  assert.equal(nextRing(d, now).a.id, "c");
});

test("timer presets: 8 at most, 1 s to 24 h, no repeats", async () => {
  const r = await post("/api/alarms/settings", { presets: [120, 120, 0, 90000, 45, 600, 7, 8, 9, 10, 11, 12] });
  assert.deepEqual(r.settings.presets, [120, 45, 600, 7, 8, 9, 10, 11]);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
