// Checks for the Agents switch of a release image (shell/agentsroot.mjs, board task #242): what the helper's status
// means, the helper's requests, and the argv of the phone's own root actions. node --test shell/test/agentsroot.test.mjs.
// The helper is a socket in a temporary folder; nothing runs sudo.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agroot-"));
process.env.PHONE_SETUP_SOCK = path.join(TMP, "sock");
process.env.PHONE_SETUP_PENDING = path.join(TMP, "pending");
const seen = [];
let rule = false, down = false;
const helper = net.createServer((c) => {
  c.on("error", () => {});
  c.once("data", (d) => {
    const req = JSON.parse(String(d));
    seen.push(req);
    if (down) return c.destroy();
    let rep = { ok: false, code: "op" };
    if (req.op === "status") rep = { ok: true, pending: false, auth: "password", agentsRoot: rule, agentsRootFixed: false, agentsRootAuth: "password" };
    if (req.op === "agents-root") {
      if (req.enable && !rule && req.password !== "right") rep = { ok: false, code: "wrong", error: "wrong password", retryMs: 0 };
      else { rule = req.enable; rep = { ok: true, enabled: rule }; }
    }
    c.end(JSON.stringify(rep) + "\n");
  });
});
await new Promise((r) => helper.listen(process.env.PHONE_SETUP_SOCK, r));
const ar = await import("../agentsroot.mjs");
test.after(() => { helper.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test("status: an old or missing helper is a development phone, rule on and fixed", () => {
  for (const st of [null, { ok: false, code: "down" }, { ok: true, pending: false, auth: "pin" }]) {
    assert.deepEqual(ar.shape(st, false), { ok: true, enabled: true, fixed: true, needsAuth: null, setup: false });
  }
  assert.deepEqual(ar.shape({ ok: true, agentsRoot: true, agentsRootFixed: true, agentsRootAuth: null }, false).fixed, true);
  assert.deepEqual(ar.shape({ ok: true, agentsRoot: false, agentsRootFixed: false, agentsRootAuth: "pin" }, false),
    { ok: true, enabled: false, fixed: false, needsAuth: "pin", setup: false });
  assert.deepEqual(ar.shape({ ok: true, agentsRoot: false, agentsRootFixed: false, agentsRootAuth: null }, true),
    { ok: true, enabled: false, fixed: false, needsAuth: null, setup: true });
});

test("off on a release image: no turn; on needs the owner's credential; off needs none", async () => {
  assert.equal((await ar.state(true)).enabled, false);
  assert.equal(ar.allowed(), false);
  assert.equal((await ar.set("yes")).code, "format");
  const no = await ar.set(true, { password: "guess" });
  assert.deepEqual([no.ok, no.code], [false, "wrong"]);
  assert.equal(ar.httpFor(no), 403);
  assert.deepEqual(await ar.set(true, { password: "right" }), { ok: true, enabled: true });
  assert.equal((await ar.state()).enabled, true);
  assert.equal(ar.allowed(), true);
  assert.deepEqual(await ar.set(false), { ok: true, enabled: false });
  assert.equal((await ar.state()).enabled, false);
  const last = seen.filter((r) => r.op === "agents-root").pop();
  assert.deepEqual(last, { op: "agents-root", enable: false });
});

test("a helper that does not answer: agents stay as they were built (fixed)", async () => {
  down = true;
  assert.deepEqual(await ar.state(true), { ok: true, enabled: true, fixed: true, needsAuth: null, setup: false });
  down = false;
});

test("the phone's own root actions go to phone-core by path, never to the agents' shim", () => {
  assert.equal(ar.SUDO, "/usr/bin/sudo");
  assert.deepEqual(ar.core("du", "/var/lib/waydroid"), ["-n", "/usr/local/sbin/phone-core", "du", "/var/lib/waydroid"]);
  for (const f of ["storage.mjs", "controls.mjs", "diagnostics.mjs", "updates.mjs"]) {
    const src = fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
    assert.ok(!/run\("sudo"/.test(src) && !/phone-sudo [a-z/]/.test(src.replace(/\/\/.*$/gm, "")), f + " still calls sudo or phone-sudo itself");
  }
});
