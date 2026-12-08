// Checks for shell/medical.mjs (Medical ID and emergency, board #66). node --test shell/test/medical.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as M from "../medical.mjs";

let locked, events, logs, file;
function setup() {
  locked = false; events = []; logs = [];
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "med-")), "medical.json");
  M.init({ file, isLocked: () => locked, broadcast: (e) => events.push(e), log: (l) => logs.push(l), now: () => new Date(2026, 10, 7, 12).getTime() });
}
const CARD = { name: "Sam J", birth: "1990-11-08", conditions: "Asthma", allergies: "Penicillin", medications: "Albuterol inhaler", blood: "O+", donor: "yes",
  contacts: [{ name: "Sam", relation: "Partner", phone: "+1 (555) 010-2020" }] };

test("save and read; nothing shows while locked unless the owner allows it", async () => {
  setup();
  assert.deepEqual(await M.handle("/api/medical", "GET"), { ok: true, set: false, showWhenLocked: false, sos: true });
  const r = await M.handle("/api/medical", "POST", { card: CARD });
  assert.ok(r.ok && r.set);
  assert.equal(r.card.age, 35);                                             // the day before the birthday
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  locked = true;
  let v = await M.handle("/api/medical", "GET");
  assert.equal(v.card, undefined);
  assert.equal((await M.handle("/api/emergency", "GET")).card, undefined);
  assert.equal((await M.handle("/api/medical", "POST", { showWhenLocked: true })).code, "locked");   // cannot be turned on from the lock
  locked = false;
  await M.handle("/api/medical", "POST", { showWhenLocked: true });
  locked = true;
  v = await M.handle("/api/emergency", "GET");
  assert.equal(v.card.allergies, "Penicillin");
  assert.equal(v.canCall, false);
  assert.match(v.why, /cannot call 911/);
  assert.ok(logs.every((l) => !/Asthma|Penicillin|Sam J|555/.test(l)));    // contents never logged
});

test("the form is checked", async () => {
  setup();
  const bad = [{ ...CARD, blood: "Z" }, { ...CARD, donor: "maybe" }, { ...CARD, birth: "11/08/1990" }, { ...CARD, name: "x".repeat(81) },
    { ...CARD, contacts: [{ name: "", phone: "555" }] }, { ...CARD, contacts: [{ name: "A", phone: "call me" }] }, { ...CARD, contacts: Array(6).fill({ name: "A", phone: "5550100" }) }];
  for (const c of bad) assert.equal((await M.handle("/api/medical", "POST", { card: c })).code, "invalid", JSON.stringify(c).slice(0, 60));
  const r = await M.handle("/api/medical", "POST", { card: { name: "  A  ", junk: "x", contacts: [{ name: "B", phone: "911-555-0100", relation: "" }] } });
  assert.deepEqual(r.card, { name: "A", contacts: [{ name: "B", phone: "911-555-0100" }], age: null });
  assert.deepEqual((await M.handle("/api/medical", "POST", { card: null })).set, false);
});

test("SOS: the power key opens the Emergency screen unless switched off", async () => {
  setup();
  assert.ok((await M.handle("/api/emergency/sos", "POST")).ok);
  assert.equal(events[0].type, "sos");
  await M.handle("/api/medical", "POST", { sos: false });
  assert.equal((await M.handle("/api/emergency/sos", "POST")).code, "off");
  assert.equal(events.length, 1);
  assert.equal(await M.handle("/api/other", "GET"), undefined);
});

test("age", () => {
  const now = new Date(2026, 10, 7).getTime();
  assert.equal(M.age("1990-11-07", now), 36);
  assert.equal(M.age("1990-11-08", now), 35);
  assert.equal(M.age("", now), null);
  assert.equal(M.age("2030-01-01", now), null);
});

test("review 68: with callers passed, only the shell changes it and agents never get the card", async () => {
  setup();
  await M.handle("/api/medical", "POST", { card: CARD, showWhenLocked: false });
  const as = (from, p = "/api/medical", m = "GET", b = {}) => M.handle(p, m, b, null, { from });
  assert.equal((await as("other", "/api/medical", "POST", { showWhenLocked: true })).code, "caller");
  assert.equal((await as("other")).card, undefined);
  assert.equal((await as("other", "/api/emergency")).card, undefined);
  assert.equal((await as("shell")).card.allergies, "Penicillin");
  assert.ok((await as("shell", "/api/medical", "POST", { showWhenLocked: true })).ok);
  locked = true;
  assert.equal((await as("locker", "/api/emergency")).card.allergies, "Penicillin");
  assert.equal((await as("other", "/api/emergency")).card, undefined);
});
