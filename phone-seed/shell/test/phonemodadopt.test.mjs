// phone-mod adopt (#286, docs/MODS-V2.md "Local changes that block shell updates"): a scratch publisher repo and a
// clone standing in for ~/phone with local commits, uncommitted edits, a protected file, a new file and a new app.
// The CLI runs as a child process against shell/mods.mjs's handle() and a stub "Confirm it's you" in this process.
// node --test shell/test/phonemodadopt.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonemodadopt-test-"));
const PUB = path.join(tmp, "publisher"), TREE = path.join(tmp, "phone");
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_STOCK_DIR = TREE;
process.env.PHONE_MODS_RESTART_MS = "600000";
const lines = (...a) => a.join("\n") + "\n";
const APP = lines("// home", "const a = 1;", "const b = 2;", "const c = 3;", "function draw() {", "  return a + b;", "}", "const d = 4;", "const e = 5;", "export { draw };");
const STOCK = {
  "shell/ui/app.js": APP,
  "shell/ui/overlay.js": "const shade = 1;\n",
  "shell/weather.mjs": "export const w = 1;\n",
  "shell/lockpin.mjs": "export const pin = 1;\n",
  "docs/NOTES.md": "notes\n",
};
const ID = ["-c", "user.email=t@t", "-c", "user.name=t"];
const gitIn = (dir, ...a) => execFileSync("git", ["-C", dir, ...ID, ...a], { encoding: "utf8" });
const git = (...a) => gitIn(TREE, ...a);
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (rel) => fs.readFileSync(path.join(TREE, rel), "utf8");
const sub = (s, a, b) => { assert.ok(s.includes(a), a); return s.replace(a, b); };

fs.mkdirSync(PUB);
gitIn(PUB, "init", "-q", "-b", "main");
for (const [k, v] of Object.entries(STOCK)) put(PUB, k, v);
gitIn(PUB, "add", "-A");
gitIn(PUB, "commit", "-qm", "stock");
const BASE = gitIn(PUB, "rev-parse", "HEAD").trim();
execFileSync("git", ["clone", "-q", PUB, TREE]);

// the local changes an agent made on the phone
const APP1 = sub(APP, "const b = 2;", "const b = 20;");
const APP2 = sub(APP1, "const e = 5;", "const e = 50;");
put(TREE, "shell/ui/app.js", APP1); git("commit", "-qam", "Bigger b on the home screen");
put(TREE, "shell/weather.mjs", "export const w = 2;\n"); git("commit", "-qam", "Weather in Celsius");
put(TREE, "shell/ui/app.js", APP2); git("commit", "-qam", "Bigger e too");
put(TREE, "shell/lockpin.mjs", "export const pin = 2;\n"); put(TREE, "shell/ui/new.js", "new\n"); put(TREE, "docs/NOTES.md", "my notes\n"); put(TREE, "apps/myapp/index.html", "<!doctype html>");
git("add", "-A"); git("commit", "-qm", "Lock tweak, a new file and an app");
put(TREE, "shell/ui/overlay.js", "const shade = 2;\n");          // not committed
const LOCAL_HEAD = git("rev-parse", "HEAD").trim();
// the publisher moved on meanwhile
put(PUB, "docs/NOTES.md", "notes 2\n"); gitIn(PUB, "commit", "-qam", "newer"); git("fetch", "-q", "origin");

const M = await import("../mods.mjs");
const MP = await import("../modpatch.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
M.serverDeps.restart = () => {};
M.init({ isLocked: () => false, confirm: async () => ({ confirmed: true, method: "tap" }) });
const BIN = new URL("../../bin/phone-mod", import.meta.url).pathname;
const TOKEN = "cd".repeat(32);
let confirmAnswer = { confirmed: true, method: "passcode" };
const asks = [];
const server = http.createServer(async (req, res) => {
  const send = (code, v) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  if (req.headers["x-phone-token"] !== TOKEN) return send(401, { ok: false });
  const url = new URL(req.url, "http://x");
  let raw = "";
  for await (const c of req) raw += c;
  const b = raw ? JSON.parse(raw) : {};
  if (url.pathname === "/api/auth/confirm") { asks.push(b.reason); return send(200, { ok: true, ...confirmAnswer }); }
  const r = await M.handle(url.pathname, req.method, b, url, { from: "other" });
  send(r === undefined ? 404 : 200, r === undefined ? { ok: false, error: "no route" } : r);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${server.address().port}`;
function pm(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...process.env, PHONE_API: API, PHONE_API_TOKEN: TOKEN, PHONE_DIR: TREE, PHONE_AGENT: "claude", PHONE_MOD_RESTART: "0", SHELL_UPDATE_CONF: path.join(tmp, "none.conf"), ...env }, cwd: TREE },
      (err, out, errOut) => resolve({ code: err ? err.code : 0, out: String(out), err: String(errOut) }));
  });
}
const untouched = () => { assert.equal(git("rev-parse", "HEAD").trim(), LOCAL_HEAD); assert.equal(read("shell/ui/overlay.js"), "const shade = 2;\n"); };

test("dry run: commits sharing a file are one mod, edits not committed another, the rest listed apart; nothing changes", async () => {
  const r = await pm(["adopt", "--base", "origin/main", "--json"]);
  assert.equal(r.code, 0, r.err);
  const d = JSON.parse(r.out);
  assert.equal(d.dryRun, true);
  assert.equal(d.base, BASE.slice(0, 12));
  assert.equal(d.ahead, 4);
  assert.equal(d.dirty, 1);
  assert.equal(d.behind, 1);
  const byFile = Object.fromEntries(d.mods.map((m) => [m.files.join(","), m]));
  assert.deepEqual(Object.keys(byFile).sort(), ["shell/ui/app.js", "shell/ui/overlay.js", "shell/weather.mjs"]);
  assert.equal(byFile["shell/ui/app.js"].name, "Bigger b on the home screen (and 1 more)");
  assert.equal(byFile["shell/ui/app.js"].commits.length, 2);
  assert.equal(byFile["shell/weather.mjs"].name, "Weather in Celsius");
  assert.equal(byFile["shell/ui/overlay.js"].name, "Edits not committed");
  assert.deepEqual(byFile["shell/ui/overlay.js"].commits, [{ hash: null, subject: "Edits not committed" }]);
  const left = Object.fromEntries(d.left.map((x) => [x.path, x.why]));
  assert.match(left["shell/lockpin.mjs"], /protected/);
  assert.equal(left["shell/ui/new.js"], "a new file");
  assert.deepEqual(d.apps, ["myapp"]);
  assert.deepEqual(d.skipped, [{ path: "docs/NOTES.md", why: "documentation" }], "docs and tests don't block --apply");
  untouched();
  const t = await pm(["adopt", "--base", "origin/main"]);
  assert.match(t.out, /4 commits ahead of the publisher's .* with 1 edited file not committed/);
  assert.match(t.out, /left as it is: shell\/lockpin\.mjs/);
  assert.match(t.out, /a new app: apps\/myapp/);
  assert.match(t.out, /Nothing changed\./);
  assert.equal(asks.length, 0, "a dry run never asks the owner");
});

test("--apply: refused while some changes can't be mods, and when the owner says no; nothing changes", async () => {
  const a = await pm(["adopt", "--base", "origin/main", "--apply"]);
  assert.equal(a.code, 2);
  assert.match(a.err, /can't be a mod .* --leave-out/);
  assert.equal(asks.length, 0);
  untouched();
  confirmAnswer = { confirmed: false, reason: "cancel" };
  const b = await pm(["adopt", "--base", "origin/main", "--apply", "--leave-out"]);
  assert.equal(b.code, 4, b.err);
  assert.match(b.err, /did not confirm/);
  assert.equal(asks.length, 1);
  assert.match(asks[0], /into 3 mods and set the shell back to the publisher's version/);
  untouched();
  assert.equal(git("branch", "--list", "local-before-adopt-*").trim(), "", "no backup made before the OK");
  confirmAnswer = { confirmed: true, method: "passcode" };
});

test("--apply: a backup, ~/phone back on the publisher's commit, the mods saved off; switched on they give the same files", async () => {
  const r = await pm(["adopt", "--base", "origin/main", "--apply", "--leave-out", "--json"]);
  assert.equal(r.code, 0, r.err);
  const d = JSON.parse(r.out);
  assert.equal(git("rev-parse", "HEAD").trim(), BASE, "the merge base, not the newer publisher commit");
  assert.equal(git("status", "--porcelain"), "", "a clean tree");
  assert.equal(git("rev-parse", d.backup).trim(), LOCAL_HEAD, "every commit kept");
  assert.equal(execFileSync("git", ["-C", TREE, "show", `${d.editsRef}:shell/ui/overlay.js`], { encoding: "utf8" }), "const shade = 2;\n", "the uncommitted edit kept");
  assert.equal(d.made.length, 3);
  assert.deepEqual(d.failed, []);
  assert.deepEqual(d.restarts.map((x) => x.unit), ["phone-server"]);
  for (const m of d.made) {
    const mod = M.get(m.id).mod;
    assert.equal(mod.enabled, false);
    assert.equal(mod.needsOk, true);
    assert.match(mod.description, /^Adopted from the shell's local change/);
  }
  const app = d.made.find((m) => m.files.includes("shell/ui/app.js"));
  const part = MP.readPart(path.join(process.env.PHONE_MODS_DIR, app.id));
  assert.equal(part.files["shell/ui/app.js"].base, APP);
  assert.equal(part.files["shell/ui/app.js"].changed, APP2);
  // the owner's OK (stubbed): the home screen gets the local version again, built over stock
  assert.equal(M.setEnabled(app.id, true).code, "needs-ok");
  for (let i = 0; i < 50 && !M.get(app.id).mod.enabled; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(M.get(app.id).mod.enabled, true);
  await M.patchesBuilt();
  assert.equal((await M.patched("shell/ui/app.js")).body.toString(), APP2);
  assert.equal(read("shell/ui/app.js"), APP, "stock in the tree");
  assert.equal(read("shell/lockpin.mjs"), "export const pin = 1;\n");
  assert.equal(fs.existsSync(path.join(TREE, "apps/myapp")), false);
});

test("no local changes: nothing to adopt; no publisher configured and no --base: a usage error", async () => {
  const r = await pm(["adopt", "--base", "origin/main", "--apply"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /No local changes/);
  const n = await pm(["adopt"]);
  assert.equal(n.code, 1);
  assert.match(n.err, /shell updates are off on this phone/);
  // the publisher from the conf file, fetched
  fs.writeFileSync(path.join(tmp, "su.conf"), `REMOTE=${PUB}\nBRANCH=main\n`);
  const c = await pm(["adopt", "--json"], { SHELL_UPDATE_CONF: path.join(tmp, "su.conf") });
  assert.equal(c.code, 0, c.err);
  assert.equal(JSON.parse(c.out).behind, 1);
});

test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
