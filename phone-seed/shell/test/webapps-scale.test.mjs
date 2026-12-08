// #80: building a browser or web-app command must not block the server on hyprctl/gsettings. Before, uiScale() ran
// both with execFileSync (1 s timeout each) on every launch 15 s after the last; a wedged Hyprland froze every
// request for up to 2 s. Now a stale value is served at once and refreshed in the background.
// node --test shell/test/webapps-scale.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "webapps-scale-"));
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
const BIN = path.join(process.env.HOME, ".local/bin");
fs.mkdirSync(BIN, { recursive: true }); fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const CALLS = path.join(TMP, "calls"), MON = path.join(TMP, "monitors.json"), GATE = path.join(TMP, "gate");
// A fake hyprctl (on the phone PATH util.mjs uses) that logs each call, waits until the test creates the gate file (so
// "slow" never depends on a timer or on the machine) and prints monitors.json.
fs.writeFileSync(path.join(BIN, "hyprctl"), `#!/bin/sh\necho hyprctl >> ${CALLS}\nwhile [ ! -e ${GATE} ]; do sleep 0.02; done\ncat ${MON}\n`, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "gsettings"), "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
const mon = (w, scale) => fs.writeFileSync(MON, JSON.stringify([{ name: "DSI-1", width: w, height: 2412, scale }]));
mon(1080, 2.4);
fs.writeFileSync(GATE, "");                       // open: hyprctl answers at once

const W = await import("../webapps.mjs");
const calls = () => { try { return fs.readFileSync(CALLS, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
const scaleFlag = () => W.browserCommand([]).find((a) => a.startsWith("--force-device-scale-factor=")) || "";

test("start-up read fills the cache, so the first launch does not spawn", async () => {
  await W._refreshScale();
  const before = calls();
  assert.equal(scaleFlag(), "--force-device-scale-factor=0.986");    // 1080 / 2.4 = 450 dip
  assert.equal(calls(), before, "served from the cache");
});

test("a stale value is served at once and refreshed in the background", async (t) => {
  mon(1080, 3);                                   // the scale changed on the compositor
  fs.rmSync(GATE);                                // and hyprctl is wedged: it answers only when the gate opens
  const before = calls();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16000 });   // fake clock: the cached value is 16 s old
  const t0 = performance.now();
  const flag = scaleFlag();
  const ms = performance.now() - t0;
  t.mock.timers.reset();
  // A blocking read would wait out the 1 s exec timeout on the closed gate; serving the cache takes a few ms.
  assert.ok(ms < 500, `browserCommand took ${ms.toFixed(0)} ms (blocked on hyprctl)`);
  assert.equal(flag, "--force-device-scale-factor=0.986", "old value while the refresh runs");
  fs.writeFileSync(GATE, "");                     // hyprctl answers now
  await W._refreshScale();                        // joins the refresh already in flight
  assert.equal(calls(), before + 1, "one background refresh, not one per call");
  assert.equal(scaleFlag(), "--force-device-scale-factor=0.789", "new value once it answered (1080 / 3 = 360 dip)");
});
