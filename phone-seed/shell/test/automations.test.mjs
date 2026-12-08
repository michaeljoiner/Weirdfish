// Checks for shell/automations.mjs (board #63, docs/SECURITY.md "Automations") with fake settings, a fake confirm
// sheet, a fake clock and files in a temp folder. node --test shell/test/automations.test.mjs   (Mac or phone)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as A from "../automations.mjs";

let now, locked, answer, asked, logs, dir, stateFile, S, acts;
const auth = {
  confirm: async ({ reason, app }) => { asked.push({ reason, app }); return answer === true ? { confirmed: true, method: "fingerprint", token: "t-" + asked.length } : { confirmed: false, reason: answer }; },
  consume: ({ token }) => typeof token === "string" && token.startsWith("t-"),
};
const fresh = () => ({ dnd: false, wifi: { on: true, ssid: "Home" }, bluetooth: { on: true, connected: [] }, brightness: 70, volume: 50, mute: false,
  flashlight: false, nightlight: false, saver: false, dark: false, autoRotate: true, battery: { capacity: 80, charging: false }, locked: false });
function at(h, m, day = 1) { const d = new Date(2026, 10, 1 + ((day - new Date(2026, 10, 1).getDay() + 7) % 7), h, m, 0, 0); return d.getTime(); }   // day: 0 Sunday
function setup() {
  A._reset();
  now = at(12, 0); locked = false; answer = true; asked = []; logs = []; acts = [];
  S = fresh();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-"));
  stateFile = path.join(dir, "state", "automations.json");
  A.init({ dir, stateFile, auth, isLocked: () => locked, log: (l) => logs.push(l), now: () => now, sleep: async (ms) => { now += ms; },
    read: async () => JSON.parse(JSON.stringify({ ...S, locked })),
    act: async (name, value) => {
      acts.push([name, value]);
      if (name === "wifi") S.wifi = { on: value, ssid: value ? S.wifi.ssid : null };
      else if (name === "bluetooth") S.bluetooth.on = value;
      else if (["notify", "open", "media"].includes(name)) { /* no state */ }
      else S[name] = value;
      return { ok: true };
    } });
}
const write = (id, spec) => fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(spec, null, 2));
const shell = (p, b) => A.handle(p, "POST", b, null, { from: "shell" });
const agent = (p, b) => A.handle(p, "POST", b, null, { from: "other" });
const hashOf = async (id) => (await A.handle("/api/automations", "GET", {})).items.find((x) => x.id === id).hash;
async function approve(id) { const r = await shell("/api/automations/approve", { id, hash: await hashOf(id) }); assert.ok(r.ok, JSON.stringify(r)); }

const BEDTIME = { name: "Bedtime", when: { time: "22:30", days: ["sun", "mon", "tue", "wed", "thu"] }, if: { charging: true }, do: [{ dnd: true }, { brightness: 20 }], until: { time: "07:00" } };

test("validation: good files pass, bad ones say why", () => {
  assert.deepEqual(A.validate(BEDTIME), { ok: true, errors: [] });
  const bad = [
    [{ ...BEDTIME, extra: 1 }, /unknown key extra/],
    [{ ...BEDTIME, name: "" }, /name/],
    [{ ...BEDTIME, when: { time: "25:00" } }, /bad time/],
    [{ ...BEDTIME, when: { time: "22:30", days: ["someday"] } }, /bad time/],
    [{ ...BEDTIME, when: { time: "22:30", charger: "plugged" } }, /charger does not go with time/],
    [{ ...BEDTIME, when: { somewhere: true } }, /when: one of/],
    [{ ...BEDTIME, do: [] }, /do: 1 to/],
    [{ ...BEDTIME, do: [{ dnd: true, wifi: false }] }, /one action per step/],
    [{ ...BEDTIME, do: [{ brightness: 0 }] }, /bad value for brightness/],
    [{ ...BEDTIME, do: [{ shell: "rm -rf ~" }] }, /unknown action shell/],
    [{ ...BEDTIME, do: [{ notify: { title: "x".repeat(81) } }] }, /bad value for notify/],
    [{ ...BEDTIME, do: [{ notify: { title: "Hi" } }] }, /until: nothing in do can be put back/],
    [{ ...BEDTIME, if: { raining: true } }, /if: unknown raining/],
    [{ ...BEDTIME, if: { between: ["22:00"] } }, /if: bad between/],
    [{ ...BEDTIME, do: Array(11).fill({ dnd: true }) }, /do: 1 to 10/],
  ];
  for (const [spec, re] of bad) { const v = A.validate(spec); assert.ok(!v.ok && v.errors.some((e) => re.test(e)), JSON.stringify(v.errors) + " vs " + re); }
  assert.equal(A.validate(null).ok, false);
  assert.equal(A.validate([]).ok, false);
});

test("descriptions read as one plain sentence", () => {
  assert.equal(A.describe(BEDTIME), "At 22:30 on Sunday, Monday, Tuesday, Wednesday, Thursday, while charging: turn on Do Not Disturb and set the brightness to 20%. Put it back at 07:00.");
  assert.equal(A.describe({ name: "Car", when: { bluetooth: "Car Audio" }, do: [{ media: "play" }, { volume: 60 }] }), "When \"Car Audio\" connects: play the music and set the volume to 60%.");
  assert.equal(A.describe({ name: "Home", when: { wifi: "Home", state: "disconnected" }, if: { between: ["08:00", "18:00"], days: ["mon", "tue", "wed", "thu", "fri"] }, do: [{ notify: { title: "Left home" } }] }),
    "When the phone leaves the Wi-Fi \"Home\", between 08:00 and 18:00 and on weekdays: show the notification \"Left home\".");
  assert.equal(A.describe({ name: "Low", when: { battery: 20 }, do: [{ saver: true }] }), "When the battery drops below 20%: turn on Battery Saver.");
  assert.match(A.describe({ name: "x", when: {}, do: [] }), /^Not valid/);
});

test("approval: off until the owner confirms in Settings; any edit turns it off again", async () => {
  setup();
  write("bedtime", BEDTIME);
  A.reload();
  assert.equal(A.status("bedtime"), "needs approval");
  assert.equal((await agent("/api/automations/approve", { id: "bedtime", hash: await hashOf("bedtime") })).code, "caller");      // an agent cannot approve
  answer = "cancelled";
  assert.equal((await shell("/api/automations/approve", { id: "bedtime", hash: await hashOf("bedtime") })).ok, false);
  answer = true;
  await approve("bedtime");
  assert.match(asked.at(-1).reason, /^Turn on "Bedtime": At 22:30/);         // the sheet shows the sentence, not only the name
  assert.equal(A.status("bedtime"), "on");
  // same meaning, other key order and spacing: still on
  fs.writeFileSync(path.join(dir, "bedtime.json"), JSON.stringify({ do: BEDTIME.do, until: BEDTIME.until, if: BEDTIME.if, when: BEDTIME.when, name: "Bedtime" }));
  A.reload();
  assert.equal(A.status("bedtime"), "on");
  // a real change: off until approved again
  write("bedtime", { ...BEDTIME, do: [{ dnd: true }, { wifi: false }] });
  A.reload();
  assert.equal(A.status("bedtime"), "changed");
  now = at(22, 30, 1); S.battery.charging = true;
  assert.deepEqual(await A.tick(), []);
  assert.equal(acts.length, 0);
  // off needs no confirm, from anyone
  write("bedtime", BEDTIME); A.reload();
  assert.equal(A.status("bedtime"), "on");
  const n = asked.length;
  assert.ok((await agent("/api/automations/off", { id: "bedtime" })).ok);
  assert.equal(asked.length, n);
  assert.equal(A.status("bedtime"), "off");
  // an invalid file is listed with its errors and never approved
  write("broken", { name: "Broken", when: { time: "nope" }, do: [{ dnd: true }] });
  const list = await A.handle("/api/automations", "GET", {});
  const br = list.items.find((x) => x.id === "broken");
  assert.equal(br.status, "invalid");
  assert.ok(br.errors.length);
  assert.equal((await shell("/api/automations/approve", { id: "broken", hash: undefined })).code, "changed");
  // check: agents preview before writing
  const c = await agent("/api/automations/check", { spec: BEDTIME });
  assert.ok(c.ok && c.description.startsWith("At 22:30"));
});

test("time and until, end to end", async () => {
  setup();
  write("bedtime", BEDTIME); A.reload(); await approve("bedtime");
  now = at(22, 28, 1); await A.tick();
  now = at(22, 30, 1); await A.tick();
  assert.equal(acts.length, 0);                                           // not charging: the condition fails
  S.battery.charging = true;
  now = at(22, 30, 2); A._reset(); A.init({ dir, stateFile, auth, isLocked: () => locked, log: (l) => logs.push(l), now: () => now, sleep: async (ms) => { now += ms; }, read: async () => JSON.parse(JSON.stringify({ ...S, locked })), act: async (n, v) => { acts.push([n, v]); S[n] = v; return { ok: true }; } });
  assert.equal(A.status("bedtime"), "on");                                // the approval survives a restart
  acts = [];
  now = at(22, 29, 1); await A.tick();
  now = at(22, 30, 1); const f = await A.tick();
  assert.deepEqual(f, ["bedtime"]);
  assert.deepEqual(acts, [["dnd", true], ["brightness", 20]]);
  assert.equal(S.dnd, true); assert.equal(S.brightness, 20);
  // the owner sleeps; the phone sleeps from 23:00 to 07:04: the 07:00 "until" comes due 4 minutes late and still runs
  now = at(23, 0, 1); await A.tick();
  now = at(7, 4, 2); const f2 = await A.tick();
  assert.ok(f2.includes("bedtime:until"));
  assert.equal(S.dnd, false); assert.equal(S.brightness, 70);
  // Friday is not in the days
  acts = [];
  now = at(22, 29, 5); await A.tick(); now = at(22, 30, 5); await A.tick();
  assert.equal(acts.length, 0);
  // too late: asleep from 22:00 to 22:45 on Sunday -> logged as missed, not run
  now = at(22, 0, 0); await A.tick();
  now = at(22, 45, 0); await A.tick();
  assert.equal(acts.length, 0);
  const list = await A.handle("/api/automations", "GET", {});
  assert.ok(list.log.some((e) => e.kind === "missed" && e.id === "bedtime"));
});

test("events: charger, lock, unlock, alarm stopped", async () => {
  setup();
  write("charge", { name: "Charge", when: { charger: "plugged" }, do: [{ nightlight: true }] });
  write("unl", { name: "Unl", when: { unlock: true }, do: [{ volume: 30 }] });
  write("wake", { name: "Wake", when: { alarm: "stopped" }, do: [{ notify: { title: "Good morning" } }] });
  A.reload(); for (const id of ["charge", "unl", "wake"]) await approve(id);
  assert.deepEqual(await A.onEvent({ type: "charger", plugged: false }), []);
  assert.deepEqual(await A.onEvent({ type: "charger", plugged: true }), ["charge"]);
  now += 5000;
  assert.deepEqual(await A.onEvent({ type: "unlock" }), ["unl"]);
  now += 5000;
  assert.deepEqual(await A.onEvent({ type: "alarm", ringing: true }), []);
  assert.deepEqual(await A.onEvent({ type: "alarm", ringing: false }), ["wake"]);
  assert.deepEqual(acts.map((a) => a[0]), ["nightlight", "volume", "notify"]);
});

test("state edges: Wi-Fi, Bluetooth and battery", async () => {
  setup();
  write("leave", { name: "Leave", when: { wifi: "Home", state: "disconnected" }, do: [{ bluetooth: false }] });
  write("car", { name: "Car", when: { bluetooth: "Car Audio" }, do: [{ media: "play" }] });
  write("low", { name: "Low", when: { battery: 20 }, do: [{ saver: true }] });
  A.reload(); for (const id of ["leave", "car", "low"]) await approve(id);
  now = at(9, 0); await A.tick();                                         // first look: remembers, fires nothing
  S.wifi = { on: true, ssid: null };
  now += 60e3; assert.deepEqual(await A.tick(), ["leave"]);
  S.bluetooth.connected = ["Car Audio"];
  now += 60e3; assert.deepEqual(await A.tick(), ["car"]);
  S.battery.capacity = 21; now += 60e3; assert.deepEqual(await A.tick(), []);
  S.battery.capacity = 19; now += 60e3; assert.deepEqual(await A.tick(), ["low"]);
  S.battery.capacity = 18; now += 60e3; assert.deepEqual(await A.tick(), []);           // only the crossing
  assert.equal(S.saver, true);
});

test("undo, loops, the rate limit, the lock and unapproved files", async () => {
  setup();
  write("a", { name: "A", when: { charger: "plugged" }, do: [{ wifi: false }, { open: "camera" }, { brightness: 33 }] });
  write("b", { name: "B", when: { wifi: "Home", state: "disconnected" }, do: [{ flashlight: true }] });
  write("rogue", { name: "Rogue", when: { charger: "plugged" }, do: [{ volume: 100 }] });           // never approved
  A.reload(); await approve("a"); await approve("b");
  now = at(10, 0); await A.tick();
  locked = true;
  const f = await A.onEvent({ type: "charger", plugged: true });
  assert.deepEqual(f, ["a"]);
  assert.ok(!acts.some((x) => x[0] === "open"));                          // open waits for an unlocked phone
  assert.ok(!acts.some((x) => x[0] === "volume"));                        // the unapproved file did nothing
  // a's Wi-Fi off would trigger b, but within the quiet window it does not
  assert.deepEqual(await A.poll(), []);
  assert.equal(S.flashlight, false);
  // undo puts back Wi-Fi and brightness, in reverse order
  locked = false;
  assert.equal((await agent("/api/automations/undo", { id: "a" })).code, "caller");
  const u = await shell("/api/automations/undo", { id: "a" });
  assert.equal(u.restored, 2);
  assert.deepEqual(acts.slice(-2), [["brightness", 70], ["wifi", true]]);
  assert.equal((await shell("/api/automations/undo", { id: "a" })).code, "nothing");
  // rate: 6 runs an hour from triggers; by hand is not limited
  let ran = 0;
  for (let i = 0; i < 10; i++) { now += 10e3; if ((await A.onEvent({ type: "charger", plugged: true })).includes("a") && acts.at(-1)[0] === "brightness") ran++; }
  const runs = (await A.handle("/api/automations", "GET", {})).log.filter((e) => e.kind === "run" && e.id === "a").length;
  assert.equal(runs, 6);
  assert.equal((await agent("/api/automations/run", { id: "a" })).code, "caller");
  assert.ok((await shell("/api/automations/run", { id: "a" })).ok);
  assert.equal((await shell("/api/automations/run", { id: "rogue" })).code, "needs approval");
  // logs name ids and outcomes only
  assert.ok(logs.every((l) => l.startsWith("automations: ")));
});

test("Settings builder: save writes, commits and approves; cancel keeps it off; delete removes it", async () => {
  setup();
  const commits = [];
  A.init({ commit: async (file, msg) => { commits.push([path.basename(file), msg]); } });
  const spec = { name: "Night Light at night", when: { time: "21:00" }, do: [{ nightlight: true }], until: { time: "06:30" } };
  assert.equal((await agent("/api/automations/save", { spec })).code, "caller");
  assert.equal((await shell("/api/automations/save", { spec: { name: "x", when: {}, do: [] } })).code, "invalid");
  const r = await shell("/api/automations/save", { spec });
  assert.deepEqual([r.ok, r.id, r.status, r.approved], [true, "night-light-at-night", "on", true]);
  assert.ok(fs.existsSync(path.join(dir, "night-light-at-night.json")));
  assert.deepEqual(commits.at(-1), ["night-light-at-night.json", "Automation: Night Light at night"]);
  // the same name again gets its own file; a cancelled confirm leaves it saved but off
  answer = "cancelled";
  const r2 = await shell("/api/automations/save", { spec });
  assert.deepEqual([r2.ok, r2.id, r2.status, r2.approved], [true, "night-light-at-night-2", "needs approval", false]);
  // editing an existing one by id: rewritten, approved again with a new confirm
  answer = true;
  const r3 = await shell("/api/automations/save", { id: "night-light-at-night", spec: { ...spec, do: [{ nightlight: true }, { dnd: true }] } });
  assert.deepEqual([r3.id, r3.status], ["night-light-at-night", "on"]);
  assert.match(A.describe(JSON.parse(fs.readFileSync(path.join(dir, "night-light-at-night.json"), "utf8"))), /Do Not Disturb/);
  // delete
  assert.equal((await agent("/api/automations/delete", { id: "night-light-at-night-2" })).code, "caller");
  assert.ok((await shell("/api/automations/delete", { id: "night-light-at-night-2" })).ok);
  assert.ok(!fs.existsSync(path.join(dir, "night-light-at-night-2.json")));
  assert.equal(commits.at(-1)[1], "Automation removed: Night Light at night");
  assert.equal((await A.handle("/api/automations", "GET", {})).items.length, 1);
});

test("review 68: inherited keys, reserved ids, a swap before approval, an evicted log", async () => {
  setup();
  write("x", { name: "X", when: { charger: "plugged" }, do: [{ constructor: 1 }] });
  write("y", { name: "Y", when: { charger: "plugged" }, if: { __proto__: 1, toString: 1 }, do: [{ dnd: true }] });
  fs.writeFileSync(path.join(dir, "z.json"), '{"name":"Z","when":{"charger":"plugged"},"do":[{"__proto__":1}]}');
  fs.writeFileSync(path.join(dir, "constructor.json"), JSON.stringify({ name: "C", when: { charger: "plugged" }, do: [{ dnd: true }] }));
  A.reload();                                                               // no throw
  const list = await A.handle("/api/automations", "GET", {});
  assert.deepEqual(list.items.map((i) => [i.id, i.status]).sort(), [["x", "invalid"], ["y", "invalid"], ["z", "invalid"]]);
  assert.equal(A.validate({ name: "Q", when: { charger: "plugged" }, if: { toString: 1 }, do: [{ dnd: true }] }).ok, false);
  // the owner read version 1; the file is swapped before the tap
  write("bed", BEDTIME); A.reload();
  const h1 = await hashOf("bed");
  write("bed", { ...BEDTIME, do: [{ wifi: false }] }); A.reload();
  assert.equal((await shell("/api/automations/approve", { id: "bed", hash: h1 })).code, "changed");
  assert.equal(A.status("bed"), "needs approval");
  // the rate limit does not live in the log, so flooding the log does not reset it
  write("c", { name: "C2", when: { charger: "plugged" }, do: [{ volume: 10 }, { volume: 20 }] }); A.reload(); await approve("c");
  now = at(9, 0); await A.tick();
  for (let i = 0; i < 6; i++) { now += 10e3; await A.onEvent({ type: "charger", plugged: true }); }
  for (let i = 0; i < 300; i++) await agent("/api/automations/off", { id: "bed" });   // already off: no log lines
  const before = acts.length;
  now += 10e3; await A.onEvent({ type: "charger", plugged: true });
  assert.equal(acts.length, before);                                        // still limited
  // the notification body is shown in the sentence
  assert.match(A.describe({ name: "N", when: { lock: true }, do: [{ notify: { title: "Hi", body: "Call the bank now" } }] }), /saying "Call the bank now"/);
});
