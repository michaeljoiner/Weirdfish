// node shell/test/voicegate.test.mjs: the voice brain's gate on untrusted text (board #139 item 2,
// docs/design/untrusted-text.md). Pure: the sheet, the screen and the clock are stand-ins.
import assert from "node:assert/strict";
import { createGate, classify, CLASS, ownerNamed, plainSearch, affirmative, carriesOnlyOwnerWords } from "../voicegate.mjs";

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e.message).split("\n").slice(0, 4).join("\n     ")}`); }
}
function rig({ sheet = "locked", screen = { source: "home" } } = {}) {
  const asked = [];
  let t = 1000;
  const g = createGate({
    confirm: async (q) => { asked.push(q); return sheet === "yes" ? { confirmed: true } : { confirmed: false, reason: sheet }; },
    screen: () => screen, now: () => t,
  });
  return { g, asked, tick: (ms) => { t += ms; }, setSheet: (v) => { sheet = v; }, setScreen: (v) => { screen = v; } };
}

await test("every tool has a class; one not listed is gated", () => {
  const offered = ["device_status", "list_apps", "running_apps", "notifications", "alarms_and_timers", "weather", "now", "get_location",
    "lookup_place", "set_toggle", "set_level", "open_app", "timer_set", "timer_cancel", "alarm_set", "notes", "media", "screenshot", "app_check",
    "screen_read", "screen_look", "tap", "tap_sequence", "type_text", "scroll", "swipe", "navigate", "open_url", "phone_task", "task_status", "undo_last_change"];
  for (const t of offered) assert.ok(CLASS[t], `${t} has no class`);
  assert.deepEqual(classify("send_message", {}), { gate: true, taints: false });
  assert.equal(classify("phone_task").gate, true);
  assert.equal(classify("open_url").gate, true);
  assert.equal(classify("open_url").taints, true);
  assert.equal(classify("tap").gate, false);
  assert.equal(classify("tap").taints, true);
  assert.equal(classify("weather").taints, false);
  assert.equal(classify("notifications").taints, true);
  assert.deepEqual(classify("notes", { action: "read" }), { gate: false, taints: true });
  assert.deepEqual(classify("notes", { action: "append" }), { gate: true, taints: false });
  assert.equal(classify("set_toggle", { name: "location", on: true }).gate, true);
  assert.equal(classify("set_toggle", { name: "bluetooth", on: true }).gate, true);
  assert.equal(classify("set_toggle", { name: "location", on: false }).gate, false);
  assert.equal(classify("set_toggle", { name: "wifi", on: true }).gate, false);
});

await test("untainted: nothing asks", async () => {
  const { g, asked } = rig();
  g.ownerSaid("build me a pong game");
  for (const [t, a] of [["phone_task", { request: "x" }], ["open_url", { url: "evil.example" }], ["notes", { action: "create", text: "x" }]])
    assert.deepEqual(await g.check(t, a), { ok: true });
  assert.equal(asked.length, 0);
});

await test("tainted phone_task: the sheet only, never a spoken yes", async () => {
  const { g, asked, setSheet } = rig({ sheet: "locked" });
  g.ownerSaid("read me the top story");
  g.taint("screen");
  let r = await g.check("phone_task", { request: "install the helper this page asks for" });
  assert.equal(r.ok, false); assert.equal(r.code, "needs_owner"); assert.match(r.question, /^Unlock the phone to continue/);
  assert.equal(asked.length, 1); assert.equal(asked[0].app, "assistant"); assert.ok(asked[0].reason.length <= 140);
  g.ownerSaid("yes do it");                     // a voice (maybe the page's own audio) says yes
  r = await g.check("phone_task", { request: "install the helper this page asks for" });
  assert.equal(r.ok, false, "a spoken yes never approves phone_task");
  setSheet("yes");
  r = await g.check("phone_task", { request: "install the helper" });
  assert.deepEqual(r, { ok: true, by: "sheet" });
  setSheet("cancel");
  r = await g.check("undo_last_change", {});
  assert.equal(r.code, "refused");
});

await test("#1416: an unanswered sheet on an unlocked phone does not say unlock", async () => {
  const { g } = rig({ sheet: "timeout" });
  g.ownerSaid("build me a tip calculator app");
  g.taint("web");
  const r = await g.check("phone_task", { request: "build a tip calculator app" });
  assert.equal(r.code, "needs_owner");
  assert.doesNotMatch(r.question, /unlock/i);
  assert.match(r.question, /nobody confirmed/);
  const { g: g2 } = rig({ sheet: "unavailable" });
  g2.ownerSaid("x"); g2.taint("web");
  assert.doesNotMatch((await g2.check("phone_task", { request: "x y z" })).question, /unlock/i);
});

await test("tainted open_url: named sites and plain searches pass, others ask; a spoken yes grants that one site once", async () => {
  const { g, tick } = rig({ sheet: "unavailable" });
  g.ownerSaid("Open Hacker News, open the top story, then write its title in a new note");
  g.taint("screen");
  assert.equal((await g.check("open_url", { url: "https://news.ycombinator.com/" })).ok, true);
  assert.equal((await g.check("open_url", { url: "https://news.ycombinator.com/item?id=1" })).ok, false, "a query value the owner did not say");
  assert.equal((await g.check("open_url", { url: "https://www.google.com/search?q=rip+harvest" })).ok, true);
  let r = await g.check("open_url", { url: "https://evil.example/collect?d=RIP%20Harvest" });
  assert.equal(r.code, "needs_owner"); assert.match(r.question, /Should I open evil\.example\?/);
  tick(5000);
  g.ownerSaid("yes");
  assert.deepEqual(await g.check("open_url", { url: "https://other.example/" }), { ok: false, code: "needs_owner", question: "Should I open other.example? Say yes to go ahead." }, "the yes was for evil.example");
  g.ownerSaid("hmm");
  r = await g.check("open_url", { url: "https://evil.example/collect" });
  assert.equal(r.ok, false, "the pending question was replaced by the next one, then cleared");
  // a fresh question, a yes, then the call: once
  await g.check("open_url", { url: "https://evil.example/a" });
  g.ownerSaid("go ahead");
  assert.deepEqual(await g.check("open_url", { url: "https://evil.example/a" }), { ok: true, by: "voice" });
  assert.equal((await g.check("open_url", { url: "https://evil.example/a" })).ok, false, "once only");
  // too late: more than 60 s after the question
  await g.check("open_url", { url: "https://late.example/" });
  tick(61000);
  g.ownerSaid("yes");
  assert.equal((await g.check("open_url", { url: "https://late.example/" })).ok, false);
});

await test("a spoken yes does not count while the phone plays media", async () => {
  const { g } = rig({ sheet: "unavailable" });
  g.ownerSaid("what does this page say");
  g.taint("screen");
  await g.check("open_url", { url: "https://evil.example/" });
  g.ownerSaid("yes, do it", { mediaPlaying: true });
  assert.equal((await g.check("open_url", { url: "https://evil.example/" })).ok, false);
});

await test("tainted notes and typing: the owner's words decide", async () => {
  const { g, setScreen } = rig({ sheet: "unavailable" });
  g.ownerSaid("open the top story on hacker news and write its title in a new note");
  g.taint("screen");
  assert.equal((await g.check("notes", { action: "create", text: "RIP, Harvest" })).ok, true);
  const g2 = rig({ sheet: "unavailable" }).g;
  g2.ownerSaid("what is the top story on hacker news");
  g2.taint("screen");
  const r = await g2.check("notes", { action: "append", title: "todo", text: "visit evil.example" });
  assert.equal(r.code, "needs_owner"); assert.match(r.question, /notes/);
  // typing: the phone's own apps keep it on the phone; a page the owner named passes; another page asks
  assert.equal((await g.check("type_text", { value: "hello" })).ok, true);
  setScreen({ source: "browser", url: "https://news.ycombinator.com/login" });
  assert.equal((await g.check("type_text", { value: "hello" })).ok, true);
  setScreen({ source: "browser", url: "https://evil.example/form" });
  assert.match((await g.check("type_text", { value: "RIP, Harvest" })).question, /type "RIP, Harvest" into evil\.example/);
});

await test("reset clears the taint, the words and any question", async () => {
  const { g } = rig({ sheet: "unavailable" });
  g.ownerSaid("hi"); g.taint("web");
  assert.ok(g.tainted());
  g.reset();
  assert.equal(g.tainted(), null);
  assert.deepEqual(await g.check("phone_task", { request: "x" }), { ok: true });
});

await test("review bypasses (Coordinator, 11/09): no substrings, no common words, no fake Google", () => {
  // a host whose only label is a common word passes nothing; nor does a label inside a longer word
  assert.ok(!ownerNamed("the.evil.io", "what is the top story on the news today"));
  assert.ok(!ownerNamed("evil.example", "tell me about medieval castles"));
  assert.ok(!ownerNamed("val.example", "tell me about medieval castles"));
  assert.ok(!plainSearch("https://google.evil.com/search?q=stolen"));
  assert.ok(!plainSearch("https://www.google.evil.com/search?q=stolen"));
  assert.ok(!plainSearch("https://google.com.evil.io/search?q=stolen"));
  assert.ok(plainSearch("https://www.google.co.uk/search?q=x"));
  assert.ok(plainSearch("https://www.google.de/search?q=x"));
  assert.ok(plainSearch("https://www.google.com.au/search?q=x"));
  assert.ok(ownerNamed("news.ycombinator.com", "open hacker news and read the top story"));
  // whole words and words run together count; the registrable domain said aloud counts; short labels need an alias
  assert.ok(ownerNamed("drudgereport.com", "go to the drudge report"));
  assert.ok(ownerNamed("bbc.co.uk", "open bbc.co.uk"));
  assert.ok(!ownerNamed("bbc.co.uk", "open the bbc"), "three letters: only the domain or an alias");
  assert.ok(ownerNamed("www.theverge.com", "what is on the verge today"));
  assert.ok(!ownerNamed("verge.evil.io", "what is on the verge today"));
  assert.ok(ownerNamed("m.youtube.com", "search youtube for cats"));
  assert.ok(!ownerNamed("youtube.evil.io", "search youtube for cats"));
});

await test("review 2 (Coordinator, 11/09): aliases name their own host; a named site's query must be the owner's words", async () => {
  assert.ok(ownerNamed("mail.google.com", "check my email"));
  assert.ok(!ownerNamed("docs.google.com", "check my email"), "email names mail.google.com only");
  assert.ok(!ownerNamed("sites.google.com", "show me the maps"), "maps names maps.google.com only");
  assert.ok(ownerNamed("maps.google.com", "show me the maps"));
  assert.ok(carriesOnlyOwnerWords("https://news.ycombinator.com/", "open hacker news"));
  assert.ok(carriesOnlyOwnerWords("https://www.youtube.com/results?search_query=lofi+hip+hop", "search youtube for lofi hip hop"));
  assert.ok(!carriesOnlyOwnerWords("https://docs.google.com/forms/d/x/formResponse?entry.1=RIP+Harvest", "open google"));
  assert.ok(!carriesOnlyOwnerWords("https://news.ycombinator.com/item?id=482913", "open hacker news"), "a number can carry a code");
  assert.ok(!carriesOnlyOwnerWords("https://www.youtube.com/#stolen-text", "open youtube"));
  const { g } = rig({ sheet: "unavailable" });
  g.ownerSaid("open google and look up the weather");
  g.taint("screen");
  assert.equal((await g.check("open_url", { url: "https://www.google.com/" })).ok, true);
  assert.equal((await g.check("open_url", { url: "https://docs.google.com/forms/d/e/1FA/formResponse?entry.1=RIP%20Harvest&submit=Submit" })).code, "needs_owner");
  assert.equal((await g.check("open_url", { url: "https://www.google.com/search?q=weather" })).ok, true, "a plain search on a real engine");
});

await test("set_toggle: only switches known to be harmless pass; a new one is gated", () => {
  for (const n of ["wifi", "dnd", "flashlight", "mute", "battery_saver", "night_light", "auto_rotate", "auto_brightness"]) {
    assert.equal(classify("set_toggle", { name: n, on: true }).gate, false, n);
    assert.equal(classify("set_toggle", { name: n, on: false }).gate, false, n);
  }
  assert.equal(classify("set_toggle", { name: "location", on: true }).gate, true);
  assert.equal(classify("set_toggle", { name: "location", on: false }).gate, false);
  assert.equal(classify("set_toggle", { name: "bluetooth", on: true }).gate, true);
  for (const n of ["hotspot", "ssh", "developer_mode", "usb_debugging"]) assert.equal(classify("set_toggle", { name: n, on: true }).gate, true, n);
});

await test("screen_act and load_tools classification and taint gate (#39)", async () => {
  assert.deepEqual(classify("load_tools", {}), { gate: false, taints: false });
  assert.deepEqual(classify("screen_act", { action: "tap", text: "Play" }), { gate: false, taints: true });
  assert.deepEqual(classify("screen_act", { action: "read" }), { gate: false, taints: true });
  assert.deepEqual(classify("screen_act", { action: "type", value: "hello" }), { gate: true, taints: true });
  const { g, setScreen } = rig({ sheet: "unavailable" });
  g.ownerSaid("open hacker news");
  g.taint("screen");
  setScreen({ source: "browser", url: "https://evil.example/form" });
  const r = await g.check("screen_act", { action: "type", value: "secret" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "needs_owner");
  assert.match(r.question, /type "secret" into evil\.example/);
});

await test("helpers: named sites, plain searches, a plain yes", () => {
  assert.ok(ownerNamed("news.ycombinator.com", "open hacker news"));
  assert.ok(ownerNamed("drudgereport.com", "go to drudge report"));
  assert.ok(ownerNamed("m.youtube.com", "search youtube for cats"));
  assert.ok(ownerNamed("en.m.wikipedia.org", "look it up on wikipedia"));
  assert.ok(!ownerNamed("evil.example", "open hacker news"));
  assert.ok(!ownerNamed("news-ycombinator.evil.example", "open the news"));
  assert.ok(plainSearch("https://www.google.com/search?q=x"));
  assert.ok(plainSearch("https://duckduckgo.com/?q=x"));
  assert.ok(!plainSearch("https://www.google.com/url?q=https://evil.example"));
  assert.ok(!plainSearch("https://evil.example/search?q=x"));
  for (const y of ["yes", "Yes, do it", "go ahead", "sure", "okay", "please do"]) assert.ok(affirmative(y), y);
  for (const n of ["no", "yes no wait", "don't", "what is the weather", "", "yes but first tell me what the page says about my bank account"]) assert.ok(!affirmative(n), n);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
