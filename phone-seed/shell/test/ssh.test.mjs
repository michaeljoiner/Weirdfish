// Checks for the SSH switch and keys of a release image (shell/ssh.mjs, board task #44): which lines count as a public
// key, adding and removing keys in a temporary authorized_keys, what the helper's status means and the requests sent
// to it. node --test shell/test/ssh.test.mjs. The helper is a socket in a temporary folder; nothing runs sudo.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-"));
process.env.PHONE_SETUP_SOCK = path.join(TMP, "sock");
process.env.PHONE_SETUP_PENDING = path.join(TMP, "pending");
process.env.PHONE_SSH_KEYS = path.join(TMP, "home", ".ssh", "authorized_keys");
const seen = [];
let on = false;
const helper = net.createServer((c) => {
  c.on("error", () => {});
  c.once("data", (d) => {
    const req = JSON.parse(String(d));
    seen.push(req);
    let rep = { ok: false, code: "op" };
    if (req.op === "status") rep = { ok: true, pending: false, ssh: on, sshFixed: false, sshKeys: 0, sshAuth: "pin" };
    if (req.op === "ssh") {
      if (req.enable && !on && req.pin !== "123456") rep = { ok: false, code: "wrong", error: "wrong PIN", retryMs: 0 };
      else { on = req.enable; rep = { ok: true, enabled: on }; }
    }
    c.end(JSON.stringify(rep) + "\n");
  });
});
await new Promise((r) => helper.listen(process.env.PHONE_SETUP_SOCK, r));
const ssh = await import("../ssh.mjs");
test.after(() => { helper.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

// A private key's first line, joined at run time so the public-tree scan doesn't take this file for a key.
const PRIV = "-----BEGIN OPENSSH " + "PRIVATE KEY-----", PRIV_END = "-----END OPENSSH " + "PRIVATE KEY-----";
const key = (type = "ssh-ed25519", body = Buffer.alloc(32, 7), comment = "me@laptop") => {
  const t = Buffer.from(type), len = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const raw = Buffer.concat([len(t.length), t, len(body.length), body]);
  return { line: `${type} ${raw.toString("base64")} ${comment}`.trim(), fp: "SHA256:" + crypto.createHash("sha256").update(raw).digest("base64").replace(/=+$/, "") };
};

test("public key shapes", () => {
  const k = key();
  assert.deepEqual(ssh.parseKey(k.line), { type: "ssh-ed25519", blob: k.line.split(" ")[1], comment: "me@laptop", fp: k.fp });
  // options before the key: read in authorized_keys, never taken from a paste; a word sshd doesn't know: neither
  assert.equal(ssh.parseKey(`from="192.0.2.0/24",no-pty ${k.line}`, { options: true }).fp, k.fp);
  assert.equal(ssh.parseKey(`from="192.0.2.0/24",no-pty ${k.line}`), null);
  assert.equal(ssh.parseKey(`junk ${k.line}`, { options: true }), null);
  assert.equal(ssh.parseKey(`Public key: ${k.line}`, { options: true }), null);
  assert.ok(ssh.parseKey(key("ecdsa-sha2-nistp256", Buffer.alloc(70, 1)).line));
  assert.ok(ssh.parseKey(key("ssh-rsa", Buffer.alloc(270, 2)).line));
  for (const bad of ["ssh-ed25519 AAAA", "ssh-dss " + k.line.split(" ")[1], "ssh-ed25519 " + key("ssh-rsa").line.split(" ")[1],
    PRIV, "", null, 42, "ssh-ed25519 " + "A".repeat(60) + "*"]) {
    assert.equal(ssh.parseKey(bad), null, String(bad).slice(0, 30));
  }
});

test("add, list and remove keys; the file gets sshd's modes", () => {
  const a = key(), b = key("ssh-ed25519", Buffer.alloc(32, 9), "tablet");
  assert.deepEqual(ssh.addKey(a.line), { ok: true, fp: a.fp, added: true });
  assert.deepEqual(ssh.addKey(a.line + "  "), { ok: true, fp: a.fp, added: false });
  assert.equal(ssh.addKey(b.line).added, true);
  assert.deepEqual(ssh.listKeys().map((x) => x.fp), [a.fp, b.fp]);
  const f = process.env.PHONE_SSH_KEYS;
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  // a comment line and a line the owner wrote by hand stay
  fs.appendFileSync(f, "# keep me\n");
  assert.deepEqual(ssh.removeKey(a.fp), { ok: true, removed: true });
  assert.deepEqual(ssh.removeKey(a.fp), { ok: true, removed: false });
  assert.equal(fs.readFileSync(f, "utf8"), b.line + "\n# keep me\n");
  assert.equal(ssh.removeKey("md5:x").code, "format");
});

test("refused: private keys, several lines, junk", () => {
  assert.match(ssh.addKey(PRIV + "\nb3Blbn\n" + PRIV_END).error, /one public key|private key/);
  assert.match(ssh.addKey(PRIV + " b3Blbn").error, /private key/);
  assert.equal(ssh.addKey(key().line + "\n" + key("ssh-rsa", Buffer.alloc(270)).line).code, "format");
  assert.equal(ssh.addKey("hello").code, "format");
  assert.equal(ssh.addKey(undefined).code, "format");
  // sshd would read the first word as options and reject the line (review of #44)
  assert.equal(ssh.addKey("Public key: " + key().line).code, "format");
});

test("a pasted key is written as type, key and comment", () => {
  const f = process.env.PHONE_SSH_KEYS, k = key("ssh-ed25519", Buffer.alloc(32, 4), "my   mac");
  fs.rmSync(f, { force: true });
  assert.equal(ssh.addKey("  " + k.line.replace(" ", "\t  ") + "  ").added, true);
  assert.equal(fs.readFileSync(f, "utf8"), k.line.split(/\s+/).join(" ") + "\n");
  fs.rmSync(f);
});

test("a keys file the owner can't read: an error, never rewritten (review of #44)", { skip: process.getuid?.() === 0 && "root reads anything" }, async () => {
  const f = process.env.PHONE_SSH_KEYS, a = key("ssh-ed25519", Buffer.alloc(32, 6), "old");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, a.line + "\n");
  fs.chmodSync(f, 0);
  try {
    const r = ssh.addKey(key("ssh-ed25519", Buffer.alloc(32, 8)).line);
    assert.equal(r.code, "system");
    assert.match(r.error, /sudo chown/);
    assert.equal(ssh.removeKey(a.fp).code, "system");
    const st = await ssh.state();
    assert.deepEqual(st.keys, []);
    assert.match(st.keysError, /can't be read/);
  } finally { fs.chmodSync(f, 0o600); }
  assert.equal(fs.readFileSync(f, "utf8"), a.line + "\n");
  fs.rmSync(f);
});

test("a link instead of authorized_keys is never read or written", () => {
  const f = process.env.PHONE_SSH_KEYS, other = path.join(TMP, "elsewhere");
  fs.writeFileSync(other, key().line + "\n");
  fs.rmSync(f, { force: true });
  fs.symlinkSync(other, f);
  assert.throws(() => ssh.listKeys(), /link/);
  assert.equal(ssh.addKey(key("ssh-ed25519", Buffer.alloc(32, 3)).line).code, "system");
  assert.equal(fs.readFileSync(other, "utf8"), key().line + "\n");
  fs.rmSync(f);
});

test("status, switch and the helper's answers", async () => {
  const st = await ssh.state();
  assert.equal(st.enabled, false);
  assert.equal(st.fixed, false);
  assert.equal(st.needsAuth, "pin");
  assert.equal(typeof st.user, "string");
  const wrong = await ssh.set(true, { pin: "000000" });
  assert.equal(wrong.code, "wrong");
  assert.equal(ssh.httpFor(wrong), 403);
  assert.deepEqual(await ssh.set(true, { pin: "123456" }), { ok: true, enabled: true });
  assert.deepEqual(await ssh.set(false), { ok: true, enabled: false });
  assert.equal((await ssh.set("yes")).code, "format");
  const req = seen.filter((r) => r.op === "ssh");
  assert.deepEqual(req.map((r) => r.enable), [true, true, false]);
  assert.equal(ssh.httpFor({ code: "need-key" }), 400);
  assert.equal(ssh.httpFor({ code: "dev" }), 409);
});

test("keys and the switch: the phone's own screens only (review of #44)", () => {
  assert.equal(ssh.shellOnly("shell"), null);
  for (const from of ["other", undefined, "app"]) {
    const r = ssh.shellOnly(from);
    assert.equal(r.code, "shell-only");
    assert.equal(ssh.httpFor(r), 403);
  }
  // server.mjs asks before every POST under /api/ssh
  const src = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.ok(src.includes(`if ((p === "/api/ssh" || p.startsWith("/api/ssh/")) && req.method === "POST") {
      const no = sshctl.shellOnly(fromShell(req) ? "shell" : "other");`), "the shell-only check in server.mjs");
});

test("an old or missing helper means a development phone: fixed, card hidden", () => {
  assert.equal(ssh.shape({ ok: false, code: "down" }).fixed, true);
  assert.equal(ssh.shape({ ok: true, agentsRoot: true }).fixed, true);
  assert.equal(ssh.shape({ ok: true, ssh: true, sshFixed: true, sshAuth: null }).needsAuth, null);
});
