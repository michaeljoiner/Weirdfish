// Barge-in: is that the owner talking? (board #141 item 1). The watch on the echo-cancelled Voice source used to fire on
// 140 ms of any sound 5x over the floor, so a cough, a door or a dropped cup stopped a phone-use run halfway (the owner's
// "runs sometimes stop halfway"). Speech is voiced: a frame counts only when it is loud AND has a pitch (its normalised
// autocorrelation peaks above VOICED somewhere between 80 and 400 Hz, and it crosses zero less than MAX_ZCR of its samples,
// which a high ring, a hiss or a beep does not). A reply is cheap to interrupt, so over a reply
// 140 ms of voiced sound is enough; while the assistant thinks or works the turn is worth more, so it takes 400 ms of
// voiced sound inside 900 ms (a word or two), which a cough, a knock or a door does not have.
// Pure: feed 20 ms frames (320 samples, 16 kHz, Int16), get true when it fires. Tested in shell/test/bargegate.test.mjs.
export const RATE = 16000, FRAME = 320;
export const FLOOR_FRAMES = 10;                  // the first 200 ms set the floor
export const VOICED = 0.45;                      // autocorrelation peak for "this frame has a pitch"
export const MAX_ZCR = 0.2;                      // zero crossings per sample: voiced speech stays well under (a 3 kHz ring is 0.39)
export const SPEAKING = { run: 7 };              // over a reply: 7 voiced frames in a row (a dip of one is forgiven)
export const WORKING = { window: 45, need: 20 };  // thinking or working: 20 voiced frames in the last 45 (400 of 900 ms)
// The far-end reference (board #103). Over a reply the echo-cancelled source still carries some of the phone's own voice,
// and with the speaker loud that rest passed max(0.02, 5x floor) and fired the gate (2026-11-21: two of five replies
// barged in on themselves; the probe then heard "or sub" and "was ri" from the reply). Fed the speaker's monitor
// (feedRef), the gate lines the two up: it finds the echo's delay (the lag, 0 to REF_SPAN frames, at which the
// microphone's level follows the reference's best) and learns how much of the far end comes back through the canceller
// (the median ratio of the microphone to the reference at that delay, give or take a frame, while the reference plays
// and nothing is over the threshold). A frame then counts only when it is ECHO_MARGIN louder than the echo expected at
// that moment, so the owner gets through in the gaps between the reply's syllables, not only over its quiet parts.
export const REF_SPAN = 15;                      // echo delays searched: 0 to 300 ms (the canceller's 43 ms quantum, the speaker path)
export const REF_QUIET = 0.002;                  // below this the speaker is silent: the plain gate applies
export const ECHO_MARGIN = 3;                    // about 10 dB over the expected echo
export const ECHO_PRIOR = 0.25;                  // echo ratio until LEARN_MIN frames have taught it (conservative)
export const LEARN_MIN = 10, LEARN_MAX = 150;    // ratios kept (3 s of playing reference)
const LAG_DECAY = 0.98;                          // the delay estimate's memory, about a second

export function frameStats(s) {
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum += s[i] * s[i];
  const rms = Math.sqrt(sum / s.length) / 32768;
  if (sum === 0) return { rms, voiced: 0, zcr: 0 };
  let zc = 0;
  for (let i = 1; i < s.length; i++) if ((s[i] >= 0) !== (s[i - 1] >= 0)) zc++;
  const zcr = zc / s.length;
  // normalised autocorrelation over the pitch lags (16 kHz: 40 = 400 Hz, 200 = 80 Hz), every second lag
  let best = 0;
  for (let lag = 40; lag <= 200; lag += 2) {
    let c = 0, e1 = 0, e2 = 0;
    for (let i = 0; i + lag < s.length; i++) { const a = s[i], b = s[i + lag]; c += a * b; e1 += a * a; e2 += b * b; }
    const r = c / Math.sqrt(e1 * e2 + 1);
    if (r > best) best = r;
  }
  return { rms, voiced: best, zcr };
}

const frameRms = (s) => { let sum = 0; for (let i = 0; i < s.length; i++) sum += s[i] * s[i]; return Math.sqrt(sum / s.length) / 32768; };
export function createDetector(mode = "working") {
  const early = [];
  let floor = null, run = 0;
  const hist = [];
  const refs = [];          // the reference's rms, newest last (REF_SPAN + 2 frames)
  const ratios = [];        // microphone / aligned reference while the reference plays (LEARN_MAX, oldest first)
  const corr = Array.from({ length: REF_SPAN + 1 }, () => ({ xy: 0, xx: 0, yy: 0 }));
  let refSeen = false, lag = 3;
  const echoRatio = () => {
    if (ratios.length < LEARN_MIN) return ECHO_PRIOR;
    const s = ratios.slice().sort((x, y) => x - y);
    return s[s.length >> 1];
  };
  // the reference L frames ago, the loudest of L-1..L+1
  const refAt = (L) => { const n = refs.length; let m = 0; for (let k = L - 1; k <= L + 1; k++) { const i = n - 1 - k; if (i >= 0 && i < n) m = Math.max(m, refs[i]); } return m; };
  return {
    get floor() { return floor; },
    get echo() { return refSeen ? echoRatio() : null; },
    get delayMs() { return refSeen ? lag * 20 : null; },
    // one frame of the far end (the speaker's monitor, same format), fed just before the matching microphone frame
    feedRef(samples) {
      refSeen = true;
      refs.push(frameRms(samples));
      if (refs.length > REF_SPAN + 2) refs.shift();
    },
    // one frame; true when the owner is talking
    feed(samples) {
      const { rms, voiced, zcr } = frameStats(samples);
      if (early.length < FLOOR_FRAMES) { early.push(rms); return false; }
      if (floor == null) floor = Math.max(0.002, early.slice().sort((x, y) => x - y)[early.length >> 1]);
      let need = Math.max(0.02, floor * 5);
      if (refs.length && Math.max(...refs) > REF_QUIET) {
        const ref = refAt(lag);
        need = Math.max(need, ref * echoRatio() * ECHO_MARGIN);
        if (rms <= need) {
          // learn only while nothing is over the threshold (the owner talking over it would teach the gate their voice)
          let best = -1;
          for (let L = 0; L <= REF_SPAN; L++) {
            const y = refs[refs.length - 1 - L] || 0, c = corr[L];
            c.xy = c.xy * LAG_DECAY + rms * y; c.xx = c.xx * LAG_DECAY + rms * rms; c.yy = c.yy * LAG_DECAY + y * y;
            const r = c.xy / Math.sqrt(c.xx * c.yy + 1e-12);
            if (r > best) { best = r; lag = L; }
          }
          if (ref > REF_QUIET) { ratios.push(rms / ref); if (ratios.length > LEARN_MAX) ratios.shift(); }
        }
      }
      const hit = rms > need && voiced >= VOICED && zcr < MAX_ZCR;
      if (mode === "speaking") {
        run = hit ? run + 1 : Math.max(0, run - 1);
        return run >= SPEAKING.run;
      }
      hist.push(hit ? 1 : 0);
      if (hist.length > WORKING.window) hist.shift();
      return hist.reduce((a, b) => a + b, 0) >= WORKING.need;
    },
  };
}

// Words, as the recognizer hears them in the probe after a barge-in while it works (assistant.mjs bargeWords): two or
// more, or one of four letters or more. Music and room noise give none, or a lone "the" or "uh".
export function hasWords(text) {
  const w = String(text || "").toLowerCase().match(/[a-z']{2,}/g) || [];
  return w.length >= 2 || w.some((x) => x.length >= 4);
}
// The probe heard the phone's own reply (board #103): every word it heard is a word of the reply, or the start of one
// (the recognizer cuts the echo mid-word: "or sub" from "... or subculture"). Then it is not the owner. An owner who
// says only words of the reply ("no, slang") is missed this way; "stop", "wait", "never mind" are not in a reply.
export function echoOf(text, reply) {
  const heard = String(text || "").toLowerCase().match(/[a-z']{2,}/g) || [];
  const said = String(reply || "").toLowerCase().match(/[a-z']+/g) || [];
  if (!heard.length || !said.length) return false;
  return heard.every((w) => said.some((x) => x === w || (w.length >= 2 && x.startsWith(w))));
}
