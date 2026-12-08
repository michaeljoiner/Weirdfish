// Patch mods made from a shell and the API (#277, docs/MODS-V2.md "phone-mod"): bin/phone-mod make patch captures the
// edits in a git work tree standing in for ~/phone and puts stock back, --from-diff, the refused paths, and the repair
// flow (phone-mod rebase). The CLI runs as a child process against shell/mods.mjs's handle() in this process.
// node --test shell/test/phonemodpatch.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonemodpatch-test-"));
const TREE = path.join(tmp, "phone");
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_STOCK_DIR = TREE;
process.env.PHONE_MODS_RESTART_MS = "600000";
const lines = (...a) => a.join("\n") + "\n";
const APP = lines("// home", "const a = 1;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;", "const e = 5;", "export { draw };");
const STOCK = {
  "shell/ui/app.js": APP,
  "shell/weather.mjs": "export const w = 1;\n",
  "shell/phone-shell.py": "print('shell')\n",
  "shell/btpair.py": "print('idle')\n",
  "shell/lockpin.mjs": "export const pin = 1;\n",
};
const put = (rel, text) => { const f = path.join(TREE, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (rel) => fs.readFileSync(path.join(TREE, rel), "utf8");
const git = (...a) => execFileSync("git", ["-C", TREE, ...a], { encoding: "utf8" });
for (const [k, v] of Object.entries(STOCK)) put(k, v);
git("init", "-q");
git("add", "-A");
git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "stock");
const clean = () => { git("checkout", "-q", "HEAD", "--", "."); git("clean", "-qfd"); };
const status = () => git("status", "--porcelain");

const M = await import("../mods.mjs");
const MP = await import("../modpatch.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
M.serverDeps.restart = () => {};
const BIN = new URL("../../bin/phone-mod", import.meta.url).pathname;
const TOKEN = "cd".repeat(32);
M.init({ isLocked: () => false, confirm: async () => ({ confirmed: true, method: "tap" }) });

const server = http.createServer(async (req, res) => {
  const send = (code, v) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  if (req.headers["x-phone-token"] !== TOKEN) return send(401, { ok: false });
  const url = new URL(req.url, "http://x");
  let raw = "";
  for await (const c of req) raw += c;
  const r = await M.handle(url.pathname, req.method, raw ? JSON.parse(raw) : {}, url, { from: "other" });
  send(r === undefined ? 404 : 200, r === undefined ? { ok: false, error: "no route" } : r);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${server.address().port}`;
function pm(args, { input, cwd = TREE } = {}) {
  return new Promise((resolve) => {
    const c = execFile(process.execPath, [BIN, ...args], { env: { ...process.env, PHONE_API: API, PHONE_API_TOKEN: TOKEN, PHONE_DIR: TREE, PHONE_AGENT: "claude" }, cwd },
      (err, out, errOut) => resolve({ code: err ? err.code : 0, out: String(out), err: String(errOut) }));
    if (input != null) c.stdin.end(input);
  });
}
const sub = (s, a, b) => { assert.ok(s.includes(a), a); return s.replace(a, b); };

test("make patch captures the edits into a mod, puts stock back and lists what needs a stock change", async () => {
  clean();
  const home = sub(APP, "const b = 2;", "const b = 20;");
  put("shell/ui/app.js", home);
  put("shell/weather.mjs", "export const w = 2;\n");
  put("shell/btpair.py", "print('mine')\n");     // a native program the launcher doesn't start yet (#275)
  put("shell/lockpin.mjs", "export const pin = 2;\n"); // protected
  put("shell/ui/new.js", "const n = 1;\n");            // a new file
  const r = await pm(["make", "patch", "--name", "Compact home", "--asked", "make the home screen compact"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Made compact-home \("Compact home"\) from shell\/ui\/app\.js, shell\/weather\.mjs, off\./);
  assert.match(r.out, /phone-mod enable compact-home/);
  assert.match(r.out, /server, which restarts/);
  for (const p of ["shell/btpair.py", "shell/lockpin.mjs", "shell/ui/new.js"]) assert.match(r.err, new RegExp(p.replace(/\./g, "\\.") + ".*this needs a stock change"), p);
  assert.equal(read("shell/ui/app.js"), APP, "stock is back");
  assert.equal(read("shell/weather.mjs"), STOCK["shell/weather.mjs"]);
  assert.equal(read("shell/lockpin.mjs"), "export const pin = 2;\n", "a refused file is left as it was");
  const m = M.get("compact-home").mod;
  assert.equal(m.enabled, false);
  assert.equal(m.needsOk, true);
  assert.equal(m.createdBy.prompt, "make the home screen compact");
  const part = MP.readPart(path.join(process.env.PHONE_MODS_DIR, "compact-home"));
  assert.deepEqual(part.files["shell/ui/app.js"], { base: APP, changed: home });
  assert.deepEqual(part.files["shell/weather.mjs"], { base: "export const w = 1;\n", changed: "export const w = 2;\n" });
  // with paths and nothing refused: the seed's git status is clean afterwards
  clean();
  put("shell/ui/app.js", sub(APP, "const d = 4;", "const d = 40;"));
  const r2 = await pm(["make", "patch", "--name", "Bigger d", path.join(TREE, "shell/ui/app.js")]);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(status(), "", "git status is clean");
  // dry run: nothing saved, nothing restored
  put("shell/ui/app.js", sub(APP, "const e = 5;", "const e = 50;"));
  const r3 = await pm(["make", "patch", "--name", "Dry", "--dry-run", "shell/ui/app.js"]);
  assert.equal(r3.code, 0, r3.err);
  assert.match(r3.out, /nothing saved/);
  assert.equal(M.get("dry").ok, false);
  assert.match(read("shell/ui/app.js"), /const e = 50;/);
  for (const id of ["compact-home", "bigger-d"]) M.remove(id);
  clean();
});

test("refusals: only protected or unchanged files, and a change the server refuses puts the edits back", async () => {
  clean();
  put("shell/lockpin.mjs", "export const pin = 2;\n");
  let r = await pm(["make", "patch", "--name", "Pin", "shell/lockpin.mjs"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /protected.*this needs a stock change/);
  assert.match(r.err, /nothing to capture/);
  assert.equal(read("shell/lockpin.mjs"), "export const pin = 2;\n");
  clean();
  r = await pm(["make", "patch", "--name", "Nothing", "shell/ui/app.js"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /has no change against the OS/);
  // a file that doesn't parse: refused by the server, the edit is back in the tree
  const broken = sub(APP, "function draw() {", "function draw( {");
  put("shell/ui/app.js", broken);
  r = await pm(["make", "patch", "--name", "Broken", "shell/ui/app.js"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /does not parse/);
  assert.match(r.err, /your edits are back/);
  assert.equal(read("shell/ui/app.js"), broken);
  assert.equal(M.get("broken").ok, false);
  // the API refuses the same paths with their reasons
  const d = await M.makePatch({ name: "x", files: [{ path: "shell/lockpin.mjs", changed: "1" }, { path: "shell/ui/nope.js", changed: "1" }, { path: "bin/foo", changed: "1" }] });
  assert.equal(d.ok, false);
  assert.equal(d.code, "refused-paths");
  assert.equal(d.refused.length, 3);
  assert.match(d.error, /this needs a stock change$/);
  clean();
});

test("--from-diff and the API: a unified diff against stock, an overlap with another patch mod is refused", async () => {
  clean();
  put("shell/ui/app.js", sub(APP, "const c = 3;", "const c = 30;"));
  const diff = git("diff");
  clean();
  let r = await pm(["make", "patch", "--name", "From diff", "--from-diff", "-"], { input: diff });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Made from-diff .* from shell\/ui\/app\.js, off\./);
  const part = MP.readPart(path.join(process.env.PHONE_MODS_DIR, "from-diff"));
  assert.equal(part.files["shell/ui/app.js"].changed, sub(APP, "const c = 3;", "const c = 30;"));
  assert.equal(status(), "");
  // on with the owner's OK, then a second mod on the same line is refused before it is saved
  const sw = M.setEnabled("from-diff", true);
  assert.equal(sw.code, "needs-ok");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(M.get("from-diff").mod.enabled, true, "the fake sheet said yes");
  const d = await M.makePatch({ name: "Same line", files: { "shell/ui/app.js": sub(APP, "const c = 3;", "const c = 31;") } });
  assert.equal(d.ok, false);
  assert.equal(d.code, "overlap");
  assert.match(d.error, /same lines as your mod From diff/);
  // a diff that doesn't apply, and one that adds a file
  r = await pm(["make", "patch", "--name", "Stale", "--from-diff", "-"], { input: diff.replace("-const c = 3;", "-const c = 9;") });
  assert.equal(r.code, 2);
  assert.match(r.err, /does not apply/);
  const add = "diff --git a/shell/ui/x.js b/shell/ui/x.js\nnew file mode 100644\n--- /dev/null\n+++ b/shell/ui/x.js\n@@ -0,0 +1 @@\n+x\n";
  assert.match((await M.makePatch({ name: "Add", diff: add })).error, /needs a stock change/);
  M.remove("from-diff");
  await M.patchesBuilt();
});

test("repair: phone-mod rebase writes the merge with conflict markers into the tree; --save takes the fix back", async () => {
  clean();
  const mine = sub(APP, "  return a + b;", "  return a + b + 1;");
  put("shell/ui/app.js", mine);
  assert.equal((await pm(["make", "patch", "--name", "Plus one", "shell/ui/app.js"])).code, 0);
  // an OS update changes the same line
  const next = sub(APP, "  return a + b;", "  return (a + b) * 2;");
  put("shell/ui/app.js", next);
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "update");
  let r = await pm(["rebase", "plus-one"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /The OS update changed the same lines of the home screen's code \(app\.js\)/);
  assert.match(r.out, /what the OS changed since the mod was made:[\s\S]*\+  return \(a \+ b\) \* 2;/);
  assert.match(r.out, /what the mod changes:[\s\S]*\+  return a \+ b \+ 1;/);
  assert.match(r.out, /conflict markers/);
  const merged = read("shell/ui/app.js");
  assert.match(merged, /^<<<<<<< the OS now$/m);
  assert.match(merged, /^>>>>>>> the mod$/m);
  // not fixed yet: refused, nothing taken
  r = await pm(["rebase", "plus-one", "--save"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /conflict markers are still in shell\/ui\/app\.js/);
  // a second rebase over the edited file is refused rather than overwriting the agent's work
  assert.equal((await pm(["rebase", "plus-one"])).code, 2);
  const fixed = sub(next, "  return (a + b) * 2;", "  return (a + b) * 2 + 1;");
  put("shell/ui/app.js", fixed);
  r = await pm(["rebase", "plus-one", "--save"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Changed plus-one/);
  assert.equal(status(), "", "stock is back, the tree is clean");
  const part = MP.readPart(path.join(process.env.PHONE_MODS_DIR, "plus-one"));
  assert.deepEqual(part.files["shell/ui/app.js"], { base: next, changed: fixed });
  assert.equal(M.get("plus-one").mod.needsOk, true, "changed code: the OK again");
  const info = await M.rebaseInfo("plus-one");
  assert.equal(info.state, "kept");
  M.remove("plus-one");
  await M.patchesBuilt();
});

test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
