// Agent turns must see the environment as it is when they start, not as it was when the server loaded (2026-11-08).
// #42 spawned turns with a copy of ENV made at module load, before agents.mjs put OPENCODE_SERVER_PASSWORD in it (when
// the OpenCode server starts): every OpenCode chat turn failed "Session not found" for three hours with every test
// green. server.mjs cannot be imported here (it starts the server), so this reads its source:
//  1. the turn spawn passes env: agentEnv(), a call, so the copy is made at each spawn;
//  2. agentEnv, run as written against an ENV that gets the password after it was defined, returns the password;
//  3. no shell module copies ENV at load (a top-level `const X = { ...ENV` or Object.assign({}, ENV)), the shape of the bug;
//  4. agents.mjs puts the password into ENV when it brings the OpenCode server up (what 2 relies on).
//   node --test shell/test/agentenv.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SHELL = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const src = (f) => fs.readFileSync(path.join(SHELL, f), "utf8");
const server = src("server.mjs");

test("agent turns spawn with env: agentEnv(), made at each spawn", () => {
  const spawns = [...server.matchAll(/a\.bin, \.\.\.argv\], \{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(spawns.length >= 1, "found the agent turn spawn in server.mjs");
  for (const opts of spawns) assert.match(opts, /env: agentEnv\(\)/, `the turn spawn's env must be agentEnv(): ${opts.trim()}`);
});

test("agentEnv carries a password ENV only got after it was defined", () => {
  const m = server.match(/const agentEnv = (\(\) => \([\s\S]*?\));\n/);
  assert.ok(m, "agentEnv is defined in server.mjs as an arrow function");
  const ENV = { PATH: "/usr/bin" };
  const agentEnv = new Function("ENV", `return ${m[1]};`)(ENV);
  ENV.OPENCODE_SERVER_PASSWORD = "secret-set-later";       // what warmOpencode does once the server is up
  ENV.PHONE_API_TOKEN = "token-set-later";                  // what server.mjs does after the routes are set up
  const env = agentEnv();
  assert.equal(env.OPENCODE_SERVER_PASSWORD, "secret-set-later");
  assert.equal(env.PHONE_API_TOKEN, "token-set-later");
  assert.equal(env.PATH, "/usr/bin");
});

test("no shell module copies ENV at load", () => {
  const bad = [];
  for (const f of fs.readdirSync(SHELL).filter((n) => n.endsWith(".mjs"))) {
    const lines = src(f).split("\n");
    lines.forEach((l, i) => {
      // top level only (no indentation): a copy inside a function is made when it runs
      if (/^(export\s+)?(const|let|var)\s+\w+\s*=\s*(\{\s*\.\.\.ENV\b|Object\.assign\(\s*\{\s*\}\s*,\s*ENV\b)/.test(l)) bad.push(`${f}:${i + 1}: ${l.trim()}`);
    });
  }
  assert.deepEqual(bad, [], "a load-time copy of ENV misses what is added to it later (the OpenCode password, the API token)");
});

test("agents.mjs puts the OpenCode password into ENV when the server comes up", () => {
  assert.match(src("agents.mjs"), /ENV\.OPENCODE_SERVER_PASSWORD = oc\.pass/);
});
