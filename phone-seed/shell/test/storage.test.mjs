// Checks for the storage suggestions (shell/storage.mjs, board #79): large files, old downloads, the Trash, and that
// nothing leaves without being asked. node --test shell/test/storage.test.mjs. HOME is a temporary folder; the big
// files are sparse (no disk used). du, sudo and snapper are not on the Mac: their sizes read 0 there.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "stor-"));
const HOMEDIR = path.join(TMP, "home");
process.env.HOME = HOMEDIR;
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
for (const d of ["Downloads", "Pictures/Trips", ".local/share/Steam", "Documents"]) fs.mkdirSync(path.join(HOMEDIR, d), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const sparse = (p, mb, ageDays = 0) => { fs.writeFileSync(p, ""); fs.truncateSync(p, mb * 1048576); if (ageDays) { const t = (Date.now() - ageDays * 86400000) / 1000; fs.utimesSync(p, t, t); } };
sparse(path.join(HOMEDIR, "Downloads/old-installer.iso"), 150, 200);
sparse(path.join(HOMEDIR, "Downloads/new-video.mp4"), 300);
sparse(path.join(HOMEDIR, "Downloads/receipt.pdf"), 1, 120);
sparse(path.join(HOMEDIR, "Pictures/Trips/drone.mov"), 420);
sparse(path.join(HOMEDIR, ".local/share/Steam/game.pak"), 900);          // hidden: app data, not a suggestion
sparse(path.join(HOMEDIR, "Documents/notes.txt"), 0);
const S = await import("../storage.mjs");

test("suggestions list large files and old downloads, never hidden app data", async () => {
  const r = await S.handle("/api/storage/refresh", "POST", {});
  assert.equal(r.ok, true);
  const large = r.suggestions.large.items.map((x) => x.name);
  assert.deepEqual(large, ["drone.mov", "new-video.mp4", "old-installer.iso"]);
  assert.deepEqual(r.suggestions.oldDownloads.items.map((x) => x.name).sort(), ["old-installer.iso", "receipt.pdf"]);
  assert.ok(Array.isArray(r.apps));
  assert.ok(fs.existsSync(path.join(HOMEDIR, "Downloads/old-installer.iso")));       // measuring removed nothing
});

test("Move to Trash: only a suggested file; it lands in the freedesktop Trash with its info", async () => {
  assert.equal((await S.handle("/api/storage/trash", "POST", { path: path.join(HOMEDIR, "Documents/notes.txt") })).ok, false);
  assert.equal((await S.handle("/api/storage/trash", "POST", { path: path.join(HOMEDIR, ".local/share/Steam/game.pak") })).ok, false);
  const p = path.join(HOMEDIR, "Downloads/old-installer.iso");
  const r = await S.handle("/api/storage/trash", "POST", { path: p });
  assert.equal(r.ok, true);
  assert.ok(!fs.existsSync(p));
  const T = path.join(HOMEDIR, ".local/share/Trash");
  assert.ok(fs.existsSync(path.join(T, "files", "old-installer.iso")));
  const info = fs.readFileSync(path.join(T, "info", "old-installer.iso.trashinfo"), "utf8");
  assert.match(info, /^\[Trash Info\]\nPath=.*\/Downloads\/old-installer\.iso\nDeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\n$/);
  const v = await S.handle("/api/storage", "GET", {});
  assert.ok(!v.suggestions.large.items.some((x) => x.path === p));                  // gone from the lists too
  assert.equal((await S.handle("/api/storage/trash", "POST", { path: p })).ok, false);
});

test("Empty Trash empties it; the low-storage rule is 2 GB or 10%", async () => {
  const r = await S.handle("/api/storage/empty-trash", "POST", {});
  assert.equal(r.ok, true);
  assert.deepEqual(fs.readdirSync(path.join(HOMEDIR, ".local/share/Trash/files")), []);
  const { LOW } = S._test, G = 1073741824;
  assert.equal(LOW({ free: 1.5 * G, total: 200 * G }), true);
  assert.equal(LOW({ free: 15 * G, total: 200 * G }), true);
  assert.equal(LOW({ free: 25 * G, total: 200 * G }), false);
  assert.equal(LOW({ free: null, total: 200 * G }), false);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
