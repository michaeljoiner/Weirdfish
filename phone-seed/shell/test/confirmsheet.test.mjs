// Checks for shell/confirmsheet.mjs (the "Confirm it's you" sheet's server side, docs/SECURITY.md C1 to C9) with fake
// phone-pin, fprint and locker. node --test shell/test/confirmsheet.test.mjs  (Mac or phone; a temp dir as the runtime dir)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as auth from "../authconfirm.mjs";
import * as cs from "../confirmsheet.mjs";

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), "confirmsheet-"));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
let w;   // the world the fakes share

function setup(o = {}) {
  auth._reset();
  w = { locked: false, pin: { pinSet: true, strong: null, kind: "digits", len: 6 }, prints: 1, lockerUp: true, starts: 0,
    events: [], buzz: [], asks: [], verifyCb: null, verifying: false, cancels: 0, confirmAnswer: { ok: true, confirmed: true, method: "fingerprint" },
    passAnswer: { ok: false, code: "pin" }, who: { id: "flatpak.org.example.bank", name: "org.example.bank", kind: "flatpak" }, ...o };
  cs.init({
    run: RUN, readyMs: 300, log: () => {},
    isLocked: () => w.locked,
    lockpin: { status: async () => w.pin, ask: async (q) => {
      if (q.op === "mark-get") { w.markGets = (w.markGets || 0) + 1; return { ok: true, mark: w.mark || "" }; }
      w.asks.push(q); return q.method === "passcode" ? w.passAnswer : w.confirmAnswer; } },
    fprint: { list: async () => ({ available: true, fingers: Array(w.prints).fill({ finger: "right-thumb" }) }),
      verify: (cb, kind) => { w.verifyCb = cb; w.verifyKind = kind; w.verifying = true; return { ok: true }; },
      busy: () => w.verifying, cancel: () => { w.cancels++; w.verifying = false; }, testStop: () => {} },
    broadcast: (e) => w.events.push(e), haptic: (p) => w.buzz.push(p),
    startLocker: () => { w.starts++; }, lockerActive: async () => w.lockerUp,
    identify: async () => w.who,
    fromLocker: (req) => !!(req && req.locker),     // the real check is the connection (phone-locker's WebKit)
  });
}
const sheet = (op, extra = {}) => cs.route("/api/auth/sheet", "POST", { id: w.id, op, ...extra }, {});
// start a confirm and play the locker + page up to "ready"
async function begin(req = { reason: "Show saved passwords", app: "passwords" }) {
  const p = auth.confirm(req);
  await tick(5);
  const cur = await cs.route("/api/auth/current", "GET", {}, {});
  w.id = cur[1].id;
  assert.ok(w.id, "a request is running");
  assert.equal(JSON.parse(fs.readFileSync(path.join(RUN, "phone-confirm.json"), "utf8")).id, w.id);
  fs.writeFileSync(path.join(RUN, "phone-confirm-held"), w.id);
  const r = await sheet("ready");
  return { p, ready: r };
}
const end = () => { try { fs.rmSync(path.join(RUN, "phone-confirm-held"), { force: true }); } catch { /* none */ } };

test("open starts the locker; a sheet that never says ready is unavailable and leaves no file", async () => {
  setup();
  const r = await auth.confirm({ reason: "x", app: "agent" });
  assert.equal(w.starts, 1);
  assert.equal(r.reason, "unavailable");
  assert.equal(fs.existsSync(path.join(RUN, "phone-confirm.json")), false);
});

test("ready answers the methods and starts one confirm verify; a fingerprint match through phone-pin confirms", async () => {
  setup();
  const { p, ready } = await begin();
  assert.equal(ready[0], 200);
  assert.equal(ready[1].fingerprint, true);
  assert.equal(ready[1].passcode, true);
  assert.equal(w.verifyKind, "confirm");
  await w.verifyCb({ result: "verify-match" });
  const res = await p;
  assert.equal(res.confirmed, true);
  assert.equal(res.method, "fingerprint");
  assert.deepEqual(w.asks[0], { op: "confirm", method: "fingerprint" });
  assert.ok(w.buzz.includes("success"));
  assert.ok(w.events.some((e) => e.type === "auth-confirm-end" && e.id === w.id));
  assert.equal(fs.existsSync(path.join(RUN, "phone-confirm.json")), false);
  end();
});

test("a match phone-pin refuses (no ticket, policy) is not a confirm: the sheet is asked for the passcode", async () => {
  setup({ confirmAnswer: { ok: false, code: "strong", reason: "biometric" } });
  const { p } = await begin();
  await w.verifyCb({ result: "verify-match" });
  assert.ok(w.events.some((e) => e.event === "pin-required" && e.reason === "biometric"));
  assert.equal(auth.active(), true, "still waiting");
  await sheet("cancel");
  assert.equal((await p).confirmed, false);
  end();
});

test("strong policy or no prints: no fingerprint verify at all", async () => {
  for (const o of [{ pin: { pinSet: true, strong: "boot" } }, { prints: 0 }]) {
    setup(o);
    const { p, ready } = await begin();
    assert.equal(ready[1].fingerprint, false);
    assert.equal(w.verifyCb, null);
    await sheet("cancel");
    await p;
    end();
  }
});

test("passcode: wrong is 403 and counted by phone-pin, a wait is 429, right confirms", async () => {
  setup();
  const { p } = await begin();
  let r = await sheet("passcode", { pin: "000000" });
  assert.equal(r[0], 403);
  w.passAnswer = { ok: false, code: "wait", retryMs: 30000 };
  r = await sheet("passcode", { pin: "000000" });
  assert.equal(r[0], 429);
  assert.equal(r[1].retryMs, 30000);
  w.passAnswer = { ok: true, confirmed: true, method: "passcode" };
  r = await sheet("passcode", { pin: "482916" });
  assert.equal(r[0], 200);
  const res = await p;
  assert.equal(res.method, "passcode");
  for (const q of w.asks.filter((q) => q.method === "passcode")) assert.equal(q.op, "confirm");
  assert.ok(!JSON.stringify(w.events).includes("482916"), "the passcode is never broadcast");
  end();
});

test("a no-match buzzes, says so and starts the next verify; 5 misses (strong) switch to the passcode", async () => {
  setup();
  const { p } = await begin();
  const first = w.verifyCb;
  w.verifying = false;
  await first({ result: "verify-no-match" });
  assert.ok(w.events.some((e) => e.event === "no-match"));
  assert.ok(w.buzz.includes("error"));
  await tick(300);
  assert.notEqual(w.verifyCb, first, "a new verify");
  w.pin = { ...w.pin, strong: "biometric" };
  await w.verifyCb({ result: "verify-no-match" });
  assert.ok(w.events.some((e) => e.event === "pin-required"));
  await sheet("cancel");
  await p;
  end();
});

test("the sheet's routes only act on the running request id", async () => {
  setup();
  const { p } = await begin();
  const real = w.id;
  w.id = "AAAAAAAAAAAAAAAA";
  assert.equal((await sheet("cancel"))[0], 409);
  assert.equal((await sheet("passcode", { pin: "482916" }))[0], 409);
  assert.equal(w.asks.length, 0, "phone-pin never asked for a stranger id");
  w.id = real;
  await sheet("cancel");
  assert.equal((await p).reason, "cancel");
  end();
});

test("a lock while the sheet is up ends it as a no", async () => {
  setup();
  const { p } = await begin();
  cs.onLock();
  assert.equal((await p).reason, "locked");
  end();
});

test("the locker going away ends it as a no (sheet-gone)", async () => {
  setup();
  const { p } = await begin();
  await tick(1100);           // the watch saw the held marker
  w.lockerUp = false;
  assert.equal((await p).reason, "sheet-gone");
  end();
});

test("the held marker going away ends it as a no", async () => {
  setup();
  const { p } = await begin();
  await tick(1100);
  end();
  assert.equal((await p).reason, "sheet-gone");
});

test("HTTP callers are named by the connection, not the body; unknown callers are refused; tokens bind to that name", async () => {
  setup();
  const call = cs.route("/api/auth/confirm", "POST", { reason: "Pay 12.00 to Cafe", app: "agent" }, {});
  await tick(5);
  const cur = (await cs.route("/api/auth/current", "GET", {}, {}))[1];
  assert.equal(cur.app, "flatpak.org.example.bank", "the body's app is ignored");
  assert.equal(cur.who, "org.example.bank");
  w.id = cur.id;
  fs.writeFileSync(path.join(RUN, "phone-confirm-held"), w.id);
  await sheet("ready");
  await w.verifyCb({ result: "verify-match" });
  const [, res] = await call;
  assert.equal(res.confirmed, true);
  w.who = { id: "flatpak.org.evil", kind: "flatpak" };
  assert.equal((await cs.route("/api/auth/consume", "POST", { token: res.token, reason: "Pay 12.00 to Cafe" }, {}))[1].valid, false, "another app cannot use it (and it is burnt)");
  end();
  setup({ who: null });
  assert.equal((await cs.route("/api/auth/confirm", "POST", { reason: "x" }, {}))[0], 403);
});

test("the caller's token is valid once for its own reason", async () => {
  setup();
  const call = cs.route("/api/auth/confirm", "POST", { reason: "Open Bank" }, {});
  await tick(5);
  w.id = (await cs.route("/api/auth/current", "GET", {}, {}))[1].id;
  await sheet("ready");
  await w.verifyCb({ result: "verify-match" });
  const [, res] = await call;
  assert.equal((await cs.route("/api/auth/consume", "POST", { token: res.token, reason: "Open Bank" }, {}))[1].valid, true);
  assert.equal((await cs.route("/api/auth/consume", "POST", { token: res.token, reason: "Open Bank" }, {}))[1].valid, false);
  end();
});

test("no confirm while locked; current says inactive", async () => {
  setup({ locked: true });
  assert.equal((await auth.confirm({ reason: "x", app: "agent" })).reason, "locked");
  assert.equal(w.starts, 0);
  assert.deepEqual((await cs.route("/api/auth/current", "GET", {}, {}))[1], { ok: true, active: false });
});

test("caller identification from /proc text", () => {
  const tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
    "   0: 0100007F:1E61 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1\n" +
    "   1: 0100007F:D431 0100007F:1E61 01 00000000:00000000 00:00000000 00000000  1000        0 424242 1\n" +
    "   2: 0100007F:1E61 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 424243 1\n";
  assert.equal(cs.parseTcp(tcp, 0xD431, 0x1E61), "424242", "the client's socket, not the server's");
  assert.equal(cs.parseTcp(tcp, 0xD432, 0x1E61), null);
  // the shared peer.mjs match (bug audit 2026-11-18): a 127.0.0.2 line with the same ports is not the caller's
  const spoof = tcp.replace("   1: 0100007F:D431", "   1: 0200007F:D431");
  assert.equal(cs.parseTcp(spoof, 0xD431, 0x1E61), null, "127.0.0.2 with the same ports does not match");
  assert.deepEqual(cs.appFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-org.mozilla.firefox-12345.scope\n", "/app/bin/firefox"),
    { id: "flatpak.org.mozilla.firefox", name: "org.mozilla.firefox", kind: "flatpak" });
  assert.deepEqual(cs.appFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/phone-agentd.service\n", "/usr/bin/node"),
    { id: "unit.phone-agentd", name: "phone-agentd", kind: "process" });
  assert.equal(cs.appFromCgroup("0::/user.slice/user-1000.slice/session-3.scope\n", "/usr/bin/Python3.13").id, "proc.python3.13");
  assert.equal(cs.appFromCgroup("", ""), null);
});

test("identifyFromProc refuses a connection that is not 127.0.0.1 on both ends", async () => {
  const req = { socket: { remoteAddress: "127.0.0.2", localAddress: "127.0.0.1", remotePort: 0xD431, localPort: 0x1E61 } };
  assert.equal(await cs.identifyFromProc(req, "/nonexistent"), null);
});

test.after(() => fs.rmSync(RUN, { recursive: true, force: true }));

test("require passcode: no fingerprint offered, a fingerprint finish is refused, the token says passcode", async () => {
  setup();
  const p = auth.confirm({ reason: "Turn off hide notification content", app: "settings", require: "passcode" });
  await tick(5);
  w.id = (await cs.route("/api/auth/current", "GET", {}, {}))[1].id;
  const ready = await sheet("ready");
  assert.equal(ready[1].fingerprint, false);
  assert.equal(w.verifyCb, null);
  auth.finish(w.id, { confirmed: true, method: "fingerprint" });
  const r1 = await p;
  assert.equal(r1.confirmed, false, "a fingerprint cannot answer a passcode-only request");
  setup({ passAnswer: { ok: true, confirmed: true, method: "passcode" } });
  const p2 = auth.confirm({ reason: "Turn off hide notification content", app: "settings", require: "passcode" });
  await tick(5);
  w.id = (await cs.route("/api/auth/current", "GET", {}, {}))[1].id;
  await sheet("ready");
  await sheet("passcode", { pin: "482916" });
  const r2 = await p2;
  assert.equal(auth.consumeMethod({ token: r2.token, app: "settings", reason: "Turn off hide notification content" }), "passcode");
  assert.equal((await auth.confirm({ reason: "x", app: "settings", require: "fingerprint" })).reason, "bad-request");
});

test("the confirm mark shows in current only while a confirm runs", async () => {
  setup({ mark: "otter" });
  assert.equal((await cs.route("/api/auth/current", "GET", {}, {}))[1].mark, undefined);
  const { p } = await begin();
  assert.equal((await cs.route("/api/auth/current", "GET", {}, {}))[1].mark, "otter");
  await sheet("cancel");
  await p;
  end();
});

// #269: the tap mode (a mod's OK). Allow is a tap on this protected sheet, taken only from the locker's own connection,
// so a token holder (an agent) can't press it for its own mod.
async function beginTap(req) {
  const p = auth.confirm({ reason: 'Allow the mod "Tick"', app: "mods", title: "Allow this mod?", detail: ["Made by Claude", "See the battery level"], ...req });
  await tick(5);
  const cur = await cs.route("/api/auth/current", "GET", {}, {});
  w.id = cur[1].id;
  fs.writeFileSync(path.join(RUN, "phone-confirm-held"), w.id);
  return { p, cur: cur[1], ready: await sheet("ready") };
}

test("tap request: no fingerprint, title and detail shown, Allow only from the locker", async () => {
  setup();
  const { p, cur, ready } = await beginTap({ allowTap: "always" });
  assert.equal(cur.title, "Allow this mod?");
  assert.deepEqual(cur.detail, ["Made by Claude", "See the battery level"]);
  assert.equal(ready[1].tap, true);
  assert.equal(ready[1].fingerprint, false);
  assert.equal(ready[1].passcode, false);
  assert.equal(w.verifyCb, null, "no fingerprint verify for a tap");
  let r = await sheet("allow");
  assert.equal(r[0], 403, "a token-only caller can't tap Allow");
  r = await cs.route("/api/auth/sheet", "POST", { id: "x" + w.id.slice(1), op: "allow" }, { locker: true });
  assert.equal(r[0], 409, "only the running request");
  r = await sheet("passcode", { pin: "482916" });
  assert.notEqual(r[0], 200);
  r = await cs.route("/api/auth/sheet", "POST", { id: w.id, op: "allow" }, { locker: true });
  assert.equal(r[0], 200);
  const res = await p;
  assert.equal(res.confirmed, true);
  assert.equal(res.method, "tap");
  assert.ok(w.buzz.includes("success"));
  end();
  // any other method on a tap request is a no
  setup();
  const t2 = await beginTap({ allowTap: "always" });
  auth.finish(w.id, { confirmed: true, method: "fingerprint" });
  assert.equal((await t2.p).confirmed, false, "a fingerprint can't answer a tap request");
  end();
});

test("tap request: Don't allow is a no", async () => {
  setup();
  const { p } = await beginTap({ allowTap: "always" });
  await sheet("cancel");
  assert.equal((await p).confirmed, false);
  end();
});

test("allowTap no-passcode: a tap only while no passcode is set; with one it is the normal sheet and a tap can't answer", async () => {
  setup({ pin: { pinSet: false } });
  const a = await beginTap({ allowTap: "no-passcode" });
  assert.equal(a.ready[1].tap, true);
  await cs.route("/api/auth/sheet", "POST", { id: w.id, op: "allow" }, { locker: true });
  assert.equal((await a.p).method, "tap");
  end();
  setup();
  const b = await beginTap({ allowTap: "no-passcode" });
  assert.notEqual(b.ready[1].tap, true);
  assert.equal(b.ready[1].fingerprint, true);
  const r = await cs.route("/api/auth/sheet", "POST", { id: w.id, op: "allow" }, { locker: true });
  assert.equal(r[0], 400);
  auth.finish(w.id, { confirmed: true, method: "tap" });
  assert.equal((await b.p).confirmed, false, "a tap can't answer a passcode request");
  end();
});

test("tap options are checked", async () => {
  setup();
  assert.equal((await auth.confirm({ reason: "x", app: "mods", allowTap: "sometimes" })).reason, "bad-request");
  assert.equal((await auth.confirm({ reason: "x", app: "mods", allowTap: "always", require: "passcode" })).reason, "bad-request");
  setup({ pin: { pinSet: false } });
  assert.equal((await auth.confirm({ reason: "x", app: "settings" })).reason, "no-passcode", "without allowTap nothing changes");
});
