// Settings > Software update > Shell: adopting local changes (#286, shell/shell-update.mjs). A fake bin/phone-mod in a
// scratch ~/phone answers the plan; the apply's output files are written by hand (the user unit is not run here).
// node --test shell/test/shelladopt.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shelladopt-"));
process.env.HOME = path.join(tmp, "home");
process.env.XDG_RUNTIME_DIR = path.join(tmp, "run");
process.env.PHONE_MODS_DIR = path.join(tmp, "mods");
for (const d of ["home/phone/bin", "home/.local/share/phone", "run"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const TOOL = path.join(tmp, "home/phone/bin/phone-mod");
const STATE = path.join(tmp, "home/.local/share/phone");
const tool = (js) => { fs.writeFileSync(TOOL, `#!/usr/bin/env node\n${js}\n`); fs.chmodSync(TOOL, 0o755); };
const S = await import("../shell-update.mjs");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("the plan: what becomes a mod, what can't, and the counts", async () => {
  tool(`if (process.argv.slice(2).join(" ") !== "adopt --json") process.exit(9);
console.log(JSON.stringify({ ok: true, dryRun: true, publisher: "origin/main", base: "abc1234", ahead: 2, dirty: 1, behind: 0,
  mods: [{ name: "Bigger clock", files: ["shell/ui/app.css"], commits: [{ hash: "d00d" }] }],
  left: [{ path: "shell/server.mjs", why: "the phone's server" }], apps: ["hello"], skipped: [{ path: "docs/X.md", why: "documentation" }] }));`);
  const r = await S.handle("/api/updates/shell/adopt-plan", "POST", {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.mods, [{ name: "Bigger clock", files: ["shell/ui/app.css"] }]);
  assert.deepEqual(r.left, [{ path: "shell/server.mjs", why: "the phone's server" }]);
  assert.deepEqual(r.apps, ["hello"]);
  assert.equal(r.skipped, 1);
  assert.equal(r.ahead, 2);
});

test("the plan's error comes back in plain words", async () => {
  tool(`process.stderr.write("phone-mod: shell updates are off on this phone (no REMOTE): pass --base REF\\n"); process.exit(1);`);
  const r = await S.handle("/api/updates/shell/adopt-plan", "POST", {});
  assert.equal(r.ok, false);
  assert.match(r.error, /^shell updates are off on this phone/);
});

test("GET shows the last adopt: made mods, a refusal, or nothing", async () => {
  const OUT = path.join(STATE, "shell-adopt.json"), ERR = path.join(STATE, "shell-adopt.err");
  assert.deepEqual((await S.handle("/api/updates/shell", "GET")).adopt, { running: false });
  fs.writeFileSync(OUT, JSON.stringify({ ok: true, applied: true, made: [{ id: "bigger-clock", name: "Bigger clock" }], failed: [], backup: "local-before-adopt-1", left: [{}], apps: [] }));
  fs.writeFileSync(ERR, "");
  const a = (await S.handle("/api/updates/shell", "GET")).adopt;
  assert.equal(a.result.made[0].id, "bigger-clock");
  assert.equal(a.result.backup, "local-before-adopt-1");
  assert.equal(a.result.left, 1);
  assert.equal(a.error, null);
  fs.writeFileSync(OUT, "");
  fs.writeFileSync(ERR, "phone-mod: the owner did not confirm (cancelled): nothing changed\n");
  const b = (await S.handle("/api/updates/shell", "GET")).adopt;
  assert.equal(b.result, null);
  assert.equal(b.error, "the owner did not confirm (cancelled): nothing changed");
});
