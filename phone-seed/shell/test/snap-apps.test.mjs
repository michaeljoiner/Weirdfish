// snap.mjs carries the apps journal through a turn (board #75): pre() before the agent, post() lists the apps the turn
// made, /api/changes shows them, and /api/undo removes them after phone-snap's own undo. phone-snap is a fake `sudo` in
// HOME/.local/bin (first on util.mjs ENV's PATH after the agent shims). node --test shell/test/snap-apps.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sa-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
delete process.env.PHONE_USER_APPS_DIR;
fs.mkdirSync(path.join(process.env.HOME, ".local/bin"), { recursive: true });
// PHONE_DIR falls back to this repo when ~/phone is missing, and undo's commitUndo would then commit in it: give the
// test its own ~/phone (not a git repo, so commitUndo does nothing)
fs.mkdirSync(path.join(process.env.HOME, "phone"), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
// the fake phone-snap: "sudo -n /usr/local/bin/phone-snap <cmd> <turn>"; the turn's file changes are 0 (as in #75:
// the app was the only change that mattered, and the snapshots never saw it)
const LOG = path.join(TMP, "snap.log");
fs.writeFileSync(path.join(process.env.HOME, ".local/bin/sudo"), `#!/bin/sh
echo "$3 $4" >> "${LOG}"
case "$3" in
  pre) echo '{"ok":true}' ;;
  post) echo '{"ok":true,"changes":{"root":0,"home":0},"paths":[]}' ;;
  list) echo '{"turns":[{"id":"t20261206-110000-1","description":"Make me a Focus Timer","changes":{"root":0,"home":0}}]}' ;;
  undo) echo '{"ok":true,"reverted":{"root":0,"home":0}}' ;;
esac
`, { mode: 0o755 });

const U = await import("../util.mjs");
assert.equal(U.PHONE_DIR, path.join(process.env.HOME, "phone"));
const snap = await import("../snap.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });

test("a turn that built an app: listed after the turn, removed by Undo", async () => {
  const T = "t20261206-110000-1";
  const dir = path.join(U.USER_APPS_DIR, "focus-timer");
  assert.equal(await snap.pre(T, "Make me a Focus Timer"), true);
  fs.mkdirSync(dir, { recursive: true });                         // the agent's work
  fs.writeFileSync(path.join(dir, "manifest.json"), '{"name":"Focus Timer"}');
  fs.writeFileSync(path.join(dir, "index.html"), "<p>25:00</p>");
  const post = await snap.post(T);
  assert.deepEqual(post.apps, ["focus-timer"], "the Undo button shows for the app even with 0 file changes");
  const list = await snap.handle("/api/changes", "GET", {});
  assert.deepEqual(list.turns[0].apps, ["focus-timer"]);
  const r = await snap.handle("/api/undo", "POST", { turn: T });
  assert.equal(r.ok, true);
  assert.deepEqual(r.apps, { removed: ["focus-timer"], restored: [], kept: [] });
  assert.equal(fs.existsSync(dir), false, "the app is gone");
  assert.match(fs.readFileSync(LOG, "utf8"), /pre t20261206-110000-1\npost t20261206-110000-1\nlist[^\n]*\nundo t20261206-110000-1/);
});
