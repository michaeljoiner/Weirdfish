// Script mods, server side (#271, docs/MODS-V2.md "Script mods"): validation, saved off until the owner's OK, the
// bundle route, the bridge's permission and rate checks, and one mod switched off by its own error reports.
// node --test shell/test/modsscript.test.mjs (a temporary mods folder, a fake OK sheet and fake bridge work)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsscript-test-"));
process.env.PHONE_MODS_DIR = tmp;
const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});

let w;
function world(o = {}) {
  w = { now: Date.now(), asks: 0, reads: [], acts: [], ...o };
  M.init({ isLocked: () => false, now: () => w.now, confirm: async () => { w.asks++; return { confirmed: true, method: "tap" }; } });
  M.initBridge({ read: async (what) => { w.reads.push(what); return what === "battery" ? { level: 80, charging: false } : { unavailable: true }; },
    act: async (what, args) => { w.acts.push([what, args]); return { ok: true }; } });
  M.setTurnSource(() => ({ turn: "t1", prompt: "show the battery in the clock" }));
}
const CODE = "export default (mod) => { mod.on('battery', () => {}); }";
async function made(b) { const r = await M.save({ name: "Clock battery", script: CODE, permissions: ["read:battery"], ...b }); assert.ok(r.ok, r.error); return r; }
async function allow(id) { const r = await M.requestOk(id, { from: "shell" }); assert.ok(r.ok, r.error); }

test("validation: size, syntax, access, permissions, apiVersion and page scripts on the lock screen", async () => {
  world();
  const bad = async (b, re) => { const r = await M.save({ name: "Bad", ...b }); assert.equal(r.ok, false, JSON.stringify(b).slice(0, 80)); assert.match(r.error, re); };
  await bad({}, /css or script is required/);
  await bad({ script: "   " }, /css or script is required/);
  await bad({ script: "x".repeat(M.LIMITS.script + 1) }, /over 128 KB/);
  await bad({ script: "export default (mod) => { mod.on(" }, /does not parse \(line 1\)/);
  await bad({ script: "a\0b" }, /NUL/);
  await bad({ script: CODE, access: "root" }, /access is sandbox or page/);
  await bad({ script: CODE, permissions: ["read:battery", "read:everything"] }, /unknown permission "read:everything"/);
  await bad({ script: CODE, permissions: "read:battery" }, /permissions is a list/);
  await bad({ script: CODE, apiVersion: 99 }, /this phone has mods API 1/);
  await bad({ script: CODE, access: "page", targets: ["all"] }, /lock screen/);
  // import and top-level await parse as a module
  const ok = await M.save({ name: "Module", script: "import x from './y.js';\nexport const a = await Promise.resolve(1);" });
  assert.ok(ok.ok, ok.error);
  M.remove(ok.mod.id);
  assert.equal(M.list().mods.length, 0, "nothing bad was written");
});

test("a script mod is saved off until the owner's OK, then served for its pages and level", async () => {
  world();
  const r = await made({ targets: ["home", "lock"] });
  assert.equal(r.mod.enabled, false);
  assert.equal(r.needsOk, true);
  assert.equal(r.okLevel, 1);
  assert.match(r.note, /OK sheet/);
  assert.deepEqual(r.mod.bundle, [{ kind: "script", targets: ["home", "lock"], access: "sandbox", apiVersion: 1, permissions: ["read:battery"] }]);
  const id = r.mod.id;
  assert.equal(fs.readFileSync(path.join(tmp, id, "mod.js"), "utf8"), CODE);
  assert.equal(fs.existsSync(path.join(tmp, id, "mod.css")), false);
  assert.equal(M.list().mods[0].script, undefined, "the list has no code");
  assert.equal(M.get(id).mod.script, CODE, "one mod has its code");
  assert.deepEqual(M.scripts("home", "sandbox").mods, [], "nothing before the OK");
  await allow(id);
  assert.equal(M.get(id).mod.enabled, true);
  const home = M.scripts("home", "sandbox");
  assert.deepEqual(home.mods, [{ id, name: "Clock battery", access: "sandbox", permissions: ["read:battery"], apiVersion: 1, code: CODE }]);
  assert.equal(M.scripts("lock", "sandbox").mods.length, 1);
  assert.equal(M.scripts("overlay", "sandbox").mods.length, 0);
  assert.equal(M.scripts("home", "page").mods.length, 0);
  assert.equal(M.scripts("home", "root"), null);
  // the route, with its etag
  const res = { head: null, body: null, writeHead(c, h) { this.code = c; this.head = h; }, end(b) { this.body = b; } };
  assert.equal(M.serveCss({ url: "/mods/home.js?level=sandbox", headers: {} }, res, "/mods/home.js"), true);
  assert.equal(res.code, 200);
  assert.match(res.head["Content-Type"], /application\/json/);
  assert.equal(JSON.parse(res.body).mods[0].code, CODE);
  const r304 = { ...res, writeHead(c) { this.code = c; }, end() {} };
  M.serveCss({ url: "/mods/home.js?level=sandbox", headers: { "if-none-match": res.head.ETag } }, r304, "/mods/home.js");
  assert.equal(r304.code, 304);
  assert.equal(M.serveCss({ url: "/mods/nope.js", headers: {} }, res, "/mods/nope.js"), false);
  // the stock look serves none
  M.setStock(true);
  assert.equal(M.scripts("home", "sandbox").mods.length, 0);
  M.setStock(false);
  // a changed script goes off and out of the bundle until a new OK; a new name doesn't
  assert.ok((await M.save({ id, name: "Battery clock" })).ok);
  assert.equal(M.get(id).mod.enabled, true);
  const ch = await M.save({ id, script: CODE + "\n// v2" });
  assert.equal(ch.mod.enabled, false);
  assert.equal(ch.needsOk, true);
  assert.equal(M.scripts("home", "sandbox").mods.length, 0);
  await allow(id);
  assert.equal(M.scripts("home", "sandbox").mods[0].code, CODE + "\n// v2");
  // a page script on home only; level 2
  const pg = await M.save({ name: "Deep", script: CODE, access: "page", targets: ["home"] });
  assert.equal(pg.okLevel, 2);
  M.remove(pg.mod.id);
  M.remove(id);
});

test("css beside a script: one mod, two parts; css \"\" drops the css part", async () => {
  world();
  const r = await made({ css: "a { color: red }" });
  assert.deepEqual(r.mod.kinds, ["css", "script"]);
  const id = r.mod.id;
  assert.equal(M.sheet("home").includes("color: red"), false, "off, so no css either");
  await allow(id);
  assert.match(M.sheet("home"), /color: red/);
  const d = await M.duplicate(id);
  assert.ok(d.ok, d.error);
  assert.equal(d.mod.script, CODE);
  assert.equal(d.mod.enabled, false);
  assert.equal(M.list().mods.find((m) => m.id === d.mod.id).needsOk, true, "a copy needs its own OK");
  const x = await M.save({ id, css: "" });
  assert.deepEqual(x.mod.kinds, ["script"]);
  assert.equal(fs.existsSync(path.join(tmp, id, "mod.css")), false);
  const ex = M.exportBlob().mods.find((m) => m.id === id);
  assert.equal(ex.script.code, CODE, "export version 2 carries scripts (#282)");
  assert.equal(ex.css, undefined);
  M.remove(id); M.remove(d.mod.id);
});

test("the bridge: only an approved, enabled mod, only what its permissions allow, rate limited", async () => {
  world();
  const id = (await made({ permissions: ["read:battery", "do:notify"] })).mod.id;
  const call = (b) => M.bridge({ mod: id, page: "home", ...b });
  assert.equal((await call({ get: "battery" })).code, "off", "off before the OK");
  await allow(id);
  assert.deepEqual(await call({ get: "battery" }), { ok: true, value: { level: 80, charging: false } });
  assert.equal((await call({ get: "time" })).ok, true, "time needs no permission");
  const no = await call({ get: "media" });
  assert.equal(no.code, "permission");
  assert.equal(no.permission, "read:media");
  assert.equal((await call({ do: "toggle", args: { control: "wifi", on: false } })).code, "permission");
  assert.equal((await call({ get: "weather-radar" })).code, "unknown");
  assert.equal((await call({ get: "battery", page: "lock" })).code, "page");
  assert.equal((await M.bridge({ mod: "nope", get: "battery" })).code, "no-mod");
  assert.equal(w.reads.filter((x) => x !== "battery").length, 0, "refused reads never reached the phone");
  // actions: args checked, then done; notify is capped at 10 a minute
  assert.equal((await call({ do: "notify", args: {} })).code, "args");
  for (let i = 0; i < 10; i++) assert.equal((await call({ do: "notify", args: { title: "Low", body: "x" + i } })).ok, true);
  assert.equal((await call({ do: "notify", args: { title: "Low" } })).code, "rate");
  assert.equal(w.acts.length, 10);
  assert.deepEqual(w.acts[0], ["notify", { title: "Low", body: "x0" }]);
  w.now += 61000;
  assert.equal((await call({ do: "notify", args: { title: "Low" } })).ok, true);
  // 120 a second, bursts to 240
  let n = 0;
  for (let i = 0; i < 300; i++) if ((await call({ get: "time" })).ok) n++;
  assert.ok(n <= M.BRIDGE_LIMITS.burst && n >= M.BRIDGE_LIMITS.burst - 2, `burst ${n}`);
  w.now += 1000;
  assert.equal((await call({ get: "time" })).ok, true, "refilled");
  // a changed script loses its OK: the bridge refuses until the owner allows the new version
  await M.save({ id, script: CODE + " " });
  assert.equal((await call({ get: "time" })).code, "off");
  M.remove(id);
});

test("faults: 3 errors in the watch window switch off that mod alone; others stay on", async () => {
  world();
  const css = await M.save({ name: "Plain", css: "a { color: blue }" });
  const a = (await made({ name: "Flaky" })).mod.id;
  await allow(a);                      // switching on starts the watch on this mod
  assert.equal((await M.health({ mod: a, page: "home", error: "battery is undefined" })).count, 1);
  await M.health({ mod: a, page: "home", error: "battery is undefined" });
  const r = await M.health({ mod: a, page: "home", error: "TypeError: battery is undefined" });
  assert.equal(r.suspended, true);
  const m = M.get(a).mod;
  assert.equal(m.enabled, false);
  assert.match(m.suspended.reason, /kept failing with: TypeError: battery is undefined/);
  assert.equal(M.get(css.mod.id).mod.enabled, true, "the css mod stays on");
  assert.equal(M.isStock(), false, "no stock look for a fault with a name");
  // a report for a mod that is off, or has no script, counts nothing
  assert.equal((await M.health({ mod: a, error: "x" })).counted, false);
  assert.equal((await M.health({ mod: css.mod.id, error: "x" })).counted, false);
  M.remove(a); M.remove(css.mod.id);
});

test("faults: outside the watch window it takes 10 in an hour", async () => {
  world();
  const a = (await made({ name: "Slow fail" })).mod.id;
  await allow(a);
  const b = (await made({ name: "Newer" })).mod.id;
  await allow(b);                      // the watch moves to the newest change
  for (let i = 0; i < 9; i++) assert.notEqual((await M.health({ mod: a, error: "boom" })).suspended, true);
  assert.equal(M.get(a).mod.enabled, true);
  w.now += 3601e3;                     // an hour later the old ones no longer count
  assert.equal((await M.health({ mod: a, error: "boom" })).count, 1);
  w.now -= 3601e3;
  for (let i = 0; i < 9; i++) await M.health({ mod: a, error: "boom" });
  assert.equal(M.get(a).mod.enabled, false);
  assert.equal(M.get(b).mod.enabled, true);
  M.remove(a); M.remove(b);
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

test("the store and options through the bridge (#273): kept per mod, 64 KB at most, gone with the mod", async () => {
  world();
  const id = (await made({ name: "Store mod" })).mod.id;
  await allow(id);
  const call = (b) => M.bridge({ mod: id, page: "home", ...b });
  assert.deepEqual((await call({ store: "get" })).value, {});
  assert.ok((await call({ store: "set", key: "seen", value: { n: 3 } })).ok);
  assert.deepEqual((await call({ store: "get", key: "seen" })).value, { n: 3 });
  assert.equal((await call({ store: "get", key: "other" })).value, null);
  assert.equal((await call({ store: "set", key: "", value: 1 })).code, "args");
  assert.equal((await call({ store: "set", key: "big", value: "x".repeat(M.STORE_LIMIT) })).code, "full");
  assert.ok((await call({ store: "set", key: "seen", value: null })).ok);
  assert.deepEqual((await call({ store: "get" })).value, {});
  assert.deepEqual((await call({ options: true })).value, {});
  // a mod that is off gets nothing
  await M.handle(`/api/mods/${id}/enable`, "POST", { enabled: false });
  assert.equal((await call({ store: "get" })).code, "off");
  M.remove(id);
  assert.equal(fs.existsSync(path.join(tmp, id)), false);
});

test("the sandbox frame page has no network and no shared origin (#273)", () => {
  const html = fs.readFileSync(new URL("../ui/mods-frame.html", import.meta.url), "utf8");
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /img-src 'none'/);
  assert.doesNotMatch(csp, /'self'/);
  const js = fs.readFileSync(new URL("../ui/mods.js", import.meta.url), "utf8");
  assert.match(js, /setAttribute\("sandbox", "allow-scripts"\)/);
  assert.doesNotMatch(js, /allow-same-origin/);
  // the lock page may frame its own mods frame
  assert.match(fs.readFileSync(new URL("../ui/lock.html", import.meta.url), "utf8"), /frame-src 'self'/);
});
