// Board #77: on a release image only the assistant's streaming recognizer is installed (assistant/bin/phone-voxd and a
// streaming model, baked by build-rootfs.sh); the final-text helpers from port/voice/build.sh are not. Every assistant
// listen failed at once with "voice helper not installed", so the corner swipe (and the wake word) did nothing.
// These check that a streaming session runs on the streaming recognizer alone, and that a session with neither fails.
// Run: node shell/test/dictation-streamonly.test.mjs   (no phone needed)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dict-stream-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
delete process.env.DICTATION_HELPER; delete process.env.DICTATION_STTD; delete process.env.DICTATION_MODEL; delete process.env.DICTATION_ASR_MODEL;
const D = await import("../dictation.mjs");
const S = path.join(home, ".local/share/phone");
const touch = (p, mode = 0o644) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ""); fs.chmodSync(p, mode); };
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log("ok  ", name); };

ok("nothing installed: the session fails and says what is missing", () => {
  const p = D.voicePlan(true);
  assert.equal(p.mode, "none");
  assert.match(p.error, /voice helper not installed/);
});

// the release image: the streaming recognizer and its model, no voice/bin helper
touch(path.join(S, "assistant/bin/phone-voxd"), 0o755);
fs.mkdirSync(path.join(S, "assistant/models/sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8"), { recursive: true });

ok("release image, streaming session (the assistant): stream-only, no error", () => {
  assert.deepEqual(D.voicePlan(true), { mode: "stream-only" });
});

ok("release image, non-streaming session: still needs the final-text helper", () => {
  assert.equal(D.voicePlan(false).mode, "none");
});

// a phone where port/voice/build.sh ran: whisper helper and its default model
touch(path.join(S, "voice/bin/phone-whisperd"), 0o755);
touch(path.join(S, "voice/models/ggml-base.en-q8_0.bin"));

ok("final-text helper installed: the full path, streaming or not", () => {
  assert.deepEqual(D.voicePlan(true), { mode: "full" });
  assert.deepEqual(D.voicePlan(false), { mode: "full" });
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`${n} passed`);
