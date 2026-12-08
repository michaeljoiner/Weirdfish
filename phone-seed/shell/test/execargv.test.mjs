// shell/execargv.mjs + bin/exec-argv (sandbox audit 2026-11-04): a crafted notification's text reaches a program only
// as its own arguments, never a shell. Runs on the Mac or the phone: node --test shell/test/execargv.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { execArgv } from "../execargv.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HELPER = path.join(ROOT, "bin/exec-argv");
const NASTY = ["$(touch PWNED1)", "`touch PWNED2`", "a; touch PWNED3", "'; touch PWNED4; '", "\"$HOME\"", "x\ny", "../../etc/passwd", "--help", "\\"];

function fixture() {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "execargv-"));
  const calls = [];
  const hypr = (...a) => { calls.push(a); return Promise.resolve(""); };
  return { run, calls, hypr, dir: path.join(run, "phone-launch") };
}

test("the launch line holds only the helper and a token", () => {
  const f = fixture();
  execArgv(["gtk-launch", ...NASTY], { hypr: f.hypr, phoneDir: ROOT, dir: f.dir });
  assert.equal(f.calls.length, 1);
  const [verb, line] = f.calls[0];
  assert.equal(verb, "exec");
  assert.match(line, new RegExp("^" + HELPER.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") + " [0-9a-f]{24}$"));
  for (const n of NASTY) assert.ok(!line.includes(n.trim()) || n === "\\", "the line must not carry " + JSON.stringify(n));
});

test("the argv file is private and exact", () => {
  const f = fixture();
  execArgv(["xdg-open", ...NASTY], { hypr: f.hypr, phoneDir: ROOT, dir: f.dir });
  const tok = f.calls[0][1].split(" ").pop();
  const file = path.join(f.dir, tok + ".json");
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), ["xdg-open", ...NASTY]);
});

test("refuses what is not an argv", () => {
  const f = fixture();
  for (const bad of [[], "gtk-launch x", [1], ["a\0b"], null]) assert.equal(execArgv(bad, { hypr: f.hypr, phoneDir: ROOT, dir: f.dir }), null);
  assert.equal(f.calls.length, 0);
});

test("a bad --id is dropped, a good one passes", () => {
  const f = fixture();
  execArgv(["true"], { hypr: f.hypr, phoneDir: ROOT, dir: f.dir, id: "x; touch y" });
  execArgv(["true"], { hypr: f.hypr, phoneDir: ROOT, dir: f.dir, id: "files" });
  assert.equal(f.calls[0].length, 2, "a bad id is dropped: just exec and the line");
  assert.ok(!f.calls[0].includes("--id") && !f.calls[0].join(" ").includes("touch"));
  assert.deepEqual(f.calls[1].slice(0, 3), ["exec", "--id", "files"]);
});

test("end to end: exec-argv runs the argv as given, no shell", () => {
  const f = fixture();
  const out = path.join(f.run, "out.json");
  const prog = ["python3", "-I", "-c", "import sys,json; open(sys.argv[1],'w').write(json.dumps(sys.argv[2:]))", out, ...NASTY];
  execArgv(prog, { hypr: f.hypr, phoneDir: ROOT, dir: f.dir });
  const tok = f.calls[0][1].split(" ").pop();
  const r = spawnSync(HELPER, [tok], { cwd: f.run, env: { ...process.env, XDG_RUNTIME_DIR: f.run }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), NASTY);
  for (const p of ["PWNED1", "PWNED2", "PWNED3", "PWNED4"]) assert.ok(!fs.existsSync(path.join(f.run, p)), p + " was created");
});

test("exec-argv refuses bad tokens, missing or shared files, links", () => {
  const f = fixture();
  const env = { ...process.env, XDG_RUNTIME_DIR: f.run };
  const run = (tok) => spawnSync(HELPER, [tok], { env, encoding: "utf8" }).status;
  assert.equal(run("../../x"), 2);
  assert.equal(run("abc"), 2);
  assert.equal(run("0".repeat(24)), 3);                       // no such launch
  execArgv(["true"], { hypr: f.hypr, phoneDir: ROOT, dir: f.dir });
  const tok = f.calls[0][1].split(" ").pop();
  const file = path.join(f.dir, tok + ".json");
  fs.chmodSync(file, 0o644);
  assert.equal(run(tok), 3);                                   // readable by others: refused
  fs.chmodSync(file, 0o600);
  const link = "1".repeat(24);
  fs.symlinkSync(file, path.join(f.dir, link + ".json"));
  assert.equal(run(link), 3);                                  // a symlink: refused
  fs.writeFileSync(path.join(f.dir, "2".repeat(24) + ".json"), "\"just a string\"", { mode: 0o600 });
  assert.equal(run("2".repeat(24)), 4);                        // not a list
  assert.equal(run(tok), 0);                                   // the real one runs (true)
});
