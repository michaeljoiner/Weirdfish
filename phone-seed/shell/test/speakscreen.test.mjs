// #193 Speak Screen: what is read from a screen, and the reader's play, pause, skip, speed and hand-over to the assistant,
// against a fake voice (no audio). Also the time stretch keeps length and pitch. node --test shell/test/speakscreen.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { screenParts, createReader, snapSpeed } from "../speakscreen.mjs";
import { stretcher } from "../tstretch.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("screen parts: sentences in order, secrets, switch names, glyphs and repeats left out", () => {
  const parts = screenParts([
    { role: "heading", text: "Wi-Fi" },
    { role: "text", text: "Connected to Home. Signal is strong!" },
    { role: "button", text: "Wi-Fi (switch)", checked: true },
    { role: "entry", text: "hunter2", password: true },
    { role: "button", text: "›" },
    { role: "text", text: "Connected to Home. Signal is strong!" },
    { role: "button", label: "Back" },
  ]);
  assert.deepEqual(parts, ["Wi-Fi", "Connected to Home.", "Signal is strong!", "Back"]);
});

test("screen parts: a very long sentence is cut at commas", () => {
  const long = Array.from({ length: 40 }, (_, i) => "item number " + i).join(", ");
  const parts = screenParts([{ text: long }]);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 281), parts.map((p) => p.length).join());
  assert.equal(parts.join(" ").replace(/\s+/g, " "), long);
});

test("speed snaps to the offered steps", () => {
  assert.equal(snapSpeed(1.3), 1.25);
  assert.equal(snapSpeed(9), 2);
  assert.equal(snapSpeed(0.1), 0.75);
});

// A fake voice: each piece makes 1 s of audio (48000 bytes at 24 kHz) in two chunks, 20 ms apart, and the speech
// ends 1 s after the last audio when finished, or at once with stopped:true when stopped.
function fakeVoice() {
  const said = [], opened = [];
  let current = null;
  const open = async (o) => {
    let end;
    const sp = { rate: 24000, speed: o.speed, result: new Promise((r) => { end = r; }), stopped: false };
    let playEnd = 0;     // like pw-cat: the audio written plays out before the speech ends
    const wrote = (ms) => { playEnd = Math.max(Date.now(), playEnd) + ms; };
    sp.add = (text, cb) => {
      said.push(text);
      setTimeout(() => { if (sp.stopped) return; wrote(500); cb.chunk(24000); setTimeout(() => { if (sp.stopped) return; wrote(500); cb.chunk(24000); cb.done(); }, 20); }, 20);
    };
    sp.finish = () => setTimeout(() => { if (!sp.stopped) end({}); }, Math.max(0, playEnd - Date.now()) + 50);
    sp.stop = () => { sp.stopped = true; end({ stopped: true }); };
    opened.push(o); current = sp;
    return sp;
  };
  return { said, opened, open, stopIf: (sp) => { if (current === sp) sp.stop(); }, current: () => current };
}

function setup(elements, extra = {}) {
  const v = fakeVoice(), events = [];
  let speed = 1, busy = null, locked = false;
  const r = createReader({ open: v.open, stopIf: v.stopIf, read: async () => ({ ok: true, source: "home", title: "Settings", elements }),
    busy: () => busy, locked: () => locked, emit: (e) => events.push(e), speed: () => speed, saveSpeed: (s) => { speed = s; }, ...extra });
  return { r, v, events, setBusy: (b) => { busy = b; }, lock: () => { locked = true; }, speed: () => speed };
}
const ELS = [{ text: "One." }, { text: "Two." }, { text: "Three." }, { text: "Four." }];

test("reads from the top and moves on as the audio plays", async () => {
  const { r, v, events } = setup(ELS);
  const s = await r.start();
  assert.equal(s.ok, true);
  assert.equal(s.n, 4);
  await wait(1400);
  assert.equal(r.state().state, "reading");
  assert.equal(r.state().i, 1, "the second piece plays after 1 s");
  assert.ok(v.said.length <= 4);
  assert.equal(events[0].state, "loading");
  r.stop();
  assert.equal(r.state().state, "idle");
});

test("pause, resume where it was, skip forward and back, speed restarts the piece", async () => {
  const { r, v, speed } = setup(ELS);
  await r.start();
  await wait(300);
  r.pause();
  assert.equal(r.state().state, "paused");
  const before = v.said.length;
  await wait(300);
  assert.equal(v.said.length, before, "nothing more is said while paused");
  r.skip(1);
  assert.equal(r.state().i, 1);
  assert.equal(r.state().state, "paused");
  let k = v.said.length;
  r.resume();
  await wait(100);
  assert.equal(v.said[k], "Two.", "resumes at the piece it was moved to");
  k = v.said.length;
  r.skip(-1);                       // under 2 s into it: the piece before
  await wait(100);
  assert.equal(r.state().i, 0);
  assert.equal(v.said[k], "One.");
  k = v.said.length;
  r.speed(1.5);
  await wait(100);
  assert.equal(speed(), 1.5);
  assert.equal(v.opened.at(-1).speed, 1.5);
  assert.equal(v.said[k], "One.", "a new speed starts the piece again");
  r.stop();
});

test("the assistant's speech pauses it, a busy assistant refuses a start, the lock stops it", async () => {
  const a = setup(ELS);
  await a.r.start();
  await wait(100);
  a.v.current().stop();            // someone else's openSpeech stopped ours
  await wait(20);
  assert.equal(a.r.state().state, "paused");
  a.r.stop();

  const b = setup(ELS);
  b.setBusy("assistant");
  const s = await b.r.start();
  assert.equal(s.ok, false);
  assert.equal(s.busy, "assistant");

  const c = setup(ELS);
  await c.r.start();
  c.lock();
  await wait(400);
  assert.equal(c.r.state().state, "idle");
});

test("reads to the end, then goes idle", async () => {
  const { r, events } = setup([{ text: "Only this." }]);
  await r.start();
  await wait(1400);
  assert.ok(events.some((e) => e.state === "done"));
  await wait(1700);
  assert.equal(r.state().state, "idle");
});

test("nothing to read and a failed read say so", async () => {
  const a = setup([{ text: "›" }]);
  assert.equal((await a.r.start()).error, "Nothing to read here");
  const b = setup([], { read: async () => ({ ok: false, code: "locked" }) });
  assert.equal((await b.r.start()).error, "Unlock the phone first");
});

test("time stretch: length follows the speed, pitch stays", () => {
  const R = 24000, n = R, b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 200 * i / R)), i * 2);
  for (const sp of [0.75, 1.5, 2]) {
    const st = stretcher(R, sp);
    const parts = [];
    for (let o = 0; o < b.length; o += 3001) parts.push(st.push(b.subarray(o, o + 3001)));
    parts.push(st.flush());
    const out = Buffer.concat(parts), m = out.length / 2;
    assert.ok(Math.abs(m - n / sp) <= 2, `${sp}: ${m} samples`);
    let zc = 0, prev = 0;
    for (let i = Math.floor(m * 0.1); i < m * 0.9; i++) { const v = out.readInt16LE(i * 2); if (prev < 0 && v >= 0) zc++; prev = v; }
    const hz = zc / (m * 0.8 / R);
    assert.ok(Math.abs(hz - 200) < 3, `${sp}: ${hz} Hz`);
  }
  assert.equal(stretcher(R, 1).push(b), b);
});

// #196: a call, an alarm or a timer holds the reading; it goes on by itself at the same sentence afterwards.
test("a ringing call pauses at once and the reading resumes at the same sentence after it", async () => {
  const { r, v, events } = setup(ELS);
  await r.start();
  await wait(1300);                       // the second piece is playing
  const at = r.state().i, sp = v.current();
  assert.equal(at, 1);
  const t0 = Date.now();
  r.hold("call", true);
  assert.ok(Date.now() - t0 < 300, "paused within 300 ms");
  assert.equal(sp.stopped, true, "the voice is stopped");
  assert.equal(r.state().state, "paused");
  assert.equal(r.state().held, "call");
  assert.equal(events.at(-1).held, "call");
  const k = v.said.length;
  await wait(400);
  assert.equal(v.said.length, k, "nothing said during the call");
  assert.equal((await r.start()).busy, "call", "no new reading during the call");
  assert.equal(r.resume().ok, false, "Play waits for the call");
  r.hold("call", false);
  assert.equal(r.state().held, undefined);
  await wait(1000);
  assert.equal(r.state().state, "reading");
  assert.equal(v.said[k], ELS[at].text, "the same sentence again, from its start");
  assert.equal(r.state().i, at);
  r.stop();
});

test("a reading the owner paused stays paused after an alarm; two holds resume when both are over", async () => {
  const a = setup(ELS);
  await a.r.start();
  await wait(200);
  a.r.pause();
  a.r.hold("alarm", true);
  a.r.hold("alarm", false);
  await wait(1000);
  assert.equal(a.r.state().state, "paused");
  a.r.stop();

  const b = setup(ELS);
  await b.r.start();
  await wait(200);
  b.r.hold("call", true);
  b.r.hold("alarm", true);
  b.r.hold("call", false);
  await wait(1000);
  assert.equal(b.r.state().state, "paused", "the alarm still rings");
  assert.equal(b.r.state().held, "alarm");
  b.r.hold("alarm", false);
  await wait(1000);
  assert.equal(b.r.state().state, "reading");
  b.r.stop();
});

test("a hold while the screen is being read cancels it; a lock during the hold stops it afterwards", async () => {
  let release;
  const a = setup(ELS, { read: () => new Promise((res) => { release = () => res({ ok: true, source: "home", elements: ELS }); }) });
  const p = a.r.start();
  a.r.hold("call", true);
  release();
  assert.equal((await p).ok, false);
  assert.equal(a.r.state().state, "idle");
  a.r.hold("call", false);

  const b = setup(ELS);
  await b.r.start();
  await wait(200);
  b.r.hold("call", true);
  b.lock();
  b.r.hold("call", false);
  await wait(1000);
  assert.equal(b.r.state().state, "idle");
});
