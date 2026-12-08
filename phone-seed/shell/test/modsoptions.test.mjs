// Mod options and script mods in apps (#284, docs/MODS-V2.md "Options" and "Mods for apps"): option lists checked and
// kept, the owner's values checked and turned into CSS variables (the page sheets, an app's sheet, the native status
// bar), the bridge's mod.options, exports with the defaults only, and scripts that target an app: the app's bundle,
// the bridge refusing a page the mod doesn't run on, a fault from another app not counted.
// node --test shell/test/modsoptions.test.mjs (a temporary mods folder, a fake OK sheet)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsoptions-test-"));
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_APPS_DIR = fileURLToPath(new URL("../../apps", import.meta.url));
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
const O = await import("../modsoptions.mjs");
const M = await import("../mods.mjs");
const events = [];
(await import("../util.mjs")).setBroadcast((e) => events.push(e));
M.init({ isLocked: () => false, now: () => Date.now(), confirm: async () => ({ confirmed: true, method: "tap" }) });
M.initBridge({ read: async () => ({ level: 80 }), act: async () => ({ ok: true }) });
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

const COLOUR = { id: "colour", type: "colour", name: "Colour", default: "var(--accent)" };
const SIZE = { id: "size", type: "number", name: "Size", default: 15, min: 10, max: 24, step: 1, unit: "px" };
const BOLD = { id: "bold", type: "switch", name: "Bold", default: false };
const SHAPE = { id: "shape", type: "choice", name: "Shape", default: "round", choices: [{ value: "round", name: "Round" }, "square"] };
const LABEL = { id: "label", type: "text", name: "Label", default: "Hi", max: 20 };
const CLOCK_CSS = '[data-part="status-clock"] { color: var(--mod-status-clock-colour-colour); font-weight: 600 }';

// ---- the pure helpers ----
test("option lists: each type checked, defaults fitted", () => {
  const ok = O.checkOptionDefs([COLOUR, SIZE, BOLD, SHAPE, LABEL]);
  assert.ok(ok.ok, ok.error);
  assert.deepEqual(ok.value[3].choices, [{ value: "round", name: "Round" }, { value: "square", name: "square" }]);
  assert.equal(O.checkOptionDefs([{ ...SIZE, default: 99 }]).value[0].default, 24, "a default past max is fitted");
  const bad = (d, re) => { const r = O.checkOptionDefs(Array.isArray(d) ? d : [d]); assert.equal(r.ok, false, JSON.stringify(d)); assert.match(r.error, re); };
  bad({ ...COLOUR, id: "Colour" }, /id is a short lowercase name/);
  bad({ ...COLOUR, type: "font" }, /type is colour, number/);
  bad({ ...COLOUR, default: "url(x)" }, /a CSS colour/);
  bad({ ...COLOUR, default: "red; } body { display: none" }, /a CSS colour/);
  bad({ ...SIZE, min: 30 }, /min below max/);
  bad({ ...SIZE, unit: "vh" }, /unit is one of/);
  bad({ ...BOLD, default: "yes" }, /true or false/);
  bad({ ...SHAPE, default: "oval" }, /one of the choices/);
  bad({ ...SHAPE, choices: ["round", "Round!"] }, /short lowercase word/);
  bad({ ...LABEL, max: 500 }, /max is 1 to 60/);
  bad([COLOUR, COLOUR], /two options are called colour/);
  bad(new Array(13).fill(0).map((_, i) => ({ ...BOLD, id: "b" + i })), /at most 12/);
  assert.equal(O.checkOptionDefs({ colour: "red" }).ok, false);
});
test("values: checked, a number clamped and stepped, the default not stored", () => {
  const defs = O.checkOptionDefs([COLOUR, SIZE, BOLD, SHAPE, LABEL]).value;
  const r = O.setValues(defs, {}, { values: { colour: "#ff9f0a", size: 17.4, bold: true, shape: "square", label: "  Hello\nthere  " } });
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.value, { colour: "#ff9f0a", size: 17, bold: true, shape: "square", label: "Hello there" });
  assert.deepEqual(O.setValues(defs, r.value, { values: { size: 15, colour: null } }).value, { bold: true, shape: "square", label: "Hello there" }, "back to the default, and null, drop the value");
  assert.deepEqual(O.setValues(defs, r.value, { reset: true }).value, {});
  for (const [v, re] of [[{ colour: "expression(alert(1))" }, /takes a colour/], [{ size: "big" }, /takes a number/], [{ shape: "oval" }, /one of round, square/], [{ nope: 1 }, /no option nope/]])
    assert.match(O.setValues(defs, {}, { values: v }).error, re);
  assert.match(O.setValues([], {}, { values: {} }).error, /no options/);
  // CSS: the unit, 1/0, a quoted string with its quotes escaped
  const css = O.cssOptions(defs, { ...r.value, label: 'say "hi"; }' });
  assert.deepEqual(css, { colour: "#ff9f0a", size: "17px", bold: "1", shape: "square", label: '"say \\"hi\\"\\3b  \\7d "' });
  assert.equal(O.rootBlock("x", defs, {}), ':root { --mod-x-colour: var(--accent); --mod-x-size: 15px; --mod-x-bold: 0; --mod-x-shape: round; --mod-x-label: "Hi"; }\n');
  assert.equal(O.rootBlock("x", [], {}), "");
  // a value that no longer fits a changed list falls back to the default
  assert.deepEqual(O.effectiveOptions(O.checkOptionDefs([{ ...SHAPE, choices: ["round", "oval"] }]).value, { shape: "square" }), { shape: "round" });
});

// ---- the server ----
test("a css mod with a colour option: the sheets carry its value, live", async () => {
  const r = await M.save({ name: "Status clock colour", css: CLOCK_CSS, options: [COLOUR], targets: ["home", "status"] });
  assert.ok(r.ok, r.error);
  const id = r.mod.id;
  assert.equal(id, "status-clock-colour");
  assert.deepEqual(r.mod.optionDefs.map((d) => d.id), ["colour"]);
  assert.deepEqual(r.mod.optionValues, { colour: "var(--accent)" });
  assert.match(M.sheet("home"), /\/\* mod: status-clock-colour \*\/\n:root \{ --mod-status-clock-colour-colour: var\(--accent\); \}\n\[data-part="status-clock"\]/);
  events.length = 0;
  const s = await M.handle(`/api/mods/${id}/options`, "POST", { values: { colour: "#ff9f0a" } });
  assert.ok(s.ok, s.error);
  assert.deepEqual(s.values, { colour: "#ff9f0a" });
  assert.match(M.sheet("home"), /--mod-status-clock-colour-colour: #ff9f0a;/);
  assert.ok(events.some((e) => e.type === "mods"), "the pages hear the mods event and swap the sheet");
  // the native status bar gets the value through its variable
  assert.match(fs.readFileSync(process.env.PHONE_MODS_STATUS_FILE, "utf8"), /#ff9f0a/i);
  // kept across a restart and a save of the css; refused values change nothing
  M.load();
  assert.deepEqual(M.get(id).mod.options, { colour: "#ff9f0a" });
  assert.equal((await M.handle(`/api/mods/${id}/options`, "POST", { values: { colour: "url(evil)" } })).ok, false);
  await M.save({ id, css: CLOCK_CSS + "\n" });
  assert.deepEqual(M.get(id).mod.optionValues, { colour: "#ff9f0a" });
  // the export keeps the list with its default, never the owner's value; an import starts from the default
  const blob = M.exportBlob([id]);
  assert.deepEqual(blob.mods[0].options, [{ id: "colour", type: "colour", name: "Colour", default: "var(--accent)" }]);
  assert.doesNotMatch(JSON.stringify(blob), /#ff9f0a/);
  const imp = await M.importBlob({ blob });
  assert.ok(imp.ok, imp.error);
  const copy = M.get(imp.imported[0]).mod;
  assert.deepEqual([copy.optionValues, copy.options], [{ colour: "var(--accent)" }, undefined]);
  // a bad list is refused on save; options: null drops the list
  assert.match((await M.save({ id, options: [{ id: "x", type: "colour", default: "nope nope" }] })).error, /a CSS colour/);
  await M.save({ id, options: null });
  assert.equal(M.get(id).mod.optionDefs, undefined);
  assert.doesNotMatch(M.sheet("home"), /:root/);
  M.remove(id); M.remove(copy.id);
});

test("a script mod in Notes: its bundle, options through the bridge, other pages refused", async () => {
  const CODE = "export default async (mod) => { await mod.part('app-title').text(mod.options.label); mod.on('options', () => {}); }";
  const r = await M.save({ name: "Notes title", script: CODE, targets: ["app:notes"], options: [LABEL, { ...COLOUR, id: "tint" }] });
  assert.ok(r.ok, r.error);
  const id = r.mod.id;
  assert.equal(r.needsOk, true, "a script needs the owner's OK");
  assert.equal(M.scripts("app:notes", "sandbox").mods.length, 0, "nothing before the OK");
  assert.ok((await M.requestOk(id, { from: "shell" })).ok);
  assert.ok(M.setEnabled(id, true).ok);
  assert.deepEqual(M.scripts("app:notes", "sandbox").mods.map((m) => m.id), [id]);
  assert.deepEqual(M.scripts("app:clock", "sandbox").mods, []);
  assert.deepEqual(M.scripts("home", "sandbox").mods, []);
  assert.equal(M.scripts("app:Bad!", "sandbox"), null);
  // a script with options and no css still gets its variables in the app's sheet (its part styles can use them)
  assert.match(M.appSheet("notes"), /--mod-notes-title-tint: var\(--accent\)/);
  assert.doesNotMatch(M.appSheet("clock"), /notes-title/);
  // the bridge: options for its page, refused for a page it doesn't run on
  assert.deepEqual((await M.bridge({ mod: id, page: "app:notes", options: true })).value, { label: "Hi", tint: "var(--accent)" });
  await M.handle(`/api/mods/${id}/options`, "POST", { values: { label: "My notes" } });
  assert.deepEqual((await M.bridge({ mod: id, page: "app:notes", options: true })).value, { label: "My notes", tint: "var(--accent)" });
  const no = await M.bridge({ mod: id, page: "app:clock", options: true });
  assert.equal(no.code, "page");
  assert.equal((await M.bridge({ mod: id, page: "home", options: true })).code, "page");
  // a fault reported from another app is not counted against it
  assert.equal(M.health({ mod: id, page: "app:clock", error: "x" }).counted, false);
  assert.equal(M.health({ mod: id, page: "app:notes", error: "x" }).counted, true);
  // setting options needs no new OK (a value is never code)
  assert.equal(M.get(id).mod.needsOk, false);
  M.remove(id);
});

test("a script on every app (target apps) runs in each, and the GET route serves it", async () => {
  const r = await M.save({ name: "Every app", script: "mod.log(1)", targets: ["apps"] });
  assert.ok(r.ok, r.error);
  await M.requestOk(r.mod.id, { from: "shell" });
  M.setEnabled(r.mod.id, true);
  assert.equal(M.scripts("app:notes", "sandbox").mods.length, 1);
  assert.equal(M.scripts("app:clock", "sandbox").mods.length, 1);
  let out = null;
  const res = { writeHead: (code, h) => { out = { code, h }; }, end: (b) => { out.body = b ? String(b) : ""; } };
  assert.equal(M.serveCss({ headers: {}, url: "/mods/app/notes.js?level=sandbox" }, res, "/mods/app/notes.js"), true);
  assert.equal(out.code, 200);
  assert.equal(JSON.parse(out.body).page, "app:notes");
  assert.equal(JSON.parse(out.body).mods[0].id, r.mod.id);
  M.remove(r.mod.id);
});
