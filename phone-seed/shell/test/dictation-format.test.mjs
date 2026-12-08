// dictation.mjs reads its microphone as raw s16le. A container header (pw-record without --raw writes Sun AU with
// big-endian samples to a pipe) read as samples is full-scale noise: every request came back empty or invented
// (2026-11-07). These check that the recorder asks for raw audio and that any header is recognised, never read as audio.
// Run: node shell/test/dictation-format.test.mjs   (no phone needed)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dict-test-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
const D = await import("../dictation.mjs");
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log("ok  ", name); };

ok("raw audio has no header", () => {
  assert.equal(D.headerKind(Buffer.from([0, 0, 0x12, 0x01, 0xff, 0xfe])), null);
  assert.equal(D.headerKind(Buffer.alloc(2)), null);
});
ok("containers are recognised (pw-record's pipe output without --raw is Sun AU)", () => {
  assert.equal(D.headerKind(Buffer.from("2e736e64000000180000e91e00000003", "hex")), "au");   // the bytes seen on the phone
  assert.equal(D.headerKind(Buffer.from("dns.xxxx", "latin1")), "au");
  assert.equal(D.headerKind(Buffer.from("RIFF....WAVEfmt ", "latin1")), "wav");
  assert.equal(D.headerKind(Buffer.from("FORM....AIFF", "latin1")), "aiff");
  assert.equal(D.headerKind(Buffer.from("OggS", "latin1")), "ogg");
  assert.equal(D.headerKind(Buffer.from("fLaC", "latin1")), "flac");
});
ok("the microphone command asks pw-record for raw audio", () => {
  const src = fs.readFileSync(new URL("../dictation.mjs", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => l.includes('["pw-record", ['));
  assert.ok(line && line.includes('"--raw"'), "pw-record without --raw writes AU to a pipe");
});
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${n} passed`);
