// Mods (shell/mods.mjs, docs/MODS.md, docs/MODS-V2.md): CSS checks, storage, the combined sheet, stock switch, export
// and import, safe mode; v2 (#264): v1 manifests read as parts, per-mod suspend, assets; the hook registry (#265). node --test shell/test/mods.test.mjs (uses a temporary mods folder, never the real one).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-test-"));
process.env.PHONE_MODS_DIR = tmp;
// two web apps for the app targets (#267): notes (with its own part) and clock
const appsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mods-apps-"));
process.env.PHONE_MODS_APPS_DIR = appsTmp;
for (const id of ["notes", "clock"]) { fs.mkdirSync(path.join(appsTmp, id)); fs.writeFileSync(path.join(appsTmp, id, "index.html"), "<!doctype html>"); }
fs.writeFileSync(path.join(appsTmp, "notes", "manifest.json"), JSON.stringify({ name: "Notes", parts: { "note-card": "A note in the list", "Bad Name": "x", "folder-row": 3 } }));
const M = await import("../mods.mjs");
const events = [];
(await import("../util.mjs")).setBroadcast((ev) => events.push(ev));

test("checkCss accepts plain rules and refuses breakouts and remote loads", () => {
  assert.equal(M.checkCss('[data-part="status-clock"] { color: #ff5a5a; font-weight: 700 }'), null);
  assert.equal(M.checkCss("a { background: url(/theme/wallpapers/x.jpg) }"), null);
  assert.equal(M.checkCss("a { background: url('data:image/png;base64,AAAA') }"), null);
  assert.equal(M.checkCss('a::after { content: "}" }'), null);
  for (const bad of [
    "</style><script>alert(1)</script>", "@import url(https://x.example/a.css);", "@import '/theme/x.css';",
    "a { background: url(https://evil.example/p.png) }", "a { background: url(//evil.example/p.png) }",
    "a { color: red", "a { color: red } }", "/* open", 'a::after { content: "x }', "a { background: url(data:text/html,hi) }",
    "x".repeat(M.LIMITS.css + 1),
  ]) assert.ok(M.checkCss(bad), bad.slice(0, 40));
});

test("create, sheet per page, toggle, stock, duplicate, delete", async () => {
  const r = await M.save({ name: "Red clock", css: '[data-part="status-clock"] { color: red }', targets: ["home"], createdBy: { turn: "t1", prompt: "make the clock red" } });
  assert.ok(r.ok, r.error);
  const id = r.mod.id;
  assert.equal(id, "red-clock");
  assert.ok(fs.existsSync(path.join(tmp, id, "manifest.json")) && fs.existsSync(path.join(tmp, id, "mod.css")));
  assert.match(M.sheet("home"), /color: red/);
  assert.doesNotMatch(M.sheet("lock"), /color: red/);
  assert.equal(events.at(-1).type, "mods");
  assert.ok(M.setEnabled(id, false).ok);
  assert.doesNotMatch(M.sheet("home"), /color: red/);
  M.setEnabled(id, true);
  M.setStock(true);
  assert.doesNotMatch(M.sheet("home"), /color: red/);
  assert.equal(M.list().mods.length, 1);
  assert.deepEqual(M.list().mods[0].parts, ["status-clock"]);     // what it changes, for the Mods app
  M.setStock(false);
  assert.match(M.sheet("home"), /color: red/);
  const d = await M.duplicate(id);
  assert.ok(d.ok && d.mod.id !== id && d.mod.enabled === false);
  assert.ok(M.remove(d.mod.id).ok);
  const bad = await M.save({ name: "x", css: "@import url(https://a/b.css);" });
  assert.equal(bad.ok, false);
  const t = await M.save({ name: "x", css: "a{}", targets: ["nowhere"] });
  assert.equal(t.ok, false);
});

test("export and import round trip, imports come in off", async () => {
  const blob = M.exportBlob();
  assert.equal(blob.format, "weirdfish-mods");
  const r = await M.importBlob(blob);
  assert.ok(r.ok, r.error);
  const got = M.get(r.imported[0]).mod;
  assert.equal(got.enabled, false);
  assert.equal(got.css, blob.mods[0].css);
  assert.equal((await M.importBlob({ format: "weirdfish-mods", mods: [{ kind: "css", name: "b", css: "</style>" }] })).ok, false);
  M.remove(r.imported[0]);
});

test("a failed page check turns the changed mod off and leaves the others on", async () => {
  const r = await M.save({ name: "Hide all", css: "body { display: none }", targets: ["home"] });
  const h = M.health({ page: "home", ok: false, v: M.list().v, problems: ["body hidden"] });
  assert.ok(h.ok);
  const l = M.list();
  assert.equal(l.stock, false);                       // the fault is pinned on a mod: no stock look (v2)
  assert.deepEqual(l.suspended.ids, [r.mod.id]);      // only the newest change, not the older red clock
  assert.equal(l.suspended.stock, false);
  assert.doesNotMatch(M.sheet("home"), /display: none/);
  assert.match(M.sheet("home"), /color: red/);
  assert.equal(M.get("red-clock").mod.enabled, true);
  assert.equal(M.get(r.mod.id).mod.enabled, false);
  assert.ok(M.get(r.mod.id).mod.suspended);
  M.setStock(false);
  assert.equal(M.list().suspended, null);
  // two boots of the home page in the watch window after a change: suspended too
  const b = await M.save({ name: "Crashy", css: "a { color: blue }" });
  M.health({ page: "home", boot: true });      // reloads on purpose (pagehide came): not counted
  M.health({ page: "home", boot: true });
  assert.equal(M.list().stock, false);
  M.health({ page: "home", boot: true, unclean: true });
  M.health({ page: "home", boot: true, unclean: true });
  assert.equal(M.list().stock, false);
  assert.equal(M.get(b.mod.id).mod.enabled, false);
  assert.equal(M.get(b.mod.id).mod.suspended.by, "safe mode");
  assert.equal(M.get("red-clock").mod.enabled, true);
  // switching it back on forgets the stop
  M.setEnabled(b.mod.id, true);
  assert.equal(M.list().suspended, null);
  M.remove(b.mod.id); M.remove(r.mod.id);
});

test("a fault no mod can be named for switches to stock", () => {
  const s = M.suspend([], "the home screen kept restarting");
  assert.equal(s.stock, true);
  assert.equal(M.list().stock, true);
  assert.equal(M.list().suspended.stock, true);
  assert.equal(M.get("red-clock").mod.enabled, true);   // nothing named, nothing switched off
  M.setStock(false);
  assert.equal(M.list().suspended, null);
  // by hand with stock:true (POST /api/mods/suspend) still pauses everything
  const h = M.suspend(["red-clock"], "by hand", { stock: true, by: "hand" });
  assert.equal(h.stock, true);
  assert.equal(M.get("red-clock").mod.suspended.by, "hand");
  M.setStock(false);
  M.setEnabled("red-clock", true);
});

test("v1 manifests are read as one css part and written as format 2", async () => {
  const dir = path.join(tmp, "old-style");
  fs.mkdirSync(dir);
  const v1 = { id: "old-style", name: "Old style", description: "made before v2", kind: "css", targets: ["lock", "home"], enabled: true,
    created: "2026-11-01T00:00:00.000Z", updated: "2026-11-01T00:00:00.000Z", createdBy: { turn: "t0", prompt: "old" }, osVersion: "shell abc" };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(v1));
  fs.writeFileSync(path.join(dir, "mod.css"), '[data-part="lock-clock"] { color: lime }');
  M.load();
  const it = M.list().mods.find((m) => m.id === "old-style");
  assert.ok(it, "listed");
  assert.equal(it.kind, "css");
  assert.deepEqual(it.targets, ["home", "lock"]);
  assert.deepEqual(it.kinds, ["css"]);
  assert.deepEqual(it.bundle, [{ kind: "css", targets: ["home", "lock"] }]);
  assert.deepEqual(it.parts, ["lock-clock"]);
  assert.match(M.sheet("lock"), /color: lime/);
  assert.doesNotMatch(M.sheet("overlay"), /color: lime/);
  // untouched on disk until it is saved
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).format, undefined);
  const r = await M.save({ id: "old-style", description: "now v2" });
  assert.ok(r.ok, r.error);
  const man = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.equal(man.format, 2);
  assert.deepEqual(man.parts, [{ kind: "css", targets: ["home", "lock"] }]);
  assert.equal(man.kind, "css");                           // copies for an OS rolled back to v1
  assert.deepEqual(man.targets, ["home", "lock"]);
  assert.deepEqual(man.createdBy, v1.createdBy);
  assert.equal(man.created, v1.created);
  assert.equal(man.css, undefined);
  // read back the same
  M.load();
  assert.equal(M.get("old-style").mod.description, "now v2");
  assert.match(M.sheet("home"), /color: lime/);
  // fields later steps fill are kept across a save
  man.approved = { hash: "sha256:x", at: "2026-11-02T00:00:00.000Z", method: "tap" };
  man.options = { tint: "blue" };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(man));
  M.load();
  await M.save({ id: "old-style", css: '[data-part="lock-clock"] { color: green }' });
  const again = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(again.approved, man.approved);
  assert.deepEqual(again.options, man.options);
  M.remove("old-style");
});

test("a mod with parts of a kind not built yet is listed, off, and left alone", async () => {
  const dir = path.join(tmp, "future");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ format: 2, id: "future", name: "Future", enabled: true, created: "2026-11-03T00:00:00.000Z",
    parts: [{ kind: "css", targets: ["home"] }, { kind: "patch", targets: ["home"] }] }));
  fs.writeFileSync(path.join(dir, "mod.css"), "a { color: teal }");
  fs.writeFileSync(path.join(dir, "patch.diff"), "--- a/x\n+++ b/x\n");
  M.load();
  const it = M.list().mods.find((m) => m.id === "future");
  assert.equal(it.enabled, false);
  assert.deepEqual(it.unsupported, ["patch"]);
  assert.deepEqual(it.kinds, ["css", "patch"]);
  assert.deepEqual(it.bundle[1], { kind: "patch" });
  assert.doesNotMatch(M.sheet("home"), /color: teal/);
  assert.equal(M.setEnabled("future", true).ok, false);
  assert.equal((await M.save({ id: "future", css: "a{}" })).ok, false);
  assert.equal(M.exportBlob().mods.some((m) => m.name === "Future"), false);
  // an unknown kind or a v2 manifest without parts is skipped
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ format: 2, id: "future", name: "Future", parts: [{ kind: "bogus" }] }));
  M.load();
  assert.equal(M.get("future").ok, false);
  fs.rmSync(dir, { recursive: true });
  M.load();
});

test("assets: upload, serve, limits, other mods' files, duplicate and delete", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const r = await M.save({ name: "Pic", css: "a { color: red }", targets: ["home"] });
  const id = r.mod.id;
  const up = M.putAsset(id, { path: "bg.png", data: png.toString("base64") });
  assert.ok(up.ok, up.error);
  assert.equal(up.url, `/mods/${id}/assets/bg.png`);
  assert.ok(M.putAsset(id, { path: "fonts/a.woff2", data: "data:font/woff2;base64," + Buffer.from("wOF2").toString("base64") }).ok);
  assert.deepEqual(M.get(id).mod.assets.map((a) => a.path), ["bg.png", "fonts/a.woff2"]);
  assert.deepEqual(M.list().mods.find((m) => m.id === id).assets, { count: 2, bytes: png.length + 4 });
  // the css may point at its own assets, not another mod's
  assert.ok((await M.save({ id, css: `a { background: url(/mods/${id}/assets/bg.png) }` })).ok);
  assert.match(M.checkCss("a { background: url(/mods/other/assets/bg.png) }", id), /another mod/);
  assert.equal(M.checkCss(`a { background: url('/mods/${id}/assets/bg.png') }`, id), null);
  // served token free, with a CSP and the right type
  const serve = (p, h = {}) => { const out = {}; const res = { writeHead: (c, hd) => { out.code = c; out.head = hd; }, end: (b) => { out.body = b; } };
    out.handled = M.serveCss({ headers: h }, res, p); return out; };
  const got = serve(`/mods/${id}/assets/bg.png`);
  assert.equal(got.code, 200);
  assert.equal(got.head["Content-Type"], "image/png");
  assert.match(got.head["Content-Security-Policy"], /sandbox/);
  assert.ok(png.equals(got.body));
  assert.equal(serve(`/mods/${id}/assets/bg.png`, { "if-none-match": got.head.ETag }).code, 304);
  for (const p of [`/mods/${id}/assets/../manifest.json`, `/mods/${id}/assets/nope.png`, "/mods/no-such/assets/bg.png", `/mods/${id}/assets/a/b/c.png`, `/mods/${id}/assets/x.html`])
    assert.equal(serve(p).code, 404, p);
  assert.equal(serve("/mods/home.css").code, 200);
  // bad paths, types, svg with script, sizes
  for (const bad of ["../x.png", "a/b/c.png", ".hidden.png", "x.html", "x", "", "a\\b.png"])
    assert.equal(M.putAsset(id, { path: bad, data: png.toString("base64") }).ok, false, bad);
  assert.equal(M.putAsset(id, { path: "x.svg", data: Buffer.from('<svg onload="alert(1)"/>').toString("base64") }).ok, false);
  assert.ok(M.putAsset(id, { path: "x.svg", data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>').toString("base64") }).ok);
  assert.match(M.putAsset(id, { path: "big.png", data: Buffer.alloc(M.LIMITS.asset + 1).toString("base64") }).error, /limited/);
  assert.equal(M.putAsset("no-such", { path: "a.png", data: "AAAA" }).code, 404);
  // a copy takes the files along and its css points at its own
  const d = await M.duplicate(id);
  assert.ok(d.ok, d.error);
  assert.deepEqual(M.get(d.mod.id).mod.assets.map((a) => a.path), ["bg.png", "fonts/a.woff2", "x.svg"]);
  assert.match(M.get(d.mod.id).mod.css, new RegExp(`/mods/${d.mod.id}/assets/bg.png`));
  // routes
  assert.deepEqual((await M.handle(`/api/mods/${id}/assets`, "GET")).assets.length, 3);
  assert.ok((await M.handle(`/api/mods/${id}/assets`, "POST", { path: "x.svg", delete: true })).ok);
  assert.ok((await M.handle(`/api/mods/${id}/assets`, "POST", { path: "fonts/a.woff2", delete: true })).ok);
  assert.ok(!fs.existsSync(path.join(tmp, id, "assets", "fonts")));
  assert.equal((await M.handle(`/api/mods/${id}/assets`, "POST", { path: "x.svg", delete: true })).ok, false);
  M.remove(d.mod.id); M.remove(id);
  assert.ok(!fs.existsSync(path.join(tmp, id)));
  assert.equal(serve(`/mods/${id}/assets/bg.png`).code, 404);
});

test("the v1 routes answer as before", async () => {
  const l = await M.handle("/api/mods", "GET");
  for (const k of ["ok", "stock", "stockSwitch", "forced", "suspended", "v", "pages", "mods"]) assert.ok(k in l, k);
  const c = await M.handle("/api/mods", "POST", { name: "Route mod", css: "a { color: navy }", targets: ["overlay"] });
  assert.ok(c.ok && c.mod.kind === "css" && c.mod.css && c.mod.targets[0] === "overlay");
  const g = await M.handle("/api/mods/" + c.mod.id, "GET");
  assert.equal(g.mod.css, "a { color: navy }");
  assert.ok((await M.handle("/api/mods/" + c.mod.id + "/enable", "POST", { enabled: false })).mod.enabled === false);
  assert.equal((await M.handle("/api/mods/stock", "GET")).stock, false);
  assert.equal((await M.handle("/api/mods/export", "GET", null, new URL("http://x/api/mods/export?id=" + c.mod.id))).mods.length, 1);
  assert.ok((await M.handle("/api/mods/" + c.mod.id + "/delete", "POST")).ok);
  assert.equal((await M.handle("/api/mods/nope/thing", "GET")).ok, false);
});

test("the hook registry: every part is set in its pages' sources, every data-part in them is registered", async () => {
  const shell = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const root = path.join(shell, "..");
  const R = JSON.parse(fs.readFileSync(path.join(shell, "mods-hooks.json"), "utf8"));
  assert.equal(R.apiVersion, 1);
  const setIn = (src) => new Set([...src.matchAll(/data-part=\\?["']([a-z][a-z-]*)|dataset\.part\s*=\s*([^;\n]+)/g)]
    .flatMap((m) => (m[1] ? [m[1]] : [...m[2].matchAll(/"([a-z][a-z-]*)"/g)].map((x) => x[1]))));
  const found = {};
  for (const [page, pg] of Object.entries(R.pages)) {
    assert.ok(M.PAGES.includes(page) || page === "apps", page);
    found[page] = new Set();
    for (const f of pg.sources) {
      const src = fs.readFileSync(path.join(root, f), "utf8");
      for (const p of setIn(src)) found[page].add(p);
      // the app kit names its pieces from a table: [".pk-header", "app-header"] (#267)
      if (f === "theme/app-kit.js") for (const m of src.matchAll(/\[\s*"\.pk-[^"]*",\s*"([a-z][a-z-]*)"\s*\]/g)) found[page].add(m[1]);
    }
  }
  for (const [name, part] of Object.entries(R.parts)) {
    assert.match(name, /^[a-z][a-z-]*$/);
    assert.ok(part.name && part.about, name);
    for (const page of part.pages) assert.ok(found[page]?.has(name), `${name} is registered for ${page} but no source there sets it`);
  }
  for (const [page, names] of Object.entries(found))
    for (const n of names) assert.ok(R.parts[n]?.pages.includes(page), `data-part="${n}" on ${page} is not in shell/mods-hooks.json`);
  for (const r of R.removed) assert.ok(r.name && Number.isInteger(r.apiVersion) && r.note && !R.parts[r.name], JSON.stringify(r));
  // every permission a read or action names is described
  for (const x of [...Object.values(R.reads), ...Object.values(R.actions)]) if (x.permission) assert.ok(R.permissions[x.permission], x.permission);
  // served, whole or for one page
  const all = await M.handle("/api/mods/hooks", "GET", null, new URL("http://x/api/mods/hooks"));
  assert.ok(all.ok);
  assert.equal(Object.keys(all.parts).length, Object.keys(R.parts).length);
  const lock = await M.handle("/api/mods/hooks", "GET", null, new URL("http://x/api/mods/hooks?page=lock"));
  assert.ok(lock.ok && lock.parts["lock-clock"] && !lock.parts["dock"] && !lock.slots["home.widget"] && lock.slots["lock.widgets"]);
  assert.equal((await M.handle("/api/mods/hooks", "GET", null, new URL("http://x/api/mods/hooks?page=nope"))).ok, false);
  // a mod named after a route does not take the route's path
  const r = await M.save({ name: "Hooks", css: "a{}" });
  assert.notEqual(r.mod.id, "hooks");
  M.remove(r.mod.id);
});

test("docs/MODS.md's hooks table lists the registry's parts with the same pages", () => {
  const shell = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const R = JSON.parse(fs.readFileSync(path.join(shell, "mods-hooks.json"), "utf8"));
  const md = fs.readFileSync(path.join(shell, "..", "docs", "MODS.md"), "utf8");
  const sec = md.slice(md.indexOf("## Hooks: the supported surface"), md.indexOf("\n## ", md.indexOf("## Hooks: the supported surface") + 5));
  const rows = [...sec.matchAll(/^\| `([a-z][a-z-]*)` \| ([a-z, ]+) \|/gm)].map((m) => [m[1], m[2].split(",").map((x) => x.trim()).sort()]);
  assert.ok(rows.length >= 20, "found the table");
  const doc = Object.fromEntries(rows);
  assert.deepEqual(Object.keys(doc).sort(), Object.keys(R.parts).sort(), "the same parts");
  for (const [name, part] of Object.entries(R.parts)) assert.deepEqual(doc[name], [...part.pages].sort(), `pages of ${name}`);
});

test("slots (#279): the registry's built slots are the ones shell/ui/mods.js builds, on the same page, anchored on parts", () => {
  const shell = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const R = JSON.parse(fs.readFileSync(path.join(shell, "mods-hooks.json"), "utf8"));
  const js = fs.readFileSync(path.join(shell, "ui", "mods.js"), "utf8");
  const sec = js.slice(js.indexOf("const SLOTS = {"), js.indexOf("function statusPiece"));
  const built = Object.fromEntries([...sec.matchAll(/^    "([a-z.-]+)": \{ page: "([a-z]+)", part: "([a-z-]+)"/gm)].map((m) => [m[1], { page: m[2], part: m[3] }]));
  assert.equal(R.built.slots, true);
  assert.deepEqual(Object.keys(built).sort(), Object.entries(R.slots).filter(([, v]) => v.built).map(([k]) => k).sort());
  for (const [name, b] of Object.entries(built)) {
    assert.deepEqual(R.slots[name].pages, [b.page], `${name} is on ${b.page}`);
    assert.ok(R.parts[b.part]?.pages.includes(b.page), `${name}'s part ${b.part} is a hook on ${b.page}`);
    assert.ok(R.slots[name].fields, `${name} lists its fields`);
  }
  for (const [name, v] of Object.entries(R.slots)) assert.equal(typeof v.built, "boolean", `${name} says whether it is built`);
});

test("app targets (#267): parsing, one sheet per app, scripts refused, hooks per app", async () => {
  const ok = (t) => M.checkTargets(t);
  assert.deepEqual(ok(["app:notes", "home", "apps", "app:clock", "lock"]).value, ["home", "lock", "apps", "app:clock", "app:notes"]);
  assert.deepEqual(ok("app:notes").value, ["app:notes"]);
  assert.deepEqual(ok(["all", "apps"]).value, ["home", "overlay", "lock", "apps"]);
  for (const bad of ["app:nosuch", "app:", "app:../notes", "app:Notes", "app:notes/x", "apps:notes", "application"]) assert.equal(ok([bad]).ok, false, bad);
  assert.match(ok(["app:nosuch"]).error, /no web app/);

  const one = await M.save({ name: "Notes header", css: '[data-part="app-header"] { background: #2a6 }', targets: ["app:notes"] });
  assert.ok(one.ok, one.error);
  assert.deepEqual(one.mod.targets, ["app:notes"]);
  const every = await M.save({ name: "Round buttons", css: '[data-part="button"] { border-radius: 4px }', targets: ["apps"] });
  assert.ok(every.ok, every.error);
  assert.match(M.appSheet("notes"), /#2a6/);
  assert.match(M.appSheet("notes"), /border-radius: 4px/);
  assert.doesNotMatch(M.appSheet("clock"), /#2a6/);
  assert.match(M.appSheet("clock"), /border-radius: 4px/);
  assert.doesNotMatch(M.sheet("home"), /#2a6|border-radius: 4px/);      // the shell pages don't get app mods
  // served at /mods/app/<id>.css with the version as ETag
  const res = { head: null, body: "", writeHead(c, h) { this.code = c; this.head = h; }, end(b) { this.body = b ? b.toString() : ""; } };
  assert.ok(M.serveCss({ headers: {} }, res, "/mods/app/notes.css"));
  assert.equal(res.code, 200);
  assert.match(res.head["Content-Type"], /text\/css/);
  assert.match(res.body, /#2a6/);
  const r304 = { ...res, writeHead(c) { this.code = c; }, end() {} };
  M.serveCss({ headers: { "if-none-match": res.head.ETag } }, r304, "/mods/app/notes.css");
  assert.equal(r304.code, 304);
  assert.equal(M.serveCss({ headers: {} }, { ...res }, "/mods/app/../x.css"), false);
  M.setStock(true);
  assert.doesNotMatch(M.appSheet("notes"), /#2a6/);
  M.setStock(false);

  // a script can target an app (#284), not the native status bar over apps
  const s = await M.save({ name: "App script", script: "mod.log(1)", targets: ["app:notes"] });
  assert.equal(s.ok, true, s.error);
  M.remove(s.mod.id);
  const st = await M.save({ name: "Bar script", script: "mod.log(1)", targets: ["status"] });
  assert.equal(st.ok, false);
  assert.match(st.error, /status bar over apps takes css only/);

  // hooks for one app: the kit's parts and the manifest's own (bad names left out)
  const h = await M.handle("/api/mods/hooks", "GET", null, new URL("http://x/api/mods/hooks?page=app:notes"));
  assert.ok(h.ok, h.error);
  assert.ok(h.parts["app-header"] && h.parts["tab-bar"] && h.parts["note-card"] && !h.parts["status-clock"] && !h.parts["Bad Name"] && !h.parts["folder-row"]);
  assert.deepEqual(h.parts["note-card"].pages, ["app:notes"]);
  assert.equal((await M.handle("/api/mods/hooks", "GET", null, new URL("http://x/api/mods/hooks?page=app:nosuch"))).ok, false);
  M.remove(one.mod.id); M.remove(every.mod.id);
});

test("an app's failed ready check turns off only that app's mods (#267)", async () => {
  const home = await M.save({ name: "Home tint", css: '[data-part="dock"] { opacity: .9 }', targets: ["home"] });
  const clock = await M.save({ name: "Clock tabs", css: '[data-part="tab"] { color: red }', targets: ["app:clock"] });
  const hide = await M.save({ name: "Hide notes header", css: '[data-part="app-header"] { display: none }', targets: ["app:notes"] });
  // an old sheet's report (another version) and an ok report change nothing
  assert.equal(M.health({ page: "app:notes", ok: false, v: "old", problems: ["app-header hidden"] }).suspended, undefined);
  assert.equal(M.health({ page: "app:notes", ok: true }).suspended, undefined);
  const h = M.health({ page: "app:notes", ok: false, v: null, problems: ["app-header hidden"] });
  assert.deepEqual(h.suspended, [hide.mod.id]);
  assert.equal(M.get(hide.mod.id).mod.enabled, false);
  assert.equal(M.get(home.mod.id).mod.enabled, true);
  assert.equal(M.get(clock.mod.id).mod.enabled, true);
  assert.equal(M.list().stock, false);
  assert.doesNotMatch(M.appSheet("notes"), /display: none/);
  // nothing on for that app: nothing to do, never the stock look
  const again = M.health({ page: "app:notes", ok: false, problems: ["body hidden"] });
  assert.equal(again.suspended, undefined);
  assert.equal(M.list().stock, false);
  assert.equal(M.health({ page: "app:Nope", ok: false }).ok, false);
  M.setStock(false);
  for (const r of [home, clock, hide]) M.remove(r.mod.id);
});

test.after(() => { fs.rmSync(appsTmp, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
