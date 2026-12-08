// Sharing and importing mods (#282, docs/MODS-V2.md "Sharing and importing"): export format 2 with every part kind and
// its assets, the import preview, per-mod refusal, a patch made on an older OS laid on a newer stock, and the owner's
// request left out unless asked for. node --test shell/test/modsshare.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsshare-test-"));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_DIR = DIR;
process.env.PHONE_MODS_STOCK_DIR = STOCK;
process.env.PHONE_MODS_APPS_DIR = path.join(STOCK, "apps");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
process.env.PHONE_MODS_RUN_DIR = path.join(tmp, "run");
process.env.PHONE_MODS_SERVICE_BACKEND = "spawn";   // imported services come in off: nothing runs
process.env.HOME = tmp;   // exportFile writes to ~/Downloads
fs.mkdirSync(path.join(tmp, "run"), { recursive: true });

const lines = (...a) => a.join("\n") + "\n";
// at least one untouched line between any two edits: git merge-file calls adjacent edits a conflict
const APP = lines("// home", "const a = 1;", "const s1 = 0;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;",
  "const e = 5;", "const f = 6;", "const s2 = 0;", "const g = 7;", "export { draw };");
const put = (rel, text) => { const f = path.join(STOCK, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
put("shell/ui/app.js", APP);

const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
const sub = (s, a, b) => { assert.ok(s.includes(a), a); return s.replace(a, b); };
function clear() { for (const m of M.list().mods) M.remove(m.id); put("shell/ui/app.js", APP); }
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");
const ASKED = { turn: "t20261121-090000-1", prompt: "make my dock teal, I'm at 12 Elm Street", agent: "claude" };

test("v2 round trip: css with an asset, a script with permissions, a service; all come back off with the same code", async () => {
  clear();
  const a = await M.save({ name: "Teal dock", css: '[data-part="dock"] { background: url(/mods/teal-dock/assets/bg.png) }', createdBy: ASKED }, { id: "teal-dock" });
  assert.ok(a.ok, a.error);
  assert.ok(M.putAsset("teal-dock", { path: "bg.png", data: PNG.toString("base64") }).ok);
  const s = await M.save({ name: "Battery tick", script: "export default (mod) => { mod.on('battery', () => {}); }", permissions: ["read:battery"] });
  assert.ok(s.ok, s.error);
  const v = await M.makeService({ name: "Logger", files: { "main.mjs": "setInterval(() => {}, 1000);\n", "conf.json": '{"every":10}' }, memoryMB: 64 });
  assert.ok(v.ok, v.error);
  const blob = M.exportBlob();
  assert.equal(blob.format, "weirdfish-mods");
  assert.equal(blob.version, 2);
  const by = Object.fromEntries(blob.mods.map((m) => [m.name, m]));
  assert.equal(by["Teal dock"].assets["bg.png"], PNG.toString("base64"));
  assert.deepEqual(by["Battery tick"].script.permissions, ["read:battery"]);
  assert.equal(Buffer.from(by.Logger.service.files["main.mjs"], "base64").toString(), "setInterval(() => {}, 1000);\n");
  assert.equal(by.Logger.service.memoryMB, 64);
  for (const m of blob.mods) for (const k of ["enabled", "approved", "options", "history"]) assert.equal(k in m, false, `${k} is never exported`);
  // the preview: nothing saved, each mod checked
  const n0 = M.list().mods.length;
  const pv = await M.previewBlob({ blob: JSON.stringify(blob) });
  assert.ok(pv.ok, pv.error);
  assert.equal(pv.version, 2);
  assert.equal(M.list().mods.length, n0, "a preview saves nothing");
  const pb = Object.fromEntries(pv.mods.map((m) => [m.name, m]));
  assert.equal(pb["Teal dock"].ok, true);
  assert.deepEqual(pb["Teal dock"].parts, ["dock"]);
  assert.equal(pb["Teal dock"].assets, 1);
  assert.equal(pb["Battery tick"].needsOk, true);
  assert.deepEqual(pb["Battery tick"].permissions, ["read:battery"]);
  assert.deepEqual(pb.Logger.service.files.sort(), ["conf.json", "main.mjs"]);
  // the import: new ids, off, the code and the asset as they were, the asset url following the new id
  const r = await M.importBlob({ blob });
  assert.ok(r.ok, r.error);
  assert.equal(r.imported.length, 3);
  for (const id of r.imported) {
    const m = M.get(id).mod;
    assert.equal(m.enabled, false, id + " comes in off");
    assert.equal(m.createdBy.prompt, "Imported");
  }
  const dock = M.get(r.imported[0]).mod;
  assert.notEqual(dock.id, "teal-dock");
  assert.match(dock.css, new RegExp(`/mods/${dock.id}/assets/bg.png`));
  assert.deepEqual(dock.assets.map((x) => x.path), ["bg.png"]);
  const tick = M.list().mods.find((m) => m.id === r.imported[1]);
  assert.equal(tick.needsOk, true, "a script needs the owner's OK like a new one");
  const log = M.get(r.imported[2]).mod;
  assert.deepEqual(log.kinds, ["service"]);
  assert.equal(fs.readFileSync(path.join(DIR, log.id, "service", "conf.json"), "utf8"), '{"every":10}');
});

test("privacy: the request text and turn ids stay home unless the owner asks to include them", async () => {
  clear();
  await M.save({ name: "Teal dock", css: '[data-part="dock"] { color: teal }', createdBy: ASKED });
  const plain = JSON.stringify(M.exportBlob());
  assert.doesNotMatch(plain, /Elm Street|t20261121-090000-1|createdBy/);
  const withIt = M.exportBlob(null, { withRequest: true });
  assert.equal(withIt.mods[0].createdBy.prompt, ASKED.prompt);
  // and an import never keeps the sender's request: "From a file"
  const r = await M.importBlob({ blob: withIt });
  assert.equal(M.get(r.imported[0]).mod.createdBy.prompt, "Imported");
  const viaRoute = await M.handle("/api/mods/export", "GET", null, new URL("http://x/api/mods/export"));
  assert.doesNotMatch(JSON.stringify(viaRoute), /Elm Street/);
});

test("v1 files import as before (css only, all or nothing, enable keeps a css mod on)", async () => {
  clear();
  const v1 = { format: "weirdfish-mods", version: 1, exported: "2026-11-01T00:00:00.000Z", mods: [
    { id: "orange-clock", name: "Orange clock", kind: "css", targets: ["home"], enabled: true, css: '[data-part="status-clock"] { color: orange }', createdBy: ASKED },
    { id: "big", name: "Big labels", kind: "css", targets: ["home"], enabled: false, css: '[data-part="app-label"] { font-size: 14px }' }] };
  const pv = await M.previewBlob(v1);
  assert.equal(pv.version, 1);
  assert.deepEqual(pv.mods.map((m) => m.ok), [true, true]);
  const r = await M.importBlob({ blob: v1, enable: true });
  assert.ok(r.ok, r.error);
  assert.equal(M.get(r.imported[0]).mod.enabled, true);
  assert.equal(M.get(r.imported[1]).mod.enabled, false);
  assert.equal(M.get(r.imported[0]).mod.createdBy.prompt, "Imported", "v1's request text isn't kept either");
  const bad = await M.importBlob({ format: "weirdfish-mods", mods: [v1.mods[1], { kind: "css", name: "b", css: "</style>" }] });
  assert.equal(bad.ok, false, "v1: one bad mod refuses the file");
  assert.equal(M.list().mods.length, 2);
});

test("a patch made on an older OS is fitted to this phone's stock on import", async () => {
  clear();
  // made where app.js was APP; this phone's stock has moved on in another place of the same file
  const blob = { format: "weirdfish-mods", version: 2, mods: [{ id: "faster-draw", name: "Faster draw", kinds: ["patch"], osVersion: "shell 1111111 2026-10-01",
    patch: { files: [{ path: "shell/ui/app.js", base: APP, changed: sub(APP, "  return a + b;", "  return b + a;") }] } }] };
  const NEWER = sub(APP, "const f = 6;", "const f = 60;");
  put("shell/ui/app.js", NEWER);
  const pv = await M.previewBlob({ blob });
  const p = pv.mods[0];
  assert.equal(p.ok, true, p.error);
  assert.deepEqual(p.kinds, ["patch"]);
  assert.deepEqual(p.rebased, ["shell/ui/app.js"]);
  assert.equal(p.madeOn, "shell 1111111 2026-10-01");
  assert.match(p.changes[0].diff, /\+  return b \+ a;/);
  assert.doesNotMatch(p.changes[0].diff, /const f = 6;/, "the diff is against this phone's stock");
  assert.equal(p.files[0].level, "A");
  const r = await M.importBlob({ blob });
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.rebased[r.imported[0]], ["shell/ui/app.js"]);
  const m = M.get(r.imported[0]).mod;
  assert.equal(m.enabled, false);
  assert.equal(M.list().mods.find((x) => x.id === m.id).needsOk, true);
  const ch = await M.changesOf(m.id);
  assert.match(ch.files[0].diff, /\+  return b \+ a;/);
  assert.equal(fs.readFileSync(path.join(STOCK, "shell/ui/app.js"), "utf8"), NEWER, "stock is never written");
});

test("refused: a patch that doesn't fit, a path that can't be patched, a bad script; the good mod in the same file comes in", async () => {
  clear();
  const NEWER = sub(APP, "  return a + b;", "  return a * b;");
  put("shell/ui/app.js", NEWER);
  const blob = { format: "weirdfish-mods", version: 2, mods: [
    { name: "Conflicting", patch: { files: [{ path: "shell/ui/app.js", base: APP, changed: sub(APP, "  return a + b;", "  return a - b;") }] } },
    { name: "Loader", patch: { files: [{ path: "shell/mods-loader.mjs", base: "", changed: "x" }] } },
    { name: "Broken script", script: { code: "export default (mod) => { mod.on(", permissions: [] } },
    { name: "Unknown permission", script: { code: "export default () => {}", permissions: ["read:everything"] } },
    { name: "Fine", css: '[data-part="dock"] { color: teal }', targets: ["home"] }] };
  const pv = await M.previewBlob({ blob });
  const by = Object.fromEntries(pv.mods.map((m) => [m.name, m]));
  assert.equal(by.Conflicting.ok, false);
  assert.equal(by.Conflicting.code, "rebase");
  assert.match(by.Conflicting.error, /doesn't fit this phone's version/);
  assert.equal(by.Loader.ok, false);
  assert.equal(by["Broken script"].ok, false);
  assert.match(by["Broken script"].error, /does not parse/);
  assert.match(by["Unknown permission"].error, /unknown permission/);
  assert.equal(by.Fine.ok, true);
  const r = await M.importBlob({ blob });
  assert.equal(r.ok, true);
  assert.equal(r.imported.length, 1);
  assert.equal(M.get(r.imported[0]).mod.name, "Fine");
  assert.deepEqual(r.refused.map((x) => x.name), ["Conflicting", "Loader", "Broken script", "Unknown permission"]);
  // only: the preview's chosen mods
  const o = await M.importBlob({ blob, only: [4] });
  assert.deepEqual(o.imported.length, 1);
  assert.equal(o.refused, undefined);
  // nothing good at all, not a mods file, a newer format, too big
  const none = await M.importBlob({ blob: { ...blob, mods: blob.mods.slice(0, 2) } });
  assert.equal(none.ok, false);
  assert.match(none.error, /Conflicting: /);
  assert.equal((await M.importBlob({ blob: "{}" })).ok, false);
  assert.match((await M.importBlob({ blob: { format: "weirdfish-mods", version: 3, mods: [{}] } })).error, /versions 1 and 2/);
  assert.match((await M.previewBlob({ blob: "x".repeat(13 * 1024 * 1024) })).error, /8 MB at most/);
});

test("export: one file per mod in Downloads by its name; over 8 MB is refused", async () => {
  clear();
  const r = await M.save({ name: "Teal dock", css: '[data-part="dock"] { color: teal }' });
  const f = M.exportFile([r.mod.id]);
  assert.ok(f.ok, f.error);
  assert.equal(path.dirname(f.path), path.join(tmp, "Downloads"));
  assert.match(path.basename(f.path), /^weirdfish-mod-teal-dock-\d{4}-\d\d-\d\d\.phonemod$/);
  // Open with Mods: the server reads the file (a .json in the owner's home, 8 MB at most)
  const pv = await M.previewBlob({ path: f.path });
  assert.equal(pv.ok, true, pv.error);
  assert.equal(pv.mods[0].name, "Teal dock");
  const im = await M.importBlob({ path: f.path });
  assert.equal(im.imported.length, 1);
  M.remove(im.imported[0]);
  assert.match((await M.previewBlob({ path: "/etc/hosts" })).error, /\.phonemod or \.json file in your files/);
  assert.match((await M.previewBlob({ path: path.join(tmp, "nope.json") })).error, /no such file/);
  fs.rmSync(f.path, { force: true });
  // 4 mods with 5 MB of assets each are over 8 MB together
  const big = Buffer.alloc(1900 * 1024, 1);
  const pngish = Buffer.concat([PNG.subarray(0, 8), big]).toString("base64");
  for (let i = 0; i < 4; i++) {
    const m = await M.save({ name: "Big " + i, css: "a { color: red }" });
    for (let k = 0; k < 2; k++) assert.ok(M.putAsset(m.mod.id, { path: `p${k}.png`, data: pngish }).ok);
  }
  const x = M.exportBlob();
  assert.equal(x.ok, false);
  assert.equal(x.code, "too-big");
});

test("duplicate and import rewrite /mods/<id>/assets/ URLs inside script code too", async () => {
  const s = await M.save({ name: "Script Icon", targets: ["home"], script: `export default (m) => m.part("status-clock").append({ tag: "img", src: "/mods/script-icon/assets/dot.png" });` });
  assert.equal(s.ok, true);
  assert.equal(M.putAsset(s.mod.id, { path: "dot.png", data: PNG.toString("base64") }).ok, true);
  const dup = await M.duplicate(s.mod.id);
  assert.equal(dup.ok, true);
  assert.ok(dup.mod.script.includes(`/mods/${dup.mod.id}/assets/dot.png`), "duplicate rewrites script asset URL");
  const blob = M.exportBlob([s.mod.id]);
  const imp = await M.importBlob(blob);
  assert.equal(imp.ok, true);
  const got = M.get(imp.imported[0]);
  assert.ok(got.mod.script.includes(`/mods/${imp.imported[0]}/assets/dot.png`), "import rewrites script asset URL");
});

// the safe-mode watch and the service manager keep timers, as in the other mods suites
test.after(async () => { await M.stopServices(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
