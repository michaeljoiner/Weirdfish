// #197: the Copied notice phone-osk posts (POST /api/clipboard/copied) becomes a clipboard event with a short, one-line
// preview, and none at all for a sensitive copy. node --test shell/test/copied.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copiedNotice, agentPasting, PASTE_QUIET_MS } from "../share.mjs";

test("preview is one line of at most 80 characters", () => {
  const ev = copiedNotice({ preview: "  Table 12\n\task for Ana " + "x".repeat(200) });
  assert.equal(ev.type, "clipboard");
  assert.equal(ev.sensitive, false);
  assert.ok(ev.preview.startsWith("Table 12 ask for Ana x"));
  assert.equal(ev.preview.length, 80);
});

test("a sensitive copy never carries text, whatever was sent", () => {
  assert.deepEqual(copiedNotice({ preview: "hunter2", sensitive: true }), { type: "clipboard", preview: "", sensitive: true });
});

test("odd bodies give an empty preview", () => {
  for (const b of [null, undefined, {}, { preview: 42 }, { preview: ["a"] }]) assert.equal(copiedNotice(b).preview, "");
});

test("#1438: no notice while the agent's paste mark is fresh", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "paste-")), "phone-agent-paste");
  assert.equal(agentPasting(Date.now(), f), false);        // no mark: notices go out
  fs.writeFileSync(f, "");
  const t = fs.statSync(f).mtimeMs;
  assert.equal(agentPasting(t + 100, f), true);
  assert.equal(agentPasting(t + PASTE_QUIET_MS + 1, f), false);
});
