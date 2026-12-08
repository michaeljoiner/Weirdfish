// What the assistant writes to the journal (board #139 item 4): with the debug log off (the default) a turn's record
// has lengths and timings, never the words heard or the reply; the last request's audio file is removed. Run:
// node shell/test/assistantlog.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-alog-test-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
process.env.PHONE_NO_OCSERVE = "1";
const raw = path.join(home, "phone-last-request.raw");
fs.writeFileSync(raw, Buffer.alloc(320));          // a request kept by the old code
const { journalRecord, state } = await import("../assistant.mjs");
const { setDebugText } = await import("../dictation.mjs");

const rec = { at: 1, kind: "agent", route: "brain", tools: ["phone_open_url"], toListenMs: 70, brainMs: 900,
  text: "text my sister that I'm at the clinic", reply: "Sent.", heard: { why: "silence", decodeMs: 210, stream: "text my sister", whisper: "text my sister that I'm at the clinic" } };
const off = journalRecord(rec, false);
const js = JSON.stringify(off);
for (const w of ["sister", "clinic", "Sent."]) assert.ok(!js.includes(w), `"${w}" in the journal record: ${js}`);
assert.equal(off.textChars, rec.text.length);
assert.equal(off.replyChars, 5);
assert.deepEqual(off.heard, { why: "silence", decodeMs: 210, streamChars: 14, whisperChars: rec.text.length });
assert.equal(off.brainMs, 900);
assert.deepEqual(off.tools, ["phone_open_url"]);
assert.deepEqual(journalRecord(rec, true), rec, "the debug log keeps the words");
assert.equal(journalRecord({ at: 2, text: null }, false).textChars, null);
console.log("ok   the journal record has no words with the debug log off");

// the default is off, and starting with it off removes a kept request's audio
assert.equal(state().config.debugLog, false);
assert.equal(fs.existsSync(raw), false, "the last request's audio is removed when the debug log is off");
setDebugText(true); fs.writeFileSync(raw, Buffer.alloc(320)); setDebugText(false);
assert.equal(fs.existsSync(raw), false);
console.log("ok   no audio kept with the debug log off");
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
