// #133 items 3 and 9: the photo library walk (async, shared, kept until a watch fires) and its watches (one per folder
// the library reads, to the same depth). node --test shell/test/photos-library.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "photolib-"));
const H = path.join(TMP, "home");
process.env.HOME = H; process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const put = (rel) => { const f = path.join(H, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "x"); };
put("Pictures/Camera/IMG_20260101_101010.jpg"); put("Pictures/a/b/c/d/e/f/too-deep.jpg"); put("Downloads/x.jpg"); put("Downloads/clip.mp4");
put("Downloads/one/y.png"); put("Downloads/one/two/z.jpg"); put("Videos/VID_20260102_101010.mp4"); put("Pictures/.hidden/h.jpg");
const P = await import("../photos.mjs");
test.after(() => setTimeout(() => process.exit(), 50));
const lib = async () => {
  let body = "";
  const res = { writeHead() {}, setHeader() {}, end(s) { body = String(s || ""); } };
  await P.serve({ method: "GET", headers: {} }, res, new URL("http://x/api/photos/library"));
  return JSON.parse(body);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("the walk reads each folder to its depth: Downloads images one level down, no videos there, no dot folders", async () => {
  const ids = (await lib()).items.map((i) => i.id).sort();
  assert.deepEqual(ids, ["Downloads/one/y.png", "Downloads/x.jpg", "Pictures/Camera/IMG_20260101_101010.jpg", "Videos/VID_20260102_101010.mp4"]);
});

test("watches: the folders the walk reads, none deeper", async () => {
  await wait(400);
  const w = P._watchedDirs().map((d) => path.relative(H, d)).sort();
  assert.ok(w.includes("Downloads") && w.includes("Downloads/one") && w.includes("Pictures/Camera"), w.join(","));
  assert.ok(!w.includes("Downloads/one/two"), "Downloads is read one level down: " + w.join(","));
  assert.ok(!w.some((d) => d.includes(".hidden")));
});

test("kept until a change; a new photo shows after the watch fires", async () => {
  const a = await lib();
  const b = await lib();
  assert.equal(a.rev, b.rev);
  put("Pictures/Camera/IMG_20260103_101010.jpg");
  for (let i = 0; i < 30 && !(await lib()).items.some((x) => x.id.endsWith("20260103_101010.jpg")); i++) await wait(100);
  const c = await lib();
  assert.ok(c.items.some((x) => x.id === "Pictures/Camera/IMG_20260103_101010.jpg"));
  assert.ok(c.rev > a.rev);
});

test("a folder moved in is watched and its photos show", async () => {
  fs.mkdirSync(path.join(TMP, "album"));
  fs.writeFileSync(path.join(TMP, "album", "p.jpg"), "x");
  fs.renameSync(path.join(TMP, "album"), path.join(H, "Pictures", "album"));
  for (let i = 0; i < 30 && !(await lib()).items.some((x) => x.id === "Pictures/album/p.jpg"); i++) await wait(100);
  assert.ok((await lib()).items.some((x) => x.id === "Pictures/album/p.jpg"));
  await wait(400);
  assert.ok(P._watchedDirs().includes(path.join(H, "Pictures", "album")));
});
