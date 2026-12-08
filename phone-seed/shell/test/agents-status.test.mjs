// Headless checks for agent login status (board #39): never show "Signed in" without real credentials.
// Run: node --test phone-seed/shell/test/agents-status.test.mjs   (no phone needed)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "phone-agents-status-"));
const BIN = path.join(HOME, ".local", "bin");
fs.mkdirSync(BIN, { recursive: true });
process.env.HOME = HOME;
process.env.PHONE_NO_OCSERVE = "1";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.GEMINI_API_KEY;
delete process.env.CLAUDE_CONFIG_DIR;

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

// Install stub binaries for all five agents; no secret-tool yet.
for (const b of ["claude", "opencode", "agy", "codex"]) writeBin(b, "exit 0");

const U = await import("../util.mjs");
U.ENV.PATH = BIN + ":/usr/bin:/bin";
const A = await import("../agents.mjs");

test("fresh phone with no logins: zero agents report loggedIn, only opencode has free:true", async () => {
  A.invalidateStatus();
  const list = await A.handle("/api/agents", "GET", {});
  assert.equal(list.length, 5);
  for (const a of list) {
    assert.equal(a.installed, true, `${a.id} installed`);
    assert.equal(a.loggedIn, false, `${a.id} must not be loggedIn without credentials`);
    assert.equal(a.account, null, `${a.id} has no account`);
    assert.equal(a.free, a.id === "opencode", `${a.id} free flag`);
  }
});

test("empty or null auth files never count as signed in", async () => {
  writeJson(".claude/.credentials.json", {});
  writeJson(".codex/auth.json", { OPENAI_API_KEY: null, tokens: { access_token: "" } });
  writeJson(".local/share/opencode/auth.json", { "opencode-go": {}, openrouter: { type: "api", key: "  " } });
  A.invalidateStatus();
  const list = await A.handle("/api/agents", "GET", {});
  for (const a of list) {
    assert.equal(a.loggedIn, false, `${a.id} must stay loggedIn:false on empty auth files`);
  }
});

test("claude: status returning {} or failing never claims signed in", async () => {
  writeJson(".claude/.credentials.json", { claudeAiOauth: { accessToken: "tok_expired" } });
  writeBin("claude", 'printf "%s" "{}"');
  A.invalidateStatus();
  let st = await A.checkStatus("claude");
  assert.equal(st.loggedIn, false, "missing loggedIn:true in JSON is false");

  writeBin("claude", "echo 'auth expired' >&2; exit 1");
  A.invalidateStatus();
  st = await A.checkStatus("claude");
  assert.equal(st.loggedIn, false, "non-zero claude auth status is false");

  writeBin("claude", 'printf "%s" \'{"loggedIn":true,"email":"owner@weirdfish.test"}\'');
  A.invalidateStatus();
  st = await A.checkStatus("claude");
  assert.equal(st.loggedIn, true);
  assert.equal(st.account, "owner@weirdfish.test");
});

test("opencode, openrouter, codex: valid credentials report loggedIn:true", async () => {
  writeJson(".local/share/opencode/auth.json", {
    "opencode-go": { type: "api", key: "oc-go-secret" },
    openrouter: { type: "api", key: "sk-or-v1-validkey1234567890" },
  });
  writeJson(".codex/auth.json", { tokens: { access_token: "codex-jwt-token" } });
  A.invalidateStatus();
  const oc = await A.checkStatus("opencode");
  assert.equal(oc.loggedIn, true);
  assert.equal(oc.account, "OpenCode Go");
  assert.equal(oc.free, true);
  const or = await A.checkStatus("openrouter");
  assert.equal(or.loggedIn, true);
  assert.equal(or.account, "API key");
  const cx = await A.checkStatus("codex");
  assert.equal(cx.loggedIn, true);
});

test("antigravity: false without secret-tool match or marker; true only with real match", async () => {
  writeBin("secret-tool", "exit 1");
  A.invalidateStatus();
  assert.equal((await A.checkStatus("antigravity")).loggedIn, false);

  writeBin("secret-tool", 'echo "   "; exit 0');
  A.invalidateStatus();
  assert.equal((await A.checkStatus("antigravity")).loggedIn, false);

  writeBin("secret-tool", 'echo "secret = ok"; exit 0');
  A.invalidateStatus();
  assert.equal((await A.checkStatus("antigravity")).loggedIn, true);
});

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});
