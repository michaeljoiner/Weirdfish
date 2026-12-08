// Checks for the display filters (shell/displayfilter.mjs, board #192). node --test shell/test/displayfilter.test.mjs
// A stand-in hyprctl in ~/.local/bin (HOME is a temporary folder) logs every call, so the test sees which shader file
// the compositor was given, and can be told to fail.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "df-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
const BIN = path.join(process.env.HOME, ".local/bin");
fs.mkdirSync(BIN, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const LOG = path.join(TMP, "log"), FAIL = path.join(TMP, "fail");
fs.writeFileSync(path.join(BIN, "hyprctl"), `#!/bin/sh
echo "$*" >> ${LOG}
[ -e ${FAIL} ] && { echo "error: no such option" ; exit 1; }
echo ok
`, { mode: 0o755 });
const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : []);
const D = await import("../displayfilter.mjs");
const U = await import("../util.mjs");
const post = (b) => D.handle("/api/displayfilter", "POST", b);
const get = () => D.handle("/api/displayfilter", "GET", {});
const shaderPath = (line) => (line.match(/screen_shader = "([^"]*)"/) || [])[1];

test("every correction keeps greys grey and stays a correction", () => {
  for (const mode of ["protan", "deutan", "tritan", "gray"]) {
    const m = D.matrix(mode);
    for (const row of m) assert.ok(Math.abs(row[0] + row[1] + row[2] - 1) < 1e-5, `${mode} row sums to 1`);
  }
  assert.equal(D.matrix("off"), null);
  // red-green modes leave the red channel alone and change green and blue; tritan leaves blue alone
  assert.deepEqual(D.matrix("protan")[0], [1, 0, 0]);
  assert.deepEqual(D.matrix("deutan")[0], [1, 0, 0]);
  assert.deepEqual(D.matrix("tritan")[2], [0, 0, 1]);
  // pure red and pure green end up further apart in blue than they started (0), which is the point for protan and deutan
  for (const mode of ["protan", "deutan"]) {
    const m = D.matrix(mode);
    assert.ok(Math.abs(m[2][0] - m[2][1]) > 0.3, `${mode} separates red and green in blue`);
  }
});

test("the shader text", () => {
  assert.equal(D.shader("off", false), null);
  const inv = D.shader("off", true);
  assert.match(inv, /^#version 300 es\n/);
  assert.match(inv, /c = 1\.0 - c;/);
  assert.doesNotMatch(inv, /mat3/);
  const g = D.shader("gray", false);
  assert.match(g, /mat3\(vec3\(0\.212600, 0\.212600, 0\.212600\), vec3\(0\.715200, 0\.715200, 0\.715200\), vec3\(0\.072200, 0\.072200, 0\.072200\)\)/);
  assert.doesNotMatch(g, /1\.0 - c/);
  const both = D.shader("deutan", true);
  assert.ok(both.indexOf("mat3") < both.indexOf("1.0 - c"), "correction before inversion");
});

test("POST sets the compositor's shader and saves; off clears it", async () => {
  fs.rmSync(LOG, { force: true });
  let r = await post({ mode: "gray" });
  assert.equal(r.ok, true); assert.equal(r.mode, "gray"); assert.equal(r.invert, false);
  let p = shaderPath(log().at(-1));
  assert.match(p, /display-filter-gray\.frag$/);
  assert.match(fs.readFileSync(p, "utf8"), /phone display filter: gray/);
  r = await post({ invert: true });
  assert.equal(r.mode, "gray"); assert.equal(r.invert, true);
  p = shaderPath(log().at(-1));
  assert.match(p, /display-filter-gray-invert\.frag$/);
  assert.deepEqual(U.readJSON(U.SETTINGS_FILE, {}).displayFilter, { mode: "gray", invert: true });
  r = await post({ mode: "off", invert: false });
  assert.equal(shaderPath(log().at(-1)), "");
  assert.equal((await get()).mode, "off");
});

test("a bad mode is refused and nothing is sent", async () => {
  const n = log().length;
  const r = await post({ mode: "sepia" });
  assert.equal(r.ok, false);
  assert.equal(log().length, n);
});

test("when the compositor refuses, the old setting stays", async () => {
  await post({ mode: "protan" });
  fs.writeFileSync(FAIL, "");
  const r = await post({ mode: "tritan" });
  fs.rmSync(FAIL);
  assert.equal(r.ok, false);
  assert.equal((await get()).mode, "protan");
  assert.equal(U.readJSON(U.SETTINGS_FILE, {}).displayFilter.mode, "protan");
});
