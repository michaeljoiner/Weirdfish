// Checks for shell/ai.mjs (AI switches and the data ledger, boards #42 and #43) in a scratch HOME.
// node --test shell/test/ai.test.mjs   (Mac or phone)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-test-"));
process.env.HOME = home;
fs.mkdirSync(path.join(home, ".local/share/phone"), { recursive: true });
const ai = await import("../ai.mjs");
const util = await import("../util.mjs");

const req = (ua, method = "GET") => ({ method, headers: { "user-agent": ua } });
const TOOLS = "phone-tools-mcp/1.0.0";
const url = (q = "") => new URL("http://localhost/x" + q);

test("every feature is on until switched off, and the switch is saved", async () => {
  ai._reset(); delete util.settings.ai;
  assert.deepEqual(ai.features(), { agents: true, assistant: true, phoneUse: true, context: true });
  const r = await ai.handle("/api/ai", "POST", { assistant: false });
  assert.equal(r.ok, true);
  assert.equal(r.features.assistant, false);
  assert.equal(ai.on("assistant"), false);
  assert.equal(ai.on("agents"), true);
  await new Promise((res) => setTimeout(res, 50));
  const saved = JSON.parse(fs.readFileSync(path.join(home, ".local/share/phone/settings.json"), "utf8"));
  assert.equal(saved.ai.assistant, false);
  await ai.handle("/api/ai", "POST", { assistant: true });
  assert.equal(ai.on("assistant"), true);
});

test("a POST without a known boolean changes nothing", async () => {
  delete util.settings.ai;
  for (const b of [{}, { agents: "no" }, { nope: false }, null]) {
    const r = await ai.handle("/api/ai", "POST", b);
    assert.equal(r.ok, false);
  }
  assert.equal(ai.on("agents"), true);
});

test("the off text names the feature and where to turn it on", () => {
  assert.match(ai.offText("agents"), /^Agents is off\. .*Settings, About, AI features/);   // the app (#259)
  assert.match(ai.offText("assistant"), /^Agent by voice is off/);
});

test("ledger: newest first, capped, previews shortened, unknown features dropped, cleared", async () => {
  ai._reset();
  ai.record({ feature: "assistant", service: "OpenCode Go, x", what: "first", why: "a" });
  ai.record({ feature: "agents", service: "Claude Code", what: "second", why: "b" });
  ai.record({ feature: "bogus", what: "nope" });
  let l = await ai.handle("/api/ai/ledger", "GET");
  assert.deepEqual(l.items.map((e) => e.what), ["second", "first"]);
  assert.ok(l.items.every((e) => typeof e.t === "number"));
  for (let i = 0; i < ai.LEDGER_MAX + 20; i++) ai.record({ feature: "agents", what: "n" + i });
  l = await ai.handle("/api/ai/ledger", "GET");
  assert.equal(l.items.length, ai.LEDGER_MAX);
  assert.equal(l.items[0].what, "n" + (ai.LEDGER_MAX + 19));
  const long = "word ".repeat(100);
  assert.ok(ai.preview(long).length <= 160);
  assert.ok(ai.preview(long).endsWith("…"));
  assert.equal(ai.preview("  a \n b  "), "a b");
  assert.deepEqual(await ai.handle("/api/ai/ledger/clear", "POST", {}), { ok: true });
  assert.equal((await ai.handle("/api/ai/ledger", "GET")).items.length, 0);
});

test("phone data an agent's tools read is recorded once per 20 s, other callers never", async () => {
  ai._reset();
  ai.noteRequest(req("Mozilla/5.0"), "/api/notifications", url());          // the shell's own page
  ai.noteRequest(req(TOOLS), "/api/notifications", url());
  ai.noteRequest(req(TOOLS), "/api/notifications", url());                 // the same within 20 s
  ai.noteRequest(req(TOOLS, "POST"), "/api/notifications", url());         // not a read
  ai.noteRequest(req(TOOLS), "/api/notes/search", url());
  ai.noteRequest(req(TOOLS), "/api/location/here", url());
  ai.noteRequest(req(TOOLS), "/api/agent-use/screen", url("?shot=1"));
  ai.noteRequest(req(TOOLS), "/api/alarms", url());                        // not personal data in this list
  const l = (await ai.handle("/api/ai/ledger", "GET")).items;
  assert.deepEqual(l.map((e) => e.what).reverse(), ["Your notifications", "Your notes", "Your location", "A screenshot and the words on your screen"]);
  assert.equal(l[0].feature, "phoneUse");
  assert.equal(l[3].feature, "agents");
});

test("phone use off refuses the screen and the finger, not the owner's Stop or the log", async () => {
  await ai.handle("/api/ai", "POST", { phoneUse: false });
  for (const p of ["/api/agent-use/screen", "/api/agent-use/act", "/api/agent-use/browser"]) assert.equal(ai.refusesPhoneUse(req("x"), p), true, p);
  for (const p of ["/api/agent-use/stop", "/api/agent-use/log", "/api/agent-use/state", "/api/agent-use/end"]) assert.equal(ai.refusesPhoneUse(req(TOOLS), p), false, p);
  assert.equal(ai.refusesPhoneUse(req(TOOLS, "POST"), "/api/screenshot"), true);
  assert.equal(ai.refusesPhoneUse(req("Mozilla/5.0", "POST"), "/api/screenshot"), false);   // the owner's own screenshot
  await ai.handle("/api/ai", "POST", { phoneUse: true });
  assert.equal(ai.refusesPhoneUse(req("x"), "/api/agent-use/act"), false);
});

test("GET /api/ai reports the ledger count and its oldest entry", async () => {
  ai._reset();
  ai.record({ feature: "agents", what: "a" });
  ai.record({ feature: "agents", what: "b" });
  const r = await ai.handle("/api/ai", "GET");
  assert.equal(r.ledger.count, 2);
  assert.equal(typeof r.ledger.since, "number");
  assert.ok(r.labels.agents);
});
