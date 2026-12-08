// bin/phone-mod (#266, docs/MODS-V2.md "phone-mod"): the CLI run as a child process against a server in this process
// that answers /api/mods* with shell/mods.mjs (the same handle() server.mjs uses) behind the token check, with
// PHONE_MODS_DIR in a temp folder and a fake OK sheet. node --test shell/test/phonemod.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonemod-test-"));
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
const M = await import("../mods.mjs");
(await import("../util.mjs")).setBroadcast(() => {});
const BIN = new URL("../../bin/phone-mod", import.meta.url).pathname;
const TOKEN = "ab".repeat(32);

let answer = { confirmed: true, method: "tap" }, asks = 0, turn = null;
M.init({ isLocked: () => false, confirm: async () => { asks++; await new Promise((r) => setTimeout(r, 300)); return answer; } });
M.setTurnSource(() => turn);

const server = http.createServer(async (req, res) => {
  const send = (code, v) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
  if (req.headers["x-phone-token"] !== TOKEN) return send(401, { ok: false, code: "token" });
  const url = new URL(req.url, "http://x");
  let raw = "";
  for await (const c of req) raw += c;
  const b = raw ? JSON.parse(raw) : {};
  const r = await M.handle(url.pathname, req.method, b, url, { from: "other" });
  send(r === undefined ? 404 : 200, r === undefined ? { ok: false, error: "no route" } : r);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${server.address().port}`;

function pm(args, { input, env = {} } = {}) {
  return new Promise((resolve) => {
    const c = execFile(process.execPath, [BIN, ...args], { env: { ...process.env, PHONE_API: API, PHONE_API_TOKEN: TOKEN, PHONE_AGENT: "claude", ...env }, cwd: tmp },
      (err, out, errOut) => resolve({ code: err ? err.code : 0, out: String(out), err: String(errOut) }));
    if (input != null) c.stdin.end(input);
  });
}
const write = (name, text) => { const f = path.join(tmp, name); fs.writeFileSync(f, text); return f; };

test("--help prints every command", async () => {
  const r = await pm(["--help"]);
  assert.equal(r.code, 0);
  for (const c of ["list", "show", "hooks", "status", "make css", "make script", "make service", "edit", "check", "enable", "disable", "delete", "stock", "wait", "export", "import"])
    assert.match(r.out, new RegExp("phone-mod " + c), c);
  assert.match(r.out, /3 waiting for the owner's OK/);
  assert.equal((await pm(["frobnicate"])).code, 1);
});

test("make a css mod, list, show, edit, disable, enable: no curl", async () => {
  const f = write("clock.css", '[data-part="status-clock"] { color: #ff8a3d }');
  let r = await pm(["make", "css", "--name", "Orange status bar clock", "--target", "home,lock", "--desc", "The clock in orange", "--asked", "make the clock orange", f]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Made orange-status-bar-clock .*, on\./);
  const m = M.get("orange-status-bar-clock").mod;
  assert.deepEqual(m.targets, ["home", "lock"]);
  assert.deepEqual(m.createdBy, { prompt: "make the clock orange", agent: "claude" });
  assert.match(M.sheet("lock"), /ff8a3d/);
  r = await pm(["list"]);
  assert.match(r.out, /orange-status-bar-clock\s+css\s+on\s+Orange status bar clock/);
  r = await pm(["list", "--json"]);
  assert.equal(JSON.parse(r.out).mods.length, 1);
  r = await pm(["show", "orange-status-bar-clock", "--code"]);
  assert.match(r.out, /Part: css on home, lock/);
  assert.match(r.out, /Asked: "make the clock orange" \(claude\)/);
  assert.match(r.out, /\/\* mod\.css \*\/\n\[data-part="status-clock"\]/);
  // edit from stdin
  r = await pm(["edit", "orange-status-bar-clock", "--css", "-"], { input: '[data-part="status-clock"] { color: teal }' });
  assert.equal(r.code, 0, r.err);
  assert.match(M.sheet("home"), /teal/);
  assert.equal((await pm(["disable", "orange-status-bar-clock"])).code, 0);
  assert.equal(M.get("orange-status-bar-clock").mod.enabled, false);
  r = await pm(["enable", "orange-status-bar-clock"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /is on/);
  // a running turn wins over --asked
  turn = { turn: "t9", prompt: "make it bigger", agent: "codex" };
  await pm(["make", "css", "--name", "Big labels", "--asked", "ignored", write("b.css", '[data-part="app-label"] { font-size: 14px }')]);
  assert.deepEqual(M.get("big-labels").mod.createdBy, { turn: "t9", prompt: "make it bigger", agent: "codex" });
  turn = null;
});

test("refusals and missing mods have their exit codes; the reason is on stderr", async () => {
  let r = await pm(["make", "css", "--name", "Bad", write("bad.css", "@import url(http://x.example/a.css);")]);
  assert.equal(r.code, 2);
  assert.match(r.err, /phone-mod: .*import/i);
  r = await pm(["show", "nope"]);
  assert.equal(r.code, 6);
  assert.equal((await pm(["enable", "nope"])).code, 6);
  r = await pm(["delete", "big-labels"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--yes/);
  assert.ok(M.get("big-labels").ok);
  assert.equal((await pm(["delete", "big-labels", "--yes"])).code, 0);
  assert.equal(M.get("big-labels").ok, false);
  r = await pm(["list"], { env: { PHONE_API_TOKEN: "cd".repeat(32) } });
  assert.equal(r.code, 1);
  assert.match(r.err, /token was refused/);
  r = await pm(["list"], { env: { PHONE_API: "http://127.0.0.1:1" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /did not answer/);
  assert.equal((await pm(["make", "patch", "--name", "x", "f"])).code, 1);
});

test("make service sends a folder's files; saved off until the owner's OK", async () => {
  const dir = path.join(tmp, "svc");
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "main.mjs"), 'import { a } from "./lib/a.mjs";\nsetInterval(() => a, 1000);\n');
  fs.writeFileSync(path.join(dir, "lib", "a.mjs"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, ".secret"), "nope");
  let r = await pm(["make", "service", "--name", "Ticker", "--memory", "32", "--cpu", "10", "--permission", "run:background", dir]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Made ticker .*background part, off/);
  assert.match(r.out, /phone-mod enable ticker/);
  const m = JSON.parse(fs.readFileSync(path.join(tmp, "mods", "ticker", "manifest.json"), "utf8"));
  assert.deepEqual(m.parts, [{ kind: "service", memoryMB: 32, cpuPercent: 10, permissions: ["run:background"] }]);
  assert.ok(fs.existsSync(path.join(tmp, "mods", "ticker", "service", "lib", "a.mjs")));
  assert.equal(fs.existsSync(path.join(tmp, "mods", "ticker", "service", ".secret")), false);
  assert.equal((await pm(["make", "service", "--name", "x", path.join(tmp, "nope")])).code, 1);
  fs.writeFileSync(path.join(dir, "main.mjs"), "export const = ;\n");
  r = await pm(["make", "service", "--name", "Bad", dir]);
  assert.equal(r.code, 2);
  assert.match(r.err, /does not parse/);
  M.remove("ticker");
});

test("check runs the server's checks and saves nothing", async () => {
  const n = M.list().mods.length;
  assert.equal((await pm(["check", write("ok.css", "a { color: red }")])).code, 0);
  const r = await pm(["check", write("bad.js", "export default (")]);
  assert.equal(r.code, 2);
  assert.match(r.err, /does not parse/);
  assert.equal((await pm(["check", "orange-status-bar-clock"])).code, 0);
  assert.equal(M.list().mods.length, n);
});

test("hooks, status, stock, export and import", async () => {
  let r = await pm(["hooks", "lock"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /lock-clock\s+The lock screen clock/);
  assert.doesNotMatch(r.out, /\bdock\b/);
  assert.equal(JSON.parse((await pm(["hooks", "--json"])).out).apiVersion, 1);
  assert.equal((await pm(["stock", "on"])).code, 0);
  assert.equal(M.isStock(), true);
  r = await pm(["status"]);
  assert.match(r.out, /Stock look: on/);
  await pm(["stock", "off"]);
  const out = path.join(tmp, "export.json");
  r = await pm(["export", "orange-status-bar-clock", "-o", out]);
  assert.match(r.out, /Wrote 1 mod to/);
  r = await pm(["import", out, "--preview"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /A version 2 mods file/);
  assert.match(r.out, /  ok  Orange status bar clock \(css\)/);
  assert.equal(M.list().mods.length, 1, "a preview saves nothing");
  r = await pm(["import", out]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Imported .* \(switched off\)/);
  assert.equal(M.list().mods.length, 2);
});

test("a script mod: make, enable asks (exit 3), wait for the OK (0) or the owner's no (4)", async () => {
  const f = write("tick.js", "export default (mod) => { mod.on('tick.minute', () => {}); }");
  let r = await pm(["make", "script", "--name", "Tick", "--permission", "read:battery", f]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /off until the owner allows it/);
  r = await pm(["enable", "tick"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /phone-mod wait tick/);
  r = await pm(["wait", "tick", "--timeout", "5"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(M.get("tick").mod.enabled, true);
  // a new version, and the owner says no
  answer = { confirmed: false, reason: "cancel" };
  await pm(["edit", "tick", "--script", "-"], { input: "export default () => {}" });
  r = await pm(["enable", "tick"]);
  assert.equal(r.code, 3);
  r = await pm(["wait", "tick", "--timeout", "5"]);
  assert.equal(r.code, 4);
  assert.match(r.err, /Don't allow/);
  // a wait that times out while the OK is still needed
  answer = { confirmed: true, method: "tap" };
  r = await pm(["wait", "tick", "--timeout", "1"]);
  assert.equal(r.code, 3);
});

test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
