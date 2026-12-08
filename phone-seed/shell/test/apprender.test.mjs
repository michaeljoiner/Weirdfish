// apprender.mjs and app-check --render (board #59). node --test shell/test/apprender.test.mjs
// The live render runs only where Chromium is installed (the phone); elsewhere it is skipped.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SEED = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const R = await import(path.join(SEED, "shell/apprender.mjs"));
const TOKEN = "ab".repeat(32);

// Why a headless render cannot run here, or "" when it can. A Chromium file that exists is not enough: a CI runner can
// have a launcher stub (snap) or a sandbox the kernel refuses (Ubuntu 24.04 restricts user namespaces), so try it.
function noRenderReason() {
  const bin = R.findChromium();
  if (!bin) return "no Chromium here";
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "apprender-probe-"));
  try {
    const r = spawnSync(bin, ["--headless=new", "--no-first-run", "--disable-extensions", `--user-data-dir=${prof}`, "--dump-dom", "about:blank"],
      { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] });
    return r.status === 0 && /<html/i.test(r.stdout || "") ? "" : `Chromium at ${bin} cannot start headless here (exit ${r.status ?? r.signal ?? r.error?.code})`;
  } catch (e) { return `Chromium at ${bin} cannot start headless here: ${e.message}`; }
  finally { fs.rmSync(prof, { recursive: true, force: true }); }
}
const NO_RENDER = noRenderReason();

// A stand-in for phone-server: serves /apps/demo/ and answers /api/hello only with the token cookie.
async function fakeServer(page) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    seen.push({ path: u.pathname, cookie: req.headers.cookie || "" });
    if (u.pathname === "/apps/demo/index.html") { res.writeHead(200, { "content-type": "text/html" }); return res.end(page); }
    if (u.pathname === "/api/hello") {
      const ok = (req.headers.cookie || "").includes(`phone_token=${TOKEN}`);
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      return res.end(JSON.stringify(ok ? { hi: "there" } : { error: "no token" }));
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${srv.address().port}`, seen, close: () => srv.close() };
}

test("no Chromium: renderApp skips with a reason, app-check --render warns and still passes", async () => {
  process.env.APP_CHECK_CHROMIUM = "none";
  try {
    const r = await R.renderApp("demo");
    assert.equal(r.ok, false);
    assert.equal(r.skipped, true);
    assert.match(r.error, /Chromium/);
  } finally { delete process.env.APP_CHECK_CHROMIUM; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apprender-"));
  execFileSync(process.execPath, [path.join(SEED, "bin/app-new"), "demo-app", "--name", "Demo", "--apps", path.join(dir, "apps")], { stdio: "ignore" });
  const appDir = path.join(dir, "apps/demo-app");
  const out = spawnSync(process.execPath, [path.join(SEED, "bin/app-check"), appDir, "--render", "--json"], { env: { ...process.env, APP_CHECK_CHROMIUM: "none" }, encoding: "utf8" });
  const j = JSON.parse(out.stdout);
  assert.ok(j.renders && j.renders[0].skipped);
  assert.ok(j.findings.some((f) => f.id === "render" && f.level === "warn"));
});

test("server not answering: skipped, not an error", { skip: NO_RENDER }, async () => {
  const r = await R.renderApp("demo", { api: "http://127.0.0.1:9" });
  assert.equal(r.skipped, true);
  assert.match(r.error, /not answering/);
});

test("live render: token cookie sent, screenshot, text, page errors and failed loads", { skip: NO_RENDER }, async () => {
  const page = `<!doctype html><meta name=viewport content="width=device-width"><body><h1>Tip Calculator</h1><p id=o>...</p>
<script src="missing.js"></script>
<script>fetch("/api/hello").then((r) => r.json()).then((j) => { document.getElementById("o").textContent = "Server says " + j.hi; });
console.error("boom in console"); setTimeout(() => { throw new Error("late failure"); }, 10);</script>`;
  const s = await fakeServer(page);
  const rt = fs.mkdtempSync(path.join(os.tmpdir(), "apprender-rt-"));
  fs.writeFileSync(path.join(rt, "phone-api-token"), TOKEN + "\n");
  const keep = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = rt;
  try {
    const out = path.join(rt, "shot.png");
    const r = await R.renderApp("demo", { api: s.api, out });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.screenshot, out);
    assert.equal(fs.readFileSync(out).subarray(1, 4).toString(), "PNG");
    assert.match(r.text, /Tip Calculator/);
    assert.match(r.text, /Server says there/);   // the API call carried the token
    assert.ok(s.seen.some((x) => x.path === "/api/hello" && x.cookie.includes(TOKEN)));
    assert.ok(r.pageErrors.some((e) => /late failure/.test(e)), JSON.stringify(r.pageErrors));
    assert.ok(r.console.some((c) => c.level === "error" && /boom in console/.test(c.text)));
    assert.ok(r.failed.some((f) => /404 \/apps\/demo\/missing\.js/.test(f)), JSON.stringify(r.failed));
    assert.ok(r.ms < 15000);
    const unknown = await R.renderApp("nothere", { api: s.api });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /does not serve apps\/nothere/);
  } finally {
    if (keep === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = keep;
    s.close();
  }
  // no Chromium left behind from this test's profiles
  const left = spawnSync("pgrep", ["-f", "app-check\\."], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", "a headless Chromium is still running: " + left);
});
