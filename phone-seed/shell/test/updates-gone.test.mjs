// #288: a systemd upgrade mid-install makes is-active look gone for a moment; poll() must not call that a stop.
// node --test shell/test/updates-gone.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "updg-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
for (const d of ["home", "run"]) fs.mkdirSync(path.join(TMP, d), { recursive: true });
const LOCK = path.join(TMP, "db.lck");
process.env.PHONE_PACMAN_LOCK = LOCK;
const { goneCount, stillPending, testing } = await import("../updates.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

test("a growing log keeps the install alive", () => {
  assert.equal(goneCount(10, 100, 200, false), 0);
});
test("a held pacman lock keeps the install alive", () => {
  assert.equal(goneCount(10, 100, 100, true), 0);
});
test("a still log with the lock free counts up to a stop", () => {
  let g = 0;
  for (let i = 0; i < 15; i++) g = goneCount(g, 100, 100, false);
  assert.equal(g, 15);
});

test("GET /api/updates says pacmanBusy while pacman's lock is held, for Settings' Still installing line", () => {
  assert.equal(testing.view().pacmanBusy, false);
  fs.writeFileSync(LOCK, "");
  assert.equal(testing.view().pacmanBusy, true);
  fs.rmSync(LOCK);
  assert.equal(testing.view().pacmanBusy, false);
});

test("after a lost-track run the list drops what pacman already installed, keeps holds and the rest (#262)", () => {
  const ups = [
    { name: "zlib", from: "1.3-1", to: "1.3-2", ignored: false },
    { name: "mesa", from: "25.0-1", to: "25.1-1", ignored: false },
    { name: "gone", from: "1-1", to: "1-2", ignored: false },
    { name: "angelfish", from: "26.08.2-1.2", to: "26.08.3-1", ignored: true },
  ];
  const q = "zlib 1.3-2\nmesa 25.0-1\nangelfish 26.08.2-1.2\n";
  assert.deepEqual(stillPending(ups, q).map((u) => u.name), ["mesa", "angelfish"]);
  assert.deepEqual(stillPending(null, q), []);
});
