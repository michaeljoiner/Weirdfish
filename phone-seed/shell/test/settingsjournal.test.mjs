// Undo of an agent turn puts back the settings it changed through the API (board #61): settings.json is outside the
// snapshots, so shell/settingsjournal.mjs keeps them. node --test shell/test/settingsjournal.test.mjs
// HOME is a temporary folder.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sj-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const U = await import("../util.mjs");
const J = await import("../settingsjournal.mjs");
const A = await import("../appearance.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

let turn = null;
J.setTurnSource(() => turn);
// one agent API call: what server.mjs does around the module loop
async function agentCall(fn) { const cap = J.capture(); await fn(); J.record(cap); }
const onDisk = () => JSON.parse(fs.readFileSync(U.SETTINGS_FILE, "utf8"));

test("no turn running: nothing is captured", () => {
  turn = null;
  assert.equal(J.capture(), null);
  assert.equal(J.record(null), 0);
});

test("the accent an agent set goes back on undo, in settings.json and the API", async () => {
  turn = null;
  await A.handle("/api/appearance", "POST", { accent: "#3b82f6" });        // the owner's own accent
  turn = "t20261204-205200-1";
  await agentCall(() => A.handle("/api/appearance", "POST", { accent: "#a855f7" }));
  turn = null;
  assert.deepEqual(J.names("t20261204-205200-1"), ["appearance.accent"]);
  assert.equal((await A.handle("/api/appearance", "GET", {})).accent, "#a855f7");
  const r = await J.undo("t20261204-205200-1");
  assert.deepEqual(r, { restored: ["appearance.accent"], kept: [] });
  assert.equal((await A.handle("/api/appearance", "GET", {})).accent, "#3b82f6");
  assert.equal(onDisk().appearance.accent, "#3b82f6");
  // undone once: nothing left to list or undo
  assert.deepEqual(J.names("t20261204-205200-1"), []);
  assert.deepEqual(await J.undo("t20261204-205200-1"), { restored: [], kept: [] });
});

test("an accent the theme brought (none of its own before) is removed again", async () => {
  turn = null;
  delete U.settings.appearance.accent; U.saveSettings();
  turn = "t20261204-205300-2";
  await agentCall(() => A.handle("/api/theme", "POST", { accent: "#a855f7" }));
  turn = null;
  await J.undo("t20261204-205300-2");
  assert.equal(U.settings.appearance.accent, undefined);
  assert.equal(onDisk().appearance.accent, undefined);
});

test("a setting the owner changed again since the turn is kept, the others go back", async () => {
  turn = null;
  U.settings.soundMode = "ring"; U.settings.screenTimeout = 30; U.saveSettings();
  turn = "t20261204-205400-3";
  await agentCall(() => { U.settings.soundMode = "silent"; U.settings.screenTimeout = 120; U.saveSettings(); });
  turn = null;
  U.settings.soundMode = "vibrate"; U.saveSettings();                       // the owner, after the turn
  const r = await J.undo("t20261204-205400-3");
  assert.deepEqual(r.restored, ["screenTimeout"]);
  assert.deepEqual(r.kept, ["soundMode"]);
  assert.equal(U.settings.soundMode, "vibrate");
  assert.equal(U.settings.screenTimeout, 30);
});

test("one field of an object: the owner's other field changed since does not block it", async () => {
  turn = null;
  U.settings.nightLight = { temp: 4000, schedule: false };
  turn = "t20261204-205500-4";
  await agentCall(() => { U.settings.nightLight = { ...U.settings.nightLight, temp: 3000 }; });
  turn = null;
  U.settings.nightLight.schedule = true;                                    // the owner
  const r = await J.undo("t20261204-205500-4");
  assert.deepEqual(r.restored, ["nightLight.temp"]);
  assert.deepEqual(U.settings.nightLight, { temp: 4000, schedule: true });
});

test("a key that did not exist before is removed on undo", async () => {
  turn = "t20261204-205600-5";
  await agentCall(() => { U.settings.geotag = true; });
  turn = null;
  await J.undo("t20261204-205600-5");
  assert.equal("geotag" in U.settings, false);
  assert.equal("geotag" in onDisk(), false);
});

test("several calls keep the first value as before; changing it back drops it", async () => {
  turn = null;
  U.settings.ringVolume = 50;
  turn = "t20261204-205700-6";
  await agentCall(() => { U.settings.ringVolume = 80; });
  await agentCall(() => { U.settings.ringVolume = 90; });
  assert.deepEqual(J.read("t20261204-205700-6").keys.ringVolume, { before: 50, after: 90 });
  await agentCall(() => { U.settings.ringVolume = 50; });
  assert.deepEqual(J.names("t20261204-205700-6"), []);
  turn = null;
});

test("server-owned keys (chat thread, chosen agent, migration marks) are never journaled", async () => {
  turn = "t20261204-205800-7";
  await agentCall(() => { U.settings.agent = "opencode"; U.settings.thread = "x"; U.settings.appearance.displayV = 3; U.settings.appearance.dynSource = "w"; });
  turn = null;
  assert.deepEqual(J.names("t20261204-205800-7"), []);
  assert.deepEqual(J.diffPaths({ a: 1, appearance: { accent: "#1", dynSource: "a" } }, { a: 2, appearance: { accent: "#2", dynSource: "b" }, agent: "x" }), ["a", "appearance.accent"]);
});

test("the journal is on disk: a server restart mid-turn keeps it", async () => {
  turn = "t20261204-205900-8";
  await agentCall(() => { U.settings.autoRotate = true; });
  turn = null;
  const f = path.join(U.STATE_DIR, "turn-settings", "t20261204-205900-8.json");
  assert.ok(fs.existsSync(f));
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).keys.autoRotate, { after: true });   // no "before": the key was not there
  assert.equal(J.read("../etc/passwd"), null);                             // ids are checked
});
