// The native status bar's mods (#268): shell/modsstatus.mjs translates css on the status parts into GTK CSS, and
// shell/mods.mjs writes it for phone-shell.py. node --test shell/test/modsstatus.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsstatus-test-"));
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "phone-mods-status.css");
process.env.PHONE_MODS_THEME_CSS = path.join(tmp, "theme.css");
fs.writeFileSync(process.env.PHONE_MODS_THEME_CSS, ":root {\n  --text: #EDEDEA;\n  --accent: #ff8a00;\n  --bar-text: var(--text);\n}\n");
const S = await import("../modsstatus.mjs");
const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});

const T = (css, o) => S.translateMod(css, { vars: { text: "#EDEDEA", accent: "#ff8a00", "bar-text": "var(--text)" }, ...o });
const rule = (r, sel) => r.rules.find((x) => x.sel === sel);

test("selectors: status parts only, nested as on the page, nothing GTK can't match", () => {
  const r = T(`[data-part="status-clock"] { color: red }
    [data-part=status-bar] [data-part='battery-percent'] { color: blue }
    [data-part="status-icons"] > [data-part="battery"] { color: green }
    [data-part="dock"], [data-part="app-label"] { color: red }
    [data-part="status-clock"]:hover, [data-part="status-clock"].x, [data-part="status-clock"] span { color: red }
    [data-part="status-clock"] [data-part="status-bar"] { color: red }
    #statusbar { color: red }`);
  assert.deepEqual(r.parts.sort(), ["battery", "battery-percent", "status-clock"]);
  assert.deepEqual(rule(r, "window.sbar label.sbar-time").decls, [["color", "red"]]);
  assert.deepEqual(rule(r, "window.sbar label.sbar-pct").decls, [["color", "blue"]]);
  assert.deepEqual(rule(r, "window.sbar .sbar-batt").decls, [["color", "green"]]);
  assert.equal(r.rules.length, 3);
  for (const s of [':hover', '.x', ' span', '[data-part="status-clock"] [data-part="status-bar"]']) assert.ok(r.dropped.some((d) => d.includes(s.trim())), s);
  assert.ok(!r.dropped.some((d) => /dock|statusbar/.test(d)));   // other parts aren't the bar's business
});

test("properties: the GTK list, values resolved, sizes inside the bar", () => {
  const r = T(`[data-part="status-clock"] {
      color: var(--accent) !important; font-size: calc(16px * var(--t)); font-weight: 700; font-style: italic;
      font-family: 'Geist Mono', monospace; letter-spacing: 0.02em; opacity: 90%;
      transform: scale(2); text-shadow: 0 0 2px red; --mine: 3px; }
    [data-part="status-bar"] { background: var(--accent); color: var(--bar-text); border-bottom: 1px solid rgba(255, 255, 255, .2);
      padding: 2px 10px; margin: 4px; min-height: 30px }
    [data-part="battery"] { color: hsl(120, 50%, 50%); padding: 20px; border-radius: 50% }
    [data-part="battery-percent"] { font-size: 40px; color: var(--nope); background: url(x.png); color: color-mix(in srgb, red, blue) }`);
  assert.deepEqual(rule(r, "window.sbar label.sbar-time").decls, [["color", "#ff8a00"], ["font-size", "16px"], ["font-weight", "700"], ["font-style", "italic"],
    ["font-family", '"Geist Mono", monospace'], ["letter-spacing", "0.3px"], ["opacity", "0.9"]]);
  const bar = rule(r, "window.sbar");
  assert.deepEqual(bar.decls, [["background-color", "#ff8a00"], ["background-image", "none"], ["border-bottom", "1px solid rgba(255, 255, 255, 0.2)"], ["padding", "2px 10px"], ["min-height", "30px"]]);
  assert.deepEqual(rule(r, "window.sbar label.sbar-time, window.sbar label.sbar-pct, window.sbar .sbar-glyphs, window.sbar .sbar-batt").decls, [["color", "#EDEDEA"]]);
  assert.deepEqual(rule(r, "window.sbar .sbar-batt").decls.find(([p]) => p === "border-radius"), ["border-radius", "999px"]);
  for (const d of ["transform", "text-shadow", "margin on the status bar", "padding: 20px (the bar is 40 px tall)", "font-size: 40px (6 to 24 px)",
    "color: var(--nope) (unknown variable)", "background: url(x.png) (only a plain colour)", "color: color-mix(in srgb, red, blue)"])
    assert.ok(r.dropped.includes(d), `${d} in ${JSON.stringify(r.dropped)}`);
  assert.ok(!r.dropped.some((d) => d.includes("--mine")));
});

test("calc, var fallbacks, options, colours", () => {
  const r = T(`[data-part="status-clock"] { font-size: calc((10px + 4px) * 1.5 - var(--x, 1px)); color: var(--mod-orange-color, red); letter-spacing: calc(1px * 2px) }`,
    { id: "orange", options: { color: "#123456" } });
  assert.deepEqual(rule(r, "window.sbar label.sbar-time").decls, [["font-size", "20px"], ["color", "#123456"]]);
  assert.ok(r.dropped.some((d) => d.startsWith("letter-spacing")));
  const c = T(`[data-part="status-clock"] { color: rgb(100% 0% 0% / 50%) } [data-part="battery"] { color: #abcd } [data-part="battery-percent"] { color: CurrentColor }`);
  assert.deepEqual(rule(c, "window.sbar label.sbar-time").decls, [["color", "rgba(255, 0, 0, 0.5)"]]);
  assert.deepEqual(rule(c, "window.sbar .sbar-batt").decls, [["color", "#abcd"]]);
  assert.deepEqual(rule(c, "window.sbar label.sbar-pct").decls, [["color", "currentColor"]]);
  // a loop of variables, a brace in a string, at-rules: no crash, nothing out
  const z = S.translateMod(`@media (min-width: 1px) { [data-part="status-clock"] { color: red } } [data-part="status-clock"]::after { content: "}" }
    [data-part="status-clock"] { color: var(--a) }`, { vars: { a: "var(--b)", b: "var(--a)" } });
  assert.equal(z.rules.length, 0);
});

test("the sheet: outer parts first so inner ones win, each rule marked, the version on line 1", () => {
  const s = S.statusSheet([
    { id: "clock", css: `[data-part="status-clock"] { color: #ff8a00 }` },
    { id: "bar", css: `[data-part="status-bar"] { color: #00ff00; background-color: black }` },
  ], { version: "v9" });
  const lines = s.css.split("\n");
  assert.equal(lines[0], "/* v: v9 */");
  const iBar = s.css.indexOf("color: #00ff00"), iClock = s.css.indexOf("color: #ff8a00");
  assert.ok(iBar > 0 && iClock > iBar, "the bar's colour comes before the clock's");
  assert.match(s.css, /\/\* mod: clock \*\/\nwindow\.sbar label\.sbar-time \{ color: #ff8a00; \}/);
  assert.deepEqual(s.byMod.clock, { dropped: [], parts: ["status-clock"] });
  assert.match(S.statusSheet([], { version: "v1" }).css, /^\/\* v: v1 \*\/\n\/\* no mods \*\/\n$/);
  assert.deepEqual(S.themeVars(":root { --a: 1px; --b: var(--a); } x { --c: 2 }"), { a: "1px", b: "var(--a)" });
});

test("mods.mjs: status target, picked by itself for a new mod on status parts, the file, the note, health", async () => {
  const file = process.env.PHONE_MODS_STATUS_FILE;
  // no targets, status parts: home and status
  const a = await M.save({ name: "Orange clock", css: '[data-part="status-clock"] { color: var(--accent); transform: none }' });
  assert.ok(a.ok, a.error);
  assert.deepEqual(a.mod.targets, ["home", "status"]);
  let css = fs.readFileSync(file, "utf8");
  assert.match(css, /^\/\* v: \S+ \*\//);
  assert.match(css, /window\.sbar label\.sbar-time \{ color: #ff8a00; \}/);
  assert.deepEqual(M.list().mods.find((m) => m.id === a.mod.id).statusNote, { text: "Part of this mod does not show on the status bar over apps", left: ["transform"] });
  // targets given: kept as given; other parts: no status
  const b = await M.save({ name: "Home only clock", css: '[data-part="status-clock"] { font-weight: 700 }', targets: ["home"] });
  assert.deepEqual(b.mod.targets, ["home"]);
  const c = await M.save({ name: "Dock", css: '[data-part="dock"] { opacity: .8 }' });
  assert.deepEqual(c.mod.targets, ["home"]);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /font-weight/);
  // an edit without targets keeps the mod's own
  const e = await M.save({ id: b.mod.id, css: '[data-part="status-clock"] { font-weight: 600 }' });
  assert.deepEqual(e.mod.targets, ["home"]);
  // explicit status, off, stock
  assert.deepEqual(M.checkTargets(["status", "lock", "apps"]).value, ["lock", "status", "apps"]);
  assert.deepEqual(M.checkTargets(["all"]).value, ["home", "overlay", "lock"]);
  M.setEnabled(a.mod.id, false);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /sbar-time/);
  M.setEnabled(a.mod.id, true);
  M.setStock(true);
  assert.match(fs.readFileSync(file, "utf8"), /no mods/);
  M.setStock(false);
  // scripts don't go there
  const s = await M.save({ name: "Script", script: "mod.log(1)", targets: ["status"] });
  assert.equal(s.ok, false);
  // the bar's report: an old version is ignored, the current one switches off the status mods only
  css = fs.readFileSync(file, "utf8");
  const v = /^\/\* v: (\S+) \*\//.exec(css)[1];
  assert.equal(M.health({ page: "status", ok: false, v: "old", problems: ["bar 52 px tall (at most 40)"] }).suspended, undefined);
  const h = M.health({ page: "status", ok: false, v, problems: ["bar 52 px tall (at most 40)"] });
  assert.deepEqual(h.suspended, [a.mod.id]);
  assert.equal(M.get(a.mod.id).mod.enabled, false);
  assert.equal(M.get(c.mod.id).mod.enabled, true);
  assert.equal(M.list().stock, false);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /sbar-time/);
  // nothing on the bar now: a report changes nothing
  assert.equal(M.health({ page: "status", ok: false, problems: ["x"] }).suspended, undefined);
  for (const x of [a, b, c]) M.remove(x.mod.id);
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
