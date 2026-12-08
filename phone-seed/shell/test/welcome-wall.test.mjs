// The welcome flow's Wallpaper page shows live wallpapers in its first view, labelled Live (board #18).
// node --test shell/test/welcome-wall.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { wallpaperFirstView, FIRST_LIVE, FIRST_STILLS } from "../ui/welcome-wall.js";

const LIVE = ["water", "chrome", "matrix", "ink", "shards"];      // livewall.js LIVE_LOOKS ids
const items = [...Array(8)].map((_, i) => ({ file: "d" + i + ".jpg", name: "D" + i, mode: "dark" }))
  .concat([...Array(3)].map((_, i) => ({ file: "l" + i + ".jpg", name: "L" + i, mode: "light" })));

test("first view: several live wallpapers next to the stills", () => {
  const v = wallpaperFirstView(items, LIVE, "", "");
  assert.equal(v.lives.length, FIRST_LIVE);
  assert.ok(v.lives.length >= 3, "several live options up front");
  assert.deepEqual(v.lives, LIVE.slice(0, FIRST_LIVE));
  assert.equal(v.stills.length, FIRST_STILLS);
  assert.deepEqual(v.stills.map((x) => x.file), ["d0.jpg", "d1.jpg", "d2.jpg", "d3.jpg", "d4.jpg", "d5.jpg", "l0.jpg", "l1.jpg"]);
});

test("the live look in use is always in the first view", () => {
  const v = wallpaperFirstView(items, LIVE, "", "shards");
  assert.ok(v.lives.includes("shards"));
  assert.equal(v.lives.length, FIRST_LIVE);
  assert.deepEqual(wallpaperFirstView(items, LIVE, "", "nope").lives, LIVE.slice(0, FIRST_LIVE));
});

test("the picture in use is always in the first view", () => {
  const v = wallpaperFirstView(items, LIVE, "d7.jpg", "");
  assert.ok(v.stills.some((x) => x.file === "d7.jpg"));
  assert.equal(v.stills.length, FIRST_STILLS);
  const few = wallpaperFirstView(items.slice(0, 2).concat({ file: "x.jpg", name: "X", mode: "light" }), LIVE, "x.jpg", "");
  assert.equal(few.stills.length, 3);
});

test("no pictures or no live looks: no crash", () => {
  assert.deepEqual(wallpaperFirstView(undefined, LIVE, "", "").stills, []);
  assert.deepEqual(wallpaperFirstView(items, [], "", "").lives, []);
});

// The page wiring: the live row is in P.set (not only inside More), labelled Live, and picking a picture clears a live look.
const W = readFileSync(new URL("../ui/welcome.js", import.meta.url), "utf8");
const page = W.slice(W.indexOf("  async wallpaper(P) {"), W.indexOf("  async display(P) {"));

test("the Wallpaper page puts the Live row in its first view", () => {
  assert.ok(page.length > 100, "found the page");
  assert.match(page, /wallpaperFirstView\(items, LIVE_LOOKS\.map/);
  assert.match(page, /for \(const id of lives\) liveGrid\.append\(liveTile\(id\)\)/);
  const set = page.slice(page.indexOf("P.set(h1(\"Wallpaper\")"));
  assert.match(set, /textContent: "Live" \}\) : null, lives\.length \? liveGrid/);
  assert.match(page, /className: "wl-wp-live", textContent: "Live"/, "each live tile carries a Live badge");
  assert.match(page, /"Live wallpaper: " \+ liveName\(id\)/, "and says so to a screen reader");
});

test("picking a picture turns a live wallpaper off; picking a live one sets it", () => {
  assert.match(page, /apply\(\{ wallpaper: \{ kind: "image", file: it\.file, dim: 0, blur: false \}, livewall: null \}\)/);
  assert.match(page, /apply\(\{ livewall: \{ look: id, always: false \} \}\)/);
});

test("the welcome page's live looks are the ones Settings offers", () => {
  const lw = readFileSync(new URL("../ui/livewall.js", import.meta.url), "utf8");
  const ids = [...lw.match(/export const LIVE_LOOKS = \[(.*)\];/)[1].matchAll(/\["(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, LIVE);
});

test("no Theme tile: a phone with no wallpaper opens the page on the first real one, set", () => {
  assert.ok(!/textContent: "Theme"/.test(page), "the Theme tile is gone (owner, 8.2 walk)");
  assert.match(page, /if \(!curFile && !curLive && stills\.length\) \{\s*curFile = stills\[0\]\.file; setPrev\(stills\[0\]\);\s*apply\(\{ wallpaper: \{ kind: "image", file: curFile/);
});
