// Plain-node checks for the pure parts of agents.mjs and threads.mjs.
// Run: node phone-seed/shell/test/agents.test.mjs   (no framework, no phone needed)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// util.mjs creates ~/.local/share/phone on import: point HOME at a scratch dir first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-agents-test-"));
process.env.HOME = home;
process.env.PHONE_NO_OCSERVE = "1";   // no resident OpenCode server from a test
const A = await import("../agents.mjs");
const T = await import("../threads.mjs");

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n")[0]}`); }
}
const th = (agent, extra = {}) => ({ agent, model: null, effort: null, title: "New chat", native: { session: null }, ...extra });
const has = (argv, ...seq) => { const i = argv.indexOf(seq[0]); return i >= 0 && seq.every((s, k) => argv[i + k] === s); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- argv ------------------------------------------------------------------

test("claude first turn: --session-id with a generated uuid, partial messages, no continue", () => {
  const r = A.buildArgs(th("claude"), "hi");
  assert.match(r.session, UUID);
  assert.ok(has(r.argv, "--session-id", r.session));
  assert.ok(r.argv.includes("--include-partial-messages"));
  assert.ok(!r.argv.includes("--resume") && !r.argv.includes("--continue") && !r.argv.includes("-c"));
  assert.ok(!r.argv.includes("--model") && !r.argv.includes("--effort"));
  assert.equal(r.argv[1], "hi");
});
test("claude later turn: --resume with the saved id", () => {
  const r = A.buildArgs(th("claude", { native: { session: "abc", started: true }, model: "opus", effort: "high" }), "again");
  assert.equal(r.session, null);
  assert.ok(has(r.argv, "--resume", "abc"));
  assert.ok(has(r.argv, "--model", "opus") && has(r.argv, "--effort", "high"));
  assert.ok(!r.argv.includes("--session-id"));
});
test("claude retry of a first turn that never started reuses --session-id", () => {
  const r = A.buildArgs(th("claude", { native: { session: "abc", started: false } }), "x");
  assert.ok(has(r.argv, "--session-id", "abc"));
});
test("opencode first turn: --title, no session, no -c; Go default model only when signed in", () => {
  const r = A.buildArgs(th("opencode"), "build a thing", { goLoggedIn: true });
  assert.ok(r.argv.includes("--title=build a thing"));
  assert.ok(has(r.argv, "-m", "opencode-go/kimi-k3"));
  assert.ok(!r.argv.includes("-c") && !r.argv.includes("-s"));
  assert.equal(r.argv.at(-1), "build a thing");
  assert.ok(!A.buildArgs(th("opencode"), "x", { goLoggedIn: false }).argv.includes("-m"));
});
test("openrouter runs on opencode: same argv shape, its own default model, never the Go model", () => {
  assert.equal(A.runnerOf("openrouter"), "opencode");
  assert.equal(A.runnerOf("claude"), "claude");
  assert.equal(A.canonical("gemini"), "antigravity");
  const r = A.buildArgs(th("openrouter"), "plan my day", { goLoggedIn: true, defaultModel: "openrouter/anthropic/claude-sonnet-5" });
  assert.equal(r.argv[0], "run");
  assert.ok(has(r.argv, "-m", "openrouter/anthropic/claude-sonnet-5"));
  assert.ok(!r.argv.includes("opencode-go/kimi-k3"));
  const chosen = A.buildArgs(th("openrouter", { model: "openrouter/openai/gpt-5.2", native: { session: "ses_9" } }), "x", { defaultModel: "openrouter/a/b" });
  assert.ok(has(chosen.argv, "-m", "openrouter/openai/gpt-5.2") && has(chosen.argv, "-s", "ses_9"));
  assert.ok(typeof A.makeMapper("openrouter").map === "function");
});
test("openrouter default model: Sonnet, then Opus, GPT, Gemini Pro, else the first", () => {
  assert.equal(A.pickOpenrouterDefault(["openrouter/x/y", "openrouter/anthropic/claude-sonnet-4.5", "openrouter/anthropic/claude-sonnet-5"]), "openrouter/anthropic/claude-sonnet-5");
  assert.equal(A.pickOpenrouterDefault(["openrouter/openai/gpt-5-mini", "openrouter/openai/gpt-5.2", "openrouter/x/y"]), "openrouter/openai/gpt-5.2");
  assert.equal(A.pickOpenrouterDefault(["openrouter/x/y"]), "openrouter/x/y");
  assert.equal(A.pickOpenrouterDefault([]), null);
});
test("opencode later turn: -s id, chosen model and variant, never -c", () => {
  const r = A.buildArgs(th("opencode", { native: { session: "ses_1" }, model: "opencode-go/glm-5.3", effort: "max" }), "more", { goLoggedIn: true });
  assert.ok(has(r.argv, "-s", "ses_1"));
  assert.ok(has(r.argv, "-m", "opencode-go/glm-5.3") && has(r.argv, "--variant", "max"));
  assert.ok(!r.argv.includes("-c") && !r.argv.some((x) => x.startsWith("--title")));
});
test("effort: the model's nearest real level; minimal on haiku is low", () => {
  const haiku = ["low", "medium", "high", "xhigh", "max"];
  assert.equal(A.pickEffort("minimal", haiku), "low");
  assert.equal(A.pickEffort("high", haiku), "high");
  assert.equal(A.pickEffort("minimal", ["max"]), "max");
  assert.equal(A.pickEffort("minimal", ["none", "low", "high"]), "low");     // none (thinking off) only when asked for
  assert.equal(A.pickEffort("none", ["none", "low"]), "none");
  assert.equal(A.pickEffort("medium", ["low", "high", "max"]), "low");       // a tie goes to the lower level
  assert.equal(A.pickEffort("minimal", []), null);                          // a model without levels gets no variant
  assert.equal(A.pickEffort("minimal", null), "minimal");                   // unknown model: passed as saved
  assert.equal(A.pickEffort(null, haiku), null);
});
test("opencode turn: the saved effort is mapped to the model's levels", () => {
  const r = A.buildArgs(th("opencode", { model: "opencode-go/claude-haiku-5-5", effort: "minimal" }), "x", { goLoggedIn: true, efforts: ["low", "medium", "high", "xhigh", "max"] });
  assert.ok(has(r.argv, "--variant", "low"));
  const n = A.buildArgs(th("opencode", { model: "opencode-go/mimo-v2.6-flash", effort: "minimal" }), "x", { efforts: [] });
  assert.ok(!n.argv.includes("--variant"));
  const a = A.buildArgs(th("opencode", { effort: "minimal" }), "x", { attach: "http://127.0.0.1:4097" });
  assert.ok(has(a.argv, "--attach", "http://127.0.0.1:4097"));
});
const D = await import("../dictation.mjs");
test("dictation: audio_ctx floor for short clips, the helper's own size for long ones", () => {
  assert.equal(D.audioCtx(16000 * 2), 384);      // 2 s: the helper would pick 164
  assert.equal(D.audioCtx(16000 * 6), 384);
  assert.equal(D.audioCtx(16000 * 8), 0);        // 8 s: 464 from the helper
});
test("voice brain: one planner with tools, no handoff word, haiku by default", () => {
  assert.ok(!/HANDOFF/.test(A.VOICE_PROMPT));
  assert.ok(/phone_task/.test(A.VOICE_PROMPT) && /\[Task result\]/.test(A.VOICE_PROMPT));
  assert.equal(A.voiceModelId(null, true), "opencode-go/claude-haiku-5-5");
  assert.equal(A.voiceModelId("opencode-go/gpt-5.6-luna", true), "opencode-go/gpt-5.6-luna");
  assert.equal(A.voiceModelId("bad model", true), "opencode-go/claude-haiku-5-5");
  // no OpenCode Go sign-in: opencode-go/* models are never sent; with no saved model or catalog, null
  assert.equal(A.voiceModelId(null, false), null);
  assert.equal(A.voiceModelId("opencode-go/gpt-5.6-luna", false), null);
  assert.equal(A.voiceModelId("opencode/some-free-model", false), "opencode/some-free-model");
  assert.ok(A.voiceConfig(true).provider?.["opencode-go"], "Go signed in includes opencode-go provider variants");
  assert.equal(A.voiceConfig(false).provider, undefined, "Go signed out omits opencode-go provider (#47)");
});
test("codex: exec first, exec resume <id> later, never --last", () => {
  const a = A.buildArgs(th("codex"), "p").argv;
  assert.deepEqual(a.slice(0, 2), ["exec", "--json"]);
  assert.ok(!a.includes("resume") && !a.includes("--last"));
  const b = A.buildArgs(th("codex", { native: { session: "tid" }, model: "gpt-x" }), "p").argv;
  assert.deepEqual(b.slice(0, 3), ["exec", "resume", "--json"]);
  assert.ok(has(b, "-m", "gpt-x"));
  assert.deepEqual(b.slice(-3), ["--", "tid", "p"]);
  assert.ok(!b.includes("--last"));
});
test("antigravity: --conversation with an id, --continue only after a started turn without one", () => {
  assert.ok(has(A.buildArgs(th("antigravity", { native: { session: "c1", started: true } }), "p").argv, "--conversation", "c1"));
  assert.ok(!A.buildArgs(th("antigravity", { native: { session: "c1", started: true } }), "p").argv.includes("--continue"));
  assert.ok(A.buildArgs(th("antigravity", { native: { session: null, started: true } }), "p").argv.includes("--continue"));
  const first = A.buildArgs(th("antigravity", { model: "m", effort: "low" }), "p").argv;
  assert.ok(!first.includes("--continue") && !first.includes("--conversation"));
  assert.ok(has(first, "--model", "m") && has(first, "--effort", "low"));
});
test("model strings are validated before argv", () => {
  const bad = A.buildArgs(th("claude", { model: "x; rm -rf /", effort: "--evil" }), "p").argv;
  assert.ok(!bad.includes("--model") && !bad.includes("--effort"));
  assert.ok(!A.buildArgs(th("codex", { model: "-m" }), "p").argv.includes("-m"));
  assert.equal(T.validName("opencode-go/kimi-k3"), true);
  assert.equal(T.validName("a b"), false);
  assert.equal(T.validName("x".repeat(101)), false);
  assert.equal(A.cleanModel("default"), null);
  assert.equal(A.cleanModel(""), null);
  assert.equal(A.cleanModel("a b"), undefined);
});

// ---- event mapping -------------------------------------------------------------

const se = (event) => ({ type: "stream_event", event });
test("claude partial deltas become text events with delta:true", () => {
  const m = A.makeMapper("claude").map;
  assert.deepEqual(m(se({ type: "message_start", message: { id: "m1" } })), []);
  assert.deepEqual(m(se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })), []);
  assert.deepEqual(m(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } })), [{ type: "text", text: "Hel", delta: true }]);
  assert.deepEqual(m(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } })), [{ type: "text", text: "lo", delta: true }]);
});
test("claude: the full assistant message is not emitted again after streaming, tools still are", () => {
  const m = A.makeMapper("claude").map;
  m(se({ type: "message_start", message: { id: "m1" } }));
  m(se({ type: "content_block_start", index: 0, content_block: { type: "text" } }));
  m(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }));
  const full = m({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Hello" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } });
  assert.deepEqual(full, [{ type: "tool", name: "Bash", detail: "ls" }]);
});
test("claude: an unstreamed assistant message is emitted as a block", () => {
  const m = A.makeMapper("claude").map;
  assert.deepEqual(m({ type: "assistant", message: { id: "m9", content: [{ type: "text", text: "Hi" }] } }), [{ type: "text", text: "Hi" }]);
});
test("claude: a second text block after tools starts with a blank line delta", () => {
  const m = A.makeMapper("claude").map;
  m(se({ type: "message_start", message: { id: "m1" } }));
  m(se({ type: "content_block_start", index: 0, content_block: { type: "text" } }));
  m(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "One" } }));
  m(se({ type: "message_start", message: { id: "m2" } }));
  m(se({ type: "content_block_start", index: 0, content_block: { type: "text" } }));
  const r = m(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Two" } }));
  assert.deepEqual(r, [{ type: "text", text: "\n\nTwo", delta: true }]);
});
test("claude: thinking deltas collapse into one thinking event; session id from init; result error", () => {
  const m = A.makeMapper("claude").map;
  m(se({ type: "message_start", message: { id: "m1" } }));
  m(se({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }));
  m(se({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } }));
  m(se({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "m" } }));
  assert.deepEqual(m(se({ type: "content_block_stop", index: 0 })), [{ type: "thinking", text: "hmm" }]);
  assert.deepEqual(m({ type: "system", subtype: "init", session_id: "S1" }), [{ type: "session", session: "S1" }]);
  assert.deepEqual(m({ type: "result", is_error: true, result: "Invalid API key · Please run /login", session_id: "S1" }),
    [{ type: "error", text: "Invalid API key · Please run /login" }]);
});
test("opencode: sessionID is captured, text and tool events map", () => {
  const evs = A.mapEvent({ type: "text", sessionID: "ses_1", part: { text: "hi" } });
  assert.deepEqual(evs, [{ type: "session", session: "ses_1" }, { type: "text", text: "hi" }]);
  const t = A.mapEvent({ type: "tool_use", sessionID: "ses_1", part: { tool: "bash", state: { input: { command: "ls" } } } });
  assert.deepEqual(t.at(-1), { type: "tool", name: "bash", detail: "ls" });
  assert.deepEqual(A.mapEvent({ type: "step_start", sessionID: "ses_1", part: {} }), [{ type: "session", session: "ses_1" }]);
  assert.equal(A.mapEvent({ type: "error", sessionID: "s", error: { name: "APIError", data: { message: "401 Unauthorized" } } }).at(-1).text, "401 Unauthorized");
});
test("codex: thread.started gives the session, items map, reconnects are status", () => {
  assert.deepEqual(A.mapEvent({ type: "thread.started", thread_id: "T1" }), [{ type: "session", session: "T1" }]);
  assert.deepEqual(A.mapEvent({ type: "item.completed", item: { type: "agent_message", text: "done" } }), [{ type: "text", text: "done" }]);
  assert.deepEqual(A.mapEvent({ type: "item.started", item: { type: "command_execution", command: "ls -la" } }), [{ type: "tool", name: "Shell", detail: "ls -la" }]);
  assert.deepEqual(A.mapEvent({ type: "error", message: "Reconnecting... 2/5" }), [{ type: "status", text: "Reconnecting... 2/5" }]);
  assert.deepEqual(A.mapEvent({ type: "turn.failed", error: { message: "boom" } }), [{ type: "error", text: "boom" }]);
});

// ---- errors and retry ------------------------------------------------------------

test("error classification", () => {
  for (const t of ["Not logged in", "Invalid API key · Please run /login", "HTTP 401", "Unauthorized", "Please sign in to view available models"])
    assert.equal(A.classifyError("claude", t), "auth", t);
  assert.equal(A.classifyError("opencode", "fetch failed"), "offline");
  assert.equal(A.classifyError("codex", "getaddrinfo ENOTFOUND api.openai.com"), "offline");
  assert.equal(A.classifyError("codex", "something else broke"), "exit");
  assert.equal(A.classifyError("claude", ""), "exit");
  // #72: what opencode-go answers for a key it does not accept.
  assert.equal(A.classifyError("opencode", "AI_APICallError: Invalid credential"), "auth");
  assert.equal(A.classifyError("opencode", "Invalid credential"), "auth");
});

test("authChanged: a key added, replaced or removed while opencode serve was warm restarts it (#72)", () => {
  assert.equal(A.authChanged(1000, 1000), false);            // same auth.json as at start
  assert.equal(A.authChanged(1000, 2000), true);             // replaced
  assert.equal(A.authChanged(null, 2000), true);             // added (no file at start)
  assert.equal(A.authChanged(1000, null), true);             // removed
  assert.equal(A.authChanged(null, null), false);
  // Unknown (phone-server restarted): compare with when the unit's process started.
  assert.equal(A.authChanged(undefined, 5000, 4000), true);  // written after the server started
  assert.equal(A.authChanged(undefined, 3000, 4000), false);
  assert.equal(A.authChanged(undefined, 3000, null), false); // start time unknown: leave it
  assert.equal(A.authChanged(undefined, null, 4000), false);
});

// ---- threads ---------------------------------------------------------------------

test("thread ids, titles", () => {
  assert.match(T.newThreadId(new Date(2026, 9, 15, 11, 5, 12), () => 0.5), /^th_20261015110512_[0-9a-z]{4}$/);
  assert.equal(T.titleFrom("  hello\n   world "), "hello world");
  assert.ok(T.titleFrom("x".repeat(200)).length <= 60);
  assert.equal(T.titleFrom(""), "New chat");
});
test("thread store: create, messages, reload, import, delete", () => {
  T.load([
    { role: "user", agent: "claude", text: "old q", ts: "2026-10-01T10:00:00Z", turn: "t1" },
    { role: "assistant", agent: "claude", text: "old a", tools: [{ name: "Bash", detail: "ls" }], ts: "2026-10-01T10:00:05Z", turn: "t1" },
  ]);
  const earlier = T.list();
  assert.equal(earlier.length, 1);
  assert.equal(earlier[0].title, "Earlier");
  assert.equal(earlier[0].native.session, null);
  assert.equal(T.messages(earlier[0].id).length, 2);
  assert.equal(T.messages(earlier[0].id)[1].steps[0].kind, "tool");
  const t = T.create({ agent: "opencode", model: "opencode-go/kimi-k3" });
  assert.match(t.id, /^th_\d{14}_[0-9a-z]{4}$/);
  T.addMessage(t.id, { role: "user", text: "hello there" });
  T.refreshLast(t.id);
  assert.deepEqual(T.get(t.id).last, { role: "user", text: "hello there" });
  t.native.session = "ses_1"; t.running = true;
  T.save(); T.saveMessages(t.id, true);
  const idx = JSON.parse(fs.readFileSync(path.join(T.DIR, "index.json"), "utf8"));
  const saved = idx.threads.find((x) => x.id === t.id);
  assert.equal(saved.native.session, "ses_1");
  assert.ok(!("running" in saved) && !("queued" in saved));
  assert.equal(JSON.parse(fs.readFileSync(path.join(T.DIR, `${t.id}.json`), "utf8")).length, 1);
  assert.equal(T.patch(t.id, { title: "Renamed" }).title, "Renamed");
  assert.equal(T.remove(t.id), true);
  assert.equal(T.get(t.id), null);
  assert.ok(!fs.existsSync(path.join(T.DIR, `${t.id}.json`)));
});
test("thread store caps messages at 500", () => {
  const t = T.create({ agent: "codex" });
  for (let i = 0; i < 520; i++) T.addMessage(t.id, { role: "user", text: String(i) });
  assert.equal(T.messages(t.id).length, 500);
  assert.equal(T.messages(t.id)[0].text, "20");
});

test("voice threads: their own cap of 30, and first out past 200 (board #141 item 10)", () => {
  for (const x of T.list()) T.remove(x.id);
  const chats = [];
  for (let i = 0; i < 5; i++) chats.push(T.create({ agent: "codex" }).id);
  for (let i = 0; i < 35; i++) { const v = T.create({ agent: "opencode" }); T.patch(v.id, { via: "voice", title: `v${i}` }); }
  const voice = T.list().filter((x) => x.via === "voice");
  assert.equal(voice.length, T.MAX_VOICE_THREADS);
  assert.ok(voice.some((x) => x.title === "v34") && !voice.some((x) => x.title === "v4"), "the oldest went");
  assert.ok(chats.every((id) => T.get(id)), "chats are untouched");
  // past MAX_THREADS: voice threads go before older chats
  for (let i = 0; i < T.MAX_THREADS - 5 - T.MAX_VOICE_THREADS + 3; i++) T.create({ agent: "codex" });
  assert.equal(T.list().length, T.MAX_THREADS);
  assert.ok(chats.every((id) => T.get(id)), "the oldest chats stay while voice threads can go");
  assert.equal(T.list().filter((x) => x.via === "voice").length, T.MAX_VOICE_THREADS - 3);
  for (const x of T.list()) T.remove(x.id);
});

// ---- context compaction (issue #1040) ----------------------------------------------------------
test("compaction: model split", () => {
  assert.deepEqual(A.splitModel("opencode-go/deepseek-v4.1-flash"), { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" });
  assert.equal(A.splitModel("kimi"), null);
  assert.equal(A.splitModel(null), null);
});
test("compaction: only a finished turn above 50k tokens asks for it", () => {
  const big = [];
  const m = A.makeOpencodeMapper((sid, n) => big.push([sid, n]));
  const step = (reason, input, read) => ({ type: "step_finish", sessionID: "ses_abc", part: { type: "step-finish", reason, tokens: { input, output: 40, cache: { read, write: 0 } } } });
  m({ type: "step_start", sessionID: "ses_abc", part: {} });
  m(step("tool-calls", 500, 117000));       // a middle step: not yet
  m(step("stop", 900, 30000));              // a small context: never
  assert.equal(big.length, 0);
  m(step("stop", 1100, 117000));
  assert.deepEqual(big, [["ses_abc", 118100]]);
  assert.deepEqual(m({ type: "text", sessionID: "ses_abc", part: { text: "hi" } }), A.mapEvent({ type: "text", sessionID: "ses_abc", part: { text: "hi" } }));   // events map as before
});
{
  const calls = [];
  const p1 = A.compactSession("ses_x1", "opencode-go/deepseek-v4.1-flash", async (sid, pm) => { calls.push([sid, pm]); });
  const p2 = A.compactSession("ses_x1", "opencode-go/deepseek-v4.1-flash", async () => { calls.push("again"); });
  const ok = await p1;
  test("compaction: one summarize per session at a time, with the turn's model", () => {
    assert.equal(ok, true);
    assert.equal(p1, p2);
    assert.deepEqual(calls, [["ses_x1", { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }]]);
    assert.equal(A.compactSession("bad id;", "a/b", async () => {}), null);
    assert.equal(A.compactSession("ses_x2", null, async () => {}), null);   // no model: nothing to compact with
  });
}
{
  // #1040 rollover: a failed summary of a session far over the limit means a new session on the next turn
  const m = A.makeOpencodeMapper(() => {});
  m({ type: "step_finish", sessionID: "ses_r1", part: { type: "step-finish", reason: "stop", tokens: { input: 2000, output: 10, cache: { read: 118000, write: 0 } } } });
  const before = A.rollOver("ses_r1");
  const done = await A.compactSession("ses_r1", "opencode-go/claude-haiku-5-5", async () => { throw new Error("http 500"); });
  test("compaction: a failed summary above ROLL_AT rolls over to a new session", () => {
    assert.equal(before, false);
    assert.equal(done, false);
    assert.equal(A.rollOver("ses_r1"), true);
    assert.equal(A.rollOver("ses_x1"), false);    // summarized fine
  });
}

// ---- freezing the idle server (board #32) ---------------------------------------
test("freeze: only dark on battery, after 20 s idle, nothing busy", () => {
  const base = { dark: true, battery: true, idleMs: 60000 };
  assert.equal(A.freezeDecision(base), true);
  assert.equal(A.freezeDecision({ ...base, dark: false }), false);          // screen on (or the lock screen lit)
  assert.equal(A.freezeDecision({ ...base, battery: false }), false);       // the charger: the wake word listens
  assert.equal(A.freezeDecision({ ...base, idleMs: 5000 }), 15000);         // used 5 s ago: try again in 15 s
  assert.equal(A.freezeDecision({ ...base, busy: 1 }), 30000);              // a turn still running
  assert.equal(A.freezeDecision({ ...base, compacting: 1 }), 30000);        // a compaction after a turn
  assert.equal(A.freezeDecision({ ...base, starting: true }), 20000);       // starting or recycling
  assert.equal(A.freezeDecision({ ...base, mode: "off" }), false);
  assert.equal(A.freezeDecision({ ...base, battery: false, mode: "dark" }), true);   // tests on the charger
  assert.equal(A.freezeDecision({ ...base, dark: false, mode: "dark" }), false);
  assert.equal(A.ocFrozen(), false);
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
