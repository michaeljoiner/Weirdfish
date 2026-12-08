// The level C launcher and its start guard (#275, bin/phone-launch): Python programs and a shell script run under the
// real launcher with a good patch, a patch that breaks the start, and in stock.
// node --test shell/test/phonelaunch.test.mjs (temporary folders only; needs python3).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const LAUNCH = fileURLToPath(new URL("../../bin/phone-launch", import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phonelaunch-test-")));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods"), BUILT = path.join(DIR, ".built");
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

// The stock program: imports its sibling helper, prints what it ran as and ends (or waits, for the guard).
put(STOCK, "shell/prog.py", `import json, os, sys, time
import helper
print("RESULT " + json.dumps({"value": "stock", "helper": helper.VALUE, "file": __file__, "argv": sys.argv,
      "path0": sys.path[0], "helperFile": helper.__file__}), flush=True)
if os.environ.get("WAIT"): time.sleep(float(os.environ["WAIT"]))
`);
put(STOCK, "shell/helper.py", 'VALUE = "stock"\n');
put(STOCK, "shell/other.py", 'import json\nprint("RESULT " + json.dumps({"value": "stock"}))\n');
put(STOCK, "bin/tool", '#!/bin/sh\necho "RESULT {\\"value\\": \\"stock\\", \\"zero\\": \\"$0\\", \\"arg\\": \\"$1\\"}"\n');
fs.chmodSync(path.join(STOCK, "bin/tool"), 0o755);
put(STOCK, "shell/phone-locker.py", 'print("RESULT {\\"value\\": \\"stock\\"}")\n');

function built(files, ids = ["my-patch"]) {
  fs.rmSync(BUILT, { recursive: true, force: true });
  const man = { v: "t", files: {} };
  for (const [rel, text] of Object.entries(files)) {
    put(BUILT, rel, text);
    const st = fs.statSync(path.join(STOCK, rel));
    man.files[rel] = { size: st.size, mtimeMs: st.mtimeMs, ids, sha: crypto.createHash("sha256").update(text).digest("hex") };
  }
  put(BUILT, ".manifest.json", JSON.stringify(man));
}
const reset = () => { for (const f of ["boot-c", "state.json", "STOCK", ".built"]) fs.rmSync(path.join(DIR, f), { recursive: true, force: true }); };
const boot = (rel = "shell/prog.py") => JSON.parse(fs.readFileSync(path.join(DIR, "boot-c", rel.replace(/\//g, "__") + ".json"), "utf8"));

function launch(rel, args = [], env = {}, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn("python3", [LAUNCH, rel, ...args], {
      env: { ...process.env, PHONE_MODS_DIR: DIR, PHONE_MODS_STOCK_DIR: STOCK, PHONE_MODS_START_MS: "1500", PHONE_MODS: "", ...env },
      stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    if (opts.onStart) opts.onStart(p);
    const kill = setTimeout(() => p.kill("SIGKILL"), 15000);
    p.on("exit", (code, sig) => { clearTimeout(kill); const m = /RESULT (.*)/.exec(out); resolve({ code, sig, out, r: m ? JSON.parse(m[1]) : null }); });
  });
}
const PATCHED = `import json, sys
import helper
print("RESULT " + json.dumps({"value": "patched", "helper": helper.VALUE, "file": __file__, "argv": sys.argv,
      "path0": sys.path[0], "helperFile": helper.__file__}), flush=True)
`;

test("no build: the stock program runs as before, with its arguments", async () => {
  reset();
  const { code, r, out } = await launch("shell/prog.py", ["a", "b"]);
  assert.equal(code, 0, out);
  assert.equal(r.value, "stock");
  assert.equal(r.file, path.join(STOCK, "shell/prog.py"));
  assert.deepEqual(r.argv.slice(1), ["a", "b"]);
  assert.equal(out.includes("phone-launch:"), false, "silent");
  assert.equal(fs.existsSync(path.join(DIR, "boot-c")), false, "no count without patches");
});

test("a good patch and a patched sibling run under the stock paths; exit 0 is healthy", async () => {
  reset();
  fs.rmSync(path.join(STOCK, "shell/__pycache__"), { recursive: true, force: true });
  built({ "shell/prog.py": PATCHED, "shell/helper.py": 'VALUE = "patched"\n' });
  const { code, r, out } = await launch("shell/prog.py", ["x"]);
  assert.equal(code, 0, out);
  assert.equal(r.value, "patched");
  assert.equal(r.helper, "patched");
  assert.equal(r.file, path.join(STOCK, "shell/prog.py"), "__file__ stays the stock path");
  assert.equal(r.argv[0], path.join(STOCK, "shell/prog.py"));
  assert.deepEqual(r.argv.slice(1), ["x"]);
  assert.equal(r.path0, path.join(STOCK, "shell"));
  assert.equal(r.helperFile, path.join(STOCK, "shell/helper.py"));
  assert.equal(boot().fails, 0);
  assert.deepEqual(boot().ids, ["my-patch"]);
  assert.equal(fs.existsSync(path.join(STOCK, "shell/__pycache__")), false, "no bytecode from patched code next to stock");
  // only the sibling patched: the stock program with the patched helper
  reset();
  built({ "shell/helper.py": 'VALUE = "patched"\n' });
  const b = await launch("shell/prog.py");
  assert.equal(b.r.value, "stock");
  assert.equal(b.r.helper, "patched");
});

test("a patch that breaks the start: two failed starts, the third runs stock and names the mod", async () => {
  reset();
  built({ "shell/helper.py": 'raise RuntimeError("broken patch")\n' }, ["breaks-it"]);
  const a = await launch("shell/prog.py");
  assert.notEqual(a.code, 0);
  assert.match(a.out, /broken patch/);
  assert.equal(boot().fails, 1);
  const b = await launch("shell/prog.py");
  assert.notEqual(b.code, 0);
  assert.equal(boot().fails, 2);
  const c = await launch("shell/prog.py");
  assert.equal(c.code, 0, c.out);
  assert.equal(c.r.helper, "stock");
  assert.deepEqual(boot().fallback.ids, ["breaks-it"]);
  assert.equal(boot().fallback.path, "shell/prog.py");
  assert.equal(boot().fallback.reason, "shell/prog.py did not start with it");
  assert.equal(boot().fails, 0);
  // a changed patch starts the count again
  built({ "shell/helper.py": 'VALUE = "patched"\n' });
  const d = await launch("shell/prog.py");
  assert.equal(d.r.helper, "patched");
  assert.equal(boot().fails, 0);
});

test("a program doesn't take patches on shell/ modules it doesn't import", async () => {
  reset();
  built({ "shell/helper.py": 'VALUE = "patched"\n' });
  const { code, r, out } = await launch("shell/other.py");
  assert.equal(code, 0, out);
  assert.equal(r.value, "stock");
  assert.equal(out.includes("phone-launch:"), false, "plain stock, no parent");
  assert.equal(fs.existsSync(path.join(DIR, "boot-c", "shell__other.py.json")), false);
});

test("a program still running at the mark is healthy; signals reach it and its exit is passed on", async () => {
  reset();
  built({ "shell/helper.py": 'VALUE = "patched"\n' });
  const r = await launch("shell/prog.py", [], { WAIT: "30" }, { onStart: (p) => setTimeout(() => p.kill("SIGTERM"), 2500) });
  assert.equal(r.r.helper, "patched");
  assert.equal(r.sig, "SIGTERM", "ends by the same signal");
  assert.equal(boot().fails, 0);
  // stopped before the mark (systemctl stop): counted healthy, not a failed start
  const s = await launch("shell/prog.py", [], { WAIT: "30" }, { onStart: (p) => setTimeout(() => p.kill("SIGTERM"), 600) });
  assert.equal(s.sig, "SIGTERM", s.out);
  assert.equal(boot().fails, 0);
});

test("a shell script: $0 is the stock path", async () => {
  reset();
  built({ "bin/tool": '#!/bin/sh\necho "RESULT {\\"value\\": \\"patched\\", \\"zero\\": \\"$0\\", \\"arg\\": \\"$1\\"}"\n' });
  const { code, r, out } = await launch("bin/tool", ["hi"]);
  assert.equal(code, 0, out);
  assert.deepEqual(r, { value: "patched", zero: path.join(STOCK, "bin/tool"), arg: "hi" });
  reset();
  const s = await launch("bin/tool", ["hi"]);
  assert.equal(s.r.value, "stock");
});

test("stock: PHONE_MODS=off, the STOCK file, the stock look, a stock file changed since the build, a tampered build", async () => {
  const cases = [
    ["PHONE_MODS=off", () => {}, { PHONE_MODS: "off" }],
    ["the STOCK file", () => put(DIR, "STOCK", "")],
    ["the stock look", () => put(DIR, "state.json", '{"stock":true}')],
    ["shell/helper.py changed since the build", () => { const t = new Date(Date.now() + 60000); fs.utimesSync(path.join(STOCK, "shell/helper.py"), t, t); }],
    ["the built shell/helper.py doesn't match its build", () => fs.writeFileSync(path.join(BUILT, "shell/helper.py"), 'VALUE = "tampered"\n')],
  ];
  for (const [why, prep, env] of cases) {
    reset();
    built({ "shell/helper.py": 'VALUE = "patched"\n' });
    prep();
    const { code, r, out } = await launch("shell/prog.py", [], env);
    assert.equal(code, 0, out);
    assert.equal(r.helper, "stock", why);
    assert.ok(out.includes(`phone-launch: stock shell/prog.py: ${why}`), `${why}: ${out}`);
  }
});

test("protected programs and paths outside its reach", async () => {
  reset();
  built({ "shell/phone-locker.py": 'print("RESULT {\\"value\\": \\"patched\\"}")\n' });
  const { r } = await launch("shell/phone-locker.py");
  assert.equal(r.value, "stock", "the lock screen is never patched");
  for (const bad of ["../x.py", "/etc/passwd", "shell/ui/app.js", "shell/.hidden.py"]) {
    const x = await launch(bad);
    assert.equal(x.code, 2, bad);
  }
});

test("LAUNCHED lists what each launched program imports from shell/, and the deny list keeps the lock out", async () => {
  const MP = await import("../modpatch.mjs");
  const SHELL = fileURLToPath(new URL("..", import.meta.url));
  const mods = new Set(fs.readdirSync(SHELL).filter((f) => f.endsWith(".py")).map((f) => f.slice(0, -3)));
  for (const [prog, e] of Object.entries(MP.LAUNCHED)) {
    const seen = new Set(), todo = [prog];
    while (todo.length) {
      const rel = todo.pop();
      if (seen.has(rel)) continue;
      seen.add(rel);
      const src = fs.readFileSync(path.join(SHELL, "..", rel), "utf8");
      for (const m of src.matchAll(/^\s*(?:import|from)\s+([a-z_0-9]+)/gm)) if (mods.has(m[1])) todo.push(`shell/${m[1]}.py`);
      for (const m of src.matchAll(/"([a-z_0-9]+)\.py"/g)) if (mods.has(m[1])) todo.push(`shell/${m[1]}.py`);
    }
    seen.delete(prog);
    assert.deepEqual([...seen].sort(), [...e.with].sort(), prog);
    assert.equal(MP.checkPath(prog).level, "C");
  }
  for (const p of ["bin/phone-launch", "shell/phone-locker.py", "shell/fprint-helper.py", "shell/alarmd.py", "systemd/phone-shell.service", "systemd/phone-locker.service",
    "shell/agentd.py", "bin/phone-location-agent", "systemd/phone-idled.service.d/launch.conf"])
    assert.equal(MP.checkPath(p).code, "denied", p);
  assert.equal(MP.launchedBy("shell/motion.py").unit, "phone-shell.service");
  assert.deepEqual(MP.launchedAll("shell/audio_probe.py").map((x) => x.unit).sort(), ["phone-idled.service", "phone-memd.service"]);
  assert.equal(MP.launchedBy("hypr/hyprland.lua").reload, "hyprctl");
  assert.equal(MP.launchedBy("shell/powerd.py"), null);
  // every launched unit starts through its drop-in, with the same program the unit names
  const SYSD = path.join(SHELL, "../systemd");
  for (const [prog, e] of Object.entries(MP.LAUNCHED)) {
    if (!e.unit) continue;
    const unit = fs.readFileSync(path.join(SYSD, e.unit), "utf8"), drop = fs.readFileSync(path.join(SYSD, e.unit + ".d/launch.conf"), "utf8");
    assert.match(unit, new RegExp(`^ExecStart=/usr/bin/python3 %h/phone/${prog.replace(/[.]/g, "\\.")}$`, "m"), e.unit);
    assert.match(drop, new RegExp(`^ExecStart=\n?ExecStart=/usr/bin/python3 %h/phone/bin/phone-launch ${prog.replace(/[.]/g, "\\.")}$`, "m"), e.unit);
  }
});

test("socket activation: the patched child gets LISTEN_PID set to its own pid", async () => {
  reset();
  built({ "shell/prog.py": 'import json, os\nprint("RESULT " + json.dumps({"listen": os.environ.get("LISTEN_PID"), "pid": str(os.getpid())}), flush=True)\n' });
  // the launcher's own pid is only known once it runs: a small wrapper sets LISTEN_PID=$$ and execs it
  const p = await new Promise((resolve) => {
    const c = spawn("sh", ["-c", `LISTEN_PID=$$ LISTEN_FDS=1 exec python3 "$0" shell/prog.py`, LAUNCH], {
      env: { ...process.env, PHONE_MODS_DIR: DIR, PHONE_MODS_STOCK_DIR: STOCK, PHONE_MODS_START_MS: "1500", PHONE_MODS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("exit", () => resolve(out));
  });
  const r = JSON.parse(/RESULT (.*)/.exec(p)[1]);
  assert.equal(r.listen, r.pid, p);
});

// hypr/hyprland.lua (#287): --config prints the built path while it is current; --config-failed records the fallback
// and stock follows for that build.
function cfg(mode) {
  return new Promise((resolve) => {
    const c = spawn("python3", [LAUNCH, mode, "hypr/hyprland.lua"], { env: { ...process.env, PHONE_MODS_DIR: DIR, PHONE_MODS_STOCK_DIR: STOCK, PHONE_MODS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
    c.on("exit", (code) => resolve({ code, out: out.trim(), err }));
  });
}
test("a config file: --config and --config-failed", async () => {
  put(STOCK, "hypr/hyprland.lua", "-- stock\n");
  reset();
  assert.deepEqual(await cfg("--config"), { code: 0, out: "", err: "" }, "no build: stock, silent");
  built({ "hypr/hyprland.lua": "-- patched\n" }, ["wm-tweak"]);
  const a = await cfg("--config");
  assert.equal(a.out, path.join(BUILT, "hypr/hyprland.lua"));
  assert.equal(boot("hypr/hyprland.lua").fails, 0);
  await cfg("--config-failed");
  assert.deepEqual(boot("hypr/hyprland.lua").fallback.ids, ["wm-tweak"]);
  assert.equal(boot("hypr/hyprland.lua").fallback.reason, "hypr/hyprland.lua did not load with it");
  assert.equal((await cfg("--config")).out, "", "stock after a failed load of the same build");
  built({ "hypr/hyprland.lua": "-- patched again\n" }, ["wm-tweak"]);
  assert.equal((await cfg("--config")).out, path.join(BUILT, "hypr/hyprland.lua"), "a new build is tried");
  put(DIR, "STOCK", "");
  assert.equal((await cfg("--config")).out, "", "the STOCK file");
  // it is a config, never a program to start
  const r = await launch("hypr/hyprland.lua");
  assert.equal(r.code, 2);
});

test("agentd and the location agent are never patched, whatever the build says", async () => {
  put(STOCK, "shell/agentd.py", 'print("RESULT {\\"value\\": \\"stock\\"}")\n');
  reset();
  built({ "shell/agentd.py": 'print("RESULT {\\"value\\": \\"patched\\"}")\n' });
  const { r } = await launch("shell/agentd.py");
  assert.equal(r.value, "stock");
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
