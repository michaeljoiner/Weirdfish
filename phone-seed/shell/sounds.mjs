// Notification tones and vibrations (ui lane, board #56, issue #981; docs/SHELL.md "Notification sounds").
//   GET  /api/sounds -> {ok, tones:[{id, name}], vibes:[{id, name}], sound, vibe}  the defaults for every app
//   POST /api/sounds {sound?, vibe?}         sets the defaults (settings.json notifySound, notifyVibe; phone-notifyd reads them)
//   POST /api/sounds/preview {sound | vibe}  plays one tone, or one vibration (even with haptics off, as a test)
// Per app: POST /api/notifications/app {appId, sound?, vibe?} ("default" follows these). The tones are
// theme/sounds/<id>.wav (make-tones.py), our own.
// Sound mode, ringer volume and ringtone (board #75, Settings > Sound; issue #679):
//   GET /api/sounds also -> {mode:"ring"|"vibrate"|"silent", ringVolume:0..100, notifyVolume:0..100, ringtone, ringtones:[{id, name}]}
//   POST /api/sounds {mode?, ringVolume?, notifyVolume?, ringtone?}   POST /api/sounds/preview {ringtone}  event {type:"sounds", mode}
// ring: tones and vibrations as each app is set; vibrate: vibrations only; silent: neither (alarms still ring, as on
// iOS and Android). phone-notifyd reads soundMode and ringVolume from settings.json; calls.mjs asks ringMode(),
// ringtoneFile() and ringGain() here. Ringtones are theme/sounds/ring-<id>.wav (rings.json) and "classic", the
// freedesktop phone-incoming-call sound the Phone app used before.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ROOT, RUN_DIR, run, settings, saveSettings, readJSON, broadcast } from "./util.mjs";

const DIR = path.join(ROOT, "theme/sounds");
export const VIBES = [["notify", "Default"], ["n-quick", "Quick"], ["n-pulse", "Pulse"], ["n-heartbeat", "Heartbeat"], ["n-rapid", "Rapid"], ["n-long", "Long"]];
const tones = () => readJSON(path.join(DIR, "index.json"), []).filter((t) => t && /^[a-z0-9-]+$/.test(t.id));
export const MODES = ["ring", "vibrate", "silent"];
const CLASSIC = "/usr/share/sounds/freedesktop/stereo/phone-incoming-call.oga";
const rings = () => [{ id: "classic", name: "Classic", file: CLASSIC }, ...readJSON(path.join(DIR, "rings.json"), []).filter((t) => t && /^[a-z0-9-]+$/.test(t.id)).map((t) => ({ ...t, file: path.join(DIR, t.file) }))];
export const ringMode = () => (MODES.includes(settings.soundMode) ? settings.soundMode : "ring");
export const ringVolume = () => (Number.isInteger(settings.ringVolume) ? settings.ringVolume : 80);
// #199: notification tones have their own level (Android's notification stream); until it is set it follows the ring
export const notifyVolume = () => (Number.isInteger(settings.notifyVolume) ? settings.notifyVolume : ringVolume());
export const ringGain = () => (ringVolume() / 100 * 0.75).toFixed(2);          // pw-play --volume for the ringtone (it used 0.6)
export function ringtoneFile() {
  const all = rings(), r = all.find((x) => x.id === settings.ringtone) || all[0];           // unset: Classic, as before
  return r && fs.existsSync(r.file) ? r.file : CLASSIC;
}
const view = () => ({ ok: true, tones: tones().map(({ id, name }) => ({ id, name })), vibes: VIBES.map(([id, name]) => ({ id, name })),
  sound: settings.notifySound || "chime", vibe: settings.notifyVibe || "notify",
  mode: ringMode(), ringVolume: ringVolume(), notifyVolume: notifyVolume(), ringtone: (rings().find((x) => x.id === settings.ringtone) || { id: "classic" }).id,
  ringtones: rings().map(({ id, name }) => ({ id, name })) });

function haptic(pattern) {
  return new Promise((ok) => {
    const s = net.createConnection(path.join(RUN_DIR, "phone-haptics.sock"));
    s.on("connect", () => { s.end("test " + pattern + "\n"); ok(true); });
    s.on("error", () => ok(false));
    setTimeout(() => { s.destroy(); ok(false); }, 500);
  });
}

export async function handle(p, method, b) {
  if (p !== "/api/sounds" && p !== "/api/sounds/preview") return undefined;
  if (method !== "POST") return p === "/api/sounds" ? view() : undefined;
  const okTone = (v) => v === "none" || tones().some((t) => t.id === v);
  const okVibe = (v) => v === "none" || VIBES.some(([id]) => id === v);
  if (p === "/api/sounds") {
    if (b.sound != null) { if (!okTone(b.sound)) return { ok: false, error: "unknown tone" }; settings.notifySound = b.sound; }
    if (b.vibe != null) { if (!okVibe(b.vibe)) return { ok: false, error: "unknown vibration" }; settings.notifyVibe = b.vibe; }
    if (b.mode != null) { if (!MODES.includes(b.mode)) return { ok: false, error: "mode is ring, vibrate or silent" }; settings.soundMode = b.mode; }
    if (b.ringVolume != null) { const v = Number(b.ringVolume); if (!Number.isFinite(v) || v < 0 || v > 100) return { ok: false, error: "ringVolume is 0 to 100" }; settings.ringVolume = Math.round(v); }
    if (b.notifyVolume != null) { const v = Number(b.notifyVolume); if (!Number.isFinite(v) || v < 0 || v > 100) return { ok: false, error: "notifyVolume is 0 to 100" }; settings.notifyVolume = Math.round(v); }
    if (b.ringtone != null) { if (!rings().some((x) => x.id === b.ringtone)) return { ok: false, error: "unknown ringtone" }; settings.ringtone = b.ringtone; }
    saveSettings();
    if (b.mode != null) broadcast({ type: "sounds", mode: ringMode() });
    return view();
  }
  if (b.vibe != null) { if (!okVibe(b.vibe) || b.vibe === "none") return { ok: false, error: "unknown vibration" }; return { ok: await haptic(b.vibe) }; }
  if (b.ringtone != null) {
    const r = rings().find((x) => x.id === b.ringtone);
    if (!r || !fs.existsSync(r.file)) return { ok: false, error: "unknown ringtone" };
    run("pw-play", ["--media-role", "Notification", "--volume", ringGain(), r.file], { timeout: 8000 });
    return { ok: true };
  }
  if (!okTone(b.sound) || b.sound === "none") return { ok: false, error: "unknown tone" };
  const f = path.join(DIR, b.sound + ".wav");
  if (!fs.existsSync(f)) return { ok: false, error: "missing tone file" };
  run("pw-play", ["--media-role", "Notification", "--volume", (notifyVolume() / 100).toFixed(2), f], { timeout: 6000 });
  return { ok: true };
}
