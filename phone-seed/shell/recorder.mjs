// Voice Recorder (ui lane, board #57, issue #984; docs/APPS.md "Voice Recorder app"). Records the microphone with
// pw-record (the echo-cancelled, noise-suppressed "Voice" source phone-voice by default, or the raw stereo Mic), keeps
// the sound as WAV while it records, then makes a small AAC file (ffmpeg, .m4a, 64 kb/s mono) and drops the WAV.
// Files: ~/Music/Recordings/<name>.m4a (and .wav until it is made), their lengths in .index.json there.
//   GET  /api/recorder           -> {ok, recording:{ms, level}|null, clean, items:[{name, file, ms, size, mtime}]}
//   POST /api/recorder/start {clean?}  -> {ok}   POST /api/recorder/stop -> {ok, item}
//   POST /api/recorder/rename {file, to}   POST /api/recorder/delete {file}
//   GET  /api/recorder/file?file=  the audio (Range for seeking); server.mjs routes it to serveFile
//   event {type:"recorder", recording:{ms, level}|null} 10 times a second while recording, and on changes
// The capture stream is named phone-recorder, so the privacy dot says "Voice Recorder" (privacy.mjs). Nothing runs
// while it does not record.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { HOME, ENV, run, readJSON, writeJSON, broadcast, settings, saveSettings, sendFile } from "./util.mjs";

const DIR = path.join(HOME, "Music", "Recordings");
const INDEX = path.join(DIR, ".index.json");
const RATE = 48000;
const MAX_MS = 3 * 3600 * 1000;           // 3 hours (a 1 GB WAV while it records; WAV sizes stop at 4 GB)
const MIN_FREE = 300 * 1024 * 1024, KEEP_FREE = 100 * 1024 * 1024;   // to start; it stops below the second
let rec = null;            // {proc, fd, wav, name, t0, bytes, level, tick, closed}
const freeBytes = () => { try { const f = fs.statfsSync(DIR); return f.bavail * f.bsize; } catch { return Infinity; } };

const pad = (n) => String(n).padStart(2, "0");
const nameNow = () => { const d = new Date(); return `Recording ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`; };
const safeFile = (f) => { const b = path.basename(String(f || "")); return b && b === f && /\.(m4a|wav)$/i.test(b) && !b.startsWith(".") ? path.join(DIR, b) : null; };
function wavHeader(dataBytes) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + dataBytes, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(dataBytes, 40);
  return h;
}
const state = () => (rec ? { ms: Date.now() - rec.t0, level: rec.level } : null);
function list() {
  const idx = readJSON(INDEX, {});
  let names = [];
  try { names = fs.readdirSync(DIR).filter((f) => /\.(m4a|wav)$/i.test(f) && !f.startsWith(".")); } catch { return []; }
  const items = [];
  for (const f of names) {
    if (/\.wav$/i.test(f) && names.includes(f.replace(/\.wav$/i, ".m4a"))) continue;      // still being made: show one
    if (rec && f === path.basename(rec.wav)) continue;
    let st; try { st = fs.statSync(path.join(DIR, f)); } catch { continue; }
    items.push({ name: f.replace(/\.(m4a|wav)$/i, ""), file: f, ms: idx[f] || null, size: st.size, mtime: st.mtimeMs });
  }
  return items.sort((a, b) => b.mtime - a.mtime);
}

function start(clean) {
  if (rec) return { ok: false, error: "already recording" };
  try { fs.mkdirSync(DIR, { recursive: true }); } catch { return { ok: false, error: "Could not make ~/Music/Recordings" }; }
  if (freeBytes() < MIN_FREE) return { ok: false, error: "Not enough free space to record" };
  const name = nameNow(), wav = path.join(DIR, name + ".wav");
  let fd;
  try { fd = fs.openSync(wav, "w"); fs.writeSync(fd, wavHeader(0)); } catch { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } return { ok: false, error: "Could not write the recording" }; }
  const args = [...(clean ? ["--target", "phone-voice"] : []), "--raw", "--rate", String(RATE), "--channels", "1", "--format", "s16", "--latency", "50ms",
    "-P", "{ node.name = \"phone-recorder\" media.name = \"Voice Recorder\" }", "-"];
  let proc;
  try { proc = spawn("pw-record", args, { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch (e) { fs.closeSync(fd); fs.rmSync(wav, { force: true }); return { ok: false, error: "No microphone recorder (pw-record)" }; }
  rec = { proc, fd, wav, name, t0: Date.now(), bytes: 0, level: 0, peak: 0, closed: false };
  const r = rec;
  // After stop() closes the file nothing more is written (the fd number may belong to another file by then); a failed
  // write (a full disk) ends the recording with what it has.
  proc.stdout.on("data", (buf) => {
    if (r.closed) return;
    try { fs.writeSync(r.fd, buf); } catch (e) { console.log("recorder: write failed (" + e.code + "), stopping"); r.why = "The phone ran out of space"; stop(r); return; }
    r.bytes += buf.length;
    let s = 0;
    for (let i = 0; i + 1 < buf.length; i += 8) { const v = buf.readInt16LE(i); s += v * v; }      // every 4th sample is enough for a meter
    const rms = Math.sqrt(s / Math.max(1, buf.length / 8)) / 32768;
    r.peak = Math.max(r.peak * 0.85, rms);
  });
  proc.stdout.on("error", () => { /* closed with the process */ });
  proc.on("error", () => { if (rec === r) stop(r); });
  proc.on("exit", () => { if (rec === r) stop(r); });
  let n = 0;
  r.tick = setInterval(() => {
    r.level = Math.min(1, Math.sqrt(r.peak) * 1.6); broadcast({ type: "recorder", recording: state() });
    if (Date.now() - r.t0 >= MAX_MS) { r.why = "Recordings stop at 3 hours"; stop(r); }
    else if (++n % 300 === 0 && freeBytes() < KEEP_FREE) { r.why = "The phone is almost out of space"; stop(r); }
  }, 100);
  settings.recorderClean = !!clean; saveSettings();
  console.log("recorder: started" + (clean ? " (voice)" : " (mic)"));
  return { ok: true };
}

async function stop(r = rec) {
  if (!r || r.stopping) return { ok: false, error: "not recording" };
  r.stopping = true;
  if (rec === r) rec = null;
  clearInterval(r.tick);
  try { r.proc.kill("SIGINT"); } catch { /* gone */ }
  await new Promise((ok) => setTimeout(ok, 150));
  r.closed = true;
  try { fs.writeSync(r.fd, wavHeader(r.bytes), 0, 44, 0); } catch { /* full disk: the header says 0 bytes, ffmpeg still reads it */ }
  try { fs.closeSync(r.fd); } catch { /* closed */ }
  if (r.why) broadcast({ type: "recorder", stopped: r.why });
  const ms = Math.round(r.bytes / 2 / RATE * 1000);
  broadcast({ type: "recorder", recording: null });
  if (ms < 300) { fs.rmSync(r.wav, { force: true }); broadcast({ type: "recorder", changed: true }); return { ok: false, error: "Too short" }; }
  const idx = readJSON(INDEX, {});
  idx[path.basename(r.wav)] = ms;
  const m4a = r.wav.replace(/\.wav$/, ".m4a");
  writeJSON(INDEX, idx);
  // the small file, in the background; the WAV stays if ffmpeg is missing or fails
  run("ffmpeg", ["-v", "error", "-y", "-i", r.wav, "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", m4a], { timeout: 300000 }).then((x) => {
    if (x.ok && fs.existsSync(m4a)) { fs.rmSync(r.wav, { force: true }); const i2 = readJSON(INDEX, {}); i2[path.basename(m4a)] = ms; delete i2[path.basename(r.wav)]; writeJSON(INDEX, i2); }
    else { fs.rmSync(m4a, { force: true }); console.log("recorder: kept the WAV (" + (x.err || "ffmpeg").slice(0, 80) + ")"); }
    broadcast({ type: "recorder", changed: true });
  });
  console.log("recorder: stopped, " + Math.round(ms / 1000) + " s");
  broadcast({ type: "recorder", changed: true });
  return { ok: true, item: { name: r.name, file: path.basename(r.wav), ms } };
}

export function serveFile(req, res, url) {
  const f = safeFile(url.searchParams.get("file"));
  let st;
  try { st = f && fs.statSync(f); } catch { st = null; }
  if (!st) { res.writeHead(404); return res.end(); }
  const type = /\.m4a$/i.test(f) ? "audio/mp4" : "audio/wav";
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (m) {
    const a = m[1] ? Number(m[1]) : 0, b = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (a > b || a >= st.size) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${a}-${b}/${st.size}`, "Content-Length": b - a + 1, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
    return sendFile(res, f, { start: a, end: b });
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  sendFile(res, f);
}

export async function handle(p, method, b) {
  if (p !== "/api/recorder" && !p.startsWith("/api/recorder/")) return undefined;
  if (p === "/api/recorder") return method === "POST" ? undefined : { ok: true, recording: state(), clean: settings.recorderClean !== false, items: list() };
  if (method !== "POST") return undefined;
  if (p === "/api/recorder/start") return start(b.clean !== undefined ? !!b.clean : settings.recorderClean !== false);
  if (p === "/api/recorder/stop") return stop(rec);
  if (p === "/api/recorder/rename") {
    const f = safeFile(b.file), to = String(b.to || "").trim().replace(/[\/\\:*?"<>|]/g, "").slice(0, 80);
    if (!f || !to) return { ok: false, error: "A name is needed" };
    const nf = path.join(DIR, to + path.extname(f));
    if (fs.existsSync(nf)) return { ok: false, error: "A recording has that name" };
    try { fs.renameSync(f, nf); } catch { return { ok: false, error: "Could not rename it" }; }
    const idx = readJSON(INDEX, {}); if (idx[path.basename(f)]) { idx[path.basename(nf)] = idx[path.basename(f)]; delete idx[path.basename(f)]; writeJSON(INDEX, idx); }
    broadcast({ type: "recorder", changed: true });
    return { ok: true };
  }
  if (p === "/api/recorder/delete") {
    const f = safeFile(b.file);
    if (!f) return { ok: false, error: "no such recording" };
    try { fs.rmSync(f); } catch { return { ok: false, error: "Could not delete it" }; }
    broadcast({ type: "recorder", changed: true });
    return { ok: true };
  }
  return undefined;
}
