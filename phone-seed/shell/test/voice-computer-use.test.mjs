// End-to-end check for slim voice MCP tools (~12 default tools, on-demand expansion) and
// voice command -> computer use handoff with the Session Pill (#39 Decision 2 + MUST KEEP).
// Run: node phone-seed/shell/test/voice-computer-use.test.mjs   (no phone needed)

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.join(HERE, "../mcp/phone-tools.mjs");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "phone-voice-cu-"));
process.env.HOME = TMP;
process.env.XDG_RUNTIME_DIR = TMP;
process.env.PHONE_NO_OCSERVE = "1";
process.env.PHONE_TOOLS_ROLE = "voice";
fs.writeFileSync(path.join(TMP, "phone-screen"), "on");

const util = await import("../util.mjs");
const U = await import("../agentuse.mjs");
const R = await import("../runs.mjs");
const A = await import("../agents.mjs");
const T = await import("../mcp/phone-tools.mjs");

// Wire runs.mjs to observe all broadcasts (exact server.mjs wiring)
util.setBroadcast((ev) => R.observe(ev));

// Fake phone-agentd unix socket
const agentdOps = [];
const agentdSrv = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const req = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (req.op === "subscribe") { c.write('{"ok":true}\n'); continue; }
      agentdOps.push(req);
      c.write('{"ok":true}\n');
    }
  });
  c.on("error", () => {});
});
await new Promise((r) => agentdSrv.listen(path.join(TMP, "phone-agentd.sock"), r));

// Fake home/settings/browser screen state for agentuse.mjs
let currentView = { page: "home", app: "home screen" };
let screenItems = [
  { role: "button", text: "Dark mode", x: 100, y: 500, w: 400, h: 90, interactive: true },
  { role: "link", text: "Lofi Hip Hop Radio - Beats to Relax", x: 100, y: 700, w: 600, h: 120, interactive: true },
];
let openedUrls = [];
let navigatedViews = [];
let voiceOwnerKey = "voice:42";
let voiceSince = Date.now();

U.init({
  uiDump: async () => ({ ok: true, view: currentView, items: screenItems }),
  isLocked: () => false,
  navigate: async (v) => { navigatedViews.push(v); currentView = { page: v.view || "settings", app: "Settings" }; },
  openUrl: async (url) => { openedUrls.push(url); currentView = { page: "browser", url }; return { ok: true }; },
  onStop: () => {},
  ownerSince: () => voiceSince,
  ownerOf: (kind) => (kind === "voice" ? voiceOwnerKey : null),
});
U.onStatus((text) => R.status(text));
R.init({
  voiceAlive: (k) => k === voiceOwnerKey,
  askAlive: () => false,
  turnAlive: () => false,
  askWatching: () => false,
  lastRead: () => U.lastRead(),
  noHaptics: true,
});

// Minimal local shell HTTP API backed by real agentuse.mjs + runs.mjs
const apiSrv = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", async () => {
    const b = raw ? JSON.parse(raw) : {};
    const send = (obj, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (u.pathname === "/api/apps") return send([{ id: "youtube", name: "YouTube", kind: "webapp" }]);
    if (u.pathname === "/api/navigate") { navigatedViews.push(b); currentView = { page: b.view || "settings" }; return send({ ok: true }); }
    if (u.pathname === "/api/assistant/taint") return send({ ok: true, tainted: true });
    if (u.pathname === "/api/assistant/gate") return send({ ok: true, allow: true });
    if (u.pathname === "/api/agent-use/screen") return send(await U.readScreen());
    if (u.pathname === "/api/agent-use/act") return send(await U.act(b));
    if (u.pathname === "/api/haptic") return send({ ok: true });
    send({ ok: false, error: `unhandled ${u.pathname}` }, 404);
  });
});
await new Promise((r) => apiSrv.listen(0, "127.0.0.1", r));
const API_URL = `http://127.0.0.1:${apiSrv.address().port}`;

function spawnSlimMcp() {
  const child = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, PHONE_API: API_URL, PHONE_TOOLS_ROLE: "voice", PHONE_TOOLS_SLIM: "1", PHONE_TOOLS_USE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  const notifications = [];
  let buf = "", nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      if (m.id != null && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); w(m); }
      else notifications.push(m);
    }
  });
  child.stderr.resume();
  const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => { waiting.delete(id); rej(new Error(`timeout on ${method}`)); }, 15000);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
    send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  });
  return { child, send, rpc, notifications, close: () => child.stdin.end() };
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.stack || e.message).split("\n").slice(0, 6).join("\n     ")}`); }
}

await test("slim voice MCP exposes ~12 default tools, slashes schema bytes >65%, and trims VOICE_PROMPT (#39)", () => {
  const full = T.toolList(true, { slim: false });
  const slim = T.toolList(true, { slim: true });
  assert.equal(slim.length, 12, `expected 12 slim tools, got ${slim.length}`);
  const names = slim.map((t) => t.name);
  for (const must of ["open_app", "open_url", "screen_act", "phone_task", "load_tools"]) {
    assert.ok(names.includes(must), `slim set must include ${must}`);
  }
  const fullBytes = JSON.stringify(full).length;
  const slimBytes = JSON.stringify(slim).length;
  assert.ok(slimBytes < fullBytes * 0.35, `slim schema (${slimBytes} B) should be <35% of full (${fullBytes} B)`);
  assert.ok(A.VOICE_PROMPT.length < 2800, `VOICE_PROMPT (${A.VOICE_PROMPT.length} chars) should stay lean`);
  assert.ok(/phone_open_url/.test(A.VOICE_PROMPT) && /phone_screen_act/.test(A.VOICE_PROMPT) && /phone_phone_task/.test(A.VOICE_PROMPT));
});

await test("voice command ('go into Settings and turn on dark mode') reaches computer use & Session Pill under slim MCP (#39)", async () => {
  R._reset();
  agentdOps.length = 0;
  navigatedViews.length = 0;

  // Simulate voice session starting ("thinking") just like assistant.mjs does
  R.observe({ type: "assistant", id: 42, state: "thinking", text: "go into Settings and turn on dark mode" });

  const mcp = spawnSlimMcp();
  try {
    const init = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "voice-test", version: "1" } });
    assert.equal(init.result.capabilities.tools.listChanged, true);
    mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list1 = (await mcp.rpc("tools/list")).result.tools;
    assert.equal(list1.length, 12);

    // Step 1: voice brain calls open_app { name: "Settings", read: true }
    const openRes = await mcp.rpc("tools/call", { name: "open_app", arguments: { name: "Settings", read: true } });
    const openBody = JSON.parse(openRes.result.content[0].text);
    assert.equal(openBody.ok, true, JSON.stringify(openBody));
    assert.equal(openBody.app.id, "builtin:settings");
    assert.ok(openBody.screen && openBody.screen.text.includes("Dark mode"), "open_app read:true returned screen elements");

    // Entering screen use automatically expanded full screen tools and notified the client
    assert.ok(mcp.notifications.some((n) => n.method === "notifications/tools/list_changed"), "list_changed emitted");
    const list2 = (await mcp.rpc("tools/list")).result.tools;
    assert.ok(list2.some((t) => t.name === "tap") && list2.some((t) => t.name === "type_text"), "screen tools loaded on demand");

    // Step 2: voice brain calls slim entry screen_act { action: "tap", text: "Dark mode" }
    const tapRes = await mcp.rpc("tools/call", { name: "screen_act", arguments: { action: "tap", text: "Dark mode" } });
    const tapBody = JSON.parse(tapRes.result.content[0].text);
    assert.equal(tapBody.ok, true, JSON.stringify(tapBody));
    assert.match(tapBody.did, /tapped "Dark mode"/);

    // Verify phone-agentd received computer-use begin + tap
    assert.ok(agentdOps.some((o) => o.op === "begin"), "phone-agentd started a computer-use run");
    assert.ok(agentdOps.some((o) => o.op === "tap" && o.x === 300 && o.y === 545), "phone-agentd injected tap on Dark mode");

    // Verify the Session Pill (runs.mjs) is active and showing this voice computer-use run
    const pill = R.pillRuns();
    assert.equal(pill.length, 1, "Session Pill shows the voice computer-use run");
    assert.equal(pill[0].source, "voice");
    assert.equal(pill[0].screen, true);
    assert.equal(pill[0].state, "acting");

    // Also verify on-demand loading of mods + more tools via load_tools
    const loadRes = await mcp.rpc("tools/call", { name: "load_tools", arguments: { groups: ["mods", "more"] } });
    const loadBody = JSON.parse(loadRes.result.content[0].text);
    assert.equal(loadBody.ok, true);
    assert.ok(loadBody.loaded.includes("mod_save") && loadBody.loaded.includes("notes"));
    const list3 = (await mcp.rpc("tools/list")).result.tools;
    assert.ok(list3.some((t) => t.name === "mod_save") && list3.some((t) => t.name === "notes"));
  } finally {
    U.endRun("test done");
    mcp.close();
  }
});

await test("voice command ('open YouTube and play lofi beats') hands off via open_url -> screen_act to computer use (#39)", async () => {
  R._reset();
  agentdOps.length = 0;
  openedUrls.length = 0;
  voiceOwnerKey = "voice:43";
  voiceSince = Date.now();
  R.observe({ type: "assistant", id: 43, state: "thinking", text: "open YouTube and play lofi beats" });

  const mcp = spawnSlimMcp();
  try {
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "voice-test", version: "1" } });
    mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // Voice brain calls open_url directly on YouTube search
    const urlRes = await mcp.rpc("tools/call", { name: "open_url", arguments: { url: "https://m.youtube.com/results?search_query=lofi+beats" } });
    const urlBody = JSON.parse(urlRes.result.content[0].text);
    assert.equal(urlBody.ok, true, JSON.stringify(urlBody));
    assert.ok(agentdOps.some((o) => o.op === "begin"), "open_url began computer-use run");

    // Then taps the video title via screen_act
    const playRes = await mcp.rpc("tools/call", { name: "screen_act", arguments: { action: "tap", text: "Lofi Hip Hop Radio - Beats to Relax" } });
    const playBody = JSON.parse(playRes.result.content[0].text);
    assert.equal(playBody.ok, true, JSON.stringify(playBody));
    assert.ok(agentdOps.some((o) => o.op === "tap" && o.y === 760), "tapped video title");

    const pill = R.pillRuns();
    assert.equal(pill.length, 1);
    assert.equal(pill[0].screen, true);
    assert.equal(pill[0].state, "acting");
  } finally {
    U.endRun("test done");
    mcp.close();
  }
});

apiSrv.close();
agentdSrv.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
