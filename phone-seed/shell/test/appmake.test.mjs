// app-new and app-check (board #117). node --test shell/test/appmake.test.mjs
// A scaffold must pass its own checks with no errors; the checks must catch what agents got wrong.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { scaffold, checkApp, iconPng } from "../appmake.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
const ids = (dir) => checkApp(dir).filter((f) => f.level === "error").map((f) => f.id);

test("a plain app and a widget app pass with no errors", () => {
  const a = scaffold(TMP, "tip-split", { name: "Tip split", color: "#34c759" });
  assert.deepEqual(ids(a.dir), []);
  const m = JSON.parse(fs.readFileSync(path.join(a.dir, "manifest.json"), "utf8"));
  assert.equal(m.name, "Tip split"); assert.equal(m.icon, "icon.png"); assert.equal(m.widgets, undefined);
  const b = scaffold(TMP, "habits", { widget: true });
  assert.deepEqual(ids(b.dir), []);
  const w = JSON.parse(fs.readFileSync(path.join(b.dir, "manifest.json"), "utf8")).widgets[0];
  assert.deepEqual(w.tap, { view: "app", app: "habits" }); assert.deepEqual(w.sizes, ["small", "medium"]); assert.equal(w.app, "habits");
  assert.equal(w.size, undefined, "the standard's sizes, not the old single size");
  assert.deepEqual(checkApp(b.dir).filter((x) => x.id === "widget"), [], "the scaffolded widget meets the standard with no warnings");
  const c = scaffold(TMP, "agenda-big", { widget: "wide,large" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.dir, "manifest.json"), "utf8")).widgets[0].sizes, ["medium", "large"]);
  assert.throws(() => scaffold(TMP, "bad-size", { widget: "huge" }), /widget size "huge"/);
});

test("bad ids and existing folders are refused", () => {
  assert.throws(() => scaffold(TMP, "Tip Split"), /app id/);
  assert.throws(() => scaffold(TMP, "tip-split"), /exists already/);
});

test("icons are square PNGs, 512 px, mono is white on transparent", () => {
  for (const mono of [false, true]) {
    const png = iconPng("T", "#34c759", { mono });
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), 512); assert.equal(png.readUInt32BE(20), 512);
    const idat = png.subarray(png.indexOf("IDAT") + 4, png.indexOf("IEND") - 8);
    const raw = zlib.inflateSync(idat);
    const corner = raw.subarray(1, 5);                         // first pixel of the first row
    if (mono) assert.equal(corner[3], 0); else assert.deepEqual([...corner.subarray(0, 3)].map((v) => v > 0), [true, true, true]);
  }
});

test("the checks catch em dashes, network calls, a widget that never says ready, a wrong tap, small targets", () => {
  const d = scaffold(TMP, "broken", { widget: "small" }).dir;
  fs.appendFileSync(path.join(d, "app.js"), '\nconst t = "Saved — done";\nfetch("https://api.example.com/x");\n');
  fs.writeFileSync(path.join(d, "widget.html"), "<html><body><script>localStorage.getItem('x')</script></body></html>");
  const m = JSON.parse(fs.readFileSync(path.join(d, "manifest.json"), "utf8"));
  m.widgets[0].tap = { view: "app", app: "notes" }; m.widgets[0].sources = ["calendar.next"];
  fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify(m));
  fs.appendFileSync(path.join(d, "style.css"), "\nbutton.tiny { height: 30px; }\n");
  const f = checkApp(d), has = (id, re) => f.some((x) => x.id === id && re.test(x.msg));
  assert.ok(has("em-dash", /app\.js/));
  assert.ok(has("network", /app\.js/));
  assert.ok(has("widget", /widget-ready/));
  assert.ok(has("widget", /fetch or storage/));
  assert.ok(has("widget", /tap must be/));
  assert.ok(has("widget", /needs "calendar"/));
  assert.ok(f.some((x) => x.id === "touch" && x.level === "warn"));
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
