// Screen reader speech (#200, Settings > Accessibility > Screen reader; the touch side is shell/ui/reader.js).
//   POST /api/a11y/say {text}   speak a short label now: it cuts off the one playing (a new touch wins)
//   POST /api/a11y/stop         stop speaking
//   POST /api/a11y/warm         load the voice ahead of the first touch (the reader sends it when it starts)
//   GET  /api/a11y              {ok, loaded, voice, lastFirstMs}
// The reader has its own TTS helper with the assistant's voice (shell/assistant.mjs ttsSpec), so the two never cut each
// other off. Measured on the phone (2026-11-15, warm, short labels): first audio 62 to 70 ms with Caro (Pocket TTS),
// 36 to 105 ms with Piper Amy; loading takes 0.9 to 1.4 s. It unloads after 5 minutes without a label (the screen is
// off or the reader is off). While the assistant listens or speaks, labels are dropped (the assistant comes first).
// Idle cost with the reader off: none (nothing is spawned until the first say or warm).

import { spawn } from "node:child_process";
import { ttsSpec, state as assistantState } from "./assistant.mjs";

const UNLOAD_MS = 5 * 60000;
const MAX_TEXT = 240;

let h = null;            // {proc, voice, ready, reqs: Map, buf, need, needId, rate}
let unload = null;
let nextId = 1;
let cur = null;          // the label playing: {id, player}
let lastFirstMs = null;

function start() {
  const spec = ttsSpec();
  if (!spec) return Promise.reject(new Error("no voice installed"));
  if (h && h.voice === spec.voice) return h.ready;
  stopHelper();
  const proc = spawn(spec.cmd, spec.args, { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...spec.env } });
  const t = { proc, voice: spec.voice, sid: spec.sid, reqs: new Map(), buf: Buffer.alloc(0), need: 0, needId: 0, rate: 22050 };
  t.ready = new Promise((resolve, reject) => { t.ok = resolve; t.fail = reject; });
  t.ready.catch(() => {});
  proc.stdout.on("data", (d) => {
    t.buf = t.buf.length ? Buffer.concat([t.buf, d]) : d;
    for (;;) {
      if (t.need) {
        if (t.buf.length < t.need) return;
        const pcm = t.buf.subarray(0, t.need); t.buf = t.buf.subarray(t.need); t.need = 0;
        t.reqs.get(t.needId)?.chunk(pcm);
        continue;
      }
      const i = t.buf.indexOf(10);
      if (i < 0) return;
      const line = t.buf.subarray(0, i).toString(); t.buf = t.buf.subarray(i + 1);
      if (line.startsWith("A ")) { const [, id, n] = line.split(" "); t.needId = Number(id); t.need = Number(n); continue; }
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.ready) { t.rate = o.rate; t.ok(o); }
      else if (o.error) t.fail(new Error(o.error));
      else if (o.done) { const r = t.reqs.get(o.done); t.reqs.delete(o.done); r?.done(o); }
    }
  });
  const die = () => { t.fail(new Error("tts helper exited")); for (const r of t.reqs.values()) r.done({ failed: true }); t.reqs.clear(); if (h === t) h = null; };
  proc.on("exit", die); proc.on("error", die);
  proc.stdin.on("error", () => {});
  h = t;
  return t.ready;
}

function stopHelper() {
  clearTimeout(unload);
  if (!h) return;
  const t = h; h = null;
  try { t.proc.stdin.write("Q\n"); t.proc.stdin.end(); } catch {}
  setTimeout(() => { try { t.proc.kill("SIGKILL"); } catch {} }, 1500).unref?.();
}

function armUnload() { clearTimeout(unload); unload = setTimeout(() => { if (!cur) stopHelper(); }, UNLOAD_MS); unload.unref?.(); }

function hush() {
  const c = cur; cur = null;
  if (!c) return;
  try { h?.proc.stdin.write(`C ${c.id}\n`); } catch {}
  h?.reqs.delete(c.id);
  try { c.player.kill(); } catch {}
}

// The label as it is read: one line, no control characters, at most MAX_TEXT characters.
export const clean = (s) => String(s || "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);

async function say(text) {
  text = clean(text);
  hush();
  if (!text) return { ok: true, empty: true };
  const a = assistantState();
  if (a.state && a.state !== "idle") return { ok: false, busy: "assistant" };
  const t0 = Date.now();
  try { await start(); } catch (e) { return { ok: false, error: e.message }; }
  const t = h;
  if (!t) return { ok: false, error: "tts helper gone" };
  const id = nextId++;
  const player = spawn("pw-cat", ["--playback", "--raw", "--rate", String(t.rate), "--channels", "1", "--format", "s16", "--latency", "30ms", "--media-role", "Accessibility", "-"], { stdio: ["pipe", "ignore", "ignore"] });
  player.stdin.on("error", () => {});
  player.on("error", () => {});
  const me = cur = { id, player };
  let first = 0;
  t.reqs.set(id, {
    chunk(b) { if (cur !== me) return; if (!first) { first = Date.now(); lastFirstMs = first - t0; } try { player.stdin.write(b); } catch {} },
    done() { try { player.stdin.end(); } catch {} player.on("exit", () => { if (cur === me) cur = null; }); },
  });
  try { t.proc.stdin.write(`S ${id} ${t.sid} 1 ${text}\n`); } catch { hush(); return { ok: false, error: "tts helper gone" }; }
  armUnload();
  return { ok: true };
}

export async function handle(p, method, b) {
  if (p !== "/api/a11y" && !p.startsWith("/api/a11y/")) return undefined;
  if (method !== "POST") return p === "/api/a11y" ? { ok: true, loaded: !!h, voice: h ? h.voice : null, lastFirstMs } : undefined;
  if (p === "/api/a11y/say") return say(b && b.text);
  if (p === "/api/a11y/stop") { hush(); return { ok: true }; }
  if (p === "/api/a11y/warm") { start().then(armUnload, () => {}); return { ok: true }; }
  return undefined;
}
