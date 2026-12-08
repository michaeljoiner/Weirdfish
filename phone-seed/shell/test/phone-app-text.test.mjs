// #36: the Phone app is a plain SIM dialer. Nothing in it points to Google Voice (owner), it says plainly that calls over
// the mobile network don't work yet (KNOWN-ISSUES.md), and the emergency refusal stays. node --test shell/test/phone-app-text.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL("../../apps/phone/" + f, import.meta.url), "utf8");
const files = ["app.js", "index.html", "manifest.json"];

test("no Google Voice in the Phone app, its page or its description", () => {
  for (const f of files) {
    const s = read(f);
    assert.ok(!/google voice|voice\.google|Voice app/i.test(s), f + " mentions Google Voice");
  }
  assert.ok(!read("index.html").includes("vm-open"), "no Google Voice voicemail button");
});

test("the Keypad says calls over the mobile network aren't supported yet, and that 911 can't be called", () => {
  const js = read("app.js");
  assert.match(js, /Calls over the mobile network aren't supported on this phone yet, and emergency calls \(911\) can't be made\./);
  assert.match(js, /t = "No SIM card\.";/);
});

test("the description is the SIM's dialer", () => {
  const m = JSON.parse(read("manifest.json"));
  assert.match(m.description, /^The phone's dialer for calls over your SIM/);
});

test("emergency numbers are still refused with the server's reason", () => {
  assert.match(read("app.js"), /if \(r\.code === "emergency"\) \{ haptic\("error"\); note\(r\.error\); return; \}/);
});
