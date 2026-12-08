// The server's mods loader and start guard (#274, shell/mods-loader.mjs): a small server runs under the real loader
// with a good server patch, a patch that throws at import, a patch that never answers, and in stock.
// node --test shell/test/modsloader.test.mjs (temporary folders and a local port only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const LOADER = fileURLToPath(new URL("../mods-loader.mjs", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modsloader-test-"));
const STOCK = path.join(tmp, "phone"), DIR = path.join(tmp, "mods"), BUILT = path.join(DIR, ".built");
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

// The stock "server": imports ./dep.mjs and ./conf.json, answers HTTP, and once the loader saw it healthy (or right
// away without server patches) prints what it ran and ends.
put(STOCK, "shell/server.mjs", `
import http from "node:http";
import { value, where } from "./dep.mjs";
import conf from "./conf.json" with { type: "json" };
const srv = http.createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
const l = globalThis.__phoneModsLoader || {};
const done = () => { console.log("RESULT " + JSON.stringify({ value, where, conf: conf.name, loaded: Object.keys(l.loaded || {}), ids: l.ids || [], why: l.why || "", fallback: l.fallback || null, healthy: !!l.healthy })); srv.close(); process.exit(0); };
const wait = () => (!(l.ids || []).length || l.healthy ? done() : setTimeout(wait, 50));
wait();
`);
const DEP = 'export const value = "stock";\nexport const where = import.meta.url;\n';
put(STOCK, "shell/dep.mjs", DEP);
put(STOCK, "shell/conf.json", '{"name":"stock"}\n');

// What shell/mods.mjs leaves after a build: the built files and .manifest.json with the stock file's size and mtime.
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
const reset = () => { for (const f of ["boot.json", "state.json", "STOCK"]) fs.rmSync(path.join(DIR, f), { force: true }); fs.rmSync(BUILT, { recursive: true, force: true }); };
const boot = () => JSON.parse(fs.readFileSync(path.join(DIR, "boot.json"), "utf8"));

let port = 47300 + Math.floor(Math.random() * 400);
function start(env = {}) {
  const PORT = String(++port);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", LOADER, path.join(STOCK, "shell/server.mjs")], {
      env: { ...process.env, PORT, PHONE_MODS_DIR: DIR, PHONE_MODS_STOCK_DIR: STOCK, PHONE_MODS_HEALTH_URL: `http://127.0.0.1:${PORT}/`, PHONE_MODS_START_MS: "2500", PHONE_MODS: "", ...env },
      stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const kill = setTimeout(() => p.kill("SIGKILL"), 15000);
    p.on("exit", (code) => { clearTimeout(kill); const m = /RESULT (.*)/.exec(out); resolve({ code, out, r: m ? JSON.parse(m[1]) : null }); });
  });
}

test("a good server patch is loaded under the stock URL; the healthy mark clears the count", async () => {
  reset();
  built({ "shell/dep.mjs": 'export const value = "patched";\nexport const where = import.meta.url;\n', "shell/conf.json": '{"name":"patched"}\n' });
  const { code, r, out } = await start();
  assert.equal(code, 0, out);
  assert.equal(r.value, "patched");
  assert.equal(r.conf, "patched");
  assert.equal(r.where, pathToFileURL(fs.realpathSync(path.join(STOCK, "shell/dep.mjs"))).href, "import.meta.url stays the stock path");
  assert.deepEqual(r.loaded.sort(), ["shell/conf.json", "shell/dep.mjs"]);
  assert.deepEqual(r.ids, ["my-patch"]);
  assert.equal(r.healthy, true);
  assert.equal(boot().fails, 0);
  assert.equal(fs.readFileSync(path.join(STOCK, "shell/dep.mjs"), "utf8"), DEP, "stock is never written");
});

test("a patch that throws at import: two failed starts, then the third starts stock and names the mod", async () => {
  reset();
  built({ "shell/dep.mjs": 'export const value = 1, where = 1;\nthrow new Error("broken patch");\n' }, ["breaks-it"]);
  const a = await start();
  assert.notEqual(a.code, 0);
  assert.match(a.out, /broken patch/);
  assert.equal(boot().fails, 1);
  const b = await start();
  assert.notEqual(b.code, 0);
  assert.equal(boot().fails, 2);
  const c = await start();
  assert.equal(c.code, 0, c.out);
  assert.equal(c.r.value, "stock");
  assert.deepEqual(c.r.loaded, []);
  assert.equal(c.r.why, "start guard");
  assert.deepEqual(c.r.fallback.ids, ["breaks-it"]);
  assert.equal(c.r.fallback.reason, "the phone's server did not start with it");
  assert.deepEqual(boot().fallback.ids, ["breaks-it"], "kept for shell/mods.mjs to switch it off");
  assert.equal(boot().fails, 0);
});

test("a patch with which the server never answers is stopped after the start limit and counted", async () => {
  reset();
  // the patched server module itself: it never listens
  built({ "shell/server.mjs": "setInterval(() => {}, 1000);\n" }, ["no-answer"]);
  const t0 = Date.now();
  const a = await start();
  assert.equal(a.code, 75, a.out);
  assert.ok(Date.now() - t0 >= 2400, "waited for the limit");
  assert.equal(boot().fails, 1);
  // a new build (a changed patch) starts the count again
  built({ "shell/dep.mjs": 'export const value = "patched";\nexport const where = import.meta.url;\n' });
  const b = await start();
  assert.equal(b.code, 0, b.out);
  assert.equal(b.r.value, "patched");
  assert.equal(boot().fails, 0);
});

test("stock: PHONE_MODS=off, the STOCK file, the stock look, a stock file changed since the build, no build", async () => {
  const PATCHED = 'export const value = "patched";\nexport const where = import.meta.url;\n';
  const cases = [
    ["PHONE_MODS=off", () => {}, { PHONE_MODS: "off" }],
    ["the STOCK file", () => put(DIR, "STOCK", "")],
    ["the stock look", () => put(DIR, "state.json", '{"stock":true}')],
    ["shell/dep.mjs changed since the build", () => { const t = new Date(Date.now() + 60000); fs.utimesSync(path.join(STOCK, "shell/dep.mjs"), t, t); }],
  ];
  for (const [why, prep, env] of cases) {
    reset();
    built({ "shell/dep.mjs": PATCHED });
    prep();
    const { code, r, out } = await start(env);
    assert.equal(code, 0, out);
    assert.equal(r.value, "stock", why);
    assert.deepEqual(r.loaded, [], why);
    assert.equal(r.why, why);
  }
  reset();
  const { r } = await start();
  assert.equal(r.value, "stock");
  assert.equal(r.why, "no server patches");
});

test("a built file that isn't its build's (edited by hand) is not loaded", async () => {
  reset();
  built({ "shell/dep.mjs": 'export const value = "patched";\nexport const where = import.meta.url;\n' });
  fs.writeFileSync(path.join(BUILT, "shell/dep.mjs"), 'export const value = "tampered";\nexport const where = 1;\n');
  const { r } = await start();
  assert.equal(r.value, "stock");
  assert.match(r.why, /doesn't match its build/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
