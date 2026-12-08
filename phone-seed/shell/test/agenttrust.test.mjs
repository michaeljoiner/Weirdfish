// Checks for shell/agenttrust.mjs (board #86): the owner's "don't ask while an agent is working" setting, through the
// real "Confirm it's you" engine (authconfirm.mjs) with a fake sheet and clock. docs/SECURITY.md decision 8 (T1 to T8).
// node --test shell/test/agenttrust.test.mjs   (Mac, PC or phone; touches nothing outside the process)

import test from "node:test";
import assert from "node:assert/strict";
import * as auth from "../authconfirm.mjs";
import * as T from "../agenttrust.mjs";
import { patchFor, summary } from "../ui/settings-agenttrust.js";

let now = 1e9, locked = false, pin = { pinSet: true }, opened = [], logs = [], settings = {}, working = true;
const sheet = { open: async (req) => { opened.push(req); return true; }, close: () => {} };
function setup(trust = undefined) {
  auth._reset(); T._reset();
  now = 1e9; locked = false; pin = { pinSet: true }; opened = []; logs = []; working = true;
  settings = trust === undefined ? {} : { agentTrust: trust };
  T.init({ settings: () => settings, agentWorking: () => working, now: () => now });
  auth.init({ isLocked: () => locked, pinStatus: async () => pin, sheet, log: (l) => logs.push(l), now: () => now, trust: T });
}
const tick = () => new Promise((r) => setImmediate(r));
async function answer(res) { await tick(); await tick(); return auth.finish(opened[opened.length - 1].id, res); }
const TAP = { reason: "Agent wants to tap Delete in Notes", app: "agent", by: "agent", trust: "apps" };
const TEXT = { reason: "Text +15550102020 (new number): \"on my way\"", app: "messages", by: "agent", trust: "messages" };
// a confirm the sheet would have to answer: resolves to "sheet" if one opened (then cancels it), else the result
async function outcome(q) {
  const p = auth.confirm(q);
  await tick(); await tick(); await tick();
  if (opened.length && auth.active()) {
    auth.finish(opened.at(-1).id, { confirmed: false, reason: "cancel" }); await p;
    auth._reset();          // the C6 rate limits are authconfirm.test.mjs's; here many sheets in a row are fine
    return "sheet";
  }
  return p;
}

test("defaults: don't ask while unlocked, for taps and texts, not the voice assistant", () => {
  setup();
  assert.deepEqual(T.policy(), { mode: "unlocked", cats: { apps: true, messages: true, assistant: false } });
  assert.deepEqual(T.policy({ agentTrust: { mode: "nonsense", cats: { apps: "yes", messages: false } } }),
    { mode: "unlocked", cats: { apps: true, messages: false, assistant: false } }, "bad values fall back, good ones stay");
});

test("an agent's tap on the unlocked phone while it works: no sheet, a trust token, logged", async () => {
  setup();
  const r = await outcome(TAP);
  assert.equal(r.confirmed, true);
  assert.equal(r.method, "trust");
  assert.equal(r.trusted, "unlocked");
  assert.equal(opened.length, 0, "no sheet");
  assert.match(logs.at(-1), /auth: confirm app=agent by=agent .* -> yes \(trust: unlocked\)/);
  assert.ok(!logs.join("\n").includes("Delete"), "the log never carries the reason text");
});

test("a trusted text gives a token the messages route can consume once, for its own reason only", async () => {
  setup();
  const r = await outcome(TEXT);
  assert.equal(r.method, "trust");
  assert.equal(auth.consumeMethod({ token: r.token, app: "messages", reason: "Text someone else" }), null);
  const r2 = await outcome(TEXT);
  assert.equal(auth.consumeMethod({ token: r2.token, app: "messages", reason: TEXT.reason }), "trust");
  assert.equal(auth.consume({ token: r2.token, app: "messages", reason: TEXT.reason }), false, "single use");
});

test("no trust: locked, no passcode, no agent run, or the owner said ask", async () => {
  setup(); locked = true;
  assert.equal((await outcome(TAP)).reason, "locked");
  setup(); pin = { pinSet: false };
  assert.equal((await outcome(TAP)).reason, "no-passcode");
  setup(); working = false;
  assert.equal(await outcome(TAP), "sheet");
  setup(); T.init({ agentWorking: () => { throw new Error("x"); } });
  assert.equal(await outcome(TAP), "sheet", "an error reading the run state is a no");
  setup({ mode: "ask" });
  assert.equal(await outcome(TAP), "sheet");
  setup({ mode: "unlocked", cats: { apps: false } });
  assert.equal(await outcome(TAP), "sheet");
  assert.equal((await outcome(TEXT)).method, "trust", "the other category stays");
});

test("hard lines: passwords, passkeys, mods, security, HTTP callers and passcode-only requests always show the sheet", async () => {
  setup();
  // no category at all (every caller but agentuse, messages and voicegate; the HTTP route never passes one)
  assert.equal(await outcome({ reason: "Show the password for example.com", app: "passwords", by: "passwords" }), "sheet");
  // a category claimed by the wrong app or the wrong caller
  for (const q of [
    { reason: "Fill the password for example.com", app: "passwords", by: "agent", trust: "apps" },
    { reason: "Use a passkey for example.com", app: "browser", by: "agent", trust: "apps" },
    { reason: "Turn on the mod", app: "mods", by: "agent", trust: "apps" },
    { reason: "Agent wants to tap Delete", app: "proc.curl", by: "process", trust: "apps" },
    { reason: "Text +1555", app: "messages", by: "messages", trust: "messages" },      // the owner's own send
    { reason: "Agent wants to tap Delete", app: "agent", by: "agent", trust: "toString" },
    { reason: "Agent wants to tap Delete", app: "agent", by: "agent", trust: "assistant" },
  ]) assert.equal(await outcome(q), "sheet", JSON.stringify(q));
  // require:"passcode" and tap requests never
  const sec = auth.confirm({ reason: "Change security settings", app: "agent", by: "agent", trust: "apps", require: "passcode" });
  await tick(); await tick(); await tick();
  assert.equal(opened.at(-1).require, "passcode");
  auth.finish(opened.at(-1).id, { confirmed: false, reason: "cancel" }); await sec;
  const tap = auth.confirm({ reason: "Turn on Orange clock", app: "agent", by: "agent", trust: "apps", allowTap: "always" });
  await tick(); await tick(); await tick();
  assert.equal(opened.at(-1).tap, true);
  auth.finish(opened.at(-1).id, { confirmed: false, reason: "cancel" }); await tap;
});

test("the voice assistant is off by default and on when the owner adds it", async () => {
  const VOICE = { reason: "Assistant wants to open example.com (after reading the web)", app: "assistant", by: "assistant", trust: "assistant" };
  setup();
  assert.equal(await outcome(VOICE), "sheet");
  setup({ mode: "unlocked", cats: { assistant: true } });
  assert.equal((await outcome(VOICE)).method, "trust");
});

test("grace mode: one fingerprint or passcode yes, then 15 minutes without the sheet, ended by a lock", async () => {
  setup({ mode: "grace" });
  let p = auth.confirm(TAP);
  await answer({ confirmed: true, method: "fingerprint" });
  assert.equal((await p).method, "fingerprint");
  assert.match(logs.at(-1), /-> grace/);
  const r = await outcome(TEXT);
  assert.equal(r.trusted, "grace", "covers the other enabled categories too");
  now += T.GRACE_MS - 1000;
  assert.equal((await outcome(TAP)).trusted, "grace");
  assert.ok(T.state().graceLeftMs > 0);
  now += 2000;
  assert.equal(await outcome(TAP), "sheet", "15 minutes are up");
  // again, then a lock
  p = auth.confirm(TAP);
  await answer({ confirmed: true, method: "passcode" });
  await p;
  assert.equal((await outcome(TAP)).trusted, "grace");
  T.onLock();
  assert.equal(await outcome(TAP), "sheet", "a lock ends it");
  assert.equal(T.state().graceLeftMs, 0);
});

test("grace never starts from a yes outside its scope: a cancel, a tap OK, a password sheet, or ask mode", async () => {
  setup({ mode: "grace" });
  assert.equal(await outcome(TAP), "sheet");                         // cancelled
  assert.equal(await outcome(TAP), "sheet");
  setup({ mode: "grace" });
  let p = auth.confirm({ reason: "Show passwords", app: "passwords", by: "passwords" });
  await answer({ confirmed: true, method: "fingerprint" }); await p;
  assert.equal(await outcome(TAP), "sheet");
  assert.equal(T.granted(TAP, "tap"), false);
  assert.equal(T.granted(TAP, "trust"), false);
  setup({ mode: "ask" });
  p = auth.confirm(TAP);
  await answer({ confirmed: true, method: "fingerprint" }); await p;
  assert.equal(await outcome(TAP), "sheet");
});

test("a runaway loop gets the sheet back after 30 trusted steps a minute", async () => {
  setup();
  for (let i = 0; i < T.TRUST_PER_MINUTE; i++) assert.equal((await outcome(TAP)).method, "trust", "step " + i);
  assert.equal(await outcome(TAP), "sheet");
  now += 61000;
  assert.equal((await outcome(TAP)).method, "trust");
});

test("only the owner makes it looser: an agent's trusted token, a tap or nothing is refused", () => {
  const ask = { mode: "ask", cats: { apps: true, messages: true, assistant: false } };
  const on = T.normalize({ mode: "unlocked" }, ask);
  assert.equal(T.looser(ask, on), true);
  for (const proof of [null, undefined, "trust", "tap", "pin-ish"]) assert.equal(T.changeAllowed({ cur: ask, next: on, pinSet: true, proof }), false, String(proof));
  for (const proof of ["fingerprint", "passcode", "pin"]) assert.equal(T.changeAllowed({ cur: ask, next: on, pinSet: true, proof }), true, proof);
  // stricter needs nothing
  assert.equal(T.changeAllowed({ cur: on, next: ask, pinSet: true, proof: null }), true);
  assert.equal(T.looser(on, T.normalize({ cats: { messages: false } }, on)), false);
  // a category switched on is looser; in ask mode categories do not matter
  assert.equal(T.looser(on, T.normalize({ cats: { assistant: true } }, on)), true);
  assert.equal(T.looser(ask, T.normalize({ cats: { assistant: true } }, ask)), false);
  // grace to unlocked is looser, unlocked to grace is not
  assert.equal(T.looser(T.normalize({ mode: "grace" }, on), on), true);
  assert.equal(T.looser(on, T.normalize({ mode: "grace" }, on)), false);
  // normalize keeps unknown keys out
  assert.deepEqual(Object.keys(T.normalize({ mode: "unlocked", cats: { apps: false, passwords: true }, evil: 1 }, ask).cats).sort(), ["apps", "assistant", "messages"]);
});

test("the Settings page's switches map to the policy", () => {
  const s = { mode: "unlocked", cats: { apps: true, messages: true, assistant: false } };
  assert.deepEqual(patchFor(s, "unlocked", false), { mode: "grace" });
  assert.deepEqual(patchFor(s, "grace", false), { mode: "ask" });
  assert.deepEqual(patchFor(s, "assistant", true), { cats: { apps: true, messages: true, assistant: true } });
  assert.equal(summary(s), "Don't ask");
  assert.equal(summary({ ...s, mode: "ask" }), "Always ask");
});
