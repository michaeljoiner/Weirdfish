// The Phone app is the SIM's dialer (owner 2026-11-27): a dial with no provider named goes over the mobile network and
// never falls back to Google Voice or another calling app; a provider named (Recents calling back a Voice call) is used.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "calls-dial-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = path.join(home, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR);
const calls = await import("../calls.mjs");
test.after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });   // calls.mjs keeps timers open

test("no SIM: the Phone app's dial is refused with the reason, even with another app that can dial", async () => {
  await calls.handle("/api/calls/provider/register", "POST", { provider: "test", label: "Test Voice", canDial: true });
  const r = await calls.handle("/api/calls/dial", "POST", { number: "5550103030" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "no-mobile");
  assert.match(r.error, /No SIM card/);
});

test("a provider named by the caller is used (calling back a Voice call from Recents)", async () => {
  const r = await calls.handle("/api/calls/dial", "POST", { number: "5550103030", provider: "test" });
  assert.equal(r.ok, true);
  await calls.handle("/api/calls/provider/unregister", "POST", { provider: "test" });
});

test("a named provider that can't dial is refused, not swapped for another", async () => {
  await calls.handle("/api/calls/provider/register", "POST", { provider: "quiet", label: "Quiet", canDial: false });
  const r = await calls.handle("/api/calls/dial", "POST", { number: "5550103030", provider: "quiet" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "provider");
  await calls.handle("/api/calls/provider/unregister", "POST", { provider: "quiet" });
});
