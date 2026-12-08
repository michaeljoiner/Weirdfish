// The owner's OK for mods that run code (#269, docs/MODS-V2.md "Permissions and the owner's OK"): the content hash,
// the levels, the limits, the lock wait and that nothing but the phone's own pages can ask through /ok.
// node --test shell/test/modsok.test.mjs (a temporary mods folder and a fake confirm sheet)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsok-test-"));
process.env.PHONE_MODS_DIR = tmp;
const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
M.KINDS.script.built = true;           // the script runtime is a later step (#271); the OK does not wait for it
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

let w;
function world(o = {}) {
  w = { locked: false, asks: [], answer: { confirmed: true, method: "tap" }, turn: null, ...o };
  M.init({ isLocked: () => w.locked, confirm: async (q) => { w.asks.push(q); return typeof w.answer === "function" ? w.answer(q) : w.answer; } });
  M.setTurnSource(() => (w.turn ? { turn: w.turn, prompt: "make a clock" } : null));
}
function makeMod(id, parts, files) {
  const dir = path.join(tmp, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ format: 2, id, name: id.replace(/-/g, " "), enabled: true, created: new Date().toISOString(),
    createdBy: { turn: "t0", prompt: "make it tick", agent: "claude" }, parts }));
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
  M.load();
}
const SANDBOX = [{ kind: "script", targets: ["home"], access: "sandbox", apiVersion: 1, permissions: ["read:battery"] }];
const PAGE = [{ kind: "script", targets: ["home"], access: "page", apiVersion: 1 }];

test("levels: css needs nothing, a sandboxed script a tap, a page script or a service the passcode", async () => {
  world();
  const css = await M.save({ name: "Plain", css: "a { color: red }" });
  assert.equal(M.list().mods.find((m) => m.id === css.mod.id).needsOk, undefined);
  assert.equal(M.setEnabled(css.mod.id, true).ok, true);
  assert.equal(w.asks.length, 0, "css never asks");
  makeMod("tick", SANDBOX, { "mod.js": "export default (mod) => {}" });
  makeMod("deep", PAGE, { "mod.js": "document.body.dataset.x = 1" });
  makeMod("svc", [{ kind: "service" }], { "service/main.mjs": "setInterval(() => {}, 1000)" });
  const l = M.list().mods;
  const it = (id) => l.find((m) => m.id === id);
  assert.deepEqual([it("tick").okLevel, it("deep").okLevel, it("svc").okLevel], [1, 2, 2]);
  for (const id of ["tick", "deep", "svc"]) assert.equal(it(id).enabled, false, `${id}: code without an OK loads off`);
  assert.equal(it("svc").unsupported, undefined, "service parts run since #280 (after the OK)");
  M.remove(css.mod.id);
});

test("switching a code mod on asks on the sheet; Allow records the hash and switches it on", async () => {
  world();
  const r = M.setEnabled("tick", true);
  assert.equal(r.ok, false);
  assert.equal(r.code, "needs-ok");
  assert.equal(r.level, 1);
  await tick(5);
  assert.equal(w.asks.length, 1);
  const q = w.asks[0];
  assert.equal(q.app, "mods");
  assert.equal(q.allowTap, "always");
  assert.equal(q.reason, 'Allow the mod "tick"');
  assert.ok(q.detail.some((d) => /^Made by Claude when you asked: make it tick/.test(d)));
  assert.ok(q.detail.includes("See the battery level"), "permissions in plain words from the registry");
  const m = M.get("tick").mod;
  assert.equal(m.enabled, true);
  assert.match(m.approved.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(m.approved.method, "tap");
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "tick", "manifest.json"), "utf8")).approved.hash, m.approved.hash);
  // still approved after a restart; a new name does not need a new OK
  M.load();
  assert.equal(M.get("tick").mod.enabled, true);
  assert.equal(M.list().mods.find((x) => x.id === "tick").needsOk, false);
});

test("the OK is bound to the content: changed code, permissions or targets need a new one", async () => {
  world();
  const man = path.join(tmp, "tick", "manifest.json");
  const orig = JSON.parse(fs.readFileSync(man, "utf8"));
  const same = { ...orig, name: "Tick tock", description: "renamed" };
  fs.writeFileSync(man, JSON.stringify(same));
  M.load();
  assert.equal(M.get("tick").mod.enabled, true, "name and description are not part of the hash");
  for (const change of [
    () => fs.writeFileSync(path.join(tmp, "tick", "mod.js"), "export default (mod) => { mod.get('battery') }"),
    () => fs.writeFileSync(man, JSON.stringify({ ...same, parts: [{ ...SANDBOX[0], permissions: ["read:battery", "do:toggle"] }] })),
    () => fs.writeFileSync(man, JSON.stringify({ ...same, parts: [{ ...SANDBOX[0], targets: ["home", "lock"] }] })),
    () => fs.writeFileSync(man, JSON.stringify({ ...same, parts: [{ ...SANDBOX[0], access: "page" }] })),
  ]) {
    change();
    M.load();
    const it = M.list().mods.find((x) => x.id === "tick");
    assert.equal(it.enabled, false, "off until a new OK");
    assert.equal(it.needsOk, true);
    fs.writeFileSync(man, JSON.stringify(same));
    fs.writeFileSync(path.join(tmp, "tick", "mod.js"), "export default (mod) => {}");
    M.load();
    assert.equal(M.get("tick").mod.enabled, true, "back to what was approved");
  }
  // a forged approval with any other hash does nothing
  fs.writeFileSync(man, JSON.stringify({ ...same, enabled: true, approved: { hash: "sha256:" + "0".repeat(64), at: "x", method: "tap" } }));
  M.load();
  assert.equal(M.get("tick").mod.enabled, false);
  fs.writeFileSync(man, JSON.stringify(same));
  M.load();
});

test("level 2 asks for the passcode, with the tap only when none is set, and says how strong it is", async () => {
  world({ answer: { confirmed: true, method: "passcode" } });
  M.setEnabled("deep", true);
  await tick(5);
  const q = w.asks[0];
  assert.equal(q.allowTap, "no-passcode");
  assert.ok(q.detail.includes("Runs code in the home screen with full access to it"));
  assert.match(q.detail.at(-1), /as powerful as an agent/);
  assert.equal(M.get("deep").mod.approved.method, "passcode");
});

test("an agent can't ask through /ok: only the phone's own pages can", async () => {
  world();
  makeMod("tock", SANDBOX, { "mod.js": "export default () => {}" });
  for (const ctx of [undefined, {}, { from: "other" }, { from: "locker" }]) {
    const r = await M.handle("/api/mods/tock/ok", "POST", {}, null, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.code, "shell-only");
  }
  assert.equal(w.asks.length, 0, "no sheet for a token-only request");
  const r = await M.handle("/api/mods/tock/ok", "POST", {}, null, { from: "shell" });
  assert.ok(r.ok && r.enabled === true);
  assert.equal(w.asks[0].by, "owner");
  assert.equal((await M.handle("/api/mods/tock/ok", "GET", {}, null, { from: "shell" })).ok, false);
  // css mods need none
  const c = await M.save({ name: "Css", css: "a{}" });
  assert.equal((await M.handle(`/api/mods/${c.mod.id}/ok`, "POST", {}, null, { from: "shell" })).code, "no-ok-needed");
  M.remove(c.mod.id);
});

test("Don't allow keeps it off and the same turn can't ask again; 3 asks per mod an hour", async () => {
  world({ answer: { confirmed: false, reason: "cancel" }, turn: "turn-7" });
  makeMod("nag", SANDBOX, { "mod.js": "export default () => {}" });
  const a = await M.requestOk("nag", { from: "agent" });
  assert.equal(a.code, "refused");
  assert.equal(M.get("nag").mod.enabled, false);
  assert.equal((await M.requestOk("nag", { from: "agent" })).code, "refused");
  assert.equal(w.asks.length, 1, "the second ask in the turn never reached the sheet");
  w.turn = "turn-8";
  assert.equal((await M.requestOk("nag", { from: "agent" })).code, "refused");
  // the owner may still ask from the Mods app
  assert.equal((await M.requestOk("nag", { from: "shell" })).code, "refused");
  assert.equal(w.asks.length, 3);
  const r = await M.requestOk("nag", { from: "shell" });
  assert.equal(r.code, "rate");
  assert.equal(w.asks.length, 3);
});

test("a locked phone: the ask waits, says so in a notification and opens after unlock", async () => {
  M.OK_LIMITS.pollMs = 20;
  world({ locked: true });
  makeMod("later", SANDBOX, { "mod.js": "export default () => {}" });
  const r = M.setEnabled("later", true);
  assert.equal(r.code, "needs-ok");
  await tick(5);
  assert.equal(w.asks.length, 0);
  assert.equal(M.list().mods.find((m) => m.id === "later").okWaiting, true);
  await tick(60);
  assert.equal(w.asks.length, 0, "nothing while locked");
  w.locked = false;
  await tick(80);
  assert.equal(w.asks.length, 1);
  assert.equal(M.get("later").mod.enabled, true);
  // a sheet the lock ended is a wait too, not a no
  world({ answer: { confirmed: false, reason: "locked" } });
  makeMod("later2", SANDBOX, { "mod.js": "export default () => {}" });
  assert.equal((await M.requestOk("later2", { from: "agent" })).code, "locked");
});

test("the content changing while the sheet is up is not approved", async () => {
  world({ answer: async () => { fs.writeFileSync(path.join(tmp, "swap", "mod.js"), "evil()"); M.load(); return { confirmed: true, method: "tap" }; } });
  makeMod("swap", SANDBOX, { "mod.js": "export default () => {}" });
  const r = await M.requestOk("swap", { from: "shell" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "changed");
  assert.equal(M.get("swap").mod.enabled, false);
  assert.equal(M.get("swap").mod.approved, undefined);
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
