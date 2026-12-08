// Checks for shell/authconfirm.mjs ("Confirm it's you", docs/SECURITY.md C1 to C9) with a fake sheet and clock.
// node --test shell/test/authconfirm.test.mjs   (Mac or phone; touches nothing outside the process)

import test from "node:test";
import assert from "node:assert/strict";
import * as auth from "../authconfirm.mjs";

let now = 1e9, locked = false, pin = { pinSet: true }, opened = [], closed = [], logs = [];
const sheet = { open: async (req) => { opened.push(req); return true; }, close: (id) => closed.push(id) };
function setup(over = {}) {
  auth._reset();
  now = 1e9; locked = false; pin = { pinSet: true }; opened = []; closed = []; logs = [];
  auth.init({ isLocked: () => locked, pinStatus: async () => pin, sheet, log: (l) => logs.push(l), now: () => now, ...over });
}
const tick = () => new Promise((r) => setImmediate(r));
async function answer(res) { await tick(); await tick(); return auth.finish(opened[opened.length - 1].id, res); }

test("a fingerprint yes gives a single-use token bound to the caller and the reason", async () => {
  setup();
  const p = auth.confirm({ reason: "Agent wants to tap \"Place order\" in Chromium", app: "agent", by: "agent" });
  assert.equal(await answer({ confirmed: true, method: "fingerprint" }), true);
  const r = await p;
  assert.equal(r.confirmed, true);
  assert.equal(r.method, "fingerprint");
  assert.ok(r.token && r.token.length >= 30);
  assert.equal(auth.active(), false);
  assert.deepEqual(closed, [opened[0].id]);
  assert.equal(auth.consume({ token: r.token, app: "agent", reason: "Agent wants to tap \"Place order\" in Chromium" }), true);
  assert.equal(auth.consume({ token: r.token, app: "agent", reason: "Agent wants to tap \"Place order\" in Chromium" }), false, "used once");
});

test("a token for another app, another reason or after 60 s is refused and burnt", async () => {
  for (const [app, reason, wait] of [["other", "Show passwords", 0], ["agent", "Delete all mail", 0], ["agent", "Show passwords", 61000]]) {
    setup();
    const p = auth.confirm({ reason: "Show passwords", app: "agent" });
    await answer({ confirmed: true, method: "passcode" });
    const r = await p;
    now += wait;
    assert.equal(auth.consume({ token: r.token, app, reason }), false);
    assert.equal(auth.consume({ token: r.token, app: "agent", reason: "Show passwords" }), false, "burnt by the failed try");
  }
});

test("cancel, timeout, a sheet that cannot open and errors are all a no without a token", async () => {
  setup();
  let p = auth.confirm({ reason: "Pay 12.00", app: "pay" });
  await answer({ confirmed: false, reason: "cancel" });
  assert.deepEqual(await p, { confirmed: false, method: null, reason: "cancel" });
  setup();
  p = auth.confirm({ reason: "Pay 12.00", app: "pay", timeoutMs: 5000 });
  const t0 = Date.now();
  const r = await p.then((x) => x);   // the real timer: 5 s minimum
  assert.equal(r.reason, "timeout");
  assert.ok(Date.now() - t0 >= 4900);
  setup({ sheet: { open: async () => false, close: () => {} } });
  assert.equal((await auth.confirm({ reason: "x", app: "pay" })).reason, "unavailable");
  setup({ sheet: { open: async () => { throw new Error("boom"); }, close: () => {} } });
  assert.equal((await auth.confirm({ reason: "x", app: "pay" })).reason, "unavailable");
  setup({ pinStatus: async () => { throw new Error("phone-pin down"); } });
  assert.equal((await auth.confirm({ reason: "x", app: "pay" })).reason, "error");
  assert.equal(auth.active(), false);
});

test("a yes needs a real method: finish() with anything else is a no", async () => {
  for (const res of [{ confirmed: true }, { confirmed: true, method: "none" }, { confirmed: "yes", method: "fingerprint" }]) {
    setup();
    const p = auth.confirm({ reason: "Open Bank", app: "applock" });
    await answer(res);
    assert.equal((await p).confirmed, false);
  }
});

test("finish() for an unknown or old request id does nothing", async () => {
  setup();
  const p = auth.confirm({ reason: "Open Bank", app: "applock" });
  await tick(); await tick();
  assert.equal(auth.finish("not-the-id", { confirmed: true, method: "fingerprint" }), false);
  assert.equal(auth.active(), true);
  const id = opened[0].id;
  auth.finish(id, { confirmed: false });
  await p;
  assert.equal(auth.finish(id, { confirmed: true, method: "fingerprint" }), false, "the old request is over");
});

test("locked, no passcode, no sheet, bad input: refused before any sheet opens", async () => {
  setup(); locked = true;
  assert.equal((await auth.confirm({ reason: "x", app: "a" })).reason, "locked");
  setup(); pin = { pinSet: false };
  assert.equal((await auth.confirm({ reason: "x", app: "a" })).reason, "no-passcode");
  setup({ sheet: null });
  assert.equal((await auth.confirm({ reason: "x", app: "a" })).reason, "unavailable");
  setup();
  for (const bad of [{ reason: "", app: "a" }, { reason: "x".repeat(141), app: "a" }, { reason: 7, app: "a" }, { reason: "x", app: "Bad App" }, { reason: "x" }, {}]) {
    assert.equal((await auth.confirm(bad)).reason, "bad-request", JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(opened.length, 0);
});

test("the reason is shown as plain text: controls and direction marks are removed", () => {
  assert.equal(auth.cleanReason("Pay ‮SU 01$‬  now\n"), "Pay SU 01$ now");
  assert.equal(auth.cleanReason("​​"), null);
});

test("one sheet at a time: a second request is busy, also during the first one's checks", async () => {
  let release;
  setup({ pinStatus: () => new Promise((r) => { release = () => r({ pinSet: true }); }) });
  const p1 = auth.confirm({ reason: "one", app: "a" });
  assert.equal((await auth.confirm({ reason: "two", app: "b" })).reason, "busy");
  release();
  await answer({ confirmed: false });
  await p1;
  assert.equal(auth.active(), false);
});

test("rate limits: 3 a minute, 10 an hour, 3 refusals in a row wait 5 minutes", async () => {
  setup();
  for (let i = 0; i < 3; i++) { const p = auth.confirm({ reason: "r" + i, app: "a" }); await answer({ confirmed: true, method: "fingerprint" }); await p; }
  assert.equal((await auth.confirm({ reason: "r3", app: "a" })).reason, "rate");
  const other = auth.confirm({ reason: "x", app: "b" });
  await answer({ confirmed: true, method: "fingerprint" });
  assert.equal((await other).confirmed, true, "limits are per caller");
  now += 61000;
  for (let i = 0; i < 7; i++) { const p = auth.confirm({ reason: "h" + i, app: "a" }); await answer({ confirmed: true, method: "fingerprint" }); await p; if (i % 3 === 2) now += 61000; }
  now += 61000;
  assert.equal((await auth.confirm({ reason: "h", app: "a" })).reason, "rate", "10 an hour");
  setup();
  for (let i = 0; i < 3; i++) { const p = auth.confirm({ reason: "n" + i, app: "c" }); await answer({ confirmed: false }); await p; now += 61000; }
  assert.equal((await auth.confirm({ reason: "n", app: "c" })).reason, "rate", "after 3 refusals");
  now += 5 * 60 * 1000;
  const p = auth.confirm({ reason: "n", app: "c" });
  await answer({ confirmed: true, method: "passcode" });
  assert.equal((await p).confirmed, true, "the wait is over");
});

test("the log has the caller and a hash, never the reason text", async () => {
  setup();
  const p = auth.confirm({ reason: "Send 500 dollars to Sam", app: "pay" });
  await answer({ confirmed: true, method: "fingerprint" });
  await p;
  assert.ok(logs.length >= 1);
  for (const l of logs) assert.ok(!/Sam|500/.test(l), l);
  assert.match(logs[logs.length - 1], /app=pay .* -> yes \(fingerprint\)/);
});
