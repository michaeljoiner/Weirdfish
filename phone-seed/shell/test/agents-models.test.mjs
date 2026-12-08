// Headless checks for live model lists, deprecation filtering, Free tags when signed out, and checked defaults (#38, #39).
// Run: node --test phone-seed/shell/test/agents-models.test.mjs   (no phone needed)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "phone-agents-models-"));
const BIN = path.join(HOME, ".local", "bin");
fs.mkdirSync(BIN, { recursive: true });
process.env.HOME = HOME;
process.env.PHONE_NO_OCSERVE = "1";

const writeBin = (name, body) => {
  const f = path.join(BIN, name);
  fs.writeFileSync(f, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  return f;
};
const writeJson = (rel, obj) => {
  const f = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj));
  return f;
};

// Stub CLIs for live model listing tests
writeBin("opencode", `
if [ "$1" = "models" ]; then
  cat <<'EOF'
opencode/big-pickle
opencode/minimax-free
opencode/old-model
opencode-go/kimi-k3
opencode-go/claude-haiku-5-5
opencode-go/claude-sonnet-5
opencode-go/legacy-v1 (deprecated)
openrouter/anthropic/claude-sonnet-5
openrouter/anthropic/claude-2-old
openrouter/meta/llama-4:free
EOF
  exit 0
fi
exit 0
`);
writeBin("claude", `
if [ "$1" = "models" ]; then
  exit 1
fi
exit 0
`);
writeBin("agy", `
if [ "$1" = "models" ]; then
  cat <<'EOF'
Available models:
MODEL                   DESCRIPTION
-----                   -----------
* gemini-4-neon         Gemini 4 Neon (default)
gemini-3-pro            Gemini 3 Pro
gemini-1.5-pro          Gemini 1.5 Pro (deprecated)
EOF
  exit 0
fi
exit 0
`);
writeBin("codex", `
if [ "$1" = "models" ]; then
  exit 1
fi
exit 0
`);

// OpenCode catalog marking deprecated & cost metadata
writeJson(".cache/opencode/models.json", {
  opencode: {
    models: {
      "big-pickle": { name: "Big Pickle", cost: { input: 0, output: 0 } },
      "minimax-free": { name: "MiniMax Free", cost: { input: 0, output: 0 } },
      "old-model": { name: "Old Model", status: "deprecated", cost: { input: 0, output: 0 } },
    },
  },
  "opencode-go": {
    models: {
      "kimi-k3": { name: "Kimi K3", cost: { input: 1, output: 2 } },
      "claude-haiku-5-5": { name: "Claude Haiku 5.5", cost: { input: 0.8, output: 4 } },
      "claude-sonnet-5": { name: "Claude Sonnet 5", cost: { input: 3, output: 15 } },
    },
  },
  openrouter: {
    models: {
      "anthropic/claude-sonnet-5": { name: "Claude Sonnet 5", cost: { input: 3, output: 15 } },
      "anthropic/claude-2-old": { name: "Claude 2 Old", deprecated: true, cost: { input: 8, output: 24 } },
      "meta/llama-4:free": { name: "Llama 4 Free", cost: { input: 0, output: 0 } },
    },
  },
});

// Codex cached live model list with a hidden/deprecated model
writeJson(".codex/models_cache.json", {
  models: [
    { slug: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", default: true },
    { slug: "codex-old", display_name: "Codex Old", status: "deprecated" },
    { slug: "codex-hidden", display_name: "Codex Hidden", visibility: "hide" },
  ],
});

const U = await import("../util.mjs");
U.ENV.PATH = BIN + ":/usr/bin:/bin";
const A = await import("../agents.mjs");
const I = await import("../assistant-intents.mjs");

test("opencode signed out: live list shows only non-deprecated free models with Free tag and checked default", async () => {
  A.invalidateStatus();
  A.clearModelCache();
  const r = await A.listModels("opencode");
  assert.equal(r.freeOnly, true);
  assert.deepEqual(r.models.map((m) => m.id), ["opencode/big-pickle", "opencode/minimax-free"]);
  assert.ok(r.models.every((m) => m.free === true), "every model tagged free while signed out");
  assert.equal(r.default, "opencode/big-pickle", "default is a verified live free model");
});

test("opencode signed in: live list includes Go + free models, drops deprecated and openrouter, checks default", async () => {
  writeJson(".local/share/opencode/auth.json", { "opencode-go": { type: "api", key: "go-key-123" } });
  A.invalidateStatus();
  const r = await A.listModels("opencode");
  assert.equal(r.freeOnly, false);
  const ids = r.models.map((m) => m.id);
  assert.ok(ids.includes("opencode-go/kimi-k3"));
  assert.ok(ids.includes("opencode/big-pickle"));
  assert.ok(!ids.includes("opencode/old-model"), "catalog deprecated model excluded");
  assert.ok(!ids.includes("opencode-go/legacy-v1"), "CLI deprecated model excluded");
  assert.ok(!ids.some((x) => x.startsWith("openrouter/")), "openrouter excluded from opencode list");
  assert.equal(r.models.find((m) => m.id === "opencode/big-pickle").free, true);
  assert.equal(r.models.find((m) => m.id === "opencode-go/kimi-k3").free, undefined);
  assert.equal(r.default, "opencode-go/kimi-k3");
});

test("deprecated GO_MODEL and VOICE_MODEL automatically fall back to live non-deprecated defaults", async () => {
  writeJson(".cache/opencode/models.json", {
    "opencode-go": {
      models: {
        "kimi-k3": { name: "Kimi K3", status: "deprecated", cost: { input: 1, output: 2 } },
        "claude-haiku-5-5": { name: "Claude Haiku 5.5", deprecated: true, cost: { input: 0.8, output: 4 } },
        "claude-sonnet-5": { name: "Claude Sonnet 5", cost: { input: 3, output: 15 } },
        "qwen4-flash": { name: "Qwen 4 Flash", cost: { input: 0.2, output: 0.6 } },
      },
    },
  });
  A.clearModelCache();
  assert.equal(A.checkedGoDefault(), "opencode-go/claude-sonnet-5", "GO_MODEL falls back when deprecated");
  assert.equal(A.checkedVoiceDefault(), "opencode-go/qwen4-flash", "VOICE_MODEL falls back to a live fast model");
  assert.equal(A.voiceModelId(null, true), "opencode-go/qwen4-flash");
  assert.equal(A.voiceModelId(null, false), null, "signed out voice stays on OpenCode default");
});

test("openrouter: filters deprecated models, tags free models, verifies default", async () => {
  writeJson(".cache/opencode/models.json", {
    openrouter: {
      models: {
        "anthropic/claude-sonnet-5": { name: "Claude Sonnet 5", cost: { input: 3, output: 15 } },
        "anthropic/claude-2-old": { name: "Claude 2 Old", deprecated: true, cost: { input: 8, output: 24 } },
        "meta/llama-4:free": { name: "Llama 4 Free", cost: { input: 0, output: 0 } },
      },
    },
  });
  A.clearModelCache();
  const r = await A.listModels("openrouter");
  assert.deepEqual(r.models.map((m) => m.id), ["openrouter/anthropic/claude-sonnet-5", "openrouter/meta/llama-4:free"]);
  assert.equal(r.models.find((m) => m.id === "openrouter/meta/llama-4:free").free, true);
  assert.equal(r.default, "openrouter/anthropic/claude-sonnet-5");
});

test("antigravity, claude, codex: live parsing skips headers & deprecated models and checks defaults", async () => {
  A.clearModelCache();
  const ag = await A.listModels("antigravity");
  assert.deepEqual(ag.models.map((m) => m.id), ["gemini-4-neon", "gemini-3-pro"]);
  assert.equal(ag.default, "gemini-4-neon");

  // Claude fallback (when `claude models` exits non-zero): no stale hardcoded 'fable'
  const cl = await A.listModels("claude");
  assert.ok(!cl.models.some((m) => m.id === "fable"), "stale hardcoded fable removed from fallback");
  assert.equal(cl.default, "default");

  // Claude live list when CLI supports `claude models`
  writeBin("claude", `
if [ "$1" = "models" ]; then
  printf "* claude-opus-4-6 Claude Opus 4.6 (default)\nclaude-3-5-sonnet Legacy (deprecated)\n"
  exit 0
fi
exit 0
`);
  A.clearModelCache();
  const clLive = await A.listModels("claude");
  assert.deepEqual(clLive.models.map((m) => m.id), ["default", "claude-opus-4-6"]);
  assert.equal(clLive.default, "claude-opus-4-6");

  // Codex from live models_cache.json
  const cx = await A.listModels("codex");
  assert.deepEqual(cx.models.map((m) => m.id), ["gpt-5.3-codex"]);
  assert.equal(cx.default, "gpt-5.3-codex");
});

test("opencode --verbose: drops deprecated models like beam even without disk catalog, tags free models", async () => {
  const verboseOut = `
opencode/big-pickle
{
  "id": "big-pickle",
  "providerID": "opencode",
  "name": "Big Pickle",
  "status": "active",
  "cost": { "input": 0, "output": 0 }
}
opencode/beam
{
  "id": "beam",
  "providerID": "opencode",
  "name": "Beam",
  "status": "deprecated",
  "cost": { "input": 0, "output": 0 }
}
opencode/old-named
{
  "id": "old-named",
  "providerID": "opencode",
  "name": "Old Named (deprecated)",
  "cost": { "input": 0, "output": 0 }
}
opencode/zen-paid
{
  "id": "zen-paid",
  "providerID": "opencode",
  "name": "Zen Paid",
  "status": "active",
  "cost": { "input": 2, "output": 8 }
}
opencode-go/kimi-k3
{
  "id": "kimi-k3",
  "providerID": "opencode-go",
  "name": "Kimi K3",
  "status": "active",
  "cost": { "input": 1, "output": 2 }
}
opencode-go/claude-haiku-5-5
{
  "id": "claude-haiku-5-5",
  "providerID": "opencode-go",
  "name": "Claude Haiku 5.5",
  "status": "active",
  "cost": { "input": 0.8, "output": 4 }
}
`;
  const signedOut = A.parseOpencodeModels(verboseOut, { goLoggedIn: false, infoOf: () => null });
  assert.deepEqual(signedOut.models.map((m) => m.id), ["opencode/big-pickle"]);
  assert.equal(signedOut.models[0].free, true);
  assert.equal(signedOut.default, "opencode/big-pickle");

  const signedIn = A.parseOpencodeModels(verboseOut, { goLoggedIn: true, infoOf: () => null });
  const ids = signedIn.models.map((m) => m.id);
  assert.ok(!ids.includes("opencode/beam"), "deprecated beam excluded from live --verbose output");
  assert.ok(!ids.includes("opencode/old-named"), "name-marked deprecated model excluded");
  assert.ok(ids.includes("opencode-go/kimi-k3"));
  assert.ok(ids.includes("opencode-go/claude-haiku-5-5"));
  assert.equal(signedIn.default, "opencode-go/kimi-k3");
});

test("verifyDefaultModels checks live assistant and voice defaults; deprecated explicit models fall back", async () => {
  writeJson(".local/share/opencode/auth.json", { "opencode-go": { type: "api", key: "go-key-123" } });
  writeJson(".cache/opencode/models.json", {
    opencode: {
      models: {
        "big-pickle": { name: "Big Pickle", cost: { input: 0, output: 0 } },
        beam: { name: "Beam", status: "deprecated", cost: { input: 0, output: 0 } },
      },
    },
    "opencode-go": {
      models: {
        "kimi-k3": { name: "Kimi K3", cost: { input: 1, output: 2 } },
        "claude-haiku-5-5": { name: "Claude Haiku 5.5", cost: { input: 0.8, output: 4 } },
      },
    },
  });
  A.invalidateStatus();
  A.clearModelCache();
  const check = await A.verifyDefaultModels({ refresh: true });
  assert.equal(check.ok, true);
  assert.equal(check.goLoggedIn, true);
  assert.equal(check.assistant.exists, true);
  assert.equal(check.assistant.resolved, "opencode-go/kimi-k3");
  assert.equal(check.voice.exists, true);
  assert.equal(check.voice.resolved, "opencode-go/claude-haiku-5-5");

  // Explicit deprecated model is never passed to voice or chat turns
  assert.equal(A.voiceModelId("opencode/beam", true), "opencode-go/claude-haiku-5-5");
  assert.equal(A.voiceModelId("opencode/beam", false), "opencode/big-pickle", "signed-out voice falls back to verified free model (#47)");
  assert.equal(A.voiceModelId("opencode-go/claude-haiku-5-5", false), "opencode/big-pickle", "signed-out voice drops stale opencode-go model (#47)");

  // Saved free OpenCode model is respected by voiceModelId while signed out
  A.saveDefault("opencode", "opencode/deepseek-free", null);
  assert.equal(A.voiceModelId(null, false), "opencode/deepseek-free", "signed-out voice uses owner's saved free model (#47)");
  A.saveDefault("opencode", null, null);

  // Signed-out buildRun drops deprecated beam and stale opencode-go/* thread models
  writeJson(".local/share/opencode/auth.json", {});
  A.invalidateStatus();
  A.clearModelCache();
  const rBeam = await A.buildRun({ agent: "opencode", model: "opencode/beam", title: "Hi", native: {} }, "hello");
  assert.ok(!rBeam.argv.includes("opencode/beam"), "deprecated beam dropped from argv");
  const rGo = await A.buildRun({ agent: "opencode", model: "opencode-go/kimi-k3", title: "Hi", native: {} }, "hello");
  assert.ok(!rGo.argv.includes("opencode-go/kimi-k3"), "stale opencode-go model dropped while signed out");
  assert.ok(rGo.argv.includes("opencode/big-pickle"), "falls back to verified live free default");
});

test("UI wiring: Free tag rendered when signed out, model cache cleared on agent reload, quota failure spoken clearly", () => {
  const chatJs = fs.readFileSync(new URL("../ui/chat.js", import.meta.url), "utf8");
  const settingsJs = fs.readFileSync(new URL("../ui/settings.js", import.meta.url), "utf8");
  const welcomeJs = fs.readFileSync(new URL("../ui/welcome.js", import.meta.url), "utf8");
  const styleCss = fs.readFileSync(new URL("../ui/style.css", import.meta.url), "utf8");
  const agentsHtml = fs.readFileSync(new URL("../../apps/agents/index.html", import.meta.url), "utf8");
  const agentsMain = fs.readFileSync(new URL("../../apps/agents/main.js", import.meta.url), "utf8");
  const agentsCss = fs.readFileSync(new URL("../../apps/agents/app.css", import.meta.url), "utf8");
  assert.match(chatJs, /cs-pill free.*"Free"/);
  assert.match(chatJs, /cs-pill signed.*"Signed in"/);
  assert.match(chatJs, /Not signed in · Tap to sign in/);
  assert.match(chatJs, /freeOnly \? a\.name \+ " · Free" : a\.name/);
  assert.match(chatJs, /Showing free models while signed out/);
  assert.match(chatJs, /S\.modelsCache = \{\}/);
  assert.match(chatJs, /case "agents-changed": loadAgents\(\)/);
  assert.match(chatJs, /btn\("Switch model", \(\) => showModelSheet\(\)\)/);
  assert.match(chatJs, /ebtn-try-free/);
  assert.match(chatJs, /"Try " \+ \(alt\.name/);
  assert.match(settingsJs, /st-pill free.*"Free"/);
  assert.match(settingsJs, /st-pill signed.*"Signed in"/);
  assert.match(settingsJs, /Not signed in · Free models/);
  assert.match(welcomeJs, /st-pill free.*"Free"/);
  assert.match(welcomeJs, /wl-done-badge.*"Signed in"/);
  assert.match(welcomeJs, /Not signed in · Free models available/);
  assert.match(styleCss, /\.cs-pill\.signed, \.st-pill\.signed/);
  assert.match(agentsHtml, /e-free.*Not signed in · Free models active/);
  assert.match(agentsMain, /"agents-changed"/);
  assert.match(agentsMain, /chat\.loadAgents\(\)/);
  assert.match(agentsCss, /#ag-empty\[data-kind="free"\]/);
  assert.match(I.brainFailSay("quota"), /free usage limit/i);
});

test("pickOtherFreeModel: offers another non-deprecated free model when free quota runs out (#39 Decision 5)", async () => {
  const models = [
    { id: "opencode/big-pickle", name: "Big Pickle", free: true },
    { id: "opencode/minimax-free", name: "MiniMax Free", free: true },
    { id: "opencode-go/kimi-k3", name: "Kimi K3" },
  ];
  assert.equal(A.pickOtherFreeModel(models, "opencode/big-pickle")?.id, "opencode/minimax-free");
  assert.equal(A.pickOtherFreeModel(models, "opencode/minimax-free")?.id, "opencode/big-pickle");
  assert.equal(A.pickOtherFreeModel([{ id: "opencode/big-pickle", name: "Big Pickle", free: true }], "opencode/big-pickle"), null);

  // GET /api/agents exposes freeModels while OpenCode is signed out so the Try button renders immediately
  writeJson(".local/share/opencode/auth.json", {});
  A.invalidateStatus();
  await A.listModels("opencode");
  const list = await A.handle("/api/agents", "GET", {});
  const oc = list.find((a) => a.id === "opencode");
  assert.ok(Array.isArray(oc.freeModels) && oc.freeModels.length >= 2, "signed-out opencode includes freeModels");
  assert.equal(A.pickOtherFreeModel(oc.freeModels, oc.defaultModel)?.id, "opencode/minimax-free");
});

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});
