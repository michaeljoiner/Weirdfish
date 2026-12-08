// #80: the server's calls to its own API (ask.mjs, assistant.mjs, runs.mjs use selfapi.mjs) end on a route that
// never answers, instead of leaving the assistant "thinking" for good. node --test shell/test/selfapi.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "selfapi-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const { selfApi, apiTimeout, API_TIMEOUT_MS, API_SLOW_TIMEOUT_MS } = await import("../selfapi.mjs");

const hung = [];
const server = http.createServer((req, res) => {
  if (req.url === "/api/hang") { hung.push(res); return; }                       // never answers
  if (req.url === "/api/slowbody") { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); hung.push(res); return; }
  let b = ""; req.on("data", (d) => { b += d; });
  req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, method: req.method, body: b ? JSON.parse(b) : null })); });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;
test.after(() => { for (const r of hung) r.destroy(); server.close(); });

test("GET and POST answer as before", async () => {
  assert.deepEqual(await selfApi(BASE, "/api/x"), { ok: true, method: "GET", body: null });
  assert.deepEqual(await selfApi(BASE, "/api/x", { a: 1 }), { ok: true, method: "POST", body: { a: 1 } });
});

test("a route that never answers ends in null at the timeout", async () => {
  const t0 = Date.now();
  assert.equal(await selfApi(BASE, "/api/hang", undefined, 300), null);
  assert.ok(Date.now() - t0 < 3000);
});

test("a body that stops halfway ends in null too", async () => {
  assert.equal(await selfApi(BASE, "/api/slowbody", { x: 1 }, 300), null);
});

test("undo and asks get the long cap, everything else the short one", () => {
  for (const p of ["/api/undo", "/api/ask", "/api/assistant/ask", "/api/ask/stop"]) assert.equal(apiTimeout(p), API_SLOW_TIMEOUT_MS, p);
  for (const p of ["/api/assistant/start", "/api/askew", "/api/chat", "/api/threads/1", "/api/undone"]) assert.equal(apiTimeout(p), API_TIMEOUT_MS, p);
});

test("ask, assistant and runs use it", () => {
  for (const f of ["ask.mjs", "assistant.mjs", "runs.mjs"]) {
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.match(s, /function api\(p, body\) \{ return selfApi\(BASE, p, body\); \}/, f);
    assert.doesNotMatch(s, /fetch\(BASE \+ p, opt\)/, `${f}: no untimed self fetch`);
  }
});
