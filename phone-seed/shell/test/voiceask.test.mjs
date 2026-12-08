// agents.mjs voiceAsk against a fake OpenCode server: a failure comes back with a code at once (board #141 item 4).
// Silence past the first-event deadline is a timeout, an auth or offline retry ends the turn at once, other retries
// are reported and wait, a slow but live answer is not cut, and a phone without opencode says not-installed.
// Run: node phone-seed/shell/test/voiceask.test.mjs   (no phone needed)

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-voiceask-test-"));
process.env.HOME = home;
process.env.PHONE_NO_OCSERVE = "1";
// which("opencode") must find one: an empty executable on PATH
const bin = path.join(home, ".local", "bin");   // ENV.PATH has $HOME/.local/bin
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

// the fake server: health, sessions, an event stream the scenario writes to
let busy = true, lastMsgs = [];   // /session/status lists s1 while busy; /session/s1/message answers lastMsgs
let streams = new Set(), aborted = 0, onPrompt = () => {}, abortedIds = [], prompts = 0;
const send = (o) => { for (const s of streams) s.write(`data: ${JSON.stringify(o)}\n\n`); };
let lastPromptBody = null;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": hi\n\n");
    streams.add(res); req.on("close", () => streams.delete(res));
    return;
  }
  let body = ""; req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (u.pathname === "/session" && req.method === "POST") { res.end(JSON.stringify({ id: "s1" })); return; }
    if (u.pathname === "/session/s1/abort") { aborted++; abortedIds.push("s1"); res.end("true"); return; }
    if (/^\/session\/[\w-]+\/abort$/.test(u.pathname)) { abortedIds.push(u.pathname.split("/")[2]); res.end("true"); return; }
    if (u.pathname === "/session/status") {
      // OpenCode /session/status is per-directory: s1 only appears when ?directory=... points to the voice agent dir.
      const dir = u.searchParams.get("directory") || "";
      const isVoiceDir = dir.endsWith("/assistant/agent");
      res.end(JSON.stringify(isVoiceDir ? { ...(busy ? { s1: { type: "busy" } } : {}) } : { chat7: { type: "busy" }, chat8: { type: "retry" } }));
      return;
    }
    if (u.pathname === "/session/s1/prompt_async") { prompts++; try { lastPromptBody = JSON.parse(body); } catch { lastPromptBody = null; } res.writeHead(204); res.end(); setTimeout(() => onPrompt(), 20); return; }
    if (u.pathname === "/session/s1/message") { res.end(JSON.stringify(lastMsgs)); return; }
    res.end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.PHONE_OCSERVE_PORT = String(server.address().port);

const A = await import("../agents.mjs");
const U = await import("../util.mjs");

const part = (p) => send({ type: "message.part.updated", properties: { part: { sessionID: "s1", ...p } } });
const delta = (partID, d) => send({ type: "message.part.delta", properties: { sessionID: "s1", partID, field: "text", delta: d } });
const status = (st) => send({ type: "session.status", properties: { sessionID: "s1", status: st } });
const idle = () => status({ type: "idle" });
const later = (ms, f) => setTimeout(f, ms);

let passed = 0, failed = 0;
async function test(name, fn) {
  aborted = 0; onPrompt = () => {};
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 8).join(" ")}`); }
}
const ask = (extra = {}) => A.voiceAsk({ text: "what time is it", session: "s1", firstMs: 400, ...extra });

await test("an answer streams through", async () => {
  onPrompt = () => { part({ id: "p1", type: "text" }); delta("p1", "It's 5 PM."); later(30, idle); };
  let got = "";
  const r = await ask({ onText: (d) => { got += d; } });
  assert.equal(r.ok, true, r.error);
  assert.equal(got, "It's 5 PM.");
});

await test("silence past the first-event deadline: timeout, and the session is aborted", async () => {
  const t0 = Date.now();
  const r = await ask();
  assert.equal(r.ok, false);
  assert.equal(r.code, "timeout");
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(aborted, 1);
});

await test("an offline retry ends the turn at once", async () => {
  onPrompt = () => status({ type: "retry", attempt: 1, message: "fetch failed", next: Date.now() + 2000 });
  const t0 = Date.now(), seen = [];
  const r = await A.voiceAsk({ text: "x", session: "s1", firstMs: 5000, onStatus: (s) => seen.push(s) });
  assert.equal(r.code, "offline");
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  assert.equal(seen.length, 1);
});

await test("an expired key's retry is auth", async () => {
  onPrompt = () => status({ type: "retry", attempt: 1, message: "401 Unauthorized: token expired", next: 0 });
  const r = await A.voiceAsk({ text: "x", session: "s1", firstMs: 5000 });
  assert.equal(r.code, "auth");
});

await test("an overload retry is reported and waits; silence after it is a timeout", async () => {
  onPrompt = () => status({ type: "retry", attempt: 1, message: "Provider is overloaded", next: 0 });
  const seen = [];
  const r = await ask({ onStatus: (s) => seen.push(s) });
  assert.equal(r.code, "timeout");
  assert.deepEqual(seen.map((s) => s.retry), [1]);
});

await test("an overload retry, then the answer: ok", async () => {
  onPrompt = () => { status({ type: "retry", attempt: 1, message: "rate limited (429)", next: 0 }); later(150, () => { part({ id: "p2", type: "text" }); delta("p2", "Fine."); later(20, idle); }); };
  const r = await ask();
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "Fine.");
});

await test("slow but alive (reasoning, then a tool, then text past the deadline): not cut", async () => {
  onPrompt = () => {
    part({ id: "r1", type: "reasoning" });
    later(300, () => part({ id: "t1", type: "tool", tool: "websearch", callID: "c1", state: { status: "running" } }));
    later(700, () => { part({ id: "p3", type: "text" }); delta("p3", "Sunny."); later(20, idle); });
  };
  const r = await ask({ firstMs: 200 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "Sunny.");
});

await test("a step-start alone is not a sign of life", async () => {
  onPrompt = () => part({ id: "s0", type: "step-start" });
  const r = await ask();
  assert.equal(r.code, "timeout");
});

await test("a model error says its kind", async () => {
  onPrompt = () => send({ type: "session.error", properties: { sessionID: "s1", error: { data: { message: "getaddrinfo ENOTFOUND api.example" } } } });
  const r = await ask();
  assert.equal(r.code, "offline");
});

await test("AI_LoadAPIKeyError / missing API key classifies as auth, not generic exit (#47)", async () => {
  const msg = "AI_LoadAPIKeyError: OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.";
  assert.equal(A.classifyError("opencode", msg), "auth");
  onPrompt = () => send({ type: "message.updated", properties: { info: { sessionID: "s1", role: "assistant", error: { data: { message: msg } } } } });
  const r = await ask();
  assert.equal(r.ok, false);
  assert.equal(r.code, "auth");
});

await test("signed-out OpenCode Free sends saved free model, omits agent:voice (uses default agent + inline instructions), and omits opencode-go from voice opencode.json (#47)", async () => {
  A.saveDefault("opencode", "opencode/deepseek-v4.1-flash-free", null);
  lastPromptBody = null;
  onPrompt = () => { part({ id: "pf1", type: "text" }); delta("pf1", "Paris."); later(20, idle); };
  const fakeAgents = [{ id: "opencode", installed: true, loggedIn: false, goLoggedIn: false, free: true }];
  try {
    const r = await ask({ session: null, agents: fakeAgents });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, "Paris.");
    assert.deepEqual(lastPromptBody?.model, { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" });
    assert.equal(lastPromptBody?.agent, undefined, "free model uses OpenCode default agent, not custom voice agent");
    assert.match(lastPromptBody?.parts?.[0]?.text || "", /^\[Voice instructions:/, "first turn prepends voice instructions");
    const cfg = JSON.parse(fs.readFileSync(path.join(home, ".local/share/phone/assistant/agent/opencode.json"), "utf8"));
    assert.equal(cfg.provider, undefined, "opencode-go provider omitted when signed out");
  } finally {
    A.saveDefault("opencode", null, null);
  }
});

await test("a dropped event stream reconnects and the turn goes on (#37: runs never stop halfway)", async () => {
  const drop = () => { for (const s of streams) s.end(); };
  onPrompt = () => {
    part({ id: "r5", type: "reasoning" }); part({ id: "p5", type: "text" }); delta("p5", "Opening Settings. ");
    later(50, drop);
    later(1600, () => { delta("p5", "Wi-Fi is Home."); later(20, idle); });
  };
  const r = await ask({ firstMs: 5000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "Opening Settings. Wi-Fi is Home.");
  assert.ok(r.trace.some((t) => t.ev === "reconnect"), "a reconnect is in the trace");
});

await test("a turn that ended while the stream was down: ok, with its final text", async () => {
  const drop = () => { for (const s of streams) s.end(); };
  onPrompt = () => {
    part({ id: "r6", type: "reasoning" }); part({ id: "p6", type: "text" }); delta("p6", "Done");
    later(50, () => { busy = false; lastMsgs = [{ info: { role: "assistant", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done, the alarm is set." }] }]; drop(); });
  };
  let got = "";
  try {
    const r = await ask({ firstMs: 5000, onText: (d) => { got += d; } });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, "Done, the alarm is set.");
    assert.equal(got, "Done, the alarm is set.");
  } finally { busy = true; lastMsgs = []; }
});

await test("the owner's stop is stopped, not a failure to say", async () => {
  const p = ask({ firstMs: 5000 });
  setTimeout(() => p.abort(), 100);
  const r = await p;
  assert.equal(r.stopped, true);
  assert.equal(r.code, "stopped");
});

await test("an abort before the prompt is posted: stopped, and nothing is asked (board #140 item 5)", async () => {
  const before = prompts;
  const p = ask({ firstMs: 5000 });
  p.abort();                                     // at once: the server check and the event stream are still to come
  const r = await p;
  assert.equal(r.stopped, true);
  assert.equal(r.code, "stopped");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(prompts, before, "no prompt was posted");
});

await test("the hard cap is a timeout, not a silent stop", async () => {
  onPrompt = () => part({ id: "r2", type: "reasoning" });
  const r = await ask({ timeoutMs: 300, firstMs: 5000 });
  assert.equal(r.code, "timeout");
  assert.equal(!!r.stopped, false);
});

await test("abortOpencode: the stopped turn's own session only; without one, never the voice brain's (board #140 item 4)", async () => {
  await new Promise((r) => setTimeout(r, 150));     // the earlier cases' own aborts land first
  abortedIds = [];
  const one = await A.abortOpencode("chat7"); assert.deepEqual(one, ["chat7"], JSON.stringify(one));
  assert.deepEqual(abortedIds, ["chat7"]);
  abortedIds = [];
  const ids = await A.abortOpencode();         // s1 is a voice session (voiceAsk used it above)
  assert.deepEqual(ids.sort(), ["chat7", "chat8"]);
  assert.ok(!abortedIds.includes("s1"), JSON.stringify(abortedIds));
  assert.deepEqual(await A.abortOpencode("bad id/../x"), []);
});

await test("ocBusyCount: counts busy sessions in both default and voice directories (#291)", async () => {
  busy = true;
  assert.equal(await A.ocBusyCount(1500), 3, "chat7 + chat8 (default) + s1 (voice dir)");
  busy = false;
  assert.equal(await A.ocBusyCount(1500), 2, "chat7 + chat8 only when voice dir is idle");
  busy = true;
});

await test("/api/agents/unload refuses to unload when any session is busy (#292)", async () => {
  busy = true;
  const r = await A.handle("/api/agents/unload", "POST", {});
  assert.equal(r.ok, true);
  assert.equal(r.unloaded, false);
});

await test("voiceRetry: a spent free tier is fatal (quota), with the wait to the next try", () => {
  const next = Date.now() + 30 * 60000;
  const r = A.voiceRetry({ type: "retry", message: "Free usage exceeded, subscribe to Go", action: { reason: "free_tier_limit" }, next });
  assert.equal(r.code, "quota");
  assert.equal(r.fatal, true);
  assert.ok(r.waitMs > 29 * 60000);
  assert.equal(A.classifyError("opencode", "AI_APICallError: Free usage limit reached"), "quota");
  assert.equal(A.voiceRetry({ type: "retry", message: "Too many requests (429)" }).fatal, false);
});
await test("voiceRetry: only retry statuses, auth and offline are fatal", () => {
  assert.equal(A.voiceRetry({ type: "busy" }), null);
  assert.equal(A.voiceRetry({ type: "retry", message: "ECONNREFUSED" }).fatal, true);
  assert.equal(A.voiceRetry({ type: "retry", message: "Too many requests" }).fatal, false);
});

await test("no opencode on the phone: not-installed", async () => {
  const keep = U.ENV.PATH;
  U.ENV.PATH = "/nonexistent";
  A.invalidateStatus();
  try { const r = await ask(); assert.equal(r.code, "not-installed"); }
  finally { U.ENV.PATH = keep; A.invalidateStatus(); }
});

await test("voiceRoutePlan: OpenCode-first when Go signed in, automatic fallback when Go signed out (#39)", () => {
  const ocGo = { id: "opencode", installed: true, loggedIn: true, goLoggedIn: true, free: true };
  const ocFree = { id: "opencode", installed: true, loggedIn: false, goLoggedIn: false, free: true };
  const claudeIn = { id: "claude", installed: true, loggedIn: true };
  const orIn = { id: "openrouter", installed: true, loggedIn: true };
  const gemIn = { id: "antigravity", installed: true, loggedIn: true };

  // Go signed in -> OpenCode primary, signed-in Claude fallback
  const p1 = A.voiceRoutePlan([ocGo, claudeIn], { preferred: "claude" });
  assert.equal(p1.primary.id, "opencode");
  assert.equal(p1.fallback.id, "claude");

  // Go NOT signed in, Claude signed in -> routes to signed-in Claude, OpenCode free secondary fallback
  const p2 = A.voiceRoutePlan([ocFree, claudeIn], { preferred: "claude" });
  assert.equal(p2.primary.id, "claude");
  assert.equal(p2.fallback.id, "opencode");

  // Go NOT signed in, OpenRouter signed in -> routes to OpenRouter on resident opencode runner
  const p3 = A.voiceRoutePlan([ocFree, orIn, gemIn], { preferred: null });
  assert.equal(p3.primary.id, "openrouter");
  assert.equal(p3.primary.runner, "opencode");
  assert.equal(p3.fallback.id, "antigravity");

  // Signed out everywhere -> OpenCode free tier
  const p4 = A.voiceRoutePlan([ocFree, { id: "claude", installed: true, loggedIn: false }]);
  assert.equal(p4.primary.id, "opencode");
  assert.equal(p4.fallback, null);
});

await test("voiceAsk: OpenCode quota hit automatically falls back to signed-in Claude CLI and normalizes MCP tools (#39)", async () => {
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"cl-ses-1"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__phone__open_url","input":{"url":"https://m.youtube.com"}},{"type":"text","text":"Opening YouTube on Claude."}]}}'
exit 0
`, { mode: 0o755 });
  const toolsSeen = [];
  const statuses = [];
  onPrompt = () => status({ type: "retry", attempt: 1, message: "Free usage limit reached", action: { reason: "free_tier_limit" }, next: 0 });
  const fakeAgents = [
    { id: "opencode", installed: true, loggedIn: true, goLoggedIn: true, free: true },
    { id: "claude", installed: true, loggedIn: true },
  ];
  const r = await A.voiceAsk({
    text: "open YouTube", session: "s1", firstMs: 5000, agents: fakeAgents, preferred: "claude",
    onTool: (n) => toolsSeen.push(n),
    onStatus: (s) => statuses.push(s),
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.provider, "claude");
  assert.equal(r.fallbackFrom, "opencode");
  assert.equal(r.session, "claude:cl-ses-1");
  assert.match(r.text, /Opening YouTube on Claude/);
  assert.deepEqual(toolsSeen, ["phone_open_url"]);
  assert.ok(statuses.some((s) => s.fallback === "claude" && s.from === "opencode"));
});

await test("voiceAsk: OpenCode Go signed out routes directly to signed-in OpenRouter on resident server (#39)", async () => {
  A.saveDefault("openrouter", "openrouter/anthropic/claude-haiku-5", null);
  lastPromptBody = null;
  onPrompt = () => { part({ id: "por", type: "text" }); delta("por", "Hello from OpenRouter."); later(20, idle); };
  const fakeAgents = [
    { id: "opencode", installed: true, loggedIn: false, goLoggedIn: false, free: true },
    { id: "openrouter", installed: true, loggedIn: true },
  ];
  const r = await A.voiceAsk({ text: "hi", session: "s1", firstMs: 5000, agents: fakeAgents });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.provider, "openrouter");
  assert.equal(r.text, "Hello from OpenRouter.");
  assert.equal(lastPromptBody?.model?.providerID, "openrouter");
  assert.equal(lastPromptBody?.model?.modelID, "anthropic/claude-haiku-5");
});

await test("recycleDecision: recycles dirty OpenCode after 90 s idle only when nothing is busy or frozen (#39 P1)", () => {
  assert.equal(A.RECYCLE_IDLE_MS, 90000);
  assert.equal(A.recycleDecision({ dirty: false, idleMs: 200000 }), false);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 200000, frozen: true }), false);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 200000, recycling: true }), false);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 30000 }), 60000);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 100000, busy: 1 }), 30000);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 100000, busy: null }), 30000);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 100000, compacting: 1 }), 30000);
  assert.equal(A.recycleDecision({ dirty: true, idleMs: 100000, busy: 0, compacting: 0 }), true);
});

for (const s of streams) s.end();
server.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
