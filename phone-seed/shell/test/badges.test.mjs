// node --test shell/test/badges.test.mjs: counts on Home icons (shell/badges.mjs) and the push connection parser
// (shell/pushwake.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badges-"));
process.env.HOME = dir;
process.env.XDG_DATA_HOME = dir;
const badges = await import("../badges.mjs");

const idOf = (n) => n.app || null;

test("the notification count is the fallback, per web app", () => {
  badges._reset();
  assert.deepEqual(badges.counts([{ app: "x" }, { app: "x" }, { app: "gmail" }, { app: null }], idOf), { x: 2, gmail: 1 });
});

test("an app's own badge wins, and its 0 clears it", () => {
  badges._reset();
  assert.equal(badges.set("gmail", 7).ok, true);
  assert.deepEqual(badges.counts([{ app: "gmail" }, { app: "x" }], idOf), { x: 1, gmail: 7 });
  badges.set("gmail", 0);
  assert.deepEqual(badges.counts([{ app: "gmail" }, { app: "x" }], idOf), { x: 1 });
  badges.set("gmail", null);                      // forgotten: the notification count again
  assert.deepEqual(badges.counts([{ app: "gmail" }], idOf), { gmail: 1 });
});

test("odd input", () => {
  badges._reset();
  assert.equal(badges.set("", 3).ok, false);
  assert.equal(badges.set("../x", 3).ok, false);
  badges.set("a", -4); badges.set("b", 123456); badges.set("c", "12");
  assert.deepEqual(badges.counts([], idOf), { b: 9999, c: 12 });
});

test("publish only when the counts changed", () => {
  badges._reset();
  assert.equal(badges.publish({ a: 1 }), true);
  assert.equal(badges.publish({ a: 1 }), false);
  assert.equal(badges.publish({}), true);
});

test("the push connection in /proc/net/tcp", async () => {
  const { pushSockets } = await import("../pushwake.mjs");
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1E61 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1",
    "   1: 0A00000F:D2F4 4A7D1FBC:146C 01 00000000:00000059 02:000A0000 00000000  1000        0 2",     // port 5228, 0x59 bytes unread
    "   2: 0A00000F:D2F5 4A7D1FBC:146C 08 00000000:00000000 02:000A0000 00000000  1000        0 3",     // closed by the server
    "   3: 0A00000F:D2F6 4A7D1FBC:01BB 01 00000000:00000010 02:000A0000 00000000  1000        0 4",     // port 443: not push
    "   4: 0A00000F:D2F7 4A7D1FBC:146C 01 00000000:00000001 02:000A0000 00000000   999        0 5",     // another user
  ].join("\n");
  assert.deepEqual(pushSockets(table, 1000), [{ state: 1, rx: 0x59 }, { state: 8, rx: 0 }]);
  assert.deepEqual(pushSockets("", 1000), []);
});

test.after(() => { badges._reset(); fs.rmSync(dir, { recursive: true, force: true }); });
