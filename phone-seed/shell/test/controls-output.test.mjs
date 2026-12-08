// #191: GET /api/controls/output lists the real sinks only (no echo-cancel or other virtual nodes) with their kind and
// the default marked; POST {id} sets the default and moves the playing streams, leaving pinned and filter streams.
// A fake pactl on PATH answers from files and logs every call. node --test shell/test/controls-output.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "controls-o-"));
const BIN = path.join(TMP, "home", ".local", "bin"), LOG = path.join(TMP, "calls"), DEF = path.join(TMP, "default");
fs.mkdirSync(BIN, { recursive: true });
const SPK = "alsa_output.platform-sound.HiFi__Speaker__sink", BT = "bluez_output.AC_80_0A_12_34_56.1";
const sinks = [
  { index: 54, name: SPK, description: "Built-in Audio Speakers", properties: { "device.api": "alsa", "device.form_factor": "internal", "media.class": "Audio/Sink" } },
  { index: 60, name: "echo-cancel-sink", description: "Echo-Cancel Sink", properties: { "media.class": "Audio/Sink", "node.virtual": "true" } },
  { index: 71, name: BT, description: "WH-1000XM5", properties: { "device.api": "bluez5", "device.form_factor": "headphone", "media.class": "Audio/Sink" } },
  { index: 80, name: "alsa_output.usb-Apple_USB-C_to_3.5mm-00.analog-stereo", description: "USB-C to 3.5mm Headphone Jack Adapter", properties: { "device.api": "alsa", "device.bus": "usb", "media.class": "Audio/Sink" } },
];
const inputs = [
  { index: 101, properties: { "media.class": "Stream/Output/Audio", "media.name": "Night Drive", "node.name": "mpv" } },
  { index: 102, properties: { "media.class": "Stream/Output/Audio", "node.name": "echo-cancel-playback" } },
  { index: 103, properties: { "media.class": "Stream/Output/Audio", "node.name": "call", "node.dont-move": "true" } },
];
fs.writeFileSync(path.join(TMP, "sinks.json"), JSON.stringify(sinks));
fs.writeFileSync(path.join(TMP, "inputs.json"), JSON.stringify(inputs));
fs.writeFileSync(DEF, SPK + "\n");
fs.writeFileSync(path.join(BIN, "pactl"), `#!/bin/sh
echo "$*" >> "${LOG}"
case "$*" in
  "-f json list sinks") cat "${TMP}/sinks.json";;
  "-f json list sink-inputs") cat "${TMP}/inputs.json";;
  get-default-sink) cat "${DEF}";;
  "set-default-sink "*) echo "$2" > "${DEF}";;
  "move-sink-input "*) ;;
  *) exit 1;;
esac
`, { mode: 0o755 });
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
process.env.PATH = BIN + ":" + process.env.PATH;
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const C = await import("../controls.mjs");
test.after(() => setTimeout(() => process.exit(), 50));     // the module keeps timers (cache, watchers)
const calls = () => fs.readFileSync(LOG, "utf8").trim().split("\n");

test("lists the real outputs with kinds and the default", async () => {
  const r = await C.handle("/api/controls/output", "GET", {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.outputs.map((o) => [o.name, o.kind, o.active]), [
    ["Phone speaker", "speaker", true], ["WH-1000XM5", "bluetooth", false], ["USB-C to 3.5mm Headphone Jack Adapter", "usb", false]]);
});

test("switching sets the default and moves only the music", async () => {
  fs.writeFileSync(LOG, "");
  const r = await C.handle("/api/controls/output", "POST", { id: BT });
  assert.equal(r.ok, true);
  assert.equal(r.moved, 1);
  assert.equal(r.outputs.find((o) => o.active).id, BT);
  const c = calls();
  assert.ok(c.includes("set-default-sink " + BT));
  assert.deepEqual(c.filter((x) => x.startsWith("move-sink-input")), ["move-sink-input 101 " + BT]);
});

test("an unknown or virtual sink is refused", async () => {
  assert.equal((await C.handle("/api/controls/output", "POST", { id: "echo-cancel-sink" })).ok, false);
  assert.equal((await C.handle("/api/controls/output", "POST", {})).ok, false);
});
