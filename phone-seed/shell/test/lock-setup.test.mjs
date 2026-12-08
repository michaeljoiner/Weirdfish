// #31: during the first-run setup the lock screen shows no quick actions (the owner saw two empty circles at the bottom
// corners on the 8.2 first boot: the torch and camera buttons, whose glyphs had never shipped). node --test shell/test/lock-setup.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const js = fs.readFileSync(new URL("../ui/lock.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../ui/lock.css", import.meta.url), "utf8");

test("the quick actions are hidden while html has in-setup", () => {
  assert.match(css, /html\.locker\.in-setup #lock \.lock-qa \{ display: none; \}/);
});

test("lock.js sets in-setup until GET /api/welcome says done, and remembers done", () => {
  const gate = js.slice(js.indexOf("(function setupGate() {"), js.indexOf("})();", js.indexOf("(function setupGate() {")));
  assert.ok(gate.length > 0, "setupGate is there");
  assert.match(gate, /root\.classList\.toggle\("in-setup", known !== "1"\)/, "hidden from the first frame on a phone not known to be set up");
  assert.match(gate, /api\("\/api\/welcome"\)/);
  assert.match(gate, /root\.classList\.toggle\("in-setup", !done\)/);
  assert.match(gate, /localStorage\.setItem\("lockSetupDone", "1"\)/);
});

test("the glyphs the quick actions and the eye toggles use ship with the shell", () => {
  for (const f of ["torch.png", "torch-on.png", "camera.png", "eye.png", "eye-off.png"]) {
    assert.ok(fs.existsSync(new URL("../ui/keys/" + f, import.meta.url)), "ui/keys/" + f);
  }
});
