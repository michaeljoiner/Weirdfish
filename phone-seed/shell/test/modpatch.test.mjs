// Patch mods, the engine (#270): shell/modpatch.mjs. node --test shell/test/modpatch.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as P from "../modpatch.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modpatch-test-"));
const stockOf = (files) => (p) => (p in files ? files[p] : null);
const lines = (...a) => a.join("\n") + "\n";

// a stock overlay.js of 12 lines, and versions of it
const S1 = lines("// shade", "const a = 1;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;", "const e = 5;", "const f = 6;", "export { draw };", "// end");
const sub = (s, from, to) => { assert.ok(s.includes(from), from); return s.replace(from, to); };
const MOD = sub(S1, "const b = 2;", "const b = 20;");               // the mod's change
const OS_FAR = sub(S1, "const f = 6;", "const f = 60;");            // an OS update elsewhere in the file
const OS_SAME = sub(S1, "const b = 2;", "const b = 3;");            // an OS update on the mod's line

test("paths: the allow list, levels, the deny list, binaries", () => {
  assert.deepEqual(P.checkPath("shell/ui/overlay.js"), { ok: true, path: "shell/ui/overlay.js", level: "A" });
  assert.equal(P.checkPath("apps/notes/app.js").level, "A");
  assert.equal(P.checkPath("theme/app-kit.css").level, "A");
  assert.equal(P.checkPath("shell/notifications.mjs").level, "B");
  assert.equal(P.checkPath("shell/mcp/phone-tools.mjs").level, "B");
  assert.equal(P.checkPath("shell/phone-shell.py").level, "C");
  assert.equal(P.checkPath("hypr/hyprland.lua").level, "C");
  assert.equal(P.checkPath("systemd/phone-idled.service").level, "C");
  for (const p of ["shell/mods.mjs", "shell/modsstatus.mjs", "shell/modpatch.mjs", "shell/ui/mods.js", "shell/ui/mods-frame.html",
    "shell/ui/passcode.js", "shell/ui/pwfield.js", "shell/ui/passcode-demo.html", "shell/ui/confirm.html", "shell/ui/lock-fp.js", "shell/ui/settings-fingerprints.js",
    "shell/lockpin.mjs", "shell/authconfirm.mjs", "shell/confirmsheet.mjs", "shell/snap.mjs", "shell/updates.mjs", "shell/shell-update.mjs",
    "shell/agentsroot.mjs", "bin/phone-shell-update", "bin/phone-mod"])
    assert.equal(P.checkPath(p).code, "denied", p);
  for (const p of ["/etc/passwd", "../x.js", "shell/../bin/x", "shell/ui/.hidden.js", "shell//x.js", "", "etc/hosts", "shell/x.txt", "hypr/other.lua"])
    assert.equal(P.checkPath(p).ok, false, p);
  assert.match(P.checkPath("theme/wall.png").error, /not a text file/);
});

test("storing a part: base, changed, patch.diff, limits", async () => {
  const dir = path.join(tmp, "store");
  const w = await P.writePart(dir, { "shell/ui/overlay.js": { base: S1, changed: MOD } });
  assert.deepEqual(w, { ok: true, files: ["shell/ui/overlay.js"] });
  const diff = fs.readFileSync(path.join(dir, "patch", "patch.diff"), "utf8");
  assert.match(diff, /^--- a\/shell\/ui\/overlay\.js$/m);
  assert.match(diff, /^-const b = 2;$/m);
  assert.match(diff, /^\+const b = 20;$/m);
  const r = P.readPart(dir);
  assert.deepEqual(r.files["shell/ui/overlay.js"], { base: S1, changed: MOD });
  assert.deepEqual(r.history, []);
  assert.equal((await P.writePart(dir, { "shell/mods.mjs": { base: "a", changed: "b" } })).code, "denied");
  assert.match((await P.writePart(dir, { "shell/ui/x.js": { base: "a", changed: "a" } })).error, /same as stock/);
  assert.match((await P.writePart(dir, { "shell/ui/x.js": { base: "a", changed: "x".repeat(600 * 1024) } })).error, /KB/);
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`shell/ui/f${i}.js`, { base: "a", changed: "b" }]));
  assert.match((await P.writePart(dir, many)).error, /20 files/);
  assert.equal(P.readPart(dir).files["shell/ui/overlay.js"].changed, MOD);   // a refused write leaves the part alone
});

test("syntax checks by type", async () => {
  assert.equal(await P.syntaxCheck("shell/ui/a.js", "const a = 1;\n"), null);
  assert.ok(await P.syntaxCheck("shell/ui/a.js", "const a = ;\n"));
  // module code: a name declared twice is caught (checked as .mjs)
  assert.ok(await P.syntaxCheck("shell/ui/a.js", "import x from './x.js';\nfunction f() {}\nfunction f() {}\n"));
  assert.equal(await P.syntaxCheck("shell/x.mjs", "export const a = 1;\n"), null);
  assert.ok(await P.syntaxCheck("shell/x.json", "{ nope"));
  assert.equal(await P.syntaxCheck("shell/x.json", '{"a":1}'), null);
  assert.ok(await P.syntaxCheck("theme/x.css", "a { color: red"));
  assert.equal(await P.syntaxCheck("theme/x.css", "a { content: '}' } /* { */"), null);
  assert.ok(await P.syntaxCheck("shell/ui/x.html", "<script>let a</script><script>"));
  assert.equal(await P.syntaxCheck("shell/ui/x.html", "<p>hi</p><script>1</script>"), null);
  assert.ok(await P.syntaxCheck("shell/x.py", "def f(:\n  pass\n"));
  assert.equal(await P.syntaxCheck("shell/x.py", "def f():\n  pass\n"), null);
  assert.ok(await P.syntaxCheck("bin/x", "#!/bin/sh\nif then fi\n"));
  assert.equal(await P.syntaxCheck("bin/x", "#!/usr/bin/env python3\nprint(1)\n"), null);
  assert.equal(await P.syntaxCheck("systemd/x.service", "[Unit]\n"), null);
});

const mk = async (id, files, name) => { const dir = path.join(tmp, id); await P.writePart(dir, files); return { id, name: name || id, dir, ...P.readPart(dir) }; };

test("rebase: kept, clean rebase onto a new stock, absorbed, conflict, file gone, protected", async () => {
  const m = await mk("compact", { "shell/ui/overlay.js": { base: S1, changed: MOD } });
  assert.deepEqual(await P.rebase(m, stockOf({ "shell/ui/overlay.js": S1 })), { state: "kept" });
  // clean: the OS changed other lines
  const r = await P.rebase(m, stockOf({ "shell/ui/overlay.js": OS_FAR }));
  assert.equal(r.state, "rebased");
  assert.equal(r.files["shell/ui/overlay.js"].base, OS_FAR);
  assert.equal(r.files["shell/ui/overlay.js"].changed, sub(OS_FAR, "const b = 2;", "const b = 20;"));
  // absorbed: the OS took the same change (with others)
  const took = sub(MOD, "// end", "// the end");
  assert.deepEqual(await P.rebase(m, stockOf({ "shell/ui/overlay.js": MOD })), { state: "absorbed", reason: "The OS now includes this change" });
  assert.equal((await P.rebase(m, stockOf({ "shell/ui/overlay.js": took }))).state, "absorbed");
  // conflict
  const c = await P.rebase(m, stockOf({ "shell/ui/overlay.js": OS_SAME }));
  assert.deepEqual(c, { state: "suspended", why: "conflict", path: "shell/ui/overlay.js",
    reason: "The OS update changed the same lines of the notification shade's code (overlay.js) that this mod changes." });
  // gone
  const g = await P.rebase(await mk("edit", { "shell/ui/homeedit.js": { base: "let a = 1;\n", changed: "let a = 2;\n" } }), stockOf({}));
  assert.equal(g.why, "gone");
  assert.equal(g.reason, "The OS no longer has the file this mod changes (homeedit.js).");
  // the merge is clean but the result doesn't parse
  const SB = lines("x();", "y();", "z();", "function a() {", "  return 1;", "}");
  const sm = await mk("syn", { "shell/ui/app.js": { base: SB, changed: sub(SB, "x();", "x(2);") } });
  const s = await P.rebase(sm, stockOf({ "shell/ui/app.js": SB.replace(/\}\n$/, "\n") }));
  assert.equal(s.why, "syntax");
  assert.equal(s.reason, "This mod no longer fits the new version of the home screen's code.");
  // a file the OS protects now (a part stored before the deny list grew)
  const dm = { id: "d", files: { "shell/updates.mjs": { base: "a", changed: "b" } }, history: [] };
  assert.deepEqual(await P.rebase(dm, stockOf({ "shell/updates.mjs": "a" })), { state: "suspended", why: "denied", path: "shell/updates.mjs", reason: "The OS now protects the file this mod changes." });
});

test("all or nothing: one file that doesn't fit leaves the whole mod out", async () => {
  const m = await mk("two", { "shell/ui/overlay.js": { base: S1, changed: MOD }, "theme/x.css": { base: "a { color: red }\n", changed: "a { color: blue }\n" } });
  const r = await P.rebase(m, stockOf({ "shell/ui/overlay.js": OS_FAR, "theme/x.css": "a { color: green }\n" }));
  assert.equal(r.state, "suspended");
  assert.equal(r.path, "theme/x.css");
  const b = await P.build([m], stockOf({ "shell/ui/overlay.js": OS_FAR, "theme/x.css": "a { color: green }\n" }));
  assert.deepEqual(b.files, {});
});

test("undo back to an older stock: the change kept for it comes back, no merge", async () => {
  const m = await mk("undo", { "shell/ui/overlay.js": { base: S1, changed: MOD } });
  const r = await P.rebase(m, stockOf({ "shell/ui/overlay.js": OS_FAR }));
  await P.commitRebase(m.dir, r.files);
  let part = P.readPart(m.dir);
  assert.equal(part.files["shell/ui/overlay.js"].base, OS_FAR);
  assert.deepEqual(part.history[0].files["shell/ui/overlay.js"], { base: S1, changed: MOD });
  assert.match(fs.readFileSync(path.join(m.dir, "patch", "patch.diff"), "utf8"), /^\+const b = 20;$/m);
  // the update is undone: stock is S1 again
  const u = await P.rebase({ id: "undo", ...part }, stockOf({ "shell/ui/overlay.js": S1 }));
  assert.equal(u.state, "rebased");
  assert.equal(u.restored, true);
  assert.deepEqual(u.files["shell/ui/overlay.js"], { base: S1, changed: MOD });
  await P.commitRebase(m.dir, u.files);
  part = P.readPart(m.dir);
  assert.equal(part.files["shell/ui/overlay.js"].base, S1);
  assert.equal(part.history.length, 1);                              // the restored pair isn't kept twice
  assert.equal(part.history[0].files["shell/ui/overlay.js"].base, OS_FAR);
  // only the last three pairs are kept
  let cur;
  for (let i = 0; i < 5; i++) {
    cur = sub(S1, "// end", `// end ${i}`);
    const x = await P.rebase({ id: "undo", ...P.readPart(m.dir) }, stockOf({ "shell/ui/overlay.js": cur }));
    assert.equal(x.state, "rebased", String(i));
    await P.commitRebase(m.dir, x.files);
  }
  assert.equal(P.readPart(m.dir).history.length, 3);
});

test("two mods on one file: different lines build together, the same lines refuse the later one", async () => {
  const a = await mk("a", { "shell/ui/overlay.js": { base: S1, changed: MOD } }, "Compact shade");
  const b = await mk("b", { "shell/ui/overlay.js": { base: S1, changed: sub(S1, "const d = 4;", "const d = 40;") } }, "Big e");
  const c = await mk("c", { "shell/ui/overlay.js": { base: S1, changed: sub(S1, "const b = 2;", "const b = 99;") } }, "Other b");
  const stock = stockOf({ "shell/ui/overlay.js": S1 });
  const ab = await P.build([a, b], stock);
  assert.equal(ab.files["shell/ui/overlay.js"], sub(MOD, "const d = 4;", "const d = 40;"));
  assert.equal(ab.results.a.state, "kept");
  const abc = await P.build([a, b, c], stock);
  assert.equal(abc.files["shell/ui/overlay.js"], ab.files["shell/ui/overlay.js"]);
  assert.deepEqual(abc.results.c, { state: "suspended", why: "overlap", path: "shell/ui/overlay.js", reason: "It changes the same lines as your mod Compact shade." });
  assert.equal(await P.checkNew(c, [a, b], stock), "It changes the same lines as your mod Compact shade.");
  assert.equal(await P.checkNew(b, [a], stock), null);
  // build after an OS update: each mod is fitted first, then laid on
  const up = await P.build([a, b], stockOf({ "shell/ui/overlay.js": OS_FAR }));
  assert.equal(up.files["shell/ui/overlay.js"], sub(sub(OS_FAR, "const b = 2;", "const b = 20;"), "const d = 4;", "const d = 40;"));
  assert.equal(up.results.a.state, "rebased");
  // the OS update conflicts with a: b alone is built
  const conf = await P.build([a, b], stockOf({ "shell/ui/overlay.js": OS_SAME }));
  assert.equal(conf.results.a.why, "conflict");
  assert.equal(conf.files["shell/ui/overlay.js"], sub(OS_SAME, "const d = 4;", "const d = 40;"));
});

test("plain names", () => {
  assert.equal(P.plainName("shell/ui/overlay.js"), "the notification shade's code (overlay.js)");
  assert.equal(P.plainName("apps/notes/app.js"), "the notes app's code (app.js)");
  assert.equal(P.plainName("shell/ui/odd.js"), "odd.js");
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("hyprland.lua is checked by Hyprland itself, through a wrapper that runs no commands (#287)", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "modpatch-hypr-"));
  // a stand-in for `Hyprland --verify-config -c FILE`: it reads the wrapper and the file it loads
  const fake = path.join(d, "Hyprland");
  fs.writeFileSync(fake, `#!/bin/sh
w="$3"; f=$(sed -n 's/^dofile("\\(.*\\)")$/\\1/p' "$w")
cp "$w" "${d}/last-wrapper.lua"
echo "======== Config parsing result:"
if grep -q nope "$f"; then echo "$f:2: attempt to call a nil value (field 'nope')"; exit 1; fi
echo "config ok"
`);
  fs.chmodSync(fake, 0o755);
  process.env.PHONE_HYPRLAND = fake;
  try {
    assert.equal(await P.syntaxCheck("hypr/hyprland.lua", 'hl.env("A", "1")\n'), null);
    const w = fs.readFileSync(path.join(d, "last-wrapper.lua"), "utf8");
    for (const s of ["PHONE_CONFIG_PATCHED = true", "hl.exec_cmd = function() end", "os.execute = function()", "io.popen = function()", "read only while checking"]) assert.ok(w.includes(s), s);
    assert.equal(await P.syntaxCheck("hypr/hyprland.lua", 'hl.env("A", "1")\nhl.dsp.nope()\n'), "hyprland.lua:2: attempt to call a nil value (field 'nope')");
    // only that file: another .lua never runs Hyprland
    fs.rmSync(path.join(d, "last-wrapper.lua"));
    assert.equal(await P.syntaxCheck("hypr/display.lua", "hl.dsp.nope()\n"), null);
    assert.equal(fs.existsSync(path.join(d, "last-wrapper.lua")), false);
    process.env.PHONE_HYPRLAND = path.join(d, "none");
    assert.equal(await P.syntaxCheck("hypr/hyprland.lua", "hl.dsp.nope()\n"), null, "no Hyprland: skipped");
  } finally { delete process.env.PHONE_HYPRLAND; fs.rmSync(d, { recursive: true, force: true }); }
});
