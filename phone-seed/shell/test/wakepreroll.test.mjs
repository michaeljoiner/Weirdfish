// The wake pre-roll joins two PCM streams (the wake listener's ring and live audio, then dictation's own microphone).
// Pipe reads can end mid-sample; this checks that the join never shifts the microphone's samples by a byte
// (2026-11-07: it did, every request came back empty). Run: node shell/test/wakepreroll.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-wake-test-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
process.env.PHONE_NO_OCSERVE = "1";
const { ringPcm } = await import("../assistant.mjs");
const { evenCarry } = await import("../dictation.mjs");

let passed = 0;
const FRAME_BYTES = 640;   // dictation's 20 ms frames
// A deterministic stand-in for speech: a sum of tones, 16 kHz s16le.
function tone(n, seed) {
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin((i + seed) * 0.031) + 2000 * Math.sin((i + seed) * 0.17)), i * 2);
  return b;
}
// Split a stream into chunks of random sizes, odd ones included (what node's pipe reads do).
function chunks(buf, rnd) {
  const out = []; let o = 0;
  while (o < buf.length) { const n = Math.min(buf.length - o, 1 + Math.floor(rnd() * 3000)); out.push(buf.subarray(o, o + n)); o += n; }
  return out;
}
function rng(s) { return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); }

for (let trial = 0; trial < 200; trial++) {
  const rnd = rng(trial + 1);
  // the wake stream: 3 s, cut in random pieces, each stamped with a time; the hit at 2.4 s
  const wakeStream = tone(48000, 0);
  const ring = []; let off = 0, t = 0;
  for (const d of chunks(wakeStream, rnd)) { ring.push({ at: t, d, o: off }); off += d.length; t += d.length / 32; }
  const hit = 2400, split = ring.findIndex((c) => c.at > hit);
  const pre = ringPcm(ring.slice(0, split), hit - 2000);
  // the pre-roll must start on a whole sample of the wake stream
  const firstChunk = ring.find((c) => c.at >= hit - 2000);
  assert.equal((firstChunk.o + (firstChunk.o % 2)) % 2, 0);
  assert.equal(wakeStream.indexOf(pre.subarray(0, 64)) % 2, 0, `trial ${trial}: pre-roll starts mid-sample`);
  // the bridge: the rest of the wake stream's pieces, then dictation's microphone takes over
  let sent = Buffer.concat([pre, ...ring.slice(split).map((c) => c.d)]);
  let carry = sent.subarray(sent.length - (sent.length % FRAME_BYTES));
  const framed = sent.subarray(0, sent.length - carry.length);
  carry = evenCarry(carry);
  const mic = tone(16000, 777);
  const micChunks = chunks(mic, rnd);
  const all = Buffer.concat([framed, carry, ...micChunks]);
  // every microphone sample must come out whole: the tail of `all` read as s16 equals the microphone's samples
  assert.equal((framed.length + carry.length) % 2, 0, `trial ${trial}: the join is not on a sample`);
  const tail = all.subarray(all.length - mic.length);
  assert.ok(tail.equals(mic), `trial ${trial}: the microphone's samples are shifted`);
  passed++;
}
console.log(`ok   odd pipe splits: ${passed} random splits, pre-roll and microphone samples stay whole`);
assert.equal(evenCarry(Buffer.alloc(3)).length, 2);
assert.equal(evenCarry(Buffer.alloc(4)).length, 4);
assert.equal(ringPcm([], 0).length, 0);
console.log("ok   evenCarry and ringPcm edges");
fs.rmSync(home, { recursive: true, force: true });
process.exit(0);
