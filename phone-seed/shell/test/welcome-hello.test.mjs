// The welcome replay's hello page says where the password is changed (board #19).
// node --test shell/test/welcome-hello.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const W = readFileSync(new URL("../ui/welcome.js", import.meta.url), "utf8");
const page = W.slice(W.indexOf("  hello(P) {"), W.indexOf("  // Lock screen passcode"));

test("hello: the replay points to Settings > Security for the password", () => {
  assert.ok(page.length > 100, "found the page");
  assert.match(page, /S\.replay \? note\("Your password was set at first setup\. Change it in Settings > Security\."\) : null/);
});

test("the password page stays first-boot only", () => {
  assert.match(W, /password: \(\) => fb\(\),/);
  assert.match(W, /hello: \(\) => !fb\(\),/);
});
