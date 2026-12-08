// Checks for the Maps data path in shell/maps.mjs (boards #91 and #319): the MapLibre style with every URL on this
// server and its dark recolouring, vector tiles kept gzipped, a stale tile served at once while it refreshes, glyphs
// and sprites cached, newest-first fetching, and bad paths refused.
// Run: node --test shell/test/mapstiles.test.mjs   (Mac or phone; uses a temporary HOME and a fake fetch, no network)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "mapstiles-"));
process.env.HOME = HOME;
const CACHE = path.join(HOME, ".cache/phone-maps/v");
const RES = path.join(HOME, ".cache/phone-maps/res");

// the fake network: each request waits until the test answers it; the TileJSON answers at once
const calls = [];
const TPL = "https://tiles.openfreemap.org/planet/20261115_080022_pt/{z}/{x}/{y}.pbf";
const reply = (buf) => ({ ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
globalThis.fetch = (url) => {
  url = String(url);
  if (url === "https://tiles.openfreemap.org/planet") return Promise.resolve(reply(Buffer.from(JSON.stringify({ tiles: [TPL] }))));
  return new Promise((ok) => calls.push({ url, ok }));
};
const answer = (c, buf) => c.ok(reply(buf));
const { serve, buildStyle, parseColor, darkColor } = await import("../maps.mjs");

const get = (p) => new Promise((done) => {
  const res = { code: 0, headers: null, writeHead(c, h) { this.code = c; this.headers = h || {}; }, end(b) { this.body = b; done(res); } };
  serve({ method: "GET" }, res, new URL("http://127.0.0.1" + p));
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
// waits for cond() to hold (disk, gzip and the TileJSON read take a varying time; a fixed pause made this flaky)
const until = async (cond, what = "condition") => {
  for (const t0 = Date.now(); Date.now() - t0 < 3000; await tick(5)) { const v = cond(); if (v) return v; }
  throw new Error("timed out waiting for " + what);
};
const PBF = Buffer.from("\x1a\x10fake vector tile bytes, not decoded by the server");

test("the style points every URL at this server and keeps the OpenStreetMap credit", () => {
  const s = buildStyle(false);
  assert.equal(s.version, 8);
  assert.equal(s.glyphs, "/api/maps/fonts/{fontstack}/{range}.pbf");
  assert.equal(s.sprite, "/api/maps/sprite/ofm");
  const v = Object.values(s.sources).find((x) => x.type === "vector");
  assert.deepEqual(v.tiles, ["/api/maps/v/{z}/{x}/{y}.pbf"]);
  assert.equal(v.maxzoom, 14);
  assert.match(v.attribution, /OpenStreetMap/);
  assert.ok(!JSON.stringify(s).includes("https://tiles."), "no remote host left in the style");
  for (const l of s.layers) if (l.source) assert.ok(s.sources[l.source], "layer " + l.id + " has its source");
});

test("dark: white turns near black, black light grey, alpha and non-colours kept", () => {
  assert.deepEqual(parseColor("#fff"), [255, 255, 255, 1]);
  assert.deepEqual(parseColor("rgba(10, 20, 30, 0.5)"), [10, 20, 30, 0.5]);
  assert.deepEqual(parseColor("hsl(0, 100%, 50%)"), [255, 0, 0, 1]);
  assert.equal(parseColor("Noto Sans Regular"), null);
  assert.equal(darkColor("#ffffff"), "rgb(15,15,15)");               // the same as the dark PNG tiles had (#91)
  const g = /rgb\((\d+),(\d+),(\d+)\)/.exec(darkColor("#000"));
  assert.ok(+g[1] > 200 && g[1] === g[2] && g[2] === g[3]);
  assert.match(darkColor("hsla(0,0%,100%,0.5)"), /^rgba\(15,15,15,0\.5\)$/);
  assert.equal(darkColor("not a colour"), "not a colour");
  const s = buildStyle(true), bg = s.layers.find((l) => l.type === "background");
  assert.notEqual(bg.paint["background-color"], buildStyle(false).layers.find((l) => l.type === "background").paint["background-color"]);
});

test("a vector tile is fetched once, stored gzipped and sent gzipped", async () => {
  calls.length = 0;
  const p = get("/api/maps/v/10/1/3.pbf");
  const c = await until(() => calls.find((x) => x.url.endsWith("/20261115_080022_pt/10/1/3.pbf")), "a request with the TileJSON template");
  answer(c, PBF);
  const r = await p;
  assert.equal(r.code, 200); assert.equal(r.headers["Content-Encoding"], "gzip");
  assert.ok(zlib.gunzipSync(r.body).equals(PBF));
  assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(CACHE, "10/1/3.pbf.gz"))).equals(PBF));
  const r2 = await get("/api/maps/v/10/1/3.pbf");                      // from disk, no new request
  assert.equal(r2.code, 200); assert.equal(calls.length, 1);
});

test("a stale tile is served at once and refreshed behind it; never seen and offline is a 404", async () => {
  calls.length = 0;
  const f = path.join(CACHE, "11/1/2.pbf.gz");
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, zlib.gzipSync(PBF));
  const old = (Date.now() - 8 * 86400000) / 1000; fs.utimesSync(f, old, old);
  const r = await get("/api/maps/v/11/1/2.pbf");
  assert.equal(r.code, 200); assert.equal(r.headers["Cache-Control"], "no-store");
  const c = await until(() => calls.find((x) => x.url.endsWith("/11/1/2.pbf")), "the refresh");
  answer(c, PBF);
  await until(() => fs.statSync(f).mtimeMs > Date.now() - 60000, "the refreshed copy");
  const p = get("/api/maps/v/11/1/9.pbf");
  (await until(() => calls.find((x) => x.url.endsWith("/11/1/9.pbf")), "the 404 request")).ok({ ok: false });
  assert.equal((await p).code, 404);
});

test("glyphs and sprites come from the cache once fetched; bad paths are refused", async () => {
  calls.length = 0;
  const p = get("/api/maps/fonts/Noto%20Sans%20Regular,Arial/0-255.pbf");
  await until(() => calls[0], "the glyph request");
  assert.ok(calls[0].url.endsWith("/fonts/Noto%20Sans%20Regular/0-255.pbf"), calls[0].url);
  answer(calls[0], PBF);
  assert.equal((await p).code, 200);
  assert.ok(fs.existsSync(path.join(RES, "fonts/Noto Sans Regular/0-255.pbf")));
  const s = get("/api/maps/sprite/ofm@2x.json"); await until(() => calls[1], "the sprite request");
  assert.match(calls[1].url, /\/sprites\/ofm_\w+\/ofm@2x\.json$/);
  answer(calls[1], Buffer.from("{}"));
  const sr = await s;
  assert.equal(sr.code, 200); assert.equal(sr.headers["Content-Type"], "application/json");
  for (const bad of ["/api/maps/v/15/0/0.pbf", "/api/maps/v/3/8/0.pbf", "/api/maps/fonts/..%2Fetc/0-255.pbf", "/api/maps/sprite/x.json", "/api/maps/ne/7/0/0.png"]) {
    assert.equal((await get(bad)).code, 400, bad);
  }
});

test("with every slot busy, the newest tile asked for is fetched first", async () => {
  calls.length = 0;
  const all = [];
  for (let i = 0; i < 6; i++) { all.push(get(`/api/maps/v/12/0/${i}.pbf`)); await until(() => calls.length === i + 1, "request " + i); }
  for (let i = 6; i < 9; i++) { all.push(get(`/api/maps/v/12/0/${i}.pbf`)); await tick(60); }
  assert.equal(calls.length, 6);                        // six at a time; 6, 7 and 8 wait
  answer(calls[0], PBF);
  await until(() => calls.length === 7, "the next queued request");
  assert.ok(calls[6].url.endsWith("/12/0/8.pbf"), calls[6].url);
  let done = 0; all.forEach((p) => p.then(() => done++));
  while (done < all.length) { for (const c of calls) answer(c, PBF); await tick(); }
  const rs = await Promise.all(all);
  assert.ok(rs.every((r) => r.code === 200));
});

test("the style route answers JSON", async () => {
  const r = await get("/api/maps/style.json?dark=1");
  assert.equal(r.code, 200);
  assert.equal(JSON.parse(r.body).sources.openmaptiles.tiles[0], "/api/maps/v/{z}/{x}/{y}.pbf");
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
