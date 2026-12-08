// Checks for shell/fprint.mjs (list, enrol, verify, delete, the spot and Finger trigger, the lock screen unlock loop)
// against a real fpjvd with the fake backend on a private D-Bus. Needs the wrapper that starts those:
//   sh phone-seed/shell/test/fprint-e2e.sh        (on the phone; touches no sensor, screen or real bus)
// Env from the wrapper: DBUS_SYSTEM_BUS_ADDRESS (the private bus), FPJV_FAKE_DIR, HOME (scratch, with a brightnessctl shim).

import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { setBroadcast } from "../util.mjs";
import * as fprint from "../fprint.mjs";
import * as lockpin from "../lockpin.mjs";

const FAKE = process.env.FPJV_FAKE_DIR;
// Only through fprint-e2e.sh (a fake reader on a private bus, its own phone-pin socket). Run bare it would reach the real
// fpjvd, which holds the owner's prints (this file renames and deletes prints), and unlink /run/phone-pin.sock as root
// (issue #1061, 2026-11-07).
if (!FAKE || !process.env.PHONE_PIN_SOCK) {
  console.log("fprint.test.mjs: skipped, run it with sh shell/test/fprint-e2e.sh (fake reader, private bus)");
  process.exit(0);
}
const BRIGHT_LOG = path.join(process.env.HOME, "brightness.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let events = [];
setBroadcast((e) => events.push(e));
const script = (name, text) => fs.writeFileSync(path.join(FAKE, name), text);
const waitFor = async (pred, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(50); } return pred(); };
// What a finger on the ring does: the spot and HBM on, the capture trigger, then off again once the result is in.
const touch = async () => { const r = await fprint.spot(true, true); await sleep(150); await fprint.spot(false); return r; };
async function touchUntil(pred, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !pred()) { await touch(); await waitFor(pred, 1200); }
  return pred();
}

let passed = 0, failed = 0;
async function test(name, fn) {
  events = [];
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 4).join("\n     ")}`); }
}

// A stand-in for phone-pin on PHONE_PIN_SOCK (the wrapper points fpjvd and lockpin.mjs at it), with the protocol of
// docs/SECURITY.md: fpjvd (root) reports bio match/nomatch, a match is a single-use ticket for 10 s, "grant" with the
// PIN 1234 opens one grant, fpjvd's "granted" consumes it, 5 misses or `strong` refuse a biometric.
let pinSt = null;
function stubPin(o = {}) { pinSt = { bio: 0, unlocks: [], strong: o.strong || null, ticket: 0, grants: 0, asked: [] }; return { st: pinSt }; }
stubPin();
const strongNow = () => pinSt.strong || (pinSt.bio >= 5 ? "biometric" : null);
const pinServer = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    const i = buf.indexOf("\n");
    if (i < 0) return;
    const q = JSON.parse(buf.slice(0, i)), st = pinSt;
    st.asked.push(q.op);
    let r = { ok: false, code: "op" };
    if (q.op === "status") r = { ok: true, pinSet: true, strong: strongNow(), bioFails: st.bio };
    else if (q.op === "bio") { if (q.result === "match") st.ticket = Date.now(); else st.bio++; r = { ok: true }; }
    else if (q.op === "biofail") r = { ok: true, strong: strongNow() };                 // a no-op from uid 1000
    else if (q.op === "grant") r = q.pin === "1234" ? (st.grants = 1, { ok: true }) : { ok: false, code: "pin" };
    else if (q.op === "granted") { r = { ok: true, granted: st.grants > 0 }; if (q.consume && st.grants) st.grants--; }
    else if (q.op === "unlock") {
      const why = strongNow();
      if (why) r = { ok: false, code: "strong", reason: why };
      else if (q.method === "fingerprint" && !(st.ticket && Date.now() - st.ticket < 10000)) r = { ok: false, code: "ticket" };
      else { st.ticket = 0; st.unlocks.push(q.method); r = { ok: true }; }
    }
    c.end(JSON.stringify(r) + "\n");
  });
});
try { fs.unlinkSync(lockpin.SOCK); } catch { /* none */ }
await new Promise((ok) => pinServer.listen(lockpin.SOCK, ok));
fs.chmodSync(lockpin.SOCK, 0o666);
function deps(pin, state = { locked: true }) {
  const d = { unlocked: [], broadcast: (e) => events.push(e), isLocked: () => state.locked, doUnlock: (who) => { d.unlocked.push(who); state.locked = false; } };
  return d;
}
const verifyEvents = () => events.filter((e) => e.type === "fingerprint-verify").map((e) => e.result);
const idle = async () => { fprint.cancel(); await waitFor(() => !fprint.verifying(), 5000); await sleep(300); };

await test("list: the reader is available, no prints yet, limit and steps come from fpjvd", async () => {
  const l = await fprint.list();
  assert.equal(l.available, true);
  assert.equal(l.fingers.length, 0);
  assert.equal(l.max, 5);
  assert.match(l.device, /JV0301/);
});

await test("enrol: steps arrive as events, the Finger trigger follows the HBM write, the print is listed", async () => {
  fs.writeFileSync(BRIGHT_LOG, "");
  assert.equal(await fprint.grant("1234"), null, "the PIN opens a grant");
  assert.equal(fprint.enroll("left-index-finger").ok, true);
  assert.equal(fprint.enroll("right-thumb").ok, false, "one reader operation at a time");
  assert.ok(await touchUntil(() => events.some((e) => e.type === "fingerprint-enroll" && e.done), 40000), "enrol finished");
  const en = events.filter((e) => e.type === "fingerprint-enroll");
  assert.equal(en.at(-1).result, "enroll-completed");
  assert.ok(en.some((e) => e.result === "enroll-retry-scan") && en.some((e) => e.result === "enroll-remove-and-retry"), "retries were reported");
  assert.equal(en.at(-1).stage, en.at(-1).of);
  assert.ok(en.filter((e) => e.result === "enroll-stage-passed").length >= 4);
  const l = await fprint.list();
  assert.deepEqual(l.fingers.map((f) => f.finger), ["left-index-finger"]);
  assert.equal(l.fingers[0].name, "Fingerprint 1");
  const log = fs.readFileSync(BRIGHT_LOG, "utf8");
  assert.match(log, /set 4095/);
  assert.match(log, /set 1000/, "the level before the spot is put back");
});

await test("spot: Finger with nothing running is not sent", async () => {
  const r = await fprint.spot(true, true);
  assert.equal(r.finger, false);
  await fprint.spot(false);
});

await test("rename and delete", async () => {
  assert.equal(fprint.rename("left-index-finger", "Left pointer").ok, true);
  assert.equal((await fprint.list()).fingers[0].name, "Left pointer");
  await fprint.grant("1234");
  await fprint.enroll("right-index-finger");
  assert.ok(await touchUntil(() => events.some((e) => e.type === "fingerprint-enroll" && e.done), 40000));
  assert.equal((await fprint.list()).fingers.length, 2);
  assert.equal((await fprint.remove("left-index-finger")).ok, false, "delete without a fresh grant is refused (the enrol used it up)");
  await fprint.grant("1234");
  const d = await fprint.remove("left-index-finger");
  assert.equal(d.ok, true);
  assert.deepEqual((await fprint.list()).fingers.map((f) => f.finger), ["right-index-finger"]);
});

await test("lock screen: a match unlocks through phone-pin", async () => {
  script("verify", "match\n");
  const pin = stubPin(), d = deps(pin);
  assert.equal(fprint.startUnlock(d).ok, true);
  assert.equal(fprint.startUnlock(d).ok, true, "asking again while it runs is fine");
  assert.ok(await touchUntil(() => d.unlocked.length > 0));
  assert.deepEqual(d.unlocked, ["fingerprint"]);
  assert.deepEqual(pin.st.unlocks, ["fingerprint"]);
  assert.ok(verifyEvents().includes("verify-match"));
  await idle();
});

await test("lock screen: misses count, verify restarts by itself, a later match unlocks", async () => {
  script("verify", "nomatch\nretry\nnomatch\nmatch\n");
  const pin = stubPin(), d = deps(pin);
  fprint.startUnlock(d);
  assert.ok(await touchUntil(() => d.unlocked.length > 0, 30000));
  assert.equal(pin.st.bio, 2, "two misses were reported to phone-pin");
  assert.deepEqual(verifyEvents().filter((r) => r !== "verify-retry-scan"), ["verify-no-match", "verify-no-match", "verify-match"]);
  assert.ok(verifyEvents().includes("verify-retry-scan"), "retry is passed to the page");
  await idle();
});

await test("lock screen: the fifth miss demands the PIN and stops", async () => {
  script("verify", "nomatch\nnomatch\nnomatch\nnomatch\nnomatch\nmatch\n");
  const pin = stubPin(), d = deps(pin);
  fprint.startUnlock(d);
  assert.ok(await touchUntil(() => events.some((e) => e.result === "pin-required"), 40000));
  assert.equal(pin.st.bio, 5);
  assert.equal(events.find((e) => e.result === "pin-required").reason, "biometric");
  await sleep(1500);
  assert.equal(d.unlocked.length, 0);
  assert.equal(fprint.verifying(), false, "no new verify after the PIN was demanded");
  fprint.touchRestart();
  await sleep(500);
  assert.equal(fprint.verifying(), false, "a touch does not restart it either");
  await idle();
  script("verify", "");
});

await test("lock screen: a match is refused when the policy turned strong meanwhile", async () => {
  script("verify", "match\n");
  const pin = stubPin(), d = deps(pin);
  fprint.startUnlock(d);
  await sleep(1200);
  pin.st.strong = "4h";
  assert.ok(await touchUntil(() => events.some((e) => e.result === "pin-required")));
  assert.equal(d.unlocked.length, 0);
  await idle();
});

await test("lock screen: after the helper stopped (timeout), the next touch starts verify again", async () => {
  script("verify", "match\n");
  const pin = stubPin(), d = deps(pin);
  fprint.startUnlock(d);
  assert.ok(await waitFor(() => fprint.verifying()));
  await sleep(1500);
  execFileSync("pkill", ["-TERM", "-f", "fprint-helper.py (--serve|verify)"]);     // the helper's own 60 s timeout ends it the same way
  assert.ok(await waitFor(() => !fprint.verifying(), 5000), "helper gone");
  assert.equal(d.unlocked.length, 0);
  // what the server does on a touch (spot with finger): restart verify, then spot() asks fpjvd until the helper is up
  fprint.touchRestart();
  assert.equal(fprint.verifying(), true);
  const r = await fprint.spot(true, true);
  assert.equal(r.finger, true, "Finger was accepted once the new verify was running");
  await fprint.spot(false);
  assert.ok(await waitFor(() => d.unlocked.length > 0), "unlocked");
  await idle();
});

await test("cancel stops the reader and a second use works", async () => {
  script("verify", "match\n");
  const d = deps(stubPin(), { locked: true });
  fprint.startUnlock(d);
  assert.ok(await waitFor(() => fprint.verifying()));
  assert.equal(fprint.cancel(), true);
  assert.ok(await waitFor(() => !fprint.verifying(), 5000));
  fprint.touchRestart();
  await sleep(400);
  assert.equal(fprint.verifying(), false, "cancel clears the want: a touch does not bring it back");
  const l = await fprint.list();
  assert.equal(l.available, true);
});

await test("enrol without a grant is refused by fpjvd itself (the server's PIN route skipped)", async () => {
  stubPin();
  assert.equal(fprint.enroll("left-thumb").ok, true, "the helper starts");
  assert.ok(await waitFor(() => events.some((e) => e.type === "fingerprint-enroll" && e.ok === false), 8000), "refused");
  assert.match(events.find((e) => e.type === "fingerprint-enroll" && e.ok === false).error, /PIN/);
  assert.equal((await fprint.list()).fingers.some((f) => f.finger === "left-thumb"), false);
  await waitFor(() => !fprint.busy(), 5000);
});

await test("a wrong PIN opens no grant", async () => {
  stubPin();
  const no = await fprint.grant("0000");
  assert.ok(no && no[0] === 403);
  assert.equal(pinSt.grants, 0);
});

await test("a forged verify-match signal from another bus client does not unlock", async () => {
  script("verify", "nomatch\n");
  const pin = stubPin(), d = deps(pin);
  fprint.startUnlock(d);
  assert.ok(await waitFor(() => fprint.verifying()));
  await sleep(1200);
  // a client that is not fpjvd sends VerifyStatus(verify-match, true) straight to the helper's connection
  execFileSync("python3", ["-c", `
import os, gi
from gi.repository import Gio, GLib
b = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
D = "org.freedesktop.DBus"
names = b.call_sync(D, "/org/freedesktop/DBus", D, "ListNames", None, None, 0, 3000, None).unpack()[0]
for n in names:
    if not n.startswith(":"): continue
    try: pid = b.call_sync(D, "/org/freedesktop/DBus", D, "GetConnectionUnixProcessID", GLib.Variant("(s)", (n,)), None, 0, 3000, None).unpack()[0]
    except GLib.Error: continue
    try: cmd = open("/proc/%d/cmdline" % pid).read()
    except OSError: continue
    if "fprint-helper.py" in cmd and "verify" in cmd:
        b.emit_signal(n, "/net/reactivated/Fprint/Device/0", "net.reactivated.Fprint.Device", "VerifyStatus", GLib.Variant("(sb)", ("verify-match", True)))
        b.flush_sync(None)
        print("sent to", n)
`], { stdio: "inherit" });
  await sleep(1500);
  assert.equal(d.unlocked.length, 0, "not unlocked");
  assert.ok(!verifyEvents().includes("verify-match"), "the helper dropped it");
  // and phone-pin refuses a fingerprint unlock that no match from fpjvd backs
  const u = await lockpin.unlockWith("fingerprint");
  assert.equal(u.ok, false);
  await idle();
  script("verify", "");
});

await test("locking during Try it stops the test and the lock screen's verify takes the reader", async () => {
  script("verify", "match\nmatch\nmatch\n");
  stubPin();
  assert.equal(fprint.test().ok, true);
  assert.ok(await waitFor(() => fprint.busy()));
  const d = deps(pinSt);
  assert.equal(fprint.startUnlock(d).ok, true);
  assert.ok(await waitFor(() => fprint.verifying(), 6000), "the lock screen verify runs");
  assert.ok(await touchUntil(() => d.unlocked.length > 0), "and a match unlocks");
  await idle();
  script("verify", "");
});

await test("delete all", async () => {
  await fprint.grant("1234");
  const d = await fprint.remove("all");
  assert.equal(d.ok, true);
  assert.equal((await fprint.list()).fingers.length, 0);
});

pinServer.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
