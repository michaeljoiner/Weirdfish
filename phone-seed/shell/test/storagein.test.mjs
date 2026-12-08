// #135: theme/storage-in.js, the one-time copy of an app's saved values to its own origin, run in a stand-in window.
// node --test shell/test/storagein.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";

const SRC = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "theme", "storage-in.js"), "utf8");
const SHELL = "http://127.0.0.1:7777";

function page({ host = "weather.localhost", hash = "#here", anc = [SHELL], framed = true, store = {}, storageThrows = false } = {}) {
  const posted = [], listeners = [], timers = [];   // messages are copied out of the page's realm (JSON)
  const data = new Map(Object.entries(store));
  const localStorage = {
    getItem: (k) => { if (storageThrows) throw new Error("off"); return data.has(k) ? data.get(k) : null; },
    setItem: (k, v) => { if (storageThrows) throw new Error("off"); data.set(k, String(v)); },
  };
  const parent = { postMessage: (m, o) => posted.push({ m: JSON.parse(JSON.stringify(m)), o }) };
  const w = {
    location: { hostname: host, hash, ancestorOrigins: anc, replaced: null, replace(u) { this.replaced = u; } },
    localStorage, parent,
    addEventListener: (t, f) => { if (t === "message") listeners.push(f); },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    clearTimeout: (i) => { if (timers[i - 1]) timers[i - 1].f = null; },
  };
  w.window = framed ? w : null;
  if (!framed) w.parent = w;
  w.window = w;
  vm.runInNewContext(SRC, w);
  const send = (m, origin = SHELL, source = parent) => listeners.forEach((f) => f({ data: m, origin, source }));
  const fire = () => timers.forEach((t) => t.f && t.f());
  return { w, posted, data, send, fire };
}

test("first open: asks the shell, writes what it gets, marks it, opens the app with the same link", () => {
  const p = page();
  assert.deepEqual(p.posted.map((x) => [x.m.phone, x.o]), [["storage-ready", SHELL]]);
  assert.equal(p.w.location.replaced, null);
  p.send({ phone: "storage", items: { "weather.ui": '{"id":"p1"}', "pk.tab./apps/weather/index.html": "hourly" } });
  assert.equal(p.data.get("weather.ui"), '{"id":"p1"}');
  assert.equal(p.data.get("pk.tab./apps/weather/index.html"), "hourly");
  assert.ok(Number(p.data.get("__phone.copied")) > 0);
  assert.deepEqual(p.posted.at(-1).m, { phone: "storage-done", wrote: 2 });
  assert.equal(p.w.location.replaced, "/apps/weather/index.html#here");
});

test("overwrites what the app's first moments wrote; the marker itself cannot be sent", () => {
  const p = page({ store: { "weather.ui": "{}" } });
  p.send({ phone: "storage", items: { "weather.ui": '{"id":"old"}', "__phone.copied": "" } });
  assert.equal(p.data.get("weather.ui"), '{"id":"old"}');
  assert.ok(Number(p.data.get("__phone.copied")) > 0);
});

test("once only: with the marker set, nothing is asked or written", () => {
  const p = page({ store: { "__phone.copied": "1", "weather.ui": "mine" } });
  assert.deepEqual(p.posted.map((x) => x.m), [{ phone: "storage-done", wrote: 0, already: true }]);
  p.send({ phone: "storage", items: { "weather.ui": "theirs" } });
  assert.equal(p.data.get("weather.ui"), "mine");
  assert.equal(p.w.location.replaced, "/apps/weather/index.html#here");
});

test("only the shell, as the parent, is heard", () => {
  const p = page();
  p.send({ phone: "storage", items: { "weather.ui": "x" } }, "http://notes.localhost:7778");
  p.send({ phone: "storage", items: { "weather.ui": "x" } }, SHELL, {});
  assert.equal(p.data.has("weather.ui"), false);
  assert.equal(p.w.location.replaced, null);
});

test("no answer in time: the app opens unmarked, so the shell can offer it again", () => {
  const p = page();
  p.fire();
  assert.equal(p.w.location.replaced, "/apps/weather/index.html#here");
  assert.equal(p.data.has("__phone.copied"), false);
});

test("anywhere else it just moves on: not an app host, not framed by the shell, or framed by something else", () => {
  assert.equal(page({ host: "127.0.0.1" }).w.location.replaced, "about:blank");
  for (const anc of [["http://evil.example"], [], ["http://localhost:7777"]]) {
    const p = page({ anc });
    assert.equal(p.posted.length, 0);
    assert.equal(p.w.location.replaced, "/apps/weather/index.html#here");
  }
});

test("caps: 300 keys, values must be strings, storage off still opens the app", () => {
  const items = {};
  for (let i = 0; i < 400; i++) items["weather.k" + i] = "v";
  items["weather.n"] = 5;
  const p = page();
  p.send({ phone: "storage", items });
  assert.equal([...p.data.keys()].filter((k) => k.startsWith("weather.")).length, 300);
  assert.equal(p.data.has("weather.n"), false);
  const off = page({ storageThrows: true });
  assert.equal(off.w.location.replaced, "/apps/weather/index.html#here");
});
