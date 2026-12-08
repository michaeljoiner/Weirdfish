// Service mods (#280): a background program per mod, run while the mod is on and has the owner's OK, reached on
// /api/mod/<id>/..., stopped when the mod goes off, switched off after a crash loop. Uses the spawn backend (no systemd
// on the Mac); unitArgs is checked as the command systemd-run gets on the phone.
// node --test shell/test/modservice.test.mjs (temporary folders only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "modservice-test-"));
const DIR = path.join(tmp, "mods");
process.env.PHONE_MODS_DIR = DIR;
process.env.PHONE_MODS_STOCK_DIR = path.join(tmp, "phone");
process.env.PHONE_MODS_APPS_DIR = path.join(tmp, "phone", "apps");
process.env.PHONE_MODS_STATUS_FILE = path.join(tmp, "status.css");
// a short run dir: a Unix socket path is 104 bytes at most on macOS (the phone's is /run/user/1000)
const RUN = fs.mkdtempSync(path.join(os.platform() === "darwin" ? "/tmp" : os.tmpdir(), "msv-"));
process.env.PHONE_MODS_RUN_DIR = RUN;
process.env.PHONE_MODS_SERVICE_BACKEND = "spawn";
process.env.PHONE_MODS_SERVICE_RESTART_MS = "40";
process.env.PHONE_MODS_SERVICE_POLL_MS = "3600000";   // the test runs the fault check itself
fs.mkdirSync(path.join(tmp, "phone", "apps"), { recursive: true });

const M = await import("../mods.mjs");
const SV = await import("../modservice.mjs");
const events = [];
(await import("../util.mjs")).setBroadcast((ev) => events.push(ev));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const HELLO = `import http from "node:http";
import fs from "node:fs";
fs.rmSync(process.env.PHONE_MOD_SOCKET, { force: true });
http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ hi: process.env.PHONE_MOD_ID, method: req.method, url: req.url, body: b, token: req.headers["x-phone-token"] || null,
      data: fs.existsSync(process.env.PHONE_MOD_DATA) }));
  });
}).listen(process.env.PHONE_MOD_SOCKET);
`;

// A mod as POST /api/mods/service leaves it, then the owner's OK (what the sheet's tap records).
async function makeApproved(name, files, extra = {}) {
  const r = await M.makeService({ name, files, memoryMB: 64, cpuPercent: 50, ...extra });
  assert.ok(r.ok, r.error);
  assert.equal(r.needsOk, true, "a background part needs the owner's level 2 OK");
  assert.equal(r.okLevel, 2);
  assert.equal(r.mod.enabled, false, "saved off until the OK");
  const id = r.mod.id;
  const f = path.join(DIR, id, "manifest.json");
  const man = JSON.parse(fs.readFileSync(f, "utf8"));
  const m = { id, bundle: man.parts, css: "" };
  man.approved = { hash: M.contentHash(m), at: new Date().toISOString(), method: "tap" };
  man.enabled = true;
  fs.writeFileSync(f, JSON.stringify(man));
  M.load();
  await M.servicesSettled();
  return id;
}

// /api/mod/<id>/... the way server.mjs routes it
const srv = http.createServer((req, res) => { const url = new URL(req.url, "http://x"); M.serviceProxy(req, res, url.pathname, url); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

test("unitArgs: a user unit with the memory and CPU limits, restarted on failure", () => {
  const a = SV.unitArgs({ id: "x", dir: "/m/x/service", program: { cmd: "/usr/bin/node", args: ["main.mjs"] }, memoryMB: 64, cpuPercent: 50,
    env: { PHONE_MOD_ID: "x" } });
  const s = a.join(" ");
  assert.equal(a[0], "--user");
  for (const want of ["--unit phone-mod-x", "--collect", "-p MemoryMax=64M", "-p MemorySwapMax=0", "-p CPUQuota=50%", "-p Restart=on-failure", "-p OOMPolicy=stop", "--working-directory /m/x/service", "--setenv=PHONE_MOD_ID=x"])
    assert.ok(s.includes(want), want);
  assert.deepEqual(a.slice(-2), ["/usr/bin/node", "main.mjs"]);
});

test("make: checks the files and the program, saved off with the OK asked", async () => {
  assert.match((await M.makeService({ name: "x", files: {} })).error, /files is required/);
  assert.match((await M.makeService({ name: "x", files: { "../main.mjs": "1" } })).error, /not a plain file name/);
  assert.match((await M.makeService({ name: "x", files: { "lib.mjs": "export const a = 1;" } })).error, /the program is/);
  assert.match((await M.makeService({ name: "x", files: { "main.mjs": "export const = ;" } })).error, /does not parse/);
  const r = await M.makeService({ name: "Off one", files: { "main.mjs": HELLO }, memoryMB: 9999, cpuPercent: 1 });
  assert.ok(r.ok, r.error);
  assert.equal(r.mod.enabled, false);
  assert.equal(M.setEnabled(r.mod.id, true).code, "needs-ok");
  const m = JSON.parse(fs.readFileSync(path.join(DIR, r.mod.id, "manifest.json"), "utf8"));
  const sp = m.parts.find((p) => p.kind === "service");
  assert.equal(sp.memoryMB, SV.SERVICE_LIMITS.memoryMB, "out-of-range limits fall back to the defaults");
  assert.equal(sp.cpuPercent, SV.SERVICE_LIMITS.cpuPercent);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(r.mod.id).running, false, "no OK, not started");
  assert.equal((await fetch(`${base}/api/mod/${r.mod.id}/hi`)).status, 503);
  M.remove(r.mod.id);
});

test("an approved service runs, answers on /api/mod/<id>/..., freezes with the screen and stops when switched off", async () => {
  const id = await makeApproved("Hello service", { "main.mjs": HELLO });
  assert.equal(M.serviceStatus(id).running, true);
  const r = await fetch(`${base}/api/mod/${id}/hi?x=1`, { method: "POST", body: "ping", headers: { "X-Phone-Token": "secret", "Content-Type": "text/plain" } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual([j.hi, j.method, j.url, j.body, j.token, j.data], [id, "POST", "/hi?x=1", "ping", null, true], "the phone's token is not passed on");
  assert.equal((await fetch(`${base}/api/mod/nope/hi`)).status, 404);
  // the screen goes off: a service without run:background is paused, and goes on when the screen is back
  await M.serviceScreen("off");
  assert.equal(M.serviceStatus(id).frozen, true);
  await M.serviceScreen("on");
  assert.equal(M.serviceStatus(id).frozen, false);
  assert.equal((await fetch(`${base}/api/mod/${id}/again`)).status, 200);
  // the owner switches it off: stopped, its socket gone
  M.setEnabled(id, false);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, false);
  assert.equal(fs.existsSync(path.join(RUN, "phone-mods", id + ".sock")), false);
  assert.equal((await fetch(`${base}/api/mod/${id}/hi`)).status, 503);
  // the stock look stops it too
  M.setEnabled(id, true);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, true);
  M.setStock(true);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, false);
  M.setStock(false);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, true);
  M.remove(id);
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, false);
});

test("a script part reaches its own service (call-service), and the service's events reach only that mod", async () => {
  const s = await M.save({ name: "Counter", script: 'mod.on("service", (d) => mod.log(d));', targets: ["home"], enabled: false });
  assert.ok(s.ok, s.error);
  const r = await M.makeService({ id: s.mod.id, files: { "main.mjs": HELLO } });
  assert.ok(r.ok, r.error);
  const man = JSON.parse(fs.readFileSync(path.join(DIR, s.mod.id, "manifest.json"), "utf8"));
  assert.deepEqual(man.parts.map((p) => p.kind), ["script", "service"], "the script part is kept");
  man.approved = { hash: M.contentHash({ id: s.mod.id, bundle: man.parts, css: "" }), at: new Date().toISOString(), method: "tap" };
  man.enabled = true;
  fs.writeFileSync(path.join(DIR, s.mod.id, "manifest.json"), JSON.stringify(man));
  M.load();
  await M.servicesSettled();
  assert.equal(M.get(s.mod.id).mod.needsOk, false);
  const c = await M.bridge({ mod: s.mod.id, page: "home", do: "call-service", args: { path: "/count", body: { n: 1 } } });
  assert.ok(c.ok, c.error);
  assert.deepEqual([c.value.url, c.value.method, c.value.body], ["/count", "POST", '{"n":1}']);
  events.length = 0;
  assert.ok((await M.handle("/api/mods/service-event", "POST", { mod: s.mod.id, data: { n: 2 } })).ok);
  assert.deepEqual(events.filter((e) => e.type === "mod-service"), [{ type: "mod-service", id: s.mod.id, data: { n: 2 } }]);
  // a later save of the script keeps the background part (and asks the OK again: the code changed)
  const s2 = await M.save({ id: s.mod.id, script: 'mod.on("service", (d) => mod.log("got", d));' });
  assert.ok(s2.ok, s2.error);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(DIR, s.mod.id, "manifest.json"), "utf8")).parts.map((p) => p.kind), ["script", "service"]);
  M.remove(s.mod.id);
  await M.servicesSettled();
});

test("a crash loop switches the mod off with its reason", async () => {
  const id = await makeApproved("Crashy", { "main.mjs": "process.exit(3);\n" });
  assert.equal(M.serviceStatus(id).running, true);
  for (let i = 0; i < 50 && M.get(id).mod.enabled; i++) { await wait(60); await M.serviceCheck(); }
  const m = M.get(id).mod;
  assert.equal(m.enabled, false);
  assert.equal(m.suspended.reason, SV.REASONS.loop());
  await M.servicesSettled();
  assert.equal(M.serviceStatus(id).running, false);
  M.remove(id);
});

test("a server restart stops the units no mod wants any more and keeps the wanted ones", async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push(args.join(" "));
    if (args[1] === "list-units") return { ok: true, out: "phone-mod-old.service loaded active running Mod old\nphone-mod-keep.service loaded active running Mod keep\n" };
    if (args[1] === "show") return { ok: true, out: `ActiveState=active\nNRestarts=0\nResult=success\nLoadState=loaded\nDescription=Mod ${args[2].slice(9, -8)} (background part) v${args[2].includes("keep") ? "k" : "old"}\n` };
    return { ok: true, out: "" };
  };
  const dir = path.join(tmp, "keep-svc");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.mjs"), "1;\n");
  const mgr = SV.createManager({ backend: SV.systemdBackend({ exec }), runDir: RUN, api: "http://x", headerFile: "/h", dataDir: (id) => path.join(tmp, "data", id),
    onFault: () => assert.fail("no fault"), pollMs: 3600000 });
  await mgr.sync([{ id: "keep", dir, memoryMB: 64, cpuPercent: 20, background: true, key: "k" }]);
  assert.ok(calls.some((c) => c.includes("stop phone-mod-old.service")), "the leftover is stopped");
  assert.ok(!calls.some((c) => c.includes("stop phone-mod-keep.service")), "the wanted one is kept");
  assert.equal(mgr.status("keep").running, true);
  assert.ok(!calls.some((c) => c.startsWith("--user --unit phone-mod-keep")), "the same version is adopted, not started again");
  // a new version of a unit still running from before: stopped and started with the new code
  calls.length = 0;
  await mgr.sync([{ id: "keep", dir, memoryMB: 64, cpuPercent: 20, background: true, key: "k2" }]);
  assert.ok(calls.some((c) => c.includes("stop phone-mod-keep.service")));
  assert.ok(calls.some((c) => c.startsWith("--user --unit phone-mod-keep")));
  await mgr.stopAll();
});

test.after(async () => { await M.stopServices(); srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(RUN, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
