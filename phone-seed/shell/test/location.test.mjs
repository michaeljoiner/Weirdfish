// Plain-node checks for the pure parts of shell/location.mjs: distance, bearing and the place lookup by position.
// Run: node phone-seed/shell/test/location.test.mjs   (no framework, no phone needed; made-up coordinates)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// util.mjs creates ~/.local/share/phone on import: point HOME at a scratch dir first.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "phone-location-test-"));
const L = await import("../location.mjs");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 3).join("\n     ")}`); }
}

await test("distanceKm: a degree of latitude is about 111 km, zero is zero, it is symmetric", () => {
  const a = { lat: 10, lon: 20 }, b = { lat: 11, lon: 20 }, c = { lat: 10.5, lon: 21.3 };
  assert.ok(Math.abs(L.distanceKm(a, b) - 111.2) < 0.5);
  assert.equal(L.distanceKm(a, a), 0);
  assert.ok(Math.abs(L.distanceKm(a, c) - L.distanceKm(c, a)) < 1e-9);
  assert.ok(Math.abs(L.distanceKm({ lat: 0, lon: 179.5 }, { lat: 0, lon: -179.5 }) - 111.2) < 0.5, "across the date line");
});

await test("bearingWord: the eight main directions and the wrap past north", () => {
  const o = { lat: 10, lon: 20 };
  const to = (dLat, dLon) => L.bearingWord(o, { lat: 10 + dLat, lon: 20 + dLon });
  assert.equal(to(1, 0), "north"); assert.equal(to(-1, 0), "south");
  assert.equal(to(0, 1), "east"); assert.equal(to(0, -1), "west");
  assert.equal(to(1, 1), "northeast"); assert.equal(to(-1, -1), "southwest");
  assert.equal(to(1, -0.001), "north");
});

await test("lookup: needs a name or a position, rejects an impossible one", async () => {
  assert.match((await L.lookup({})).error, /place name/);
  assert.match((await L.lookup({ lat: 12 })).error, /place name/);
  assert.match((await L.lookup({ lat: 120, lon: 0 })).error, /within 90/);
  assert.equal((await L.lookup({ lat: 0, lon: -140 })).ok, false, "open ocean has no town");
});

// ---- permissions (location-perm.mjs) and the cold-start answer (2026-11-03, board task #27) ----
const P = await import("../location-perm.mjs");
const util = await import("../util.mjs");
const events = [];
util.setBroadcast((e) => events.push(e));
const lastAsk = () => events.filter((e) => e.type === "location-ask" && e.ask).pop()?.ask;
const tick = () => new Promise((r) => setTimeout(r, 10));

await test("appFromReq: Referer /apps/<id>/ or X-Phone-App, else system", () => {
  assert.equal(P.appFromReq({ headers: { referer: "http://127.0.0.1:7777/apps/weather/index.html" } }), "weather");
  assert.equal(P.appFromReq({ headers: { "x-phone-app": "Maps" } }), "maps");
  assert.equal(P.appFromReq({ headers: { referer: "http://127.0.0.1:7777/index.html" } }), "system");
  assert.equal(P.appFromReq({ headers: { referer: "https://evil.example/apps/weather/" } }), "system");
});

await test("first ask from a built-in app covers all of them; system never asks", async () => {
  const pending = P.check("weather");
  await tick();
  const a = lastAsk();
  assert.ok(a && a.builtin && a.apps.includes("Camera") && !a.apps.includes("Maps"), "Maps is Google Maps now, a web app");
  assert.equal(P.answer(a.id, "while", true).ok, true);
  const r = await pending;
  assert.equal(r.allowed, true); assert.equal(r.precise, true);
  assert.equal(P.decide("camera").how, "builtins");
  const n = events.length;
  assert.equal((await P.check("camera")).allowed, true);
  assert.equal(events.length, n, "no second sheet for Camera");
});

await test("a site: Only this time, then Settings sets Never; approximate is a 3 km cell", async () => {
  const pending = P.check("web:https://example.org");
  await tick();
  P.answer(lastAsk().id, "once", false);
  const r = await pending;
  assert.equal(r.allowed, true); assert.equal(r.precise, false); assert.equal(r.how, "once");
  assert.equal(P.decide("web:https://example.org").state, "allow", "still allowed while used");
  P.set("web:https://example.org", { access: "deny" });
  assert.equal((await P.check("web:https://example.org")).allowed, false);
  const ap = P.approx({ lat: 37.8199, lon: -122.4783, accuracy_m: 10 });
  assert.ok(ap.accuracy_m >= 3000 && L.distanceKm(ap, { lat: 37.8199, lon: -122.4783 }) < 3.5);
  assert.deepEqual(P.approx({ lat: 37.8204, lon: -122.4776 }).lat, ap.lat, "nearby points share the cell");
});

await test("an unanswered sheet is not remembered", async () => {
  const pending = P.check("gc:org.example.App", { timeoutMs: 30 });
  assert.equal((await pending).allowed, false);
  assert.equal(P.decide("gc:org.example.App").state, "ask");
});

await test("cold start: a 3-hour-old known position answers at once (no network, no GPS)", async () => {
  const dir = path.join(process.env.HOME, ".local/share/phone");
  fs.writeFileSync(path.join(dir, "location-known.json"), JSON.stringify({ lat: 37.8199, lon: -122.4783, accuracy_m: 12, source: "gps", at: Date.now() - 3 * 3600e3, net: "" }));
  // a fresh import reads the file, as a restarted server would
  const L2 = await import("../location.mjs?cold=" + Date.now());
  const t0 = Date.now();
  const h = await L2.here({ cached: true });
  assert.ok(Date.now() - t0 < 200);
  assert.equal(h.source, "last"); assert.equal(h.approx, true); assert.ok(Math.abs(h.lat - 37.8199) < 1e-6);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
