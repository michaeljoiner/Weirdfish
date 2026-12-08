// shell/callaudio.mjs: the ADSP voice path for mobile calls, with amixer, pactl and pw-cat stubbed (nothing here touches
// the DSP). The order of the controls is the one tools/hw/voice-loopback-selftest proved on the phone on 2026-11-20.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as CA from "../callaudio.mjs";

function rig({ controls = true, image = true, switchOk = true, readback = "on" } = {}) {
  const cmds = [], kids = [];
  const vals = { "Voice Call Switch": "off" };
  const run = async (cmd, args) => {
    cmds.push([cmd, ...args].join(" "));
    if (cmd === "pactl") return { ok: true, out: args[2] === "sinks"
      ? "41\tphone-speaker-protect.in\tPipeWire\n61\talsa_output.platform-sound.HiFi__Speaker__sink\tPipeWire\n70\tbluez_output.AA\tPipeWire\n"
      : "61\talsa_output.platform-sound.HiFi__Speaker__sink.monitor\tPipeWire\n62\talsa_input.platform-sound.HiFi__Mic__source\tPipeWire\n" };
    if (cmd !== "amixer") return { ok: false, out: "" };
    const name = (args.find((a) => a.startsWith("name=")) || "").slice(5);
    if (args.includes("cget")) return controls ? { ok: true, out: `numid=60,iface=MIXER,name='${name}'\n  ; type=BOOLEAN\n  : values=${name === "Voice Call Switch" ? vals[name] : "0"}\n` } : { ok: false, out: "", err: "Cannot find the given element" };
    const v = args[args.length - 1];
    if (name === "Voice Call Switch" && v === "1") { if (!switchOk) return { ok: false, out: "", err: "Connection timed out" }; vals[name] = readback; }
    if (name === "Voice Call Switch" && v === "0") vals[name] = "off";
    return { ok: true, out: "" };
  };
  const spawn = (cmd, args) => { const c = new EventEmitter(); c.cmd = [cmd, ...args].join(" "); c.killed = false; c.kill = () => { c.killed = true; }; kids.push(c); return c; };
  CA._reset();
  CA.init({ run, spawn, exists: (p) => image && p === "/usr/lib/firmware/qcom/sm8450/SM8475-ovaltine-voice4.bin" });
  return { cmds, kids, vals };
}
const sets = (cmds) => cmds.filter((c) => c.includes(" cset ")).map((c) => c.replace("amixer -q -c 0 cset name=", ""));

test("probe: the kernel's voice controls and the graph image, with a reason when missing", async () => {
  rig();
  assert.deepEqual(await CA.probe(), { ready: true, controls: true, image: true, why: "" });
  rig({ image: false });
  assert.match((await CA.probe()).why, /image is not installed/);
  rig({ controls: false });
  assert.match((await CA.probe()).why, /no voice call path/);
});

test("start for a real call: back ends held, graph, modem VSID, earpiece volume, then the switch; stop undoes it", async () => {
  const { cmds, kids } = rig();
  const r = await CA.start({ route: "earpiece" });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(kids.map((k) => k.cmd), [
    "pw-cat --playback --raw --rate 48000 --channels 2 --format s16 --target alsa_output.platform-sound.HiFi__Speaker__sink /dev/zero",
    "pw-cat --record --raw --rate 48000 --channels 2 --format s16 --target alsa_input.platform-sound.HiFi__Mic__source /dev/null"]);
  assert.deepEqual(sets(cmds), ["Voice Graph 4", "Voice VSID " + 0x11C05000, "Voice Volume Step 7", "Voice Call Switch 1"]);
  assert.deepEqual(CA.state(), { on: true, loopback: false, error: null });
  assert.deepEqual(await CA.start(), { ok: true });                         // already on: nothing again
  assert.equal(sets(cmds).length, 4);
  await CA.volumeFor("speaker");
  assert.equal(sets(cmds).at(-1), "Voice Volume Step 3");
  await CA.stop();
  assert.equal(sets(cmds).at(-1), "Voice Call Switch 0");
  assert.ok(kids.every((k) => k.killed));
  assert.equal(CA.state().on, false);
  await CA.volumeFor("earpiece");                                           // off: nothing
  assert.equal(sets(cmds).at(-1), "Voice Call Switch 0");
});

test("loopback (the fake modem's audio test): the loopback VSID and its delay", async () => {
  const { cmds } = rig();
  await CA.start({ loopback: true, route: "speaker" });
  assert.deepEqual(sets(cmds), ["Voice Graph 4", "Voice VSID " + 0x12006000, "Voice Loopback Delay 1000", "Voice Volume Step 3", "Voice Call Switch 1"]);
  assert.equal(CA.state().loopback, true);
  await CA.stop();
});

test("a switch read back as off is not a failure (the driver reads off while the path runs, seen on the phone)", async () => {
  const { kids } = rig({ readback: "off" });
  assert.deepEqual(await CA.start(), { ok: true });
  assert.equal(CA.state().on, true);
  assert.ok(kids.every((k) => !k.killed));
  await CA.stop();
});

test("a switch write that fails (the driver's -110 when the graphs do not start): everything released, the error kept", async () => {
  for (const o of [{ switchOk: false }]) {
    const { cmds, kids } = rig(o);
    const r = await CA.start();
    assert.equal(r.ok, false);
    assert.match(r.error, /did not start/);
    assert.ok(kids.every((k) => k.killed));
    assert.equal(sets(cmds).at(-1), "Voice Call Switch 0");
    assert.equal(CA.state().on, false);
    assert.match(CA.state().error, /did not start/);
  }
  const { kids } = rig({ image: false });
  assert.match((await CA.start()).error, /image/);
  assert.equal(kids.length, 0, "nothing held when it cannot work");
});
