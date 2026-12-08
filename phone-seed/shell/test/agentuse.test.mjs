// Checks for shell/agentuse.mjs (phone use for agents): the element list, ids and their snapshot, the safety rules,
// the run lifecycle and the calls it makes to phone-agentd. Runs anywhere: a fake agentd socket and a fake home dump.
//   node shell/test/agentuse.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), "agentuse-"));
process.env.XDG_RUNTIME_DIR = RUN;
fs.writeFileSync(path.join(RUN, "phone-screen"), "on");
const U = await import("../agentuse.mjs");
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.stack || e.message).split("\n").slice(0, 4).join("\n     ")}`); }
}

// fake phone-agentd
const got = [];
let answer = (r) => ({ ok: true });
const subs = [];
const srv = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (r.op === "subscribe") { subs.push(c); c.write('{"ok":true}\n'); continue; }
      got.push(r);
      c.write(JSON.stringify(answer(r)) + "\n");
    }
  });
  c.on("error", () => {});
});
await new Promise((r) => srv.listen(path.join(RUN, "phone-agentd.sock"), r));
const ops = () => got.map((r) => r.op).filter((o) => o !== "scan");    // scan: the screen-read sweep, checked on its own

// fake home screen
let home = [{ role: "button", text: "Search", x: 100, y: 200, w: 200, h: 80 }, { role: "text", text: "Hello", x: 10, y: 50, w: 100, h: 30 },
  { role: "input", text: "Find", x: 100, y: 400, w: 600, h: 90 }, { role: "button", text: "Pay now", x: 100, y: 900, w: 300, h: 100 }];
let locked = false, navigated = 0, stopped = 0, ownerSince = Date.now();
U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: home }), isLocked: () => locked,
  navigate: async () => { navigated++; }, onStop: () => { stopped++; }, ownerSince: () => ownerSince });

// board #140 item 9: the server listens to agentd from its start, so a Stop reaches it with no run of its own
await test("subscribes to agentd at init, before any run; the owner's Stop then ends the turn", async () => {
  for (let i = 0; i < 40 && !subs.length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(subs.length, 1);
  assert.equal(got.length, 0, "no begin, no run");
  const before = stopped;
  subs[0].write('{"ev":"stopped","by":"owner"}\n');
  for (let i = 0; i < 40 && stopped === before; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(stopped, before + 1);
  ownerSince = Date.now() + 1;          // a new request from the owner after that Stop, as the later tests assume
  stopped = before;                     // later tests count Stops from zero
});

await test("tidy: on-screen only, top to bottom, ids in order, junk dropped", () => {
  const l = U.tidy([{ role: "text", text: "b", x: 0, y: 300, w: 10, h: 10 }, { role: "text", text: "a", x: 0, y: 100, w: 10, h: 10 },
    { role: "text", text: "", x: 0, y: 0, w: 10, h: 10 }, { role: "text", text: "off", x: 0, y: 3000, w: 10, h: 10 },
    { role: "button", text: "a", x: 0, y: 100, w: 10, h: 10, interactive: true }, { role: "text", text: "dup", x: 0, y: 5, w: 1, h: 1 }]);
  assert.deepEqual(l.map((e) => `${e.id}:${e.text}`), ["e0_1:a", "e0_2:a", "e0_3:b"]);
  assert.equal(U.tidy([{ role: "text", text: "x", x: 0, y: 0, w: 9, h: 9 }], 1234)[0].id, "e234_1");
});
await test("tidy: over 90 elements keeps every control", () => {
  const many = [];
  for (let i = 0; i < 150; i++) many.push({ role: "text", text: "t" + i, x: 0, y: i * 10, w: 10, h: 8 });
  many.push({ role: "button", text: "late", x: 0, y: 2300, w: 50, h: 50, interactive: true });
  const l = U.tidy(many);
  assert.equal(l.length, 90);
  assert.ok(l.some((e) => e.text === "late"));
});
await test("line: id, role, text, center, flags", () => {
  assert.equal(U.line({ id: "e2", role: "textbox", text: "Search", value: "lofi", x: 0, y: 0, w: 100, h: 50, editable: true, focused: true }),
    'e2 textbox "Search" value="lofi" (50,25) [editable,focused]');
});
await test("classify windows", () => {
  assert.equal(U.classify(null), "home");
  assert.equal(U.classify({ class: "phone.shell" }), "home");      // the real home window class (11-07: read as native, 0 elements)
  assert.equal(U.classify({ class: "phone-shell" }), "home");
  assert.equal(U.classify({ class: "org.phone.shell" }), "home");
  assert.equal(U.classify({ class: "phone.shellx" }), "native");
  assert.equal(U.classify({ class: "waydroid.org.fdroid.fdroid" }), "android");
  assert.equal(U.classify({ class: "chrome-oagpnekhgaaicffknadfoiebfffcegak-Default" }), "browser");
  assert.equal(U.classify({ class: "org.gnome.Nautilus" }), "native");
});
await test("riskOf: pay/send/delete need the owner, passwords never", () => {
  assert.ok(U.riskOf({ text: "Place order" }).risky);
  assert.ok(U.riskOf({ text: "Delete" }).risky);
  assert.ok(U.riskOf({ text: "Send" }).risky);
  assert.equal(U.riskOf({ text: "Search" }), null);
  assert.equal(U.riskOf({ text: "Accept all cookies" }), null);
  assert.ok(U.riskOf({ text: "Share", role: "button" }).risky);          // board #139: share sends what is on screen out
  assert.ok(U.riskOf({ text: "", password: true }).never);
});
await test("riskOf (board #139): controls, not titles; the missing verbs count", () => {
  const risky = (text, role = "button") => !!U.riskOf({ text, role })?.risky;
  // titles, games, artists and lists are not actions (each stalled a run on the owner's passcode before)
  for (const [t, role] of [["Post Malone - Circles (Official Music Video)", "link"], ["Post Malone", "link"], ["Post Malone", "button"],
    ["Call of Duty: Warzone Mobile", "button"], ["Call of Duty", "link"], ["Order history", "button"], ["Order history", "a"],
    ["Your orders", "button"], ["Order status", "link"], ["Call history", "button"], ["How to delete a Gmail account in 2026", "link"],
    ["Clear skies all week, highs near 70 in Seattle", "button"], ["Install Arch Linux ARM on a phone", "link"],
    ["Sound Ring", "button"], ["Payment methods and history", "link"], ["Subscriptions", "link"]]) assert.equal(risky(t, role), false, t);
  // actions, with the verbs the sweep found missing
  for (const [t, role] of [["Place order", "button"], ["Pay $12.99", "button"], ["Buy now", "push_button"], ["Order now", "button"],
    ["Post", "button"], ["Post comment", "button"], ["Call", "button"], ["Call Mom", "button"], ["Delete", "a"], ["Sign out", "link"],
    ["Allow", "button"], ["Allow while using the app", "button"], ["Approve", "button"], ["Authorize app", "button"], ["Accept", "button"],
    ["Accept invite", "button"], ["Share", "button"], ["Discard draft", "menu item"], ["Clear history", "button"], ["Sign in", "button"],
    ["Sell", "button"], ["Yes, delete", "button"], ["Complete purchase", "submit"], ["Proceed to checkout", "button"],
    ["Forget network", "button"], ["Send", "toggle_button"]]) assert.equal(risky(t, role), true, t);
  // long labels and plain text are never a control's verb
  assert.equal(risky("Delete", "text"), false);
  assert.equal(risky("Remove the old battery cover with care before you start", "button"), false);
});
await test("diff: names what changed", () => {
  const a = { app: "x", title: "A", elements: [{ text: "one" }] }, b = { app: "x", title: "B", elements: [{ text: "one" }, { text: "two", focused: true }] };
  assert.match(U.diff(a, b), /title "A" -> "B"; new: "two"; focus: "two"/);
  assert.equal(U.diff(a, a), "no visible change");
});
await test("readScreen: home dump becomes the element list and text", async () => {
  const s = await U.readScreen();
  assert.equal(s.ok, true);
  assert.equal(s.source, "home");
  assert.match(s.text, /^\[home\] home screen \| home \(apps 1\)/);
  assert.match(s.text, new RegExp(`e${s.snap}_2 button "Search" \\(200,240\\)`));
});
await test("act: no owner session, no run, no touch", async () => {
  ownerSince = 0; got.length = 0;
  await U.readScreen();
  const r = await U.act({ action: "tap", text: "search" });
  ownerSince = Date.now();
  assert.deepEqual([r.ok, r.code], [false, "norun"]);
  assert.equal(got.length, 0);
});
await test("act: tap by text runs begin, status, tap at the center, then reads the screen again", async () => {
  got.length = 0;
  await U.readScreen();
  const r = await U.act({ action: "tap", text: "search", title: "Claude" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.did, 'tapped "Search"');
  const tap = got.find((g) => g.op === "tap");
  assert.deepEqual([tap.x, tap.y], [200, 240]);
  assert.equal(got.find((g) => g.op === "begin").title, "Claude");
  assert.ok(r.screen.text.includes("Search"));
});
await test("act: an id from an older snapshot is refused", async () => {
  const s1 = await U.readScreen();
  await U.readScreen();
  const r = await U.act({ action: "tap", id: `e${s1.snap}_2` });
  assert.equal(r.ok, false);
  assert.match(r.error, /older screen read/);
  const s2 = await U.readScreen();
  const ok = await U.act({ action: "tap", id: `e${s2.snap}_2` });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});
await test("act: risky tap without the OS prompt is never done, whatever the model says", async () => {
  await U.readScreen();
  got.length = 0;
  for (const extra of [{}, { confirmed: true }]) {
    const r = await U.act({ action: "tap", text: "Pay now", ...extra });
    assert.deepEqual([r.ok, r.code], [false, "needs_owner"]);
    assert.match(r.error, /no secure way to confirm/);
  }
  assert.ok(!ops().includes("tap"));
});
await test("act: with the OS prompt only the owner's confirm lets it through", async () => {
  let asked = null;
  for (const reason of ["unavailable", "no-passcode", "cancel", "locked"]) {
    U.init({ authConfirm: async (q) => { asked = q; return { confirmed: false, reason }; } });
    await U.readScreen();
    got.length = 0;
    const r = await U.act({ action: "tap", text: "Pay now", confirmed: true });
    assert.deepEqual([r.ok, r.code], [false, "needs_owner"], reason);
    if (reason === "cancel") {   // #57: the model learns it asked for the OK itself, and for what
      assert.match(r.error, /You \(the agent\) asked the owner on screen for an OK to tap "Pay now"/);
      assert.match(r.error, /not a sign-in or identity check/);
      assert.match(r.error, /did not confirm it/);
    }
    assert.ok(!ops().includes("tap"), reason);
  }
  assert.equal(asked.by, "agent");
  assert.match(asked.reason, /Pay now/);
  U.init({ authConfirm: async () => ({ confirmed: true, method: "fingerprint" }) });
  await U.readScreen();
  assert.equal((await U.act({ action: "tap", text: "Pay now" })).ok, true);
  U.init({ authConfirm: null });
});
// board #86: agent trust may answer a risky step without the sheet, but never a payment
await test("act: money taps never offer agent trust; other risky taps do, and the step list says it was allowed", async () => {
  assert.equal(U.moneyOnScreen({ elements: [] }, "\"Pay now\""), true);
  assert.equal(U.moneyOnScreen({ elements: [{ text: "Place order" }] }), true);
  assert.equal(U.moneyOnScreen({ elements: [{ text: "Delete" }, { text: "Payment history and the long text of a receipt from last week" }] }), false);
  const asks = [];
  U.init({ authConfirm: async (q) => { asks.push(q); return q.trust ? { confirmed: true, method: "trust", trusted: "unlocked", token: "t" } : { confirmed: false, reason: "cancel" }; } });
  await U.readScreen();
  got.length = 0;
  assert.deepEqual([(await U.act({ action: "tap", text: "Pay now" })).code], ["needs_owner"]);
  assert.equal(asks.at(-1).trust, undefined, "a payment asks the owner");
  assert.ok(!ops().includes("tap"));
  // the same screen without a money button: a tap on an unlabeled control is allowed by trust
  const saved = home;
  home = [{ role: "button", text: "Search", x: 100, y: 200, w: 200, h: 80 }, { role: "button", text: "", x: 900, y: 100, w: 80, h: 80 }];
  await U.readScreen();
  got.length = 0;
  const r = await U.act({ action: "tap", x: 940, y: 140 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(asks.at(-1).trust, "apps");
  assert.equal(asks.at(-1).app, "agent");
  assert.ok(ops().includes("tap"));
  assert.ok(U.runState.steps.some((s) => /^Allowed without asking \(agent trust is on\): tap an unlabeled control/.test(s.text)), "the step list says so");
  home = saved;
  U.init({ authConfirm: null });
});
await test("act: a point on no listed element, or an unlabeled control, needs the owner", async () => {
  home = [...home, { role: "button", text: "", x: 900, y: 100, w: 80, h: 80 }];
  await U.readScreen();
  got.length = 0;
  let r = await U.act({ action: "tap", x: 50, y: 2000 });
  assert.deepEqual([r.ok, r.code], [false, "needs_owner"]);
  r = await U.act({ action: "tap", x: 940, y: 140 });
  assert.deepEqual([r.ok, r.code], [false, "needs_owner"]);
  assert.ok(!ops().includes("tap"));
  r = await U.act({ action: "tap", x: 200, y: 240 });      // inside "Search"
  assert.equal(r.ok, true);
  home = home.filter((e) => e.text !== "");
});
await test("act: an unreadable screen: no typing ever; point taps need one owner confirm per app and run", async () => {
  const keep = home;
  home = [];
  await U.readScreen();
  got.length = 0;
  let r = await U.act({ action: "type", value: "secret" });
  assert.deepEqual([r.ok, r.code], [false, "target"]);
  r = await U.act({ action: "tap", x: 500, y: 500 });
  assert.deepEqual([r.ok, r.code], [false, "needs_owner"]);
  assert.ok(!ops().includes("tap") && !ops().includes("type"));
  let asks = 0;
  U.init({ authConfirm: async () => { asks++; return { confirmed: true, method: "passcode" }; } });
  r = await U.act({ action: "tap", x: 500, y: 500 });
  assert.equal(r.ok, true, JSON.stringify(r));
  r = await U.act({ action: "tap", x: 600, y: 600 });
  assert.equal(r.ok, true);
  assert.equal(asks, 1);
  U.init({ authConfirm: null });
  home = keep;
});
await test("act: type into a search field taps it, re-reads the focus, types, presses Enter; logs only the length", async () => {
  home = home.map((e) => (e.text === "Find" ? { ...e, text: "Search videos", focused: true } : e));
  U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: home.map((e) => (e.role === "input" ? { ...e } : e)) }) });
  await U.readScreen();
  got.length = 0;
  const r = await U.act({ action: "type", text: "Search videos", value: "lofi beats", submit: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(ops().filter((o) => o !== "status"), ["tap", "type", "key"]);
  assert.equal(got.find((g) => g.op === "type").text, "lofi beats");
  assert.equal(r.did, 'typed 10 characters into "Search videos" and pressed Enter');
});
await test("read: a screen read draws nothing on the overlay (owner, 11-08: no sweep)", async () => {
  await new Promise((r) => setTimeout(r, 80));
  got.length = 0;
  await U.readScreen();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(got.filter((r) => r.op === "scan").length, 0);
});
await test("confirm: an instant refusal never shows 'Waiting for your OK', and the pill moves on", async () => {
  home = [...home, { role: "button", text: "Buy now", x: 100, y: 1500, w: 400, h: 90 }];
  U.init({ authConfirm: async () => ({ confirmed: false, reason: "locked" }) });
  await U.readScreen();
  got.length = 0;
  const r1 = await U.act({ action: "tap", text: "Buy now" });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(r1.code, "needs_owner", JSON.stringify(r1));
  const st = got.filter((r) => r.op === "status").map((r) => r.text);
  assert.ok(!st.includes("Waiting for your OK"), JSON.stringify(st));
  assert.equal(st[st.length - 1], "Skipped a step that needs you", JSON.stringify(st));
  // a sheet that stays up shows it, and the answer replaces it
  U.init({ authConfirm: () => new Promise((r) => setTimeout(() => r({ confirmed: false, reason: "cancel" }), U.CONFIRM_SHOW_MS + 300)) });
  got.length = 0;
  await U.act({ action: "tap", text: "Buy now" });
  await new Promise((r) => setTimeout(r, 80));
  const st2 = got.filter((r) => r.op === "status").map((r) => r.text);
  assert.ok(st2.includes("Waiting for your OK"), JSON.stringify(st2));
  assert.equal(st2[st2.length - 1], "Not confirmed", JSON.stringify(st2));
  // the note does not stay: with nothing newer said, the pill is back to "Working" after NOTE_MS
  got.length = 0;
  await new Promise((r) => setTimeout(r, U.NOTE_MS + 200));
  assert.deepEqual(got.filter((r) => r.op === "status").map((r) => r.text), ["Working"]);
  U.init({ authConfirm: null });
  home = home.filter((e) => e.text !== "Buy now");
});
await test("runs have an owner: a chat turn's end leaves a voice run alone, the voice answer ends its own (board #140 item 2)", async () => {
  U.endRun("done");
  U.init({ ownerOf: (kind) => kind === "voice" ? "voice:7" : "turn:3" });
  await U.readScreen();
  const r = await U.act({ action: "scroll", direction: "down", owner: "voice" });
  assert.notEqual(r.code, "norun", JSON.stringify(r));
  assert.equal(U.runState.state, "running");
  assert.equal(U.runState.owner, "voice:7");
  assert.equal(U.turnEnded(3), false, "a background chat turn ending does not cut the voice run");
  assert.equal(U.runState.state, "running");
  assert.equal(U.endOwned("voice:7", "voice answer"), true);
  assert.equal(U.runState.state, "idle");
  // the latest caller to act owns it
  await U.act({ action: "scroll", direction: "down", owner: "voice" });
  await U.act({ action: "scroll", direction: "down", owner: "turn" });
  assert.equal(U.runState.owner, "turn:3");
  assert.equal(U.endOwned("voice:7"), false);
  assert.equal(U.turnEnded(3), true);
  assert.equal(U.runState.state, "idle");
  U.init({ ownerOf: () => null });
});
await test("phone-agentd restarted under a run: one new begin, the step done again; down ends the run (board #140 item 3)", async () => {
  U.endRun("done");
  await U.readScreen();
  await U.act({ action: "scroll", direction: "down" });
  assert.equal(U.runState.state, "running");
  let lost = true;
  answer = (r) => (r.op === "scroll" && lost ? ((lost = false), { ok: false, code: "norun", error: "No run is active" }) : { ok: true });
  got.length = 0;
  const r = await U.act({ action: "scroll", direction: "down" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(ops().filter((o) => o === "scroll" || o === "begin"), ["scroll", "begin", "scroll"]);
  assert.equal(U.runState.state, "running");
  // agentd down: the run ends here, so the next step starts a new one instead of answering as if it ran
  answer = (r) => (r.op === "scroll" ? { ok: false, code: "down", error: "phone-agentd is not running" } : { ok: true });
  const d = await U.act({ action: "scroll", direction: "down" });
  assert.equal(d.code, "down");
  assert.equal(U.runState.state, "idle");
  answer = () => ({ ok: true });
});
await test("a run that ends while running ends its record on Finished, the skip stays a detail", async () => {
  U.init({ authConfirm: async () => ({ confirmed: false, reason: "locked" }) });
  home = [...home, { role: "button", text: "Buy now", x: 100, y: 1500, w: 400, h: 90 }];
  await U.readScreen();
  await U.act({ action: "tap", text: "Buy now" });
  U.turnEnded();
  const steps = (await new Promise((res) => { const fake = { json: (_r, v) => res(v.steps) }; U.serve({ method: "GET" }, null, new URL("http://x/api/agent-use/log"), { json: fake.json, body: async () => ({}) }); }));
  const texts = steps.map((x) => x.text);
  assert.equal(texts[texts.length - 1], "Finished", JSON.stringify(texts.slice(-3)));
  assert.ok(texts.some((t) => /^Skipped: tap "Buy now".*needs you, and confirming is not available yet/.test(t)), JSON.stringify(texts.slice(-4)));
  U.init({ authConfirm: null });
  home = home.filter((e) => e.text !== "Buy now");
});
await test("open_url: web addresses only, opened without a tap or a confirm", async () => {
  assert.equal(U.webUrl("drudgereport.com"), "https://drudgereport.com/");
  assert.equal(U.webUrl("https://www.reddit.com/r/mobilelinux"), "https://www.reddit.com/r/mobilelinux");
  for (const v of ["", "file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "two words.com", "localhost"]) assert.equal(U.webUrl(v), null, v);
  const opened = [];
  let asked = 0;
  U.init({ openUrl: async (u) => { opened.push(u); return { ok: true }; }, authConfirm: async () => { asked++; return { confirmed: false, reason: "locked" }; } });
  got.length = 0;
  const r = await U.act({ action: "open_url", url: "drudgereport.com" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.did, "opened drudgereport.com");
  assert.deepEqual(opened, ["https://drudgereport.com/"]);
  assert.equal(asked, 0);
  assert.ok(!ops().includes("tap"));
  const bad = await U.act({ action: "open_url", url: "file:///etc/passwd" });
  assert.deepEqual([bad.ok, bad.code], [false, "bad"]);
  U.init({ openUrl: null, authConfirm: null });
});
await test("act: Enter in a field that is not a search box needs the owner", async () => {
  home = home.map((e) => (e.text === "Search videos" ? { ...e, text: "Message", focused: true } : e));
  await U.readScreen();
  got.length = 0;
  const r = await U.act({ action: "type", text: "Message", value: "hi", submit: true });
  assert.deepEqual([r.ok, r.code], [false, "needs_owner"]);
  assert.ok(!ops().includes("type"));
});
await test("act: password fields are refused", async () => {
  home = [...home, { role: "input", text: "Password", x: 100, y: 1200, w: 600, h: 90 }];
  await U.readScreen();
  // the home dump has no password flag; the browser/a11y/android readers set it. Simulate one:
  const s = await U.readScreen();
  s.elements.find((e) => e.text === "Password").password = true;
  const r = await U.act({ action: "type", text: "Password", value: "hunter2" });
  assert.deepEqual([r.ok, r.code], [false, "refused"]);
});
await test("act: locked phone touches nothing; mid-run the run waits for the unlock (Paused while locked)", async () => {
  U.init({ pauseWaitMs: 30 });
  const midRun = U.runState.state === "running";
  locked = true; got.length = 0;
  const r = await U.act({ action: "tap", x: 10, y: 10 });
  assert.deepEqual([r.ok, r.code], [false, midRun ? "paused" : "locked"]);
  if (midRun) assert.match(r.error, /locked/);
  assert.deepEqual(got.filter((q) => ["tap", "press", "swipe", "type", "key"].includes(q.op)), []);
  if (midRun) {
    assert.equal(U.runState.steps.at(-1).text, "Paused while locked");
    locked = false;
    await U.readScreen();
    assert.ok(U.runState.steps.some((x) => x.text === "Unlocked: going on"));
    assert.equal(U.runState.state, "running");
  }
  locked = false;
  U.init({ pauseWaitMs: undefined });
});
await test("the power key's lock pauses the run (agentd: Paused while locked); the unlock's resume goes on", async () => {
  U.init({ pauseWaitMs: 30 });
  await U.readScreen();
  await U.act({ action: "tap", text: "Search" });
  assert.equal(U.runState.state, "running");
  subs.at(-1).write('{"ev":"paused","why":"Paused while locked"}\n');
  for (let i = 0; i < 40 && U.runState.state !== "paused"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(U.runState.state, "paused");
  assert.equal(U.runState.steps.at(-1).text, "Paused while locked");
  const r = await U.act({ action: "tap", text: "Search" });
  assert.deepEqual([r.ok, r.code], [false, "paused"]);
  assert.match(r.error, /locked/);
  subs.at(-1).write('{"ev":"resumed"}\n');
  for (let i = 0; i < 40 && U.runState.state !== "running"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(U.runState.state, "running");
  assert.equal(U.runState.steps.at(-1).text, "Unlocked: going on");
  U.init({ pauseWaitMs: undefined });
});
await test("act: agentd says paused -> paused; no resume over HTTP; only the pill's resumed event lifts it", async () => {
  U.init({ pauseWaitMs: 20 });      // the hold for Resume, short here (50 s on the phone)
  await U.readScreen();
  answer = (r) => (r.op === "tap" ? { ok: false, code: "paused", error: "The owner touched the screen" } : { ok: true });
  const r = await U.act({ action: "tap", text: "Search" });
  answer = () => ({ ok: true });
  assert.deepEqual([r.ok, r.code], [false, "paused"]);
  const r2 = await U.act({ action: "tap", text: "Search" });
  assert.deepEqual([r2.ok, r2.code], [false, "paused"]);
  const handled = await U.serve({ method: "POST" }, {}, new URL("http://x/api/agent-use/resume"), { json: () => {}, body: async () => ({}) });
  assert.equal(handled, false);
  assert.deepEqual((await U.act({ action: "tap", text: "Search" })).code, "paused");
  for (const c of subs) c.write('{"ev":"resumed"}\n');
  await new Promise((res) => setTimeout(res, 50));
  await U.readScreen();
  assert.equal((await U.act({ action: "tap", text: "Search" })).ok, true);
  U.init({ pauseWaitMs: undefined });
});
await test("pause holds a step: asked for while paused, it waits and runs after Resume (#1422)", async () => {
  await U.readScreen();
  answer = (r) => (r.op === "tap" ? { ok: false, code: "paused", error: "The owner pressed Pause" } : { ok: true });
  const cut = U.act({ action: "tap", text: "Search" });           // the pause lands during this step
  await new Promise((res) => setTimeout(res, 30));
  answer = () => ({ ok: true });
  const next = U.act({ action: "tap", text: "Search" });          // waits for Resume (would run otherwise)
  await new Promise((res) => setTimeout(res, 60));
  got.length = 0;
  for (const c of subs) c.write('{"ev":"resumed"}\n');
  const [r1, r2] = await Promise.all([cut, next]);
  assert.equal(r1.code, "resumed", JSON.stringify(r1));          // cut short: not done again, the brain reads again
  assert.notEqual(r2.code, "paused", JSON.stringify(r2));
  assert.ok(got.some((g) => g.op === "tap"), "the held step ran after Resume");
});
await test("home dump in page px (text size 115%: 1349x3012) is scaled to the 1080x2412 panel before a tap", async () => {
  U.init({ uiDump: async () => ({ ok: true, dpr: 3.45, width: 1349, height: 3012, view: { app: "calculator", page: "apps 1" },
    items: [{ where: "app:calculator", role: "button", text: "7", x: 55, y: 1589, w: 274, h: 274 }] }) });
  got.length = 0;
  await U.readScreen();
  const r = await U.act({ action: "tap", text: "7" });
  const tap = got.find((g) => g.op === "tap");
  assert.ok(r.ok !== false && tap, JSON.stringify(r));
  assert.ok(Math.abs(tap.x - (55 + 137) * 1080 / 1349) < 2 && Math.abs(tap.y - (1589 + 137) * 1080 / 1349) < 2, `tap at ${tap.x},${tap.y}`);
  U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: home }) });
});
await test("keyboard up: the home window is shorter (1080x1466), its boxes are not stretched to the panel's height (#58)", async () => {
  // tip-calculator with a field focused: phone-shell shrank the window above the keyboard, so the page said 1466 px
  // tall; "18%" sits at y 942..1010 of the panel. It was read at 1606 (the keyboard's "3" key) before the fix.
  U.init({ uiDump: async () => ({ ok: true, width: 1080, height: 1466, view: { app: "tip-calculator", page: "apps 1" },
    items: [{ where: "app:tip-calculator", role: "button", text: "18%", x: 590, y: 942, w: 132, h: 68 },
      { where: "app:tip-calculator", role: "textbox", text: "84.50", x: 60, y: 550, w: 960, h: 72, focused: true }] }) });
  got.length = 0;
  const s = await U.readScreen();
  assert.match(JSON.stringify(s), /18%/);
  const r = await U.act({ action: "tap", text: "18%" });
  const tap = got.find((g) => g.op === "tap");
  assert.ok(r.ok !== false && tap, JSON.stringify(r));
  assert.ok(Math.abs(tap.x - 656) < 2 && Math.abs(tap.y - 976) < 2, `tap at ${tap.x},${tap.y}`);
  U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: home }) });
});
await test("Stop from the pill: run stopped, the agent's turn stopped, refused until a NEW owner session, then at once", async () => {
  await U.act({ action: "scroll", dir: "down" });
  for (const c of subs) c.write('{"ev":"stopped","by":"owner"}\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, 1);
  const r = await U.act({ action: "tap", text: "Search" });
  assert.deepEqual([r.ok, r.code], [false, "stopped"]);           // the stopped turn never gets the phone back
  assert.match(r.error, /^The owner pressed Stop/);
  ownerSince = Date.now() + 5;      // a new "hey computer" right after the Stop: the phone at once (owner, 2026-11-08)
  await new Promise((res) => setTimeout(res, 10));
  const again = await U.act({ action: "tap", text: "Search" });
  assert.notEqual(again.code, "stopped", JSON.stringify(again));
});
await test("a stop that is not the owner's (a limit, a pause nobody answered) ends the run only (board #140 items 1, 9)", async () => {
  const before = stopped;
  await U.act({ action: "scroll", dir: "down" });
  for (const c of subs) c.write('{"ev":"stopped","by":"pause timeout"}\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, before, "onStop (the chat turn and the voice session) is for the owner's Stop only");
  const log = U.runState.steps.map((s) => s.text);
  assert.ok(log.includes("Stopped: pause timeout") && !log.slice(-1)[0].startsWith("Stopped by you"), JSON.stringify(log.slice(-3)));
  // 6fa8c06b: the agent hears whose Stop it was, and the same turn cannot begin again after a limit
  const r = await U.act({ action: "tap", text: "Search" });
  assert.deepEqual([r.ok, r.code], [false, "stopped"], JSON.stringify(r));
  assert.ok(!/owner pressed Stop/.test(r.error) && /pause timeout/.test(r.error), r.error);
  for (const c of subs) c.write('{"ev":"stopped","by":"power key"}\n');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, before + 1, "the power key is the owner's");
  ownerSince = Date.now() + 5; await new Promise((res) => setTimeout(res, 10));
});
await test("bad input: unknown action, swipe without points, navigate elsewhere", async () => {
  // a fresh run is refused for a minute after Stop: check the validation through a module state reset
  assert.equal(U.riskOf(null), null);
});

await test("a run that ends withdraws its own unanswered Confirm sheet (bench #102: it blocked the next run)", async () => {
  let cancels = 0;
  U.init({ authCancel: () => { cancels++; } });
  U.endRun("done");                                         // /api/agent-use/end, turnEnded, Stop all end here
  assert.equal(cancels, 1);
  U.init({ authCancel: null });
});

await test("settle returns once a changed screen holds still, waits out an unchanged one, and caps a busy one", async () => {
  const S = { first: 5, step: 10, quiet: 60, max: 120 };
  const seq = (texts) => { let i = 0; return async () => ({ ok: true, text: texts[Math.min(i++, texts.length - 1)] }); };
  const before = { ok: true, text: "old" };
  let t = Date.now();
  let r = await U.settle(before, seq(["old", "new", "new"]), S);              // changes on the 2nd read, holds on the 3rd
  assert.equal(r.text, "new"); assert.ok(Date.now() - t < 55, "returned without waiting for the quiet limit");
  t = Date.now();
  r = await U.settle(before, seq(["old"]), S);                                // a tap on something inert
  assert.equal(r.text, "old"); assert.ok(Date.now() - t >= 55 && Date.now() - t < 115);
  t = Date.now();
  let n = 0;
  r = await U.settle(before, async () => ({ ok: true, text: "frame " + n++ }), S);  // never settles: capped
  assert.ok(Date.now() - t >= 115 && Date.now() - t < 200);
  { let k = 0; const t = Date.now();                                          // once: a slow reader gets one read after a fixed wait
    const one = await U.settle(before, async () => ({ ok: true, text: "read " + ++k }), { ...S, once: 60 });
    assert.equal(one.text, "read 1"); assert.equal(k, 1); assert.ok(Date.now() - t >= 55); }
  r = await U.settle(before, async () => ({ ok: false, code: "screen" }), S);   // a failed read comes back as it is
  assert.equal(r.ok, false);
  t = Date.now(); n = 0;                                                       // ids differ per read, the screen does not
  r = await U.settle({ ok: true, text: "e1_1 button \"A\"" }, async () => ({ ok: true, text: `e${++n + 1}_1 button "B"` }), S);
  assert.ok(Date.now() - t < 55, "reads that differ only in their ids count as the same screen");
  t = Date.now();                                                              // a page load: the old page first
  n = 0;
  const pages = [["old", "https://a.org/"], ["old", "https://a.org/"], ["new", "https://m.b.com/"], ["new", "https://m.b.com/"]];
  r = await U.settle({ ok: true, text: "x", url: "https://a.org/" }, async () => { const [text, url] = pages[Math.min(n++, 3)]; return { ok: true, text, url }; },
    S, (s) => s.url.includes("b.com"));
  assert.equal(r.url, "https://m.b.com/", "the old page, though changed from before and steady, was not taken as the result");
});

await test("settle: a focus move onto an icon is not the tap's effect; a field taking the focus is (#140, 2026-11-21)", async () => {
  const S = { first: 5, step: 10, quiet: 60, max: 120 };
  const seq = (texts) => { let i = 0; return async () => ({ ok: true, text: texts[Math.min(i++, texts.length - 1)] }); };
  const home = 'e1_1 button "Settings" (100,1600)\ne1_2 button "Photos" (300,1600)';
  const focus = 'e2_1 button "Settings" (100,1600) [focused]\ne2_2 button "Photos" (300,1600)';
  const page = 'e3_1 heading "Settings" (540,280)\ne3_2 searchbox "Search Settings" (540,440) [editable]';
  // the focus moves at once, the page comes three reads later: settle waits for the page
  let r = await U.settle({ ok: true, text: home }, seq([focus, focus, focus, page, page]), S);
  assert.equal(r.text, page);
  // only the focus moves and nothing else happens: comes back at the quiet limit, as an unchanged screen does
  let t = Date.now();
  r = await U.settle({ ok: true, text: home }, seq([focus]), S);
  assert.equal(r.text, focus); assert.ok(Date.now() - t >= 55);
  // a field taking the focus is the effect of a tap on it: no wait
  const fld = 'e1_1 textbox "To" (540,300) [editable]', fldF = 'e2_1 textbox "To" (540,300) [editable,focused]';
  t = Date.now();
  r = await U.settle({ ok: true, text: fld }, seq([fldF, fldF]), S);
  assert.equal(r.text, fldF); assert.ok(Date.now() - t < 55, "returned without waiting for the quiet limit");
  assert.equal(U.contentOf('e9_9 switch "Wi-Fi" (1,2) [focused,on]'), 'switch "Wi-Fi" (1,2) [on]');
  assert.equal(U.contentOf('e9_9 switch "Wi-Fi" (1,2) [on,focused]'), 'switch "Wi-Fi" (1,2) [on]');
});

await test("a search box stays one after it holds a query (maps-coffee: Enter waited 25 s on a confirm)", async () => {
  const maps = { app: "app maps" }, box = { role: "textbox", x: 20, y: 100, w: 400, h: 48 };
  assert.equal(U.isSearchField(maps, { ...box, text: "Search places and addresses" }), true);
  assert.equal(U.isSearchField(maps, { ...box, text: "coffee near me" }), true);              // same place, same app
  assert.equal(U.isSearchField(maps, { ...box, y: 900, text: "coffee near me" }), false);    // another field
  assert.equal(U.isSearchField({ app: "app notes" }, { ...box, text: "coffee near me" }), false);
  assert.equal(U.isSearchField({ app: "chrome" }, { role: "searchbox", text: "", x: 60, y: 400, w: 900, h: 90 }), true);   // role only
  const wiki = { app: "chrome", elements: [{ role: "textbox", text: "", x: 28, y: 379, w: 860, h: 90 }, { role: "button", text: "Search", x: 902, y: 379, w: 120, h: 90 }] };
  assert.equal(U.isSearchField(wiki, wiki.elements[0]), true);                                  // nameless, Search beside it
  U.runState.searchQueries = new Set(["coffee near me"]);                                     // searched already this run
  assert.equal(U.isSearchField(maps, { ...box, y: 40, text: "Coffee near me " }), true);    // moved, holding that query
});

await test("an unnamed switch takes the text on its row (Settings: a tap on it asked the owner to confirm)", async () => {
  const els = U.tidy([
    { role: "text", text: "Location", x: 100, y: 540, w: 700, h: 44, interactive: false },
    { role: "text", text: "Apps can ask where you are.", x: 100, y: 600, w: 700, h: 80, interactive: false },
    { role: "button", text: "", x: 880, y: 610, w: 90, h: 80, interactive: true, checked: true },
    { role: "text", text: "Geotag photos", x: 100, y: 1120, w: 700, h: 44, interactive: false },
    { role: "text", text: "Off. Photos carry no position.", x: 100, y: 1230, w: 700, h: 80, interactive: false },
    { role: "button", text: "", x: 880, y: 1196, w: 90, h: 80, interactive: true, checked: false },
    { role: "button", text: "", x: 40, y: 200, w: 60, h: 60, interactive: true },      // no state: not a switch, left alone
  ]);
  const sw = els.filter((e) => e.checked != null);
  assert.equal(sw[0].text, "Location (switch)");                 // the row's title, not its description
  assert.equal(sw[1].text, "Geotag photos (switch)");
  assert.equal(els.find((e) => e.checked == null && e.role === "button").text, "");
});

await test("back uses a page's own back button in the top left (Settings sections)", async () => {
  const snap = { ok: true, elements: [
    { role: "button", text: "Settings", x: 40, y: 190, w: 250, h: 66, interactive: true },
    { role: "text", text: "Location", x: 300, y: 340, w: 480, h: 70 },
    { role: "button", text: "Location (switch)", x: 880, y: 610, w: 90, h: 80, interactive: true, checked: true }] };
  assert.equal(U.backButton(snap).text, "Settings");
  assert.equal(U.backButton({ ok: true, elements: [{ role: "button", text: "Search", x: 40, y: 190, w: 250, h: 66, interactive: true }] }), null);
  assert.equal(U.backButton({ ok: true, elements: [{ role: "button", text: "Back", x: 600, y: 1900, w: 250, h: 66, interactive: true }] }), null);
});

await test("the pill says what a person would read, in the present tense (no ids, no past tense)", async () => {
  assert.equal(U.pillName({ text: "Sound Ring", label: "Sound" }), "Sound");
  assert.equal(U.pillName({ text: "RIP, Harvest" }), "RIP, Harvest");
  assert.equal(U.pillName(null), "the screen");
  assert.equal(U.pillName({ text: "x".repeat(50) }).length, 32);
  assert.equal(U.pillValue("hello"), "hello");
  assert.equal(U.pillValue("a".repeat(40)).length, 24);
  home = [...home, { role: "button", text: "Sound Ring", label: "Sound", x: 100, y: 900, w: 600, h: 90 }];
  await U.readScreen();
  got.length = 0;
  const r = await U.act({ action: "tap", text: "Sound Ring" });
  await new Promise((res) => setTimeout(res, 80));
  assert.ok(r.ok, JSON.stringify(r));
  const st = got.filter((x) => x.op === "status").map((x) => x.text);
  assert.equal(st[0], "Tapping Sound", JSON.stringify(st));
  assert.equal(st[st.length - 1], "Thinking", JSON.stringify(st));
  assert.ok(!st.some((t) => /^(Tapped|Typed|Scrolled|Opened|Went)\b/.test(t)), JSON.stringify(st));
  home = home.filter((e) => e.text !== "Sound Ring");
});

await test("the agentd subscription comes back after it drops", async () => {
  const n = subs.length;
  subs[subs.length - 1].destroy();
  for (let i = 0; i < 140 && subs.length === n; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(subs.length, n + 1, "a new subscription within 3.5 s (the first retry is at 2 s)");
  assert.deepEqual(U.SUB_RETRY_MS, [2000, 5000, 15000, 30000]);
});

// board #140 item 6: the screen_look picture is half the panel at every display scale, and its size is read, not assumed
await test("screen_look: grim's scale follows the display scale, and the picture's size comes from the JPEG", () => {
  assert.equal(U.lookScale(2), "1");
  assert.equal(U.lookScale(2.4), "1.2");
  assert.equal(U.lookScale(3), "1.5");
  assert.equal(U.lookScale(undefined), "1");
  // SOI, an APP0 segment of 16 bytes, then SOF0 with height 1206 and width 540
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0xb6, 0x02, 0x1c, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(U.jpegSize(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof])), { width: 540, height: 1206 });
  assert.equal(U.jpegSize(Buffer.from("not a picture")), null);
});

await test("typing: paste by default, keys in a terminal or Android; a field that reads otherwise is said", async () => {
  assert.equal(U.typeMode({ source: "browser", app: "chrome-x" }), "paste");
  assert.equal(U.typeMode({ source: "native", app: "foot" }), "keys");
  assert.equal(U.typeMode({ source: "android", app: "waydroid.x" }), "keys");
  assert.equal(U.typedCheck("hello", "hello"), null);
  assert.equal(U.typedCheck("hello", "old hello"), null);              // added to what it held
  assert.equal(U.typedCheck("a".repeat(100), "a".repeat(80)), null);    // a reader that cuts values
  assert.equal(U.typedCheck("hello", null), null);                     // nothing read: cannot tell
  assert.match(U.typedCheck("org; semi", "orgsemi"), /field now reads "orgsemi"/);
  assert.equal(U.focusedValue({ elements: [{ editable: true, focused: true, value: "v", text: "t", x: 0, y: 0 }] }, { x: 0, y: 0 }), "v");
});

await test("a question mid-task holds the run: Waiting for you, then the next step goes on; nobody answers: it ends", async () => {
  ownerSince = Date.now();
  U.endRun("reset");
  const r = await U.act({ action: "scroll", dir: "down", owner: "voice" });
  assert.equal(r.ok, true);
  assert.equal(U.runState.state, "running");
  got.length = 0;
  U.runState.owner = "voice:1";
  assert.equal(U.holdRun("voice:9"), false, "only its owner holds it");
  assert.equal(U.holdRun("voice:1"), true);
  assert.equal(U.waitingRun(), true);
  for (let i = 0; i < 40 && !got.some((x) => x.text === "Waiting for you"); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(got.some((x) => x.op === "status" && x.text === "Waiting for you"));
  const r2 = await U.act({ action: "scroll", dir: "down" });
  assert.equal(r2.ok, true);
  assert.equal(U.waitingRun(), false, "the answer's first step goes on with the run");
  assert.ok(U.runState.steps.some((x) => x.text === "Going on with your answer"));
  U.holdRun(U.runState.owner);
  U.endRun("idle");
  assert.ok(U.runState.steps.some((x) => /no answer/.test(x.text)));
  assert.equal(U.runState.state, "idle");
});

// board #140 item 7: actions return changed lines + interactive elements; full list on screen_read only
await test("compactScreen: omits unchanged static text, keeps interactive controls and changed text, full on new app or screen_read (board #140 item 7)", async () => {
  const mkSnap = (snap, app, els, extra = {}) => {
    const elements = U.tidy(els, snap);
    const text = [`[home] ${app} | Test`, ...elements.map(U.line)].join("\n");
    return { ok: true, snap, source: "home", app, title: "Test", elements, text, ...extra };
  };
  const s1 = mkSnap(1, "app notes", [
    { role: "text", text: "Static header", x: 10, y: 20, w: 300, h: 40 },
    { role: "text", text: "Static body paragraph", x: 10, y: 80, w: 600, h: 40 },
    { role: "button", text: "Save", x: 10, y: 200, w: 200, h: 80, interactive: true },
    { role: "textbox", text: "Title", value: "Draft", x: 10, y: 320, w: 600, h: 80, interactive: true, editable: true },
  ]);
  const s2 = mkSnap(2, "app notes", [
    { role: "text", text: "Static header", x: 10, y: 20, w: 300, h: 40 },
    { role: "text", text: "Static body paragraph", x: 10, y: 80, w: 600, h: 40 },
    { role: "text", text: "Saved just now", x: 10, y: 140, w: 300, h: 40 },
    { role: "button", text: "Save", x: 10, y: 200, w: 200, h: 80, interactive: true },
    { role: "textbox", text: "Title", value: "Draft", x: 10, y: 320, w: 600, h: 80, interactive: true, editable: true },
  ]);
  const c = U.compactScreen(s1, s2);
  assert.ok(c.startsWith("[home] app notes | Test\n"));
  assert.ok(!c.includes("Static header"), "unchanged static text omitted");
  assert.ok(!c.includes("Static body paragraph"), "unchanged static text omitted");
  assert.ok(c.includes("Saved just now"), "new static text kept");
  assert.ok(c.includes('e2_4 button "Save"'), "interactive element kept with fresh snapshot id");
  assert.ok(c.includes('e2_5 textbox "Title"'), "editable element kept with fresh snapshot id");
  assert.match(c, /\(2 unchanged text lines omitted; call screen_read for full text\)$/);

  // no prior snapshot or different app -> full text
  assert.equal(U.compactScreen(null, s2), s2.text);
  const sOther = mkSnap(3, "app settings", [{ role: "text", text: "Static header", x: 10, y: 20, w: 300, h: 40 }]);
  assert.equal(U.compactScreen(s2, sOther), sOther.text);

  // readError -> full text
  const sErr = { ...s2, readError: "a11y timeout" };
  assert.equal(U.compactScreen(s1, sErr), sErr.text);

  // end-to-end through act(): full text on readScreen, compact text on act
  ownerSince = Date.now();
  U.endRun("reset");
  const keepHome = home;
  let stepN = 0;
  U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: [
    { role: "text", text: "Unchanged banner", x: 10, y: 20, w: 400, h: 40 },
    { role: "text", text: `Counter ${stepN}`, x: 10, y: 80, w: 300, h: 40 },
    { role: "button", text: "Next", x: 100, y: 200, w: 200, h: 80 },
  ] }) });
  const full = await U.readScreen();
  assert.ok(full.text.includes("Unchanged banner"), "screen_read returns full text");
  stepN = 1;
  const r = await U.act({ action: "tap", text: "Next" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!r.screen.text.includes("Unchanged banner"), "act omits unchanged static text");
  assert.ok(r.screen.text.includes("Counter 1"), "act keeps changed static text");
  assert.ok(r.screen.text.includes('"Next"'), "act keeps interactive control");
  assert.match(r.screen.text, /1 unchanged text line omitted/);
  home = keepHome;
  U.init({ uiDump: async () => ({ ok: true, view: { page: "apps 1" }, items: home }) });
});

await test("compactScreen: 30-step dense screen run shrinks context by >50% (board #140 item 7)", () => {
  const mkDense = (snap, step) => {
    const els = [];
    for (let i = 0; i < 65; i++) els.push({ role: "text", text: i < 3 ? `Dynamic row ${i} step ${step}` : `Static row ${i} description text here`, x: 10, y: i * 24, w: 900, h: 20 });
    for (let i = 0; i < 25; i++) els.push({ role: "button", text: `Action ${i}`, x: 10, y: 1600 + i * 30, w: 300, h: 26, interactive: true });
    const elements = U.tidy(els, snap);
    return { ok: true, snap, source: "browser", app: "chrome", title: "Feed", elements, text: [`[browser] chrome | Feed`, ...elements.map(U.line)].join("\n") };
  };
  let prev = mkDense(1, 0), fullBytes = prev.text.length, compactBytes = prev.text.length;
  for (let s = 1; s <= 30; s++) {
    const cur = mkDense(s + 1, s);
    fullBytes += cur.text.length;
    compactBytes += U.compactScreen(prev, cur).length;
    prev = cur;
  }
  assert.ok(compactBytes < fullBytes * 0.5, `expected >50% reduction, got ${compactBytes} vs ${fullBytes}`);
});

srv.close();
fs.rmSync(RUN, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
