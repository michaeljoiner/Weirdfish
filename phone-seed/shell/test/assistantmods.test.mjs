// Mods by voice (#285, docs/MODS-V2.md "Voice"): the phrases parse() turns into a mods intent, the name match, and
// what modsDo answers and calls, with a fake phone API. The refusals: voice never gives the owner's OK, and on the lock
// screen only turning mods off works.
// Run: node phone-seed/shell/test/assistantmods.test.mjs   (no framework, no phone needed)

import assert from "node:assert/strict";
import { parse, modsIntent, modPick, modsDo } from "../assistant-intents.mjs";

let passed = 0, failed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- phrases ----
const P = (text, want) => test(`parse: ${text}`, () => assert.deepEqual(parse(text), want, JSON.stringify(parse(text))));
P("turn off my mods", { kind: "mods", act: "stock" });
P("Computer, turn off all my mods please", { kind: "mods", act: "stock" });
P("disable mods", { kind: "mods", act: "stock" });
P("mods off", { kind: "mods", act: "stock" });
P("use the stock look", { kind: "mods", act: "stock" });
P("turn my mods back on", { kind: "mods", act: "unstock" });
P("turn on my mods again", { kind: "mods", act: "unstock" });
P("bring my mods back", { kind: "mods", act: "unstock" });
P("turn off the stock look", { kind: "mods", act: "unstock" });
P("turn on the orange clock mod", { kind: "mods", act: "on", name: "orange clock" });
P("switch the orange clock mod off", { kind: "mods", act: "off", name: "orange clock" });
P("disable the compact shade mod", { kind: "mods", act: "off", name: "compact shade" });
P("enable my big icons mod", { kind: "mods", act: "on", name: "big icons" });
P("what mods do I have", { kind: "mods", act: "list" });
P("which mods are on", { kind: "mods", act: "list" });
P("list my mods", { kind: "mods", act: "list" });
P("why was my mod turned off", { kind: "mods", act: "why" });
P("why are my mods off", { kind: "mods", act: "why" });
P("why did the orange clock mod turn off", { kind: "mods", act: "why", name: "orange clock" });
P("why is the compact shade mod off", { kind: "mods", act: "why", name: "compact shade" });
// "mode" for "mod": a mod command only if a mod has that name (doIntent hands it back otherwise)
P("turn on the orange clock mode", { kind: "mods", act: "on", name: "orange clock", loose: true });
P("turn on dark mode", { kind: "mods", act: "on", name: "dark", loose: true });
// not mods
for (const t of ["search the web for minecraft mods", "make a mod that turns the clock orange", "create a mod with a bigger clock",
  "is my clock mod on", "what is a mod", "turn do not disturb mode on", "turn on focus mode", "turn on quiet mode", "open mods", "turn on the flashlight", "why is it so cold", "how do mods work"])
  test(`parse, not a mods command: ${t}`, () => assert.notEqual(parse(t)?.kind, "mods", JSON.stringify(parse(t))));
test("parse: open mods still opens the app", () => assert.deepEqual(parse("open mods"), { kind: "open", name: "mods" }));

// ---- name match ----
const MODS = [
  { id: "orange-clock", name: "Orange clock", enabled: false },
  { id: "orange-clock-big", name: "Orange clock big", enabled: false },
  { id: "compact-shade", name: "Compact shade", enabled: true },
  { id: "blue-dock", name: "Blue dock", enabled: true },
  { id: "blue-dock-2", name: "Blue dock glass", enabled: false },
  { id: "neon", name: "Neon lock screen", enabled: false, needsOk: true, okLevel: 1 },
];
test("modPick: exact name wins over a longer one", () => assert.equal(modPick(MODS, "orange clock").mod?.id, "orange-clock"));
test("modPick: one letter off", () => assert.equal(modPick(MODS, "compact shades").mod?.id, "compact-shade"));
test("modPick: part of a name", () => assert.equal(modPick(MODS, "neon").mod?.id, "neon"));
test("modPick: two match, ask", () => assert.deepEqual(modPick(MODS, "orange").many?.map((m) => m.id), ["orange-clock", "orange-clock-big"]));
test("modPick: none", () => assert.ok(modPick(MODS, "purple wallpaper").none));

// ---- modsDo with a fake API ----
function fakeApi(over = {}) {
  const calls = [];
  const state = { stock: false, mods: MODS.map((m) => ({ ...m })), suspended: null, ...over };
  const api = async (p, body) => {
    calls.push(body === undefined ? p : [p, body]);
    if (p === "/api/mods" && body === undefined) return { ok: true, stock: state.stock, forced: !!state.forced, suspended: state.suspended, mods: state.mods };
    if (p === "/api/mods/stock") { if (!state.forced) state.stock = body.on; return { ok: true, stock: state.stock || !!state.forced, forced: !!state.forced, mods: state.mods }; }
    const m = /^\/api\/mods\/([^/]+)\/enable$/.exec(p);
    if (m) {
      const mod = state.mods.find((x) => x.id === decodeURIComponent(m[1]));
      if (body.enabled && mod.needsOk) return { ok: false, code: "needs-ok", needsOk: true, error: `"${mod.name}" runs code` };
      mod.enabled = body.enabled; return { ok: true, mod, stock: state.stock };
    }
    return null;
  };
  return { api, calls, state };
}
const run = async (text, over, opts) => { const f = fakeApi(over); const r = await modsDo(parse(text), f.api, opts); return { ...f, r }; };
const writes = (calls) => calls.filter((c) => Array.isArray(c));

test("stock: turns the stock look on", async () => {
  const { r, calls } = await run("turn off my mods");
  assert.deepEqual(writes(calls), [["/api/mods/stock", { on: true }]]);
  assert.match(r.say, /mods are off/);
});
test("unstock: back on, names the ones still turned off", async () => {
  const sus = MODS.map((m) => (m.id === "orange-clock" ? { ...m, suspended: { reason: "x" } } : { ...m }));
  const { r, calls } = await run("turn my mods back on", { stock: true, mods: sus });
  assert.deepEqual(writes(calls), [["/api/mods/stock", { on: false }]]);
  assert.match(r.say, /back on: 2 of them\. Orange clock is still off/);
});
test("unstock: the STOCK file or PHONE_MODS=off keeps them off, and says so", async () => {
  const { r } = await run("turn my mods back on", { stock: true, forced: true });
  assert.match(r.say, /stay off/);
});
test("on by name", async () => {
  const { r, calls } = await run("turn on the orange clock mod");
  assert.deepEqual(writes(calls), [["/api/mods/orange-clock/enable", { enabled: true }]]);
  assert.equal(r.say, "Orange clock is on.");
});
test("off by name", async () => {
  const { r, calls } = await run("turn off the compact shade mod");
  assert.deepEqual(writes(calls), [["/api/mods/compact-shade/enable", { enabled: false }]]);
  assert.equal(r.say, "Compact shade is off.");
});
test("already on / already off: no write", async () => {
  const a = await run("turn on the compact shade mod"), b = await run("turn off the orange clock mod");
  assert.deepEqual([writes(a.calls), writes(b.calls)], [[], []]);
  assert.match(a.r.say, /already on/); assert.match(b.r.say, /already off/);
});
test("two match: asks which, changes nothing", async () => {
  const { r, calls } = await run("turn on the orange mod");
  assert.deepEqual(writes(calls), []);
  assert.equal(r.say, "Which one: Orange clock or Orange clock big?");
});
test("no such mod", async () => {
  const { r, calls } = await run("turn on the purple wallpaper mod");
  assert.deepEqual(writes(calls), []);
  assert.match(r.say, /couldn't find a mod called purple wallpaper/);
});
test("refusal: a mod that waits for the owner's OK is not switched on by voice", async () => {
  const { r, state } = await run("turn on the neon mod");
  assert.equal(r.say, "Neon lock screen runs code, so it needs your OK on the screen first.");
  assert.equal(state.mods.find((m) => m.id === "neon").enabled, false);
});
test("list: on, off and the stock look", async () => {
  const { r } = await run("what mods do I have", { stock: true });
  assert.equal(r.say, "You have 6 mods. On: Compact shade and Blue dock. Off: Orange clock, Orange clock big, Blue dock glass, and Neon lock screen. The stock look is on, so none of them show right now.");
});
test("list: none yet", async () => assert.match((await run("what mods do I have", { mods: [] })).r.say, /don't have any mods/));
test("why: reads the last stop's reason", async () => {
  const { r } = await run("why was my mod turned off", { suspended: { at: "2026-11-21T10:00:00Z", reason: "The OS changed the same lines of the notification shade's code", ids: ["compact-shade"], names: ["Compact shade"] } });
  assert.equal(r.say, "Compact shade was turned off because the OS changed the same lines of the notification shade's code.");
});
test("why: a named mod's own reason", async () => {
  const mods = MODS.map((m) => (m.id === "orange-clock" ? { ...m, suspended: { at: "2026-11-21T09:00:00Z", reason: "Its script no longer passes the phone's checks after the update: bad selector." } } : m));
  const { r } = await run("why did the orange clock mod turn off", { mods });
  assert.equal(r.say, "Orange clock was turned off because its script no longer passes the phone's checks after the update: bad selector.");
});
test("why: nothing was turned off", async () => assert.match((await run("why was my mod turned off")).r.say, /None of your mods were turned off/));
test("loose 'mode' with no such mod goes to the brain (null)", async () => assert.equal((await run("turn on dark mode")).r, null));
test("loose 'mode' that names a mod works", async () => assert.equal((await run("turn on the orange clock mode")).r.say, "Orange clock is on."));

// ---- the lock screen: only turning mods off ----
test("locked: turning mods off works", async () => {
  const a = await run("turn off my mods", {}, { locked: true }), b = await run("turn off the compact shade mod", {}, { locked: true });
  assert.match(a.r.say, /mods are off/); assert.equal(b.r.say, "Compact shade is off.");
});
for (const t of ["turn my mods back on", "turn on the orange clock mod", "what mods do I have", "why was my mod turned off"])
  test(`locked refusal: ${t}`, async () => {
    const { r, calls } = await run(t, {}, { locked: true });
    assert.equal(r.say, "Unlock the phone first, then ask again.");
    assert.deepEqual(calls, []);   // not even a read: the names stay private
  });
test("locked: lockedOk lets only off through (assistant.mjs)", async () => {
  // assistant.mjs pulls in the server's environment, so its one-line rule is checked here by its text
  const src = (await import("node:fs")).readFileSync(new URL("../assistant.mjs", import.meta.url), "utf8");
  assert.match(src, /it\.kind === "mods" && \(it\.act === "stock" \|\| it\.act === "off"\) && !it\.loose/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 3).join("\n     ")}`); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
