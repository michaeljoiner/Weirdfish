// AI features and the data ledger (passcode lane, boards #42 and #43). docs/ASSISTANT.md "AI switches and the ledger".
// The phone itself never calls a model service: the cloud models are reached through the agent programs (claude,
// opencode, codex, agy) and the local OpenCode server. This module is the one place that says whether each
// cloud feature may run, and that keeps a record of what this phone handed to a cloud model, when and why. The ledger
// records what we give those programs (your message, the question, which phone data a tool returned), not the bytes
// they send on.
//   GET  /api/ai                 -> {ok, features:{agents, assistant, phoneUse, context}, ledger:{count, since}}
//   POST /api/ai {feature: bool} -> the same; event {type:"ai", features}
//   GET  /api/ai/ledger          -> {ok, items:[{t, feature, service, what, why}]} newest first, LEDGER_MAX at most
//   POST /api/ai/ledger/clear    -> {ok}
// Kept on the phone only (STATE_DIR/ai-ledger.json); Clear removes it. Nothing here is sent anywhere.

import path from "node:path";
import { settings, saveSettings, broadcast, STATE_DIR, readJSON, writeJSON } from "./util.mjs";
import { agentName } from "./name.mjs";

// The names people see, with the agent's name in the first two (#122, shell/name.mjs)
export const labels = () => ({ ...FEATURES, agents: "Agents", assistant: agentName() + " by voice" });
export const FEATURES = {
  agents: "Agents",                 // the chat agents and voice tasks (a full agent turn); shown as the agent's name
  assistant: "Agents by voice",     // the voice brain in the cloud (local commands always work); shown as "<name> by voice"
  phoneUse: "Phone use by AI",      // screen reading, screenshots, taps and typing by an agent
  context: "Context with voice questions",   // time, town, battery, Wi-Fi and open apps sent with each question
};
const LEDGER = path.join(STATE_DIR, "ai-ledger.json");
export const LEDGER_MAX = 500;
const PREVIEW = 160;

let ledger = readJSON(LEDGER, []);
if (!Array.isArray(ledger)) ledger = [];

export function on(feature) {
  return !(settings.ai && settings.ai[feature] === false);
}
export function features() {
  const out = {};
  for (const k of Object.keys(FEATURES)) out[k] = on(k);
  return out;
}
// What the owner sees when a switched-off feature is asked for (spoken by the assistant, shown by Chat).
export function offText(feature) {
  return `${labels()[feature]} is off. Turn it on in Settings, About, AI features.`;
}

export function preview(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > PREVIEW ? s.slice(0, PREVIEW - 1) + "…" : s;
}

let saveT = 0;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => { try { writeJSON(LEDGER, ledger); } catch (e) { console.error("ai ledger: " + e.message); } }, 500);
  saveT.unref?.();
}
// One line in the ledger. feature: a FEATURES key; service: who received it ("Claude Code", "OpenCode Go, claude-haiku-5-5");
// what: what was sent, in plain words; why: what asked for it.
export function record({ feature, service, what, why }) {
  if (!FEATURES[feature]) return;
  const e = { t: Date.now(), feature, service: String(service || "").slice(0, 80), what: String(what || "").slice(0, 240), why: String(why || "").slice(0, 120) };
  ledger.unshift(e);
  if (ledger.length > LEDGER_MAX) ledger.length = LEDGER_MAX;
  save();
  broadcast({ type: "ai-ledger", item: e });
}

// Phone data an agent's phone tools read (shell/mcp/phone-tools.mjs calls the server with its own user agent). The
// model that called the tool receives the answer. A same-kind read within 20 s is one line (a screen read per step).
const TOOL_UA = /^phone-tools-mcp\//;
const DATA = [
  [/^\/api\/notifications$/, "GET", "Your notifications"],
  [/^\/api\/notes\/(list|note|search)$/, null, "Your notes"],
  [/^\/api\/location(\/here|\/fix)?$/, null, "Your location"],
  [/^\/api\/agent-use\/screen$/, "GET", "The words on your screen"],
  [/^\/api\/screenshot$/, "POST", "A screenshot"],
  [/^\/api\/device$/, "GET", "Phone status (battery, network, apps)"],
];
const lastTool = new Map();
export function fromTools(req) {
  return TOOL_UA.test(String(req.headers["user-agent"] || ""));
}
export function noteRequest(req, p, url) {
  if (!fromTools(req)) return;
  const shot = p === "/api/agent-use/screen" && url && url.searchParams.get("shot") === "1";
  for (const [re, method, what] of DATA) {
    if (!re.test(p) || (method && req.method !== method)) continue;
    const label = shot ? "A screenshot and the words on your screen" : what;
    const now = Date.now();
    if (now - (lastTool.get(label) || 0) < 20000) return;
    lastTool.set(label, now);
    record({ feature: p.startsWith("/api/agent-use/") || p === "/api/screenshot" ? "phoneUse" : "agents", service: "the agent that asked", what: label, why: "A phone tool the agent called" });
    return;
  }
}
// Phone use is switched off: the agent's screen and finger routes refuse (the owner's own Stop and the log still work).
export function refusesPhoneUse(req, p) {
  if (on("phoneUse")) return false;
  if (/^\/api\/agent-use\/(screen|act|browser)$/.test(p)) return true;
  return p === "/api/screenshot" && fromTools(req);
}

export async function handle(p, method, b) {
  if (p === "/api/ai" && method === "GET") return { ok: true, features: features(), labels: labels(), ledger: { count: ledger.length, since: ledger.length ? ledger[ledger.length - 1].t : null } };
  if (p === "/api/ai" && method === "POST") {
    const next = { ...(settings.ai || {}) };
    let changed = false;
    for (const k of Object.keys(FEATURES)) if (typeof b?.[k] === "boolean") { next[k] = b[k]; changed = true; }
    if (!changed) return { ok: false, error: "nothing to change: give one of " + Object.keys(FEATURES).join(", ") + " as true or false" };
    settings.ai = next;
    saveSettings();
    broadcast({ type: "ai", features: features() });
    return handle("/api/ai", "GET");
  }
  if (p === "/api/ai/ledger" && method === "GET") return { ok: true, items: ledger.slice(0, LEDGER_MAX) };
  if (p === "/api/ai/ledger/clear" && method === "POST") {
    ledger = [];
    lastTool.clear();
    save();
    broadcast({ type: "ai-ledger", cleared: true });
    return { ok: true };
  }
  return undefined;
}

export function _reset() { ledger = []; lastTool.clear(); }   // tests
