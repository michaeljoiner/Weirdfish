// Time stretch for speech (Speak Screen, #193): plays mono s16 PCM faster or slower without changing the pitch, so a
// voice that has no speed of its own (Pocket TTS ignores it) can still read at 0.75x to 2x. WSOLA: 25 ms Hann frames
// laid down every 12.5 ms of output, each taken from near where the speed puts it in the input, at the offset (within
// 8 ms) that lines up best with how the previous frame goes on, so the waves join without a click or a warble.
// Streaming: push(buf) returns the output that is ready, flush() the rest. About 5 M multiplies per second of audio.
//   const st = stretcher(24000, 1.5); out = st.push(pcm); ...; out = st.flush();

export function stretcher(rate, speed) {
  speed = Math.min(2.5, Math.max(0.5, Number(speed) || 1));
  if (Math.abs(speed - 1) < 0.01) return { speed: 1, push: (b) => b, flush: () => Buffer.alloc(0) };
  const N = Math.max(64, Math.round(rate * 0.025) & ~1), H = N / 2, D = Math.round(rate * 0.008);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);   // periodic Hann: two at H overlap sum to 1
  let inp = new Float32Array(0), base = 0;     // inp[0] is input sample `base`
  let out = new Float32Array(N), outBase = 0;  // out[0] is output sample `outBase`, frames are added into it
  let k = 0, prev = -1;                        // next frame; where the previous frame was taken from (input sample)
  let carry = null;                            // an odd byte left over from the last push

  const append = (f) => { const n = new Float32Array(inp.length + f.length); n.set(inp); n.set(f, inp.length); inp = n; };
  const at = (pos) => { const j = pos - base; return j >= 0 && j < inp.length ? inp[j] : 0; };

  // The frame's start in the input: nominal k*H*speed, moved by up to D to match the natural continuation of the
  // previous frame (prev + H). Normalized cross-correlation on every second sample and offset.
  function pick(nom) {
    if (prev < 0) return Math.max(0, nom);
    const ref = prev + H;
    let best = 0, bestScore = -Infinity;
    for (let d = -D; d <= D; d += 2) {
      const s = nom + d;
      if (s < 0) continue;
      let xy = 0, yy = 1e-9;
      for (let i = 0; i < N; i += 2) { const x = at(ref + i), y = at(s + i); xy += x * y; yy += y * y; }
      const score = xy / Math.sqrt(yy);
      if (score > bestScore) { bestScore = score; best = d; }
    }
    return nom + best;
  }

  // Lay down every frame whose input is all here (or, at the end, whatever is left), then hand out finished output.
  function run(final) {
    const end = base + inp.length;
    for (;;) {
      const nom = Math.round(k * H * speed);
      if (!final && nom + D + N > end) break;
      if (final && nom >= end) break;
      const s = pick(nom);
      const o = k * H - outBase;
      if (o + N > out.length) { const n = new Float32Array(Math.max(out.length * 2, o + N)); n.set(out); out = n; }
      for (let i = 0; i < N; i++) out[o + i] += at(s + i) * win[i];
      prev = s; k++;
    }
    // output before frame k's start is complete
    const ready = final ? Math.round(end / speed) - outBase : k * H - outBase;   // at the end: as long as the input / speed
    const n = Math.max(0, Math.min(ready, out.length));
    const b = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i]))), i * 2);
    const rest = new Float32Array(Math.max(N, out.length - n)); rest.set(out.subarray(n)); out = rest; outBase += n;
    // input before what the next frame can reach is no longer needed
    const keep = Math.min(prev < 0 ? base : prev + H, Math.round(k * H * speed) - D) - base;
    if (keep > 0) { inp = inp.slice(keep); base += keep; }
    return b;
  }

  return {
    speed,
    push(buf) {
      if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
      if (buf.length & 1) { carry = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
      const f = new Float32Array(buf.length / 2);
      for (let i = 0; i < f.length; i++) f[i] = buf.readInt16LE(i * 2);
      append(f);
      return run(false);
    },
    flush() { return run(true); },
  };
}
