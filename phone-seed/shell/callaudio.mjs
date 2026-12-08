// Call sound for mobile calls (cellular, 2026-11-26; docs/MODEM.md "Call audio"). The ADSP voice path was built and
// proven in loopback on 2026-11-20 (board #217/#255: kernel patch 0188 "q6apm voice call graphs from prebuilt images",
// the voice topology 8fb1c981, a graph image made from the phone's own ACDB; port/kernel/drafts/calls/NOTES.md): the
// microphone through the ADSP's voice encoder and back out of the earpiece or the bottom speaker. A real call uses the
// same graphs with the modem's voice session id instead of the loopback one (research/calls-acdb/phase2b-modem-call.md).
// This module switches that path on when a mobile call goes active and off when it ends.
//
// UNVERIFIED with a real call: no SIM has been in this phone. What is proven on this phone is the AP side (the same
// controls, image and sequence, in loopback); whether the modem joins VSID 0x11C05000 on a live call is the first SIM
// test's question. So the UI says "untested", never "works", and emergency calls stay refused (cellular.mjs).
//
// What it needs, checked by probe(): the kernel's Voice controls (patch 0188) and the graph image
// SM8475-ovaltine-voice4.bin in the firmware path (phone-voice-image makes it on the phone from its own ACDB, as root;
// it holds vendor calibration and is never shipped). Without them: no sound, and the UI says so.
//
// The sequence (tools/hw/voice-loopback-selftest, the proven one): hold the speaker back end (MultiMedia1 ->
// TERTIARY_MI2S_RX) and the mic back end (TX_CODEC_DMA_TX_3) open with a silent playback stream and a capture stream,
// set Voice Graph 4, Voice VSID, the loopback delay for a loopback test, Voice Volume Step, then Voice Call Switch 1.
// The amps (earpiece or speaker) are the call framework's (calls.mjs setRoute), which also calls volumeFor(route).
// Off: Voice Call Switch 0, then the streams go. A failed switch is never retried during that call (a timed out command
// can mean a crashed ADSP; the driver then refuses everything until the next start anyway).

import fs from "node:fs";
import { spawn } from "node:child_process";
import { run } from "./util.mjs";

export const VSID = { modem: 0x11C05000, loopback: 0x12006000 };       // VoiceMMode1 (SIM 1) and the ADSP-only loopback
const GRAPH = 4;
export const IMAGE = "SM8475-ovaltine-voice4.bin";
const FW_DIRS = ["/run/modemfw/qcom/sm8450", "/usr/lib/firmware/updates/qcom/sm8450", "/usr/lib/firmware/qcom/sm8450"];
const VOLUME = { earpiece: 7, speaker: 3 };                            // the self-test's levels (Voice Volume Step 0..15)
const log = (...a) => console.log("callaudio:", ...a);

let deps = { run, spawn, exists: (p) => fs.existsSync(p), pactl: null };
export function init(d = {}) { deps = { ...deps, ...d }; }

const amixer = (name, value, timeout = 4000) => deps.run("amixer", ["-q", "-c", "0", "cset", "name=" + name, String(value)], { timeout });
const amget = async (name) => { const r = await deps.run("amixer", ["-c", "0", "cget", "name=" + name], { timeout: 4000 }); return r.ok ? (/: values=(\S+)/.exec(r.out) || [])[1] ?? null : null; };

// ---- ready? -------------------------------------------------------------------------------------------------------
let controls = null;           // the kernel's Voice controls exist (checked once; a kernel change needs a reboot)
export async function probe() {
  if (controls === null) controls = (await amget("Voice Call Switch")) !== null;
  const image = FW_DIRS.some((d) => deps.exists(d + "/" + IMAGE));
  const why = !controls ? "this kernel has no voice call path" : !image ? "the voice graph image is not installed (phone-voice-image)" : "";
  return { ready: controls && image, controls, image, why };
}

// ---- on and off ---------------------------------------------------------------------------------------------------
let cur = null;                // {vsid, holders: [child], route, since} while on
let lastError = "";
export const state = () => ({ on: !!cur, loopback: !!cur && cur.vsid === VSID.loopback, error: lastError || null });

async function pick(kind) {
  // The phone's own card (platform-sound), not Bluetooth or a filter: the stream only has to keep the back end open.
  const r = await deps.run("pactl", ["list", "short", kind], { timeout: 4000 });
  const re = kind === "sinks" ? /^alsa_output\.platform-sound\.\S*/ : /^alsa_input\.platform-sound\.\S*/;
  for (const line of String(r.out || "").split("\n")) { const m = re.exec(line.split("\t")[1] || ""); if (m) return m[0]; }
  return null;
}
function hold(args) {
  const c = deps.spawn("pw-cat", args, { stdio: "ignore" });
  c.on("error", () => {});
  return c;
}
const RAW = ["--raw", "--rate", "48000", "--channels", "2", "--format", "s16"];

// start({loopback, route}) -> {ok, error?}. route: earpiece | speaker (for the volume step).
export async function start({ loopback = false, route = "earpiece" } = {}) {
  if (cur) return { ok: true };
  const p = await probe();
  if (!p.ready) { lastError = p.why; return { ok: false, error: p.why }; }
  const vsid = loopback ? VSID.loopback : VSID.modem;
  const [sink, source] = await Promise.all([pick("sinks"), pick("sources")]);
  if (!sink || !source) { lastError = "the phone's own speaker or microphone is not in PipeWire"; return { ok: false, error: lastError }; }
  const holders = [hold(["--playback", ...RAW, "--target", sink, "/dev/zero"]), hold(["--record", ...RAW, "--target", source, "/dev/null"])];
  cur = { vsid, holders, route, since: Date.now() };
  await new Promise((r) => setTimeout(r, 400));                       // the back ends come up
  const steps = [["Voice Graph", GRAPH], ["Voice VSID", vsid], ...(loopback ? [["Voice Loopback Delay", 1000]] : []), ["Voice Volume Step", VOLUME[route] ?? VOLUME.earpiece]];
  for (const [n, v] of steps) {
    const r = await amixer(n, v);
    if (!r.ok) return fail(`${n}: ${(r.err || "refused").trim().slice(0, 100)}`);
  }
  // GRAPH_OPEN .. START; the driver waits up to 5 s per command and fails the write (-110) when the graphs do not start
  // (NOTES.md, #188/#189). That write's result is the signal: a later cget can read "off" while the path runs (seen on the
  // phone 2026-11-27, loopback echo every 1.10 s with the switch reading off), so the readback is only logged.
  const sw = await amixer("Voice Call Switch", 1, 12000);
  if (!sw.ok) return fail("the voice graphs did not start" + (sw.err ? ": " + sw.err.trim().slice(0, 100) : ""));
  lastError = "";
  log(`on (${loopback ? "loopback" : "modem VSID 0x" + vsid.toString(16)}, ${route}; switch reads ${await amget("Voice Call Switch")})`);
  return { ok: true };
}
async function fail(error) {
  lastError = error;
  log("failed:", error);
  await stop(true);
  return { ok: false, error };
}
export async function stop(quiet) {
  if (!cur) return { ok: true };
  const c = cur;
  cur = null;
  const r = await amixer("Voice Call Switch", 0, 12000);
  for (const h of c.holders) { try { h.kill(); } catch { /* gone */ } }
  if (!quiet) log(`off after ${Math.round((Date.now() - c.since) / 1000)} s${r.ok ? "" : " (switch: " + (r.err || "").trim().slice(0, 80) + ")"}`);
  return { ok: r.ok };
}
// The call framework moved the sound between earpiece and speaker: the voice volume follows (the amps are its own).
export async function volumeFor(route) {
  if (!cur || !VOLUME[route]) return;
  cur.route = route;
  await amixer("Voice Volume Step", VOLUME[route]);
}
export function _reset() { cur = null; controls = null; lastError = ""; }
