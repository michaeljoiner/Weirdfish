// The home widget standard (#79, docs/WIDGETS.md): the sizes, a manifest entry's checks, the saved layout's widgets (what
// POST /api/apps/layout accepts) and what app-check refuses in a widget page. node --test shell/test/widgetstd.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as WS from "../ui/widgetsize.js";
import { scaffold, checkApp } from "../appmake.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test("sizes: small 2x2, medium 4x2, large 4x4; wide is medium", () => {
  assert.deepEqual(WS.dims("small"), { cols: 2, rows: 2 });
  assert.deepEqual(WS.dims("medium"), { cols: 4, rows: 2 });
  assert.deepEqual(WS.dims("large"), { cols: 4, rows: 4 });
  assert.equal(WS.normSize("wide"), "medium");
  assert.equal(WS.normSize("huge"), null);
  assert.deepEqual(WS.specSizes({ sizes: ["large", "wide", "small"] }), ["small", "medium", "large"], "standard order, aliases mapped, no repeats");
  assert.deepEqual(WS.specSizes({ size: "wide" }), ["medium"], "the old single size");
  assert.deepEqual(WS.specSizes({ sizes: ["small", "huge"] }, true), [], "strict: an unknown size refuses the list");
  assert.deepEqual(WS.specSizes({}), []);
  for (const t of ["weather", "clock", "battery"]) assert.ok(WS.BUILTIN_SIZES[t].length >= 2, t + " has two sizes or more");
});

test("a manifest entry: id, page, sizes, app and tap", () => {
  const ok = { id: "today", name: "Today", sizes: ["small", "medium"], page: "widget.html", app: "habits", tap: { view: "app", app: "habits" } };
  assert.deepEqual(WS.specProblems(ok, "habits"), []);
  assert.deepEqual(WS.specProblems({ ...ok, sizes: undefined, size: "small" }, "habits"), [], "the old single size still reads");
  const bad = (o, re) => assert.ok(WS.specProblems({ ...ok, ...o }, "habits").some((p) => re.test(p)), JSON.stringify(o));
  bad({ sizes: undefined }, /no "sizes"/);
  bad({ sizes: [] }, /only small, medium or large/);
  bad({ sizes: ["tiny"] }, /only small, medium or large/);
  bad({ page: "http://x/w.html" }, /page/);
  bad({ app: "other" }, /"app" must be/);
  bad({ tap: { view: "app", app: "other" } }, /tap/);
  bad({ aliases: ["../x"] }, /aliases/);
  assert.equal(WS.findSpec([ok, { ...ok, id: "x", aliases: ["old"] }], "old").id, "x");
});

test("the saved widgets: what the layout route takes", () => {
  const w = { id: "w1", type: "app", app: "habits", widget: "today", size: "wide", p: 0, row: 0, col: 0 };
  assert.deepEqual(WS.cleanList([w]), [{ ...w, size: "medium" }], "the old name is saved as the standard's");
  assert.deepEqual(WS.cleanList([{ id: "c", type: "clock", size: "small", p: 1, row: 2, col: 2, extra: "x" }]), [{ id: "c", type: "clock", size: "small", p: 1, row: 2, col: 2 }]);
  for (const bad of [
    "x", [{ ...w, size: "huge" }], [{ ...w, type: "rocket" }], [{ ...w, app: "../etc" }], [{ ...w, widget: undefined }],
    [{ ...w, p: -1 }], [{ ...w, row: 1.5 }], [{ ...w, col: 9 }], [w, { ...w }], Array.from({ length: 25 }, (_, i) => ({ ...w, id: "w" + i })),
  ]) assert.equal(WS.cleanList(bad), null, JSON.stringify(bad).slice(0, 80));
});

test("app-check refuses widgets that break the standard", () => {
  const d = scaffold(TMP, "habits", { widget: true }).dir;
  const mf = path.join(d, "manifest.json"), page = path.join(d, "widget.html");
  const m0 = JSON.parse(fs.readFileSync(mf, "utf8")), p0 = fs.readFileSync(page, "utf8");
  const run = (m, p) => { fs.writeFileSync(mf, JSON.stringify(m)); fs.writeFileSync(page, p ?? p0); return checkApp(d).filter((f) => f.id === "widget"); };
  const err = (fs_, re) => assert.ok(fs_.some((f) => f.level === "error" && re.test(f.msg)), fs_.map((f) => f.msg).join(" | "));
  const w = m0.widgets[0];
  err(run({ ...m0, widgets: [{ ...w, sizes: undefined }] }), /no "sizes"/);
  err(run({ ...m0, widgets: [{ ...w, sizes: ["small", "jumbo"] }] }), /only small, medium or large/);
  err(run({ ...m0, widgets: [{ ...w, tap: undefined }] }), /tap must be/);
  err(run(m0, p0.replace("overflow: hidden; ", "")), /overflow: hidden/);
  err(run(m0, p0.replace("</style>", ".list { overflow-y: auto; }</style>")), /scrolls/);
  err(run(m0, p0.replace("</script>", "fetch('/api/x');</script>")), /fetch or storage/);
  err(run({ ...m0, widgets: "main" }), /must be a list/);
  const warn = run({ ...m0, widgets: [{ ...w, sizes: undefined, size: "wide" }] });
  assert.ok(warn.some((f) => f.level === "warn" && /old single size/.test(f.msg)) && !warn.some((f) => f.level === "error"));
  assert.ok(run(m0, p0.replace(/data-size|\.size\b|\bsize\b/g, "x")).some((f) => f.level === "warn" && /never reads the size/.test(f.msg)));
  assert.ok(run(m0, p0.replace("</style>", ".box { width: 320px; }</style>")).some((f) => f.level === "warn" && /fixed width of 320/.test(f.msg)));
  assert.deepEqual(run(m0, p0).filter((f) => f.level === "error"), []);
});

test("the stock widgets meet the standard with two sizes or more", () => {
  const SEED = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  for (const app of ["calendar", "notes", "player"]) {
    const m = JSON.parse(fs.readFileSync(path.join(SEED, "apps", app, "manifest.json"), "utf8"));
    for (const w of m.widgets) {
      assert.deepEqual(WS.specProblems(w, app), [], app + "/" + w.id);
      assert.ok(Array.isArray(w.sizes) && w.sizes.length >= 2, app + "/" + w.id + " sizes");
    }
    assert.deepEqual(checkApp(path.join(SEED, "apps", app)).filter((f) => f.id === "widget" && f.level === "error"), [], app);
  }
});
