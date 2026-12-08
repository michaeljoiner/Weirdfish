// Privacy indicators (ui lane, board #54, A08; docs/SHELL.md "Privacy indicators"). Which apps use the microphone or a
// camera right now, for the dots in the status bars (green camera, orange microphone, as on iOS and Android), and a log
// of every use for Settings > Privacy.
//   GET  /api/privacy           -> {ok, mic:[{app, since}], cam:[{app, since}]}
//   GET  /api/privacy/log       -> {ok, items:[{kind:"mic"|"cam", app, start, end|null}]}  newest first, 200 at most
//   POST /api/privacy/log/clear -> {ok}
//   event {type:"privacy", mic:[...], cam:[...]} on every change
//   $XDG_RUNTIME_DIR/phone-privacy: {"mic":[names],"cam":[names]} while anything is in use (phone-shell.py's bar
//   watches it, as phone-location and phone-screenrec), gone when nothing is
//
// Microphone: PipeWire's capture streams (pactl -f json list source-outputs), looked at when `pactl subscribe` reports a
// source-output change. Not counted: the wake word listener (node.name phone-wake, docs/ASSISTANT.md: it hears the
// phrase on the phone and keeps nothing; Settings > Assistant says "Listening now") and capture of a sink (level meters,
// screen recording's own audio). Security review #68 (issue #1016): a stream's own words are not trusted for that.
// The wake word, Voice Recorder and dictation names count only for a pw-record, pw-cat or parec that this server
// started (its parent, or its parent's parent through sh), found by PipeWire's pipewire.sec.pid (from the socket) when
// there is one; any other stream with those names gets a dot under its process's name. A sink capture is left out
// only when the source it reads is a monitor source in pactl's list, not because its media.name says "peak". Camera: holders of /dev/video* and /dev/media* (read from /proc when shell/camwatch.py
// reports an open or close); PipeWire and WirePlumber hold the nodes for other apps, so while they do, PipeWire's
// video capture streams (pw-dump) say whose. Nothing polls: both watchers block until something changes.

import fs from "node:fs";
import { agentName } from "./name.mjs";      // the agent's name (#122)
import path from "node:path";
import { spawn } from "node:child_process";
import { run, broadcast, STATE_DIR, RUN_DIR, ROOT, ENV, readJSON, writeFileAtomic } from "./util.mjs";

const FLAG = path.join(RUN_DIR, "phone-privacy");
const LOG = path.join(STATE_DIR, "privacy-log.json");
const LOG_MAX = 200;
const now = { mic: new Map(), cam: new Map() };      // app name -> since (ms)
let log = readJSON(LOG, []);
if (!Array.isArray(log)) log = [];
// Anything still "in use" in the log after a restart ended when the server stopped; it gets an end on the next write.
for (const e of log) if (e.end == null) e.end = e.start;

// Friendly names for the processes that capture (the binary, or a word in the command line).
const NAMES = [
  [/camera-pipe|gst-launch/, "Camera"], [/chrom/i, "Browser"], [/firefox/i, "Firefox"], [/epiphany|webkit/i, "Web"],
  [/steam/i, "Steam"], [/waydroid|lxc|android/i, "Android apps"], [/phone-osk|dictation/i, "Keyboard dictation"],
  [/assistant/i, () => agentName() + " (voice)"], [/wf-recorder|screenrec/i, "Screen recording"], [/obs/i, "OBS"], [/kamoso|cheese|snapshot/i, "Camera app"],
];
function exeOf(pid) { try { return path.basename(fs.readlinkSync("/proc/" + pid + "/exe")); } catch { return ""; } }
// a capture helper this server started itself (directly, or through `sh -c "exec pw-record ... | ..."`)
function ours(pid) {
  pid = Number(pid);
  if (!(pid > 1) || !/^(pw-record|pw-cat|parec)$/.test(exeOf(pid))) return false;
  const pp = ppid(pid);
  return pp === process.pid || (/^(sh|bash|dash)$/.test(exeOf(pp)) && ppid(pp) === process.pid);
}
function cmdline(pid) { try { return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").replace(/\0/g, " ").trim(); } catch { return ""; } }
function ppid(pid) { try { return Number(fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1].split(" ")[1]); } catch { return 0; } }
function nameOf(pid, fallback) {
  // pw-record and friends run for someone else: the server's dictation (keyboard), the assistant, the camera's recording
  for (let p = Number(pid), i = 0; p > 1 && i < 4; p = ppid(p), i++) {
    const c = cmdline(p);
    if (/pw-record|parec|pw-cat/.test(c) && i === 0) continue;
    if (/server\.mjs/.test(c)) return /dictation/.test(cmdline(pid)) || i > 0 ? "Keyboard dictation" : "Phone";
    for (const [re, n] of NAMES) if (re.test(c)) return typeof n === "function" ? n() : n;
    if (i === 0 && c) { const b = path.basename(c.split(" ")[0]); if (b && !/^(sh|bash|python3?|node)$/.test(b)) return b; }
  }
  for (const [re, n] of NAMES) if (re.test(fallback || "")) return typeof n === "function" ? n() : n;
  return fallback || "An app";
}

async function micApps() {
  const [r, rs] = await Promise.all([run("pactl", ["-f", "json", "list", "source-outputs"], { timeout: 3000 }), run("pactl", ["-f", "json", "list", "sources"], { timeout: 3000 })]);
  if (!r.ok) return null;
  let list = [], sources = [];
  try { list = JSON.parse(r.out || "[]"); } catch { return null; }
  try { sources = JSON.parse(rs.out || "[]"); } catch { /* none: nothing counts as a monitor */ }
  const monitors = new Set(sources.filter((x) => x.monitor_of_sink && x.monitor_of_sink !== "n/a").map((x) => x.index));
  const out = new Set();
  for (const o of list) {
    const p = o.properties || {};
    if (o.corked) continue;
    if (monitors.has(o.source)) continue;                         // reads what the phone plays, not the microphone
    const pid = p["pipewire.sec.pid"] || p["application.process.id"];
    const mine = ours(pid);
    if (mine && p["node.name"] === "phone-wake") continue;
    if (mine && p["node.name"] === "phone-recorder") { out.add("Voice Recorder"); continue; }       // shell/recorder.mjs
    if (mine && p["node.name"] === "phone-dictation") { out.add("Keyboard dictation"); continue; }
    out.add(nameOf(pid, String(p["application.name"] || p["application.process.binary"] || "")));
  }
  return out;
}

// The hardware video decoder and encoder (iris: /dev/video-dec0 -> video2, video-enc0 -> video4) are /dev/video nodes
// too, but they never see a camera: a player or gst-launch decoding a file showed "camera Camera" (#175, 2026-11-14).
// Their V4L2 names say what they are; the camera nodes are the ISP's (msm_vfe*).
const codecCache = new Map();
function codecNode(dev) {
  const n = path.basename(dev);
  if (!codecCache.has(n)) {
    let name = "";
    try { name = fs.readFileSync("/sys/class/video4linux/" + n + "/name", "utf8"); } catch {}
    codecCache.set(n, /iris|venus|decoder|encoder|codec/i.test(name));
  }
  return codecCache.get(n);
}

async function camApps() {
  const out = new Set();
  let viaPw = false;
  let pids = [];
  try { pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return out; }
  for (const pid of pids) {
    let fds;
    try { fds = fs.readdirSync("/proc/" + pid + "/fd"); } catch { continue; }
    let holds = false;
    for (const fd of fds) {
      let t = "";
      try { t = fs.readlinkSync("/proc/" + pid + "/fd/" + fd); } catch { continue; }
      if ((t.startsWith("/dev/video") && !codecNode(t)) || t.startsWith("/dev/media")) { holds = true; break; }
    }
    if (!holds) continue;
    const c = cmdline(pid);
    if (/pipewire|wireplumber/.test(c)) { viaPw = true; continue; }
    if (/systemd-udevd|udev|v4l_id/.test(c)) continue;
    out.add(nameOf(pid, path.basename(c.split(" ")[0] || "")));
  }
  if (viaPw) {
    // Only streams that pull video from a camera count; PipeWire keeping the devices open for later does not.
    const r = await run("pw-dump", [], { timeout: 3000 });
    let objs = [];
    try { objs = JSON.parse(r.out || "[]"); } catch { /* none */ }
    for (const o of objs) {
      const p = (o.info && o.info.props) || {};
      if (p["media.class"] !== "Stream/Input/Video") continue;
      if (o.info.state && o.info.state !== "running") continue;
      out.add(nameOf(p["application.process.id"], String(p["application.name"] || p["application.process.binary"] || "")));
    }
  }
  return out;
}

let saveT = 0;
function saveLog() { clearTimeout(saveT); saveT = setTimeout(() => { try { writeFileAtomic(LOG, JSON.stringify(log.slice(0, LOG_MAX))); } catch { /* full disk */ } }, 2000); }

function apply(kind, apps) {
  if (!apps) return false;
  const m = now[kind], t = Date.now();
  let changed = false;
  for (const a of apps) if (!m.has(a)) { m.set(a, t); log.unshift({ kind, app: a, start: t, end: null }); changed = true; }
  for (const a of [...m.keys()]) if (!apps.has(a)) {
    m.delete(a);
    const e = log.find((x) => x.kind === kind && x.app === a && x.end == null);
    if (e) e.end = t;
    changed = true;
  }
  if (changed) { if (log.length > LOG_MAX) log.length = LOG_MAX; saveLog(); }
  return changed;
}

export function state() {
  const list = (m) => [...m].map(([app, since]) => ({ app, since }));
  return { mic: list(now.mic), cam: list(now.cam) };
}
function publish() {
  const s = state();
  try {
    if (s.mic.length || s.cam.length) fs.writeFileSync(FLAG, JSON.stringify({ mic: s.mic.map((x) => x.app), cam: s.cam.map((x) => x.app) }));
    else fs.rmSync(FLAG, { force: true });
  } catch { /* no runtime dir */ }
  broadcast({ type: "privacy", ...s });
  console.log("privacy: mic " + (s.mic.map((x) => x.app).join(", ") || "-") + ", camera " + (s.cam.map((x) => x.app).join(", ") || "-"));
}

let busy = { mic: false, cam: false }, again = { mic: false, cam: false };
async function refresh(kind) {
  if (busy[kind]) { again[kind] = true; return; }
  busy[kind] = true;
  try {
    do { again[kind] = false; if (apply(kind, await (kind === "mic" ? micApps() : camApps()))) publish(); } while (again[kind]);
  } finally { busy[kind] = false; }
}

// Watchers, started once (start() from server.mjs is not needed: the module starts them when loaded on the phone).
function watch(cmd, args, onLine, label) {
  let p;
  try { p = spawn(cmd, args, { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  p.on("error", () => { /* not installed (the Mac) */ });
  let buf = "";
  p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); onLine(l); } });
  p.on("exit", (code) => { if (code !== null) { console.log("privacy: " + label + " watcher exited (" + code + "), again in 10 s"); setTimeout(() => watch(cmd, args, onLine, label), 10000); } });
}
let micT = 0;
if (fs.existsSync("/proc/self/fd") && process.platform === "linux") {
  watch("pactl", ["subscribe"], (l) => { if (/source-output/.test(l)) { clearTimeout(micT); micT = setTimeout(() => refresh("mic"), 120); } }, "pactl");
  watch("python3", [path.join(ROOT, "shell/camwatch.py")], () => refresh("cam"), "camera");
  setTimeout(() => { refresh("mic"); refresh("cam"); }, 3000);
}

export async function handle(p, method) {
  if (p === "/api/privacy" && method === "GET") return { ok: true, ...state() };
  if (p === "/api/privacy/log" && method === "GET") return { ok: true, items: log.slice(0, LOG_MAX) };
  if (p === "/api/privacy/log/clear" && method === "POST") {
    log = log.filter((e) => e.end == null);
    saveLog();
    return { ok: true };
  }
  return undefined;
}
